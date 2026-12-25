// MCP-сервер календаря: Claude додає й читає справи та зміни через свій конектор.
// Протокол: JSON-RPC 2.0 поверх HTTP POST (Streamable HTTP, без сесій і без SSE).
// Сховище передається ззовні (Redis на Vercel або памʼять у dev-сервері).
import { cleanTask, cleanPlace, mergeRecords } from './merge.js';
import { sleepMinutes, napMinutes, cleanNaps, planOn } from '../../public/js/sleepcore.js';
import { leaveAt, remindForShift, paidMinutes, fmtHours, PLACE_COLORS, PLACE_DEFAULTS } from '../../public/js/workcore.js';

export const TZ_DEFAULT = 'Europe/Berlin';
const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

// ---------- дати в часовому поясі користувача ----------
export function todayIn(tz = TZ_DEFAULT, now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(now).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
export function addDays(d, n) {
  const t = new Date(d + 'T12:00:00Z');
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}
const WD = ['неділя', 'понеділок', 'вівторок', 'середа', 'четвер', 'пʼятниця', 'субота'];
const weekday = (d) => WD[new Date(d + 'T12:00:00Z').getUTCDay()];

// той самий передбачуваний id, що й у застосунку (importId), — щоб не було дублів змін
export function stableId(date, title) {
  let h1 = 0x811c9dc5, h2 = 0;
  const str = date + '|' + String(title).trim().toLowerCase();
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = (Math.imul(h2, 31) + c) >>> 0;
  }
  return 't-i' + h1.toString(36) + h2.toString(36);
}
const randId = () => 't-c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const minus = (hm, m) => { const t = Math.max(0, Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3)) - m); return String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0'); };
const slug = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '').slice(0, 30);

// ---------- інструменти ----------
const dateProp = { type: 'string', description: 'Дата у форматі YYYY-MM-DD. Обчислюй відносні дати («завтра», «у пʼятницю») від сьогоднішньої, яку дає list_schedule.' };
const timeProp = (d) => ({ type: 'string', description: d + ' (HH:MM, 24 год)' });

export const TOOLS = [
  {
    name: 'list_schedule',
    title: 'Показати розклад',
    description: 'Показує справи й робочі зміни Павла на день або кілька днів (з id для інших дій) і сьогоднішню дату. Викликай перед додаванням, щоб знати сьогоднішню дату й не ставити справу поверх зміни.',
    inputSchema: { type: 'object', properties: { date: { ...dateProp, description: 'Перший день (YYYY-MM-DD). За замовчуванням — сьогодні.' }, days: { type: 'integer', minimum: 1, maximum: 31, description: 'Скільки днів показати (1–31), за замовчуванням 7.' } } },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'get_sleep',
    title: 'Показати сон',
    description: 'Показує журнал сну Павла з Режиму сну: коли ліг, коли встав, скільки спав (і денний сон) за кожен день, плюс план підйому/відбою, якщо програма сну активна. Дата дня — це ранок, коли він прокинувся; відбій — напередодні ввечері.',
    inputSchema: { type: 'object', properties: { date: { ...dateProp, description: 'Останній день (YYYY-MM-DD). За замовчуванням — сьогодні.' }, days: { type: 'integer', minimum: 1, maximum: 31, description: 'Скільки днів назад показати (1–31), за замовчуванням 7.' } } },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'add_task',
    title: 'Додати справу',
    description: 'Додає справу в календар Павла. Зʼявиться в застосунку після синхронізації; нагадування приходить push-сповіщенням.',
    inputSchema: {
      type: 'object', required: ['title', 'date'],
      properties: {
        title: { type: 'string', description: 'Що зробити, коротко (до 120 символів), мовою Павла (українською).' },
        date: dateProp,
        time: timeProp('Початок, якщо є'),
        end_time: timeProp('Кінець, якщо є (пізніше за початок)'),
        remind_minutes_before: { type: 'integer', minimum: 0, maximum: 1440, description: 'За скільки хвилин до початку нагадати (потрібен time). 0 — на початку. Не вказуй, якщо нагадування не треба.' },
        important: { type: 'boolean', description: 'Важлива справа (Appointment, іспит, дедлайн).' },
        note: { type: 'string', description: 'Нотатка до справи (до 500 символів).' },
        ask_how_it_went: { type: 'boolean', description: 'Після виконання спитати «Як пройшло?».' }
      }
    }
  },
  {
    name: 'update_task',
    title: 'Змінити справу',
    description: 'Змінює справу за id (з list_schedule): назву, дату, час, нагадування, важливість, нотатку або позначає виконаною.',
    inputSchema: {
      type: 'object', required: ['id'],
      properties: {
        id: { type: 'string' }, title: { type: 'string' }, date: dateProp,
        time: timeProp('Новий початок; порожній рядок — без часу'), end_time: timeProp('Новий кінець; порожній рядок — без кінця'),
        remind_minutes_before: { type: 'integer', minimum: -1, maximum: 1440, description: '-1 — вимкнути нагадування.' },
        important: { type: 'boolean' }, note: { type: 'string' }, done: { type: 'boolean' }
      }
    }
  },
  {
    name: 'delete_task',
    title: 'Видалити справу або зміну',
    description: 'Видаляє справу чи зміну за id (з list_schedule). Питай Павла, перш ніж видаляти.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    annotations: { destructiveHint: true }
  },
  {
    name: 'add_shift',
    title: 'Додати робочу зміну',
    description: 'Додає робочу зміну (або лікарняний/відпустку/свято) на один чи кілька днів. Місце — Kaffeesack, Trinkhalle або нове. Підйом у Режимі сну й нагадування «пора виходити» застосунок рахує сам.',
    inputSchema: {
      type: 'object', required: ['dates'],
      properties: {
        dates: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 31, description: 'Дні (YYYY-MM-DD).' },
        start: timeProp('Початок зміни'), end: timeProp('Кінець зміни (може бути після півночі)'),
        place: { type: 'string', description: 'Назва місця, напр. Kaffeesack. За замовчуванням Kaffeesack.' },
        absence: { type: 'string', enum: ['sick', 'vacation', 'holiday'], description: 'Замість зміни: лікарняний, відпустка чи свято (тоді start/end не потрібні).' },
        note: { type: 'string', description: 'Напр. «1. Weihnachtstag».' }
      }
    }
  }
];

// ---------- логіка ----------
function parseAll(h) { return Object.values(h || {}).map((v) => (typeof v === 'string' ? JSON.parse(v) : v)); }

export function makeMcp(store) {
  // store: { tasks(uid) → {id: json}, putTasks(uid, writes), places(uid), putPlaces(uid, writes), sleep(uid) → {id: json} }
  async function save(uid, recs) {
    const now = Date.now();
    const clean = recs.map((r) => cleanTask({ ...r, updatedAt: Math.max(now, (r.updatedAt || 0) + 1) })).filter(Boolean);
    const existing = await store.tasks(uid);
    const writes = mergeRecords(existing, clean, (r) => r.id, now);
    if (Object.keys(writes).length) await store.putTasks(uid, writes);
    return clean;
  }
  async function placeByName(uid, name) {
    const all = parseAll(await store.places(uid)).filter((p) => !p.deleted);
    const want = String(name || 'Kaffeesack').trim();
    let p = all.find((x) => x.name.toLowerCase() === want.toLowerCase());
    if (p) return p;
    const now = Date.now();
    const id = 'p-' + (slug(want) || 'place' + all.length).slice(0, 30);
    p = cleanPlace({ id, name: want.slice(0, 40), color: PLACE_COLORS[all.length % PLACE_COLORS.length], ...PLACE_DEFAULTS, order: all.length, createdAt: now, updatedAt: now });
    await store.putPlaces(uid, mergeRecords(await store.places(uid), [p], (r) => r.id, now));
    return p;
  }
  function describe(t, places) {
    if (t.kind === 'shift') {
      if (t.absence) return { id: t.id, type: 'absence', date: t.date, what: t.title || t.absence, note: t.note || undefined };
      const p = places[t.place];
      return { id: t.id, type: 'shift', date: t.date, place: t.title, start: t.time, end: t.endTime, leave_at: leaveAt(t, p), paid: fmtHours(paidMinutes(t, p)) };
    }
    return { id: t.id, type: 'task', date: t.date, title: t.title, time: t.time || undefined, end_time: t.endTime || undefined,
      remind_at: t.remind ? t.remindAt : undefined, important: t.important || undefined, done: t.done, note: t.note || undefined, repeats: t.rule ? true : undefined };
  }

  const tools = {
    async list_schedule(uid, a) {
      const today = todayIn();
      const from = DATE_RE.test(a.date || '') ? a.date : today;
      const days = Math.min(31, Math.max(1, Number(a.days) || 7));
      const to = addDays(from, days - 1);
      const places = Object.fromEntries(parseAll(await store.places(uid)).map((p) => [p.id, p]));
      const all = parseAll(await store.tasks(uid)).filter((t) => !t.deleted && t.date >= from && t.date <= to && !(t.repeat && t.repeat.length));
      const out = [];
      for (let d = from; d <= to; d = addDays(d, 1)) {
        const items = all.filter((t) => t.date === d).sort((x, y) => (x.time || '99') < (y.time || '99') ? -1 : 1).map((t) => describe(t, places));
        out.push({ date: d, weekday: weekday(d), items });
      }
      return { today, today_weekday: weekday(today), timezone: TZ_DEFAULT, days: out };
    },
    async get_sleep(uid, a) {
      const today = todayIn();
      const to = DATE_RE.test(a.date || '') ? a.date : today;
      const n = Math.min(31, Math.max(1, Number(a.days) || 7));
      const recs = store.sleep ? parseAll(await store.sleep(uid)).filter((r) => r && !r.deleted) : [];
      const cfg = recs.find((r) => r.id === 's-cfg') || null;
      const daysMap = Object.fromEntries(recs.filter((r) => r.id && r.id.startsWith('s-d-')).map((r) => [r.id.slice(4), r]));
      const fmt = (m) => (m == null ? undefined : `${Math.floor(m / 60)} год ${String(m % 60).padStart(2, '0')} хв`);
      const out = [];
      for (let i = n - 1; i >= 0; i--) {
        const d = addDays(to, -i), r = daysMap[d] || {};
        const slept = sleepMinutes(r.bed, r.wake), nap = napMinutes(r);
        let plan;
        if (cfg && cfg.active) { try { const p = planOn(cfg, daysMap, d); if (p) plan = { wake: p.wake || undefined, bed: p.bed || undefined }; } catch { /* план не обовʼязковий */ } }
        out.push({ date: d, weekday: weekday(d),
          went_to_bed: r.bed || undefined, woke_up: r.wake || undefined, slept: fmt(slept),
          naps: nap ? cleanNaps(r.naps) : undefined, nap_total: nap ? fmt(nap) : undefined,
          no_sleep: r.nosleep && !r.wake ? true : undefined,
          logged: !!(r.bed || r.wake || r.nosleep || nap), plan });
      }
      return { today, timezone: TZ_DEFAULT, program_active: !!(cfg && cfg.active),
        target: cfg ? { bed: cfg.tgtBed || undefined, wake: cfg.tgtWake || undefined, need: cfg.need ? fmt(cfg.need) : undefined } : undefined,
        note: 'Дата — ранок пробудження; went_to_bed — напередодні ввечері. Незаписані дні мають logged: false.', days: out };
    },
    async add_task(uid, a) {
      if (!a.title || !String(a.title).trim()) throw new Error('Потрібна назва справи (title).');
      if (!DATE_RE.test(a.date || '')) throw new Error('Дата має бути у форматі YYYY-MM-DD.');
      const time = TIME_RE.test(a.time || '') ? a.time : '';
      const endTime = time && TIME_RE.test(a.end_time || '') && a.end_time > a.time ? a.end_time : '';
      const remind = time && Number.isInteger(a.remind_minutes_before) && a.remind_minutes_before >= 0;
      const now = Date.now();
      const [t] = await save(uid, [{
        id: randId(), title: String(a.title).trim(), date: a.date, time, endTime,
        remind, remindAt: remind ? minus(time, a.remind_minutes_before) : '',
        important: !!a.important, note: a.note || '', askNote: !!a.ask_how_it_went, done: false,
        order: now, createdAt: now
      }]);
      return { ok: true, added: describe(t, {}), message: 'Справу додано. У застосунку зʼявиться після синхронізації (відкрити застосунок).' };
    },
    async update_task(uid, a) {
      const ex = (await store.tasks(uid))[a.id];
      if (!ex) throw new Error('Справу з таким id не знайдено.');
      const t = typeof ex === 'string' ? JSON.parse(ex) : ex;
      if (t.deleted) throw new Error('Цю справу вже видалено.');
      const n = { ...t };
      if (typeof a.title === 'string' && a.title.trim()) n.title = a.title.trim();
      if (DATE_RE.test(a.date || '')) n.date = a.date;
      if (typeof a.time === 'string') n.time = TIME_RE.test(a.time) ? a.time : '';
      if (typeof a.end_time === 'string') n.endTime = TIME_RE.test(a.end_time) ? a.end_time : '';
      if (Number.isInteger(a.remind_minutes_before)) {
        if (a.remind_minutes_before < 0 || !n.time) { n.remind = false; n.remindAt = ''; }
        else { n.remind = true; n.remindAt = minus(n.time, a.remind_minutes_before); }
      }
      if (typeof a.important === 'boolean') n.important = a.important;
      if (typeof a.note === 'string') n.note = a.note;
      if (typeof a.done === 'boolean') n.done = a.done;
      const [saved] = await save(uid, [n]);
      return { ok: true, task: describe(saved, {}) };
    },
    async delete_task(uid, a) {
      const ex = (await store.tasks(uid))[a.id];
      if (!ex) throw new Error('Запис з таким id не знайдено.');
      const t = typeof ex === 'string' ? JSON.parse(ex) : ex;
      await save(uid, [{ ...t, deleted: true }]);
      return { ok: true, deleted: a.id };
    },
    async add_shift(uid, a) {
      const dates = (Array.isArray(a.dates) ? a.dates : []).filter((d) => DATE_RE.test(d)).slice(0, 31);
      if (!dates.length) throw new Error('Потрібні дати (dates) у форматі YYYY-MM-DD.');
      const absence = ['sick', 'vacation', 'holiday'].includes(a.absence) ? a.absence : '';
      const now = Date.now();
      let recs;
      if (absence) {
        const title = { sick: 'Лікарняний', vacation: 'Відпустка', holiday: 'Свято' }[absence];
        recs = dates.map((date) => ({ id: stableId(date, 'shift|' + absence), kind: 'shift', absence, title, date, note: a.note || '', createdAt: now }));
      } else {
        if (!TIME_RE.test(a.start || '') || !TIME_RE.test(a.end || '') || a.start === a.end) throw new Error('Потрібні start і end у форматі HH:MM.');
        const p = await placeByName(uid, a.place);
        recs = dates.map((date) => {
          const t = { id: stableId(date, 'shift|' + p.id), kind: 'shift', place: p.id, title: p.name, date, time: a.start, endTime: a.end, note: a.note || '', createdAt: now };
          const at = remindForShift(t, p);
          return { ...t, remind: !!at, remindAt: at || '' };
        });
      }
      const saved = await save(uid, recs);
      const places = Object.fromEntries(parseAll(await store.places(uid)).map((p) => [p.id, p]));
      return { ok: true, added: saved.map((t) => describe(t, places)) };
    }
  };

  // ---------- JSON-RPC ----------
  return async function handle(uid, msg) {
    const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid Request');
    const isNote = msg.id === undefined || msg.id === null;
    switch (msg.method) {
      case 'initialize': {
        const want = msg.params && msg.params.protocolVersion;
        return reply({
          protocolVersion: VERSIONS.includes(want) ? want : VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'pavlo-calendar', title: 'Календар Павла', version: '1.1.0' },
          instructions: 'Календар Павла (справи, робочі зміни, режим сну). Відповідай українською. Перед додаванням викликай list_schedule, щоб знати сьогоднішню дату (Europe/Berlin) і не ставити справу поверх зміни. Після змін коротко підтверди, що додав.'
        });
      }
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS });
      case 'tools/call': {
        const name = msg.params && msg.params.name;
        const fn = tools[name];
        if (!fn) return fail(-32602, 'Unknown tool: ' + name);
        try {
          const res = await fn(uid, (msg.params && msg.params.arguments) || {});
          return reply({ content: [{ type: 'text', text: JSON.stringify(res) }], structuredContent: res, isError: false });
        } catch (e) {
          return reply({ content: [{ type: 'text', text: 'Помилка: ' + e.message }], isError: true });
        }
      }
      default:
        if (isNote) return null; // notifications/initialized тощо — без відповіді
        return fail(-32601, 'Method not found');
    }
  };
}

// Обробка HTTP-запиту (спільна для Vercel і dev-сервера)
export async function serveMcp({ method, body, uid }, handle) {
  if (method === 'GET') return { status: 405, headers: { Allow: 'POST' }, body: '' };
  if (method === 'DELETE') return { status: 204, body: '' };
  if (method !== 'POST') return { status: 405, body: '' };
  if (!uid) return { status: 404, json: { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Невідомий ключ конектора. Отримай нову адресу в Налаштуваннях застосунку.' } } };
  const msgs = Array.isArray(body) ? body : [body];
  const out = [];
  for (const m of msgs) { const r = await handle(uid, m); if (r) out.push(r); }
  if (!out.length) return { status: 202, body: '' };
  return { status: 200, json: Array.isArray(body) ? out : out[0] };
}
