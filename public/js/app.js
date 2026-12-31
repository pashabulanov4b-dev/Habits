import { db, requestPersistence } from './db.js';
import { initSync, scheduleSync, syncNow, onSyncStatus, getUserId, adoptUserId } from './sync.js';
import { isIOS, isStandalone, getNotifySettings, setDaily, ensureTaskPush } from './notify.js';
import { openIntro, maybeShowIntro } from './intro.js';
import { openWrapped } from './wrapped.js';
import { renderMed } from './meditate.js';
import * as M from './motion.js';
import { stagesOf, stageOn, planOn, sleepMinutes, NOTIFS, SLEEP_DEFAULTS, toMin, fromMin, isTime, WAKE_GRACE, STAGES, withShiftWakes, needOf, scoreOn, nightScore, LEVEL_DAYS, SCORE_MIN, ADAPT_MAX, cleanNaps, napMinutes, napLength, napOverlaps, napEffect, NAPS_PER_DAY, driftOn, DRIFT_PAUSE, DRIFT_LOOK, wakeDelta, nightMinutes, SHORT_NIGHT } from './sleepcore.js';
import { ABSENCES, PLACE_COLORS, PLACE_DEFAULTS, isShift, isWork, isNightShift, shiftMinutes, paidMinutes, breakFor, leaveAt, remindForShift, wakeForShift, fmtHours, hoursShort, summarize } from './workcore.js';

/* ================= Дати ================= */
const pad = (n) => String(n).padStart(2, '0');
const keyOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseKey = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (k, n) => { const d = parseKey(k); d.setDate(d.getDate() + n); return keyOf(d); };
const todayKey = () => keyOf(new Date());
const WD_SHORT = ['Нд', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
const fmtWeekday = new Intl.DateTimeFormat('uk', { weekday: 'long' });
const fmtDM = new Intl.DateTimeFormat('uk', { day: 'numeric', month: 'long' });
// «неділя, 11 жовтня» (а не «неділю…», як дає спільний формат)
const fmtLong = { format: (d) => fmtWeekday.format(d) + ', ' + fmtDM.format(d) };
const fmtMonth = new Intl.DateTimeFormat('uk', { month: 'long', year: 'numeric' });
const fmtDayMonth = new Intl.DateTimeFormat('uk', { day: 'numeric', month: 'long' });
const fmtTime = new Intl.DateTimeFormat('uk', { hour: '2-digit', minute: '2-digit' });
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ================= Стан ================= */
const S = {
  habits: [],
  marks: new Map(),
  tab: 'day',      // day | cal | sleep | med
  today: todayKey(),
  sync: { state: 'idle', pending: 0, lastSync: null },
  installPrompt: null,
  // планувальник
  tasks: [],
  rules: [],          // правила повторення
  taskIds: new Set(), // усі id завдань (і видалених) — щоб не створити видалену копію вдруге
  planDate: todayKey(),
  calOffset: 0,
  // режим сну
  sleepCfg: null,
  sleepDays: {},
  ideas: [],
  medDays: {}     // медитація: дата → { min, n }
};

async function loadState() {
  const [habits, marks, tasks, sleep, places] = await Promise.all([db.getAll('habits'), db.getAll('marks'), db.getAll('tasks'), db.getAll('sleep'), db.getAll('places')]);
  S.habits = habits.filter((h) => !h.deleted).sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
  S.marks = new Map(marks.map((m) => [m.k, { value: m.value, amount: m.amount ?? null, note: m.note || '', jAt: m.jAt || 0 }]));
  S.taskIds = new Set(tasks.map((t) => t.id));
  S.rules = tasks.filter((t) => !t.deleted && isRule(t));
  // робочі зміни живуть серед справ, але показуються й рахуються окремо
  S.shifts = tasks.filter((t) => !t.deleted && isShift(t));
  S.tasks = tasks.filter((t) => !t.deleted && !isRule(t) && !isShift(t));
  S.places = Object.fromEntries(places.filter((p) => !p.deleted).map((p) => [p.id, p]));
  S.sleepCfg = sleep.find((r) => r.id === 's-cfg' && !r.deleted) || null;
  S.sleepDays = Object.fromEntries(sleep.filter((r) => r.kind === 'day' && !r.deleted).map((r) => [r.date, r]));
  S.medDays = Object.fromEntries(sleep.filter((r) => r.kind === 'med' && !r.deleted).map((r) => [r.date, r]));
  S.ideas = sleep.filter((r) => r.kind === 'idea' && !r.deleted).sort((a, b) => b.createdAt - a.createdAt);
}

const markOf = (hid, date) => S.marks.get(hid + '|' + date);
const habitById = (id) => S.habits.find((h) => h.id === id);
// Стан відмітки 0/1/2. Для звичок з кількістю рахується з числа — тож якщо змінити ціль, старі дні перерахуються.
const val = (hid, date) => {
  const m = markOf(hid, date);
  if (!m) return 0;
  const h = habitById(hid);
  if (isCount(h) && m.amount != null) return valueForAmount(h, m.amount);
  return m.value || 0;
};

/* ===== Звички з кількістю (напр. 19 з 20 сторінок) ===== */
const isCount = (h) => h && h.kind === 'count' && h.target > 0;
const minOf = (h) => Math.min(h.minAmount > 0 ? h.minAmount : h.target, h.target);
const fmtNum = (n) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10).replace('.', ','));
// Скільки зроблено → стан відмітки: ціль = повністю, від мінімуму = мінімум, менше — не зараховано
function valueForAmount(h, a) {
  if (a == null || a <= 0) return 0;
  if (a >= h.target) return 2;
  if (a >= minOf(h)) return 1;
  return 0;
}
/**
 * Внесок звички в день (0…1):
 * повністю = 100%, мінімум = 50%, а між мінімумом і ціллю — пропорційно.
 * 20 сторінок, мінімум 1: 1 стор. = 50%, 10 стор. ≈ 74%, 19 стор. ≈ 97%, 20 = 100%.
 */

/* ===== Частота: щодня або N разів на тиждень ===== */
// perWeek 1…6 = тижнева звичка; 7 (або нічого) = щодня
const perWeek = (h) => (h && h.perWeek >= 1 && h.perWeek <= 6 ? h.perWeek : 7);
const weekStart = (date) => addDays(date, -((parseKey(date).getDay() + 6) % 7)); // понеділок

const nextVal = (v) => (v === 0 ? 2 : 0); // тап: відмічено ↔ ні (мінімум лишився тільки у звичок з кількістю)

/* ================= Запис змін (спершу на телефон) ================= */
// amount / note: undefined = лишити як було
async function setMark(hid, date, value, amount, note, jAt) {
  const prev = S.marks.get(hid + '|' + date) || {};
  if (amount === undefined) amount = prev.amount ?? null;
  if (note === undefined) note = prev.note || '';
  if (jAt === undefined) jAt = prev.jAt || 0;
  if (!note) jAt = 0;
  const rec = { k: hid + '|' + date, habitId: hid, date, value, amount, note, jAt, updatedAt: Date.now(), dirty: true };
  S.marks.set(rec.k, { value, amount, note, jAt });
  await db.put('marks', rec);
  scheduleSync();
}
async function saveHabit(data) {
  const now = Date.now();
  const fields = { name: data.name, full: data.full, min: data.min, kind: data.kind === 'count' ? 'count' : 'check',
    perWeek: data.perWeek >= 1 && data.perWeek <= 6 ? data.perWeek : 7,
    note: (data.note || '').slice(0, 300), askNote: !!data.askNote };
  if (data.sleep !== undefined) fields.sleep = data.sleep;
  if (fields.kind === 'count') {
    fields.target = data.target;
    fields.minAmount = data.minAmount;
    fields.unit = data.unit || '';
    // текстові описи теж заповнюємо — їх бачать нагадування та старі версії
    fields.full = `${fmtNum(data.target)} ${fields.unit}`.trim();
    fields.min = `${fmtNum(data.minAmount)} ${fields.unit}`.trim();
  }
  let h = data.id ? S.habits.find((x) => x.id === data.id) : null;
  if (h) {
    Object.assign(h, fields, { updatedAt: now, dirty: true });
  } else {
    const maxOrder = S.habits.reduce((m, x) => Math.max(m, x.order), 0);
    h = { id: 'h-' + now.toString(36) + Math.random().toString(36).slice(2, 7), ...fields,
      order: maxOrder + 1, start: S.today, createdAt: now, updatedAt: now, deleted: false, dirty: true };
    S.habits.push(h);
  }
  await db.put('habits', { ...h });
  scheduleSync();
  return h;
}
async function deleteHabit(id) {
  const h = S.habits.find((x) => x.id === id);
  if (!h) return;
  S.habits = S.habits.filter((x) => x.id !== id);
  await db.put('habits', { ...h, deleted: true, updatedAt: Date.now(), dirty: true });
  scheduleSync();
}

/* ================= Іконки ================= */
const I = {
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  gear: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  left: '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>',
  right: '<svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  flame: '<svg viewBox="0 0 24 24"><path d="M12 3c1 4 5 5 5 10a5 5 0 0 1-10 0c0-2 1-3 2-4 0 2 1 3 2 3 0-3-1-6 1-9z"/></svg>',
  share: '<svg viewBox="0 0 24 24"><path d="M12 15V3M8 7l4-4 4 4"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg>',
  x: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/></svg>',
  book: '<svg viewBox="0 0 24 24"><path d="M5 4.5h11a3 3 0 0 1 3 3v12H8a3 3 0 0 1-3-3z"/><path d="M5 16.5a3 3 0 0 1 3-3h11M9 8.5h6"/></svg>'
};

/* ================= Навігація ================= */
const views = document.getElementById('views');
const TABS = ['day', 'cal', 'sleep', 'med'];
// старі адреси й сповіщення (?tab=today, ?tab=plan…) ведуть на «День»
const tabOf = (t) => (TABS.includes(t) ? t : 'day');

function showTab(tab, { animate = true, dir = 0 } = {}) {
  S.tab = tab;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  document.getElementById('app').dataset.tab = tab;
  moveIndicator();
  planBar.classList.toggle('show', tab !== 'sleep' && tab !== 'med');
  const old = views.querySelector('.view:not(.leave)');
  const el = document.createElement('section');
  el.className = 'view' + (animate ? (dir ? (dir > 0 ? ' enter-l' : ' enter-r') : ' enter') : '');
  el.dataset.view = tab;
  views.appendChild(el);
  renderView(el);
  if (old) {
    old.classList.add('leave');
    setTimeout(() => old.remove(), 230);
  }
}
function moveIndicator() {
  const ind = document.querySelector('.tab-indicator');
  const tab = document.querySelector(`.tab[data-tab="${S.tab}"]`);
  if (!ind || !tab) return;
  ind.style.width = tab.offsetWidth + 'px';
  ind.style.height = tab.offsetHeight + 'px';
  ind.style.transform = `translate(${tab.offsetLeft}px, ${tab.offsetTop}px)`;
}
function currentView() { return views.querySelector('.view:not(.leave)'); }
function renderView(el = currentView()) {
  if (!el) return;
  if (el.dataset.view === 'day') renderPlanDay(el);
  if (el.dataset.view === 'cal') renderPlanCal(el);
  if (el.dataset.view === 'sleep') renderSleep(el);
  if (el.dataset.view === 'med') renderMed(el, { S, esc, headHTML, putSleep, reduceMotion, today: () => S.today, onDone: () => { if (S.tab === 'med') rerender(); } });
  updatePlanBar();
}
// Тихе оновлення: без каскадної анімації появи (після відмітки, синхронізації)
function rerender() {
  const el = currentView();
  if (!el) return;
  const top = el.scrollTop;
  el.classList.remove('enter');
  el.classList.add('static');
  renderView(el);
  el.scrollTop = top;
}


/* ================= Спільні частини: шапка й перемикач ================= */
// Одна шапка для всіх екранів: дрібний підпис, великий заголовок зліва, кнопки справа
// Перемикач (Справа / Зміна, Робота / Лікарняний / Відпустка)
function segHTML(items, current, act, label) {
  return `<div class="useg" role="tablist" aria-label="${esc(label)}">${items.map(([k, l]) =>
    `<button type="button" role="tab" data-act="${act}" data-v="${k}" class="${k === current ? 'on' : ''}" aria-selected="${k === current}">${l}</button>`).join('')}</div>`;
}
function headHTML({ eyebrow, title, actions = '', back = '', dot = true }) {
  return `<div class="head">
    <div class="${back ? 'hd-back' : ''}">${back}<div><div class="eyebrow">${dot ? `<span class="${syncDotClass()}" data-sync-dot></span>` : ''}${esc(eyebrow)}</div><h1>${esc(title)}</h1></div></div>
    ${actions ? `<div class="head-actions">${actions}</div>` : ''}
  </div>`;
}

/* ================= Екран «Сьогодні» ================= */

function syncDotClass() { return 'sync-dot ' + (S.sync.state === 'syncing' ? 'syncing' : S.sync.state === 'offline' ? 'offline' : S.sync.state === 'error' ? 'error' : ''); }







function countTo(el, to, suffix = '') { M.countTo(el, to, suffix); }

/* ================= Екран «Таблиця» ================= */


/* ================= Екран «Прогрес» = статистика + таблиця ================= */

function plural(n, one, few, many) {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

/* ================= Банер встановлення ================= */
function installBannerHTML() {
  if (isStandalone() || localStorage.getItem('installDismissed')) return '';
  if (isIOS()) {
    return `<div class="install glass">${I.share}<div>Встанови на екран: <b>Поділитися</b> → <b>На початковий екран</b>. Так буде повний екран, офлайн і сповіщення.</div><button data-act="dismiss-install" aria-label="Закрити">${I.x}</button></div>`;
  }
  if (S.installPrompt) {
    return `<div class="install glass">${I.share}<div>Встанови застосунок, щоб він відкривався на весь екран і без інтернету.</div><button class="small-btn" style="width:auto;margin-left:auto" data-act="install">Встановити</button></div>`;
  }
  return '';
}

/* ================= Нижні листи ================= */
const sheetRoot = document.getElementById('sheet-root');
function openSheet(html, onMount) {
  closeSheet(true);
  const wrap = document.createElement('div');
  wrap.className = 'sheet-wrap';
  wrap.innerHTML = `<div class="sheet-backdrop" data-close></div><div class="sheet" role="dialog" aria-modal="true"><div class="grabber"></div><button type="button" class="sheet-x press" data-close aria-label="Закрити">${I.x}</button>${html}</div>`;
  sheetRoot.appendChild(wrap);
  wrap.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeSheet(); });
  if (onMount) onMount(wrap.querySelector('.sheet'));
  M.cascade(wrap.querySelectorAll('.sheet > :not(.grabber):not(.sheet-x):not([hidden])'), { y: 14, step: 22, start: 70 });
  return wrap;
}
function closeSheet(instant = false) {
  const w = sheetRoot.querySelector('.sheet-wrap');
  if (!w) return;
  if (instant || reduceMotion()) { w.remove(); return; }
  w.classList.add('closing');
  setTimeout(() => w.remove(), 280);
}

/* ===== Вікно «Скільки зроблено?» ===== */
/* ===== Нотатка дня до звички ===== */


function rerenderAnimated() {
  const el = currentView();
  if (!el) return;
  el.classList.remove('enter', 'static');
  renderView(el);
}

function syncText() {
  const s = S.sync;
  const when = s.lastSync ? ' · ' + fmtTime.format(new Date(s.lastSync)) : '';
  if (s.state === 'offline') return s.pending ? `Офлайн. ${s.pending} ${plural(s.pending, 'зміну', 'зміни', 'змін')} збережено на телефоні — відправлю, щойно з'явиться інтернет.` : 'Офлайн. Усе збережено на телефоні.';
  if (s.state === 'syncing') return 'Синхронізую…';
  if (s.state === 'error') return `Не вдалося з'єднатися з сервером. Дані на телефоні, спробую ще раз.`;
  if (s.state === 'synced') return 'Усе збережено в хмарі' + when;
  return 'Дані збережено на телефоні' + when;
}

/* ===== Резервна копія: усе в один файл і назад ===== */
const BACKUP_STORES = ['habits', 'marks', 'tasks', 'journal', 'sleep', 'places'];
async function exportBackup() {
  const data = {};
  for (const st of BACKUP_STORES) data[st] = (await db.getAll(st)).map(({ dirty, ...r }) => r);
  const json = JSON.stringify({ app: 'zvychky', version: 1, exportedAt: new Date().toISOString(), data });
  const name = `zvychky-${S.today}.json`;
  const file = new File([json], name, { type: 'application/json' });
  await db.setMeta('lastBackup', Date.now());
  // на iPhone — меню «Поділитися» (Зберегти у Файли, AirDrop, Telegram…), на компʼютері — завантаження
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'Звички — резервна копія' }); return 'shared'; }
    catch (e) { if (e && e.name === 'AbortError') return 'cancel'; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  return 'downloaded';
}
async function importBackup(parsed) {
  if (!parsed || parsed.app !== 'zvychky' || !parsed.data) throw new Error('Це не файл копії «Звичок»');
  const now = Date.now();
  let n = 0;
  for (const st of BACKUP_STORES) {
    const list = Array.isArray(parsed.data[st]) ? parsed.data[st] : [];
    // свіжий updatedAt — щоб відновлене перемогло й на сервері, і на інших пристроях
    await db.putMany(st, list.filter((r) => r && (r.id || r.k)).map((r) => ({ ...r, updatedAt: now, dirty: true })));
    n += list.length;
  }
  return n;
}

/* ===== Імпорт завдань: JSON-список або просто текст (кожен рядок — завдання) =====
   JSON: { "app": "zvychky", "kind": "tasks", "tasks": [ { "title", "date": "2026-10-30", "time": "13:00",
           "endTime", "remindAt", "note", "important": true } ] }  — або просто масив таких об'єктів.
   id обчислюється з дати й назви, тож повторний імпорт того самого файлу не створить дублікатів. */
function importId(date, title) {
  let h1 = 0x811c9dc5, h2 = 0;
  const str = date + '|' + title.trim().toLowerCase();
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = (Math.imul(h2, 31) + c) >>> 0;
  }
  return 't-i' + h1.toString(36) + h2.toString(36);
}
function parseTaskList(text) {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('Порожньо — нічого імпортувати');
  if (raw[0] === '{' || raw[0] === '[') {
    let parsed;
    try { parsed = JSON.parse(raw); } catch (e) { throw new Error('Не вдалося прочитати JSON'); }
    const list = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.tasks) ? parsed.tasks : null;
    if (!list) throw new Error('У файлі немає списку завдань');
    return list;
  }
  // Звичайний текст: «- [ ] Забрати плакат», «• Ключі», «1. Колонка». Рядки-заголовки (**Бар**, # …) пропускаємо.
  return raw.split(/\r?\n/).map((l) => l.trim())
    .filter((l) => l && !/^(#|\*\*[^*]+\*\*$)/.test(l))
    .map((l) => ({ title: l.replace(/^([-*•–]\s*)?(\[[ xх]?\]\s*)?(\d+[.)]\s*)?/i, '').replace(/\*\*/g, '').trim() }))
    .filter((t) => t.title);
}
const isTasksPayload = (p) => Array.isArray(p) || (p && p.kind === 'tasks' && Array.isArray(p.tasks));
async function importTasks(list, defDate = S.today) {
  const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
  const DATE = /^\d{4}-\d{2}-\d{2}$/;
  const now = Date.now();
  let order = S.tasks.concat(S.rules).reduce((m, x) => Math.max(m, x.order || 0), 0);
  const recs = [];
  let skipped = 0;
  for (const it of list) {
    const title = String((it && it.title) || '').trim().slice(0, 120);
    if (!title) continue;
    const date = DATE.test(it.date || '') ? it.date : defDate;
    const id = importId(date, title);
    if (S.taskIds.has(id) || recs.some((r) => r.id === id)) { skipped++; continue; }
    const time = TIME.test(it.time || '') ? it.time : '';
    const endTime = time && TIME.test(it.endTime || '') && it.endTime > time ? it.endTime : '';
    const remindAt = TIME.test(it.remindAt || '') ? it.remindAt : '';
    recs.push({ id, title, date, time, endTime, remind: !!remindAt, remindAt, note: String(it.note || '').slice(0, 500),
      askNote: !!it.askNote, important: !!it.important, done: false, doneNote: '', jAt: 0, rule: '', repeat: [],
      order: ++order, createdAt: now, updatedAt: now, deleted: false, dirty: true });
  }
  if (recs.length) {
    await db.putMany('tasks', recs);
    recs.forEach((r) => { S.tasks.push({ ...r }); S.taskIds.add(r.id); });
    scheduleSync(300);
  }
  return { added: recs.length, skipped, remind: recs.some((r) => r.remind), first: recs[0] && recs[0].date };
}
async function runTaskImport(text, defDate) {
  const raw = String(text || '').trim();
  if (raw[0] === '{') {
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch (e) { /* далі розбереться parseTaskList */ }
    if (isShiftsPayload(parsed)) {
      const r = await importShifts(parsed.shifts);
      if (!r.added && !r.updated) { toast('Не знайшов змін'); return r; }
      toast(`Змін: додано ${r.added}${r.updated ? ', оновлено ' + r.updated : ''}`);
      ensureTaskPush().catch(() => {});
      const first = parsed.shifts.map((x) => x.date).filter((d) => d >= S.today).sort()[0];
      if (first) { S.planDate = first; S.calOffset = monthsFromToday(first); }
      closeSheet();
      setTimeout(() => { showTab('cal'); rerenderAnimated(); }, 250);
      return r;
    }
  }
  const res = await importTasks(parseTaskList(text), defDate);
  if (!res.added) { toast(res.skipped ? 'Ці завдання вже є' : 'Не знайшов завдань'); return res; }
  toast(`Додано завдань: ${res.added}` + (res.skipped ? ` · вже були: ${res.skipped}` : ''));
  if (res.remind) ensureTaskPush().catch(() => {});
  if (res.first) S.planDate = res.first;
  closeSheet();
  setTimeout(() => { showTab('day'); rerenderAnimated(); }, 250);
  return res;
}
function openTaskImportSheet() {
  openSheet(`
    <h2>Імпорт</h2>
    <p class="sheet-sub" style="opacity:.7;margin:-4px 0 12px">Встав список від Claude (JSON) або просто текст — кожен рядок стане завданням ${esc(onDay(S.planDate >= S.today ? S.planDate : S.today))}.</p>
    <textarea id="imp-text" class="note-input" rows="8" placeholder="- [ ] Забрати плакат&#10;- [ ] Знайти колонку" style="width:100%"></textarea>
    <div class="row-actions">
      <button class="btn block glass press" data-paste>Вставити з буфера</button>
      <label class="btn block glass press" style="display:flex;align-items:center;justify-content:center">З файлу<input type="file" accept="application/json,.json,text/plain,.txt" data-file hidden></label>
    </div>
    <button class="btn block press" data-import style="margin-top:10px">Імпортувати</button>
  `, (sheet) => {
    const ta = sheet.querySelector('#imp-text');
    const def = S.planDate >= S.today ? S.planDate : S.today;
    sheet.querySelector('[data-paste]').addEventListener('click', async () => {
      try { ta.value = await navigator.clipboard.readText(); } catch (e) { toast('Не вдалося прочитати буфер — встав вручну'); }
    });
    sheet.querySelector('[data-file]').addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) ta.value = await f.text();
      e.target.value = '';
    });
    sheet.querySelector('[data-import]').addEventListener('click', async () => {
      try { await runTaskImport(ta.value, def); } catch (err) { toast(err.message || 'Не вдалося імпортувати'); }
    });
  });
}

// Конектор для Claude: секретна адреса, яку додають у claude.ai → Settings → Connectors
async function connectorKey(opts = {}) {
  const uid = await getUserId();
  const r = await fetch('/api/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: uid, ...opts }) });
  if (!r.ok) throw new Error('Сервер не відповів — перевір інтернет');
  return (await r.json()).key;
}
async function openClaudeSheet() {
  await syncNow({ onMerged: onServerMerge }).catch(() => {});
  openSheet(`
    <h2>Підключити Claude</h2>
    <div class="amount-sub">Тоді в будь-якому чаті можна написати: «додай на пʼятницю о 18:30 Hausarzt, важливе» — і справа зʼявиться тут.</div>
    <div class="set-group"><div class="set-row"><div class="l"><b>Адреса конектора</b><span class="mono" data-url>Створюю…</span></div></div></div>
    <button class="btn primary block press" data-copy-url disabled>Скопіювати адресу</button>
    <div class="gh">Як підключити</div>
    <ol class="steps">
      <li>Відкрий <b>claude.ai</b> у браузері → <b>Settings → Connectors</b>.</li>
      <li>Натисни <b>Add custom connector</b>, назва — <b>Календар</b>, встав адресу → <b>Add</b>.</li>
      <li>У чаті ввімкни конектор «Календар» (кнопка інструментів) і попроси щось додати.</li>
    </ol>
    <div class="amount-sub">Адреса — як ключ: не показуй її нікому. Якщо вона потрапила не туди, створи нову — стара перестане працювати.</div>
    <button class="btn block ghost press" data-renew>Створити нову адресу</button>
  `, async (sheet) => {
    let url = '';
    const show = (key) => { url = location.origin + '/api/mcp/' + key; sheet.querySelector('[data-url]').textContent = url; sheet.querySelector('[data-copy-url]').disabled = false; };
    try { show(await connectorKey()); } catch (e) { sheet.querySelector('[data-url]').textContent = e.message; }
    sheet.querySelector('[data-copy-url]').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(url); toast('Адресу скопійовано'); } catch (e) { toast('Не вдалося скопіювати — виділи адресу вручну'); }
    });
    sheet.querySelector('[data-renew]').addEventListener('click', async () => {
      try { show(await connectorKey({ renew: true })); toast('Нова адреса готова — заміни її в Claude'); } catch (e) { toast(e.message); }
    });
  });
}
async function openSettings() {
  const lastBackup = await db.getMeta('lastBackup', null);
  const uid = await getUserId();
  const needInstall = isIOS() && !isStandalone();
  openSheet(`
    <h2>Налаштування</h2>
    ${needInstall ? '<div class="amount-sub">Щоб приходили нагадування про справи й сон, встанови застосунок на початковий екран.</div>' : ''}
    <div class="gh">Робота</div>
    <div class="set-group">
      <button class="set-row link" data-places><div class="l"><b>Робочі місця</b><span>${placeList().length ? esc(placeList().map((p) => p.name).join(', ')) : 'Kaffeesack, Trinkhalle…'} · дорога, перерва, норма</span></div>${I.right}</button>
    </div>
    <div class="gh">Сон</div>
    <div class="set-group">
      <button class="set-row link" data-sleep-entry><div class="l"><b>Режим сну</b><span>${S.sleepCfg && S.sleepCfg.active ? (sleepPlan() ? `Рівень ${sleepPlan().idx + 1} з ${STAGES}` : 'Скоро старт') : '4 рівні, щоб засинати й вставати раніше'}</span></div>${I.right}</button>
    </div>
    <div class="gh">Claude</div>
    <div class="set-group">
      <button class="set-row link" data-claude><div class="l"><b>Підключити Claude</b><span>Щоб Claude сам додавав справи й зміни, коли попросиш</span></div>${I.right}</button>
    </div>
    <div class="gh">Дані</div>
    <div class="set-group">
      <div class="set-row"><div class="l"><b>Резервна копія</b><span>${lastBackup ? 'Остання — ' + esc(fmtDayMonth.format(new Date(lastBackup))) : 'Ще не робив'}</span></div>
        <button class="small-btn press" data-backup>Зберегти</button></div>
      <div class="set-row"><div class="l"><b>Імпорт завдань і змін</b><span>Список від Claude або текст; графік змін — JSON від Claude</span></div>
        <button class="small-btn press" data-task-import>Імпорт</button></div>
      <div class="set-row"><div class="l"><b>Відновити з файлу</b><span>Записи з файлу замінять ті самі записи тут</span></div>
        <label class="small-btn press" style="display:inline-flex;align-items:center">Вибрати<input type="file" accept="application/json,.json,text/plain,.txt" data-restore hidden></label></div>
      <div class="set-row"><div class="l"><b>Синхронізація</b><span data-sync-text>${esc(syncText())}</span></div>
        <button class="small-btn press" data-sync-now>Зараз</button></div>
      <div class="set-row"><div class="l"><b>Код синхронізації</b><span class="code">${esc(uid)}</span></div>
        <button class="small-btn press" data-copy>Копіювати</button></div>
      <div class="set-row"><div class="l" style="flex:1"><b>Підключити інший пристрій</b><span>Встав код з іншого телефона</span></div></div>
      <div class="set-row" style="padding-top:0"><input class="code-in" data-code placeholder="u-…" style="flex:1;min-width:0;min-height:40px;padding:0 12px;border-radius:12px;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.14);font-size:16px" autocomplete="off" autocapitalize="off"><button class="small-btn press" data-adopt>Підключити</button></div>
    </div>
    <div class="gh">Про застосунок</div>
    <div class="set-group">
      <button class="set-row link" data-intro><div class="l"><b>Що вміє застосунок</b><span>Коротка презентація</span></div>${I.right}</button>
    </div>
    <button class="btn block press glass" data-close>Готово</button>
  `, (sheet) => {
    sheet.querySelector('[data-places]').addEventListener('click', async () => { await ensurePlaces(); openPlacesSheet(); });
    sheet.querySelector('[data-sleep-entry]').addEventListener('click', () => {
      if (S.sleepCfg && S.sleepCfg.active) { closeSheet(); showTab('sleep'); } else openSleepSetup();
    });
    sheet.querySelector('[data-intro]').addEventListener('click', () => { closeSheet(); setTimeout(openIntro, 250); });
    sheet.querySelector('[data-backup]').addEventListener('click', async () => {
      try { const r = await exportBackup(); if (r !== 'cancel') toast(r === 'shared' ? 'Копію створено' : 'Файл копії завантажено'); }
      catch (e) { toast('Не вдалося створити копію'); }
    });
    sheet.querySelector('[data-restore]').addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      try {
        const text = await f.text();
        let parsed = null;
        try { parsed = JSON.parse(text); } catch (x) { /* не JSON — тоді це текстовий список завдань */ }
        if (!parsed || isTasksPayload(parsed)) { await runTaskImport(text); e.target.value = ''; return; }
        if (!confirm('Відновити дані з «' + f.name + '»?')) { e.target.value = ''; return; }
        const n = await importBackup(parsed);
        await loadState(); await generateInstances();
        closeSheet(); toast(`Відновлено записів: ${n}`);
        rerenderAnimated(); scheduleSync(300);
      } catch (err) { toast(err.message || 'Файл не підходить'); }
      e.target.value = '';
    });
    sheet.querySelector('[data-task-import]').addEventListener('click', () => { closeSheet(); setTimeout(openTaskImportSheet, 250); });
    sheet.querySelector('[data-sync-now]').addEventListener('click', () => syncNow({ onMerged: onServerMerge }));
    sheet.querySelector('[data-claude]').addEventListener('click', () => { closeSheet(); setTimeout(openClaudeSheet, 250); });
    sheet.querySelector('[data-copy]').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(uid); toast('Код скопійовано'); } catch (e) { toast('Не вдалося скопіювати'); }
    });
    sheet.querySelector('[data-adopt]').addEventListener('click', async () => {
      try {
        await adoptUserId(sheet.querySelector('[data-code]').value);
        closeSheet();
        toast('Підключено. Синхронізую…');
        await syncNow({ onMerged: onServerMerge });
        await loadState();
        rerenderAnimated();
      } catch (e) { toast(e.message || 'Не вдалося'); }
    });
  });
}

// Щоденне нагадування «про звички» більше не потрібне: вимикаємо його один раз,
// а підписку на сповіщення залишаємо — через неї приходять нагадування про справи й сон.
async function turnOffHabitReminder() {
  try {
    const ns = await getNotifySettings();
    if (ns.enabled && ns.daily) await setDaily(false, ns.time);
  } catch (e) { /* без мережі — спробуємо наступного разу */ }
}

/* ================= Тости та конфеті ================= */
let toastTimer = null;
function toast(text) {
  const t = document.getElementById('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
}
function confetti(fromEl) { M.confetti(fromEl); }
function ripple(row, e) {
  if (reduceMotion()) return;
  const r = row.getBoundingClientRect();
  const size = Math.max(r.width, r.height) * 2.2;
  const d = document.createElement('span');
  d.className = 'ripple';
  d.style.width = d.style.height = size + 'px';
  d.style.left = ((e?.clientX ?? r.left + r.width - 30) - r.left - size / 2) + 'px';
  d.style.top = ((e?.clientY ?? r.top + r.height / 2) - r.top - size / 2) + 'px';
  row.appendChild(d);
  setTimeout(() => d.remove(), 750);
}
function popEl(el) {
  if (!el) return;
  M.pop(el);
}

/* ================= Планувальник ================= */
const fmtWdShortDate = new Intl.DateTimeFormat('uk', { weekday: 'short', day: 'numeric', month: 'short' });
const fmtShortDM = new Intl.DateTimeFormat('uk', { day: 'numeric', month: 'short' });
const ICAL = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>';
const IBELL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/></svg>';
const INOTE = '<svg class="i-note" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/></svg>';
const ISUN = '<svg class="sun" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
const IREPEAT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 2l3 3-3 3"/><path d="M4 11V9a4 4 0 0 1 4-4h12M7 22l-3-3 3-3"/><path d="M20 13v2a4 4 0 0 1-4 4H4"/></svg>';
const ICLOCK = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';

const relDay = (d) => (d === S.today ? 'Сьогодні' : d === addDays(S.today, 1) ? 'Завтра' : d === addDays(S.today, -1) ? 'Вчора' : cap(fmtWeekday.format(parseKey(d))));
const onDay = (d) => (d === S.today ? 'на сьогодні' : d === addDays(S.today, 1) ? 'на завтра' : 'на ' + fmtDayMonth.format(parseKey(d)));
const chipDay = (d) => (d === S.today ? 'Сьогодні' : d === addDays(S.today, 1) ? 'Завтра' : `${WD_SHORT[parseKey(d).getDay()]}, ${parseKey(d).getDate()}`);
const tasksOn = (d) => S.tasks.filter((t) => t.date === d);
// Невиконане з минулих днів автоматично показується в «Сьогодні» як «Перенесено»
const carriedTasks = () => S.tasks.filter((t) => t.date < S.today && !t.done && !t.rule).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.order - b.order));
const timeRange = (t) => (t.time ? t.time + (t.endTime ? '–' + t.endTime : '') : '');
// коли нагадати: точний час; старі завдання без remindAt — за 15 хв до початку
const remindAtOf = (t) => (!t.remind ? '' : t.remindAt || (t.time ? minusMin(t.time, 15) : ''));
const nowHM = () => { const d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
const isNow = (t) => t.date === S.today && t.time && t.endTime && !t.done && nowHM() >= t.time && nowHM() < t.endTime;
const byTime = (a, b) => ((a.time || '99') < (b.time || '99') ? -1 : (a.time || '99') > (b.time || '99') ? 1 : a.order - b.order);
// Лінії під числом дня: зміна (колір місця) і справи (салатова — є справи, помаранчева — прострочені,
// сіра — усе зроблено, червона — важливе). Замість крапок.
function dayLines(d, st = dayState(d)) {
  const sh = shiftsOn(d);
  const segs = [];
  if (sh.length) segs.push(`<i style="--pc:${shiftColor(sh[0])}"></i>`);
  if (st) segs.push(`<i class="t ${st.cls}"></i>`);
  return segs.length ? `<span class="dl${segs.length > 1 ? ' two' : ''}">${segs.join('')}</span>` : '';
}
function dayState(d) {
  const l = tasksOn(d);
  if (!l.length) return null;
  const open = l.filter((t) => !t.done).length;
  // важливе (Appointment, подія) — червона лінія; минулі виконані важливі вже не горять
  const imp = l.some((t) => t.important && (!t.done || d >= S.today));
  return { total: l.length, open, imp, cls: imp ? 'imp' : !open ? 'done' : d < S.today ? 'late' : 'open' };
}

/* ===== Повторювані завдання =====
   Правило (repeat = дні тижня) зберігається окремо, а на кожен день створюється звичайна копія
   з передбачуваним id (правило + дата) — тому два пристрої не створять дублікатів. */
function isRule(t) { return Array.isArray(t.repeat) && t.repeat.length > 0; }
const RULE_AHEAD = 30; // на скільки днів уперед створювати копії (сервер нагадує саме про них)
const instId = (ruleId, d) => ruleId + 'r' + d.replace(/-/g, '');
const RULE_FIELDS = ['title', 'time', 'endTime', 'remind', 'remindAt', 'note', 'askNote', 'important'];
const pickRule = (o) => Object.fromEntries(RULE_FIELDS.map((k) => [k, o[k]]));
const WD_ORDER = [1, 2, 3, 4, 5, 6, 0];
function repeatLabel(days) {
  const d = [...days].sort();
  if (d.length === 7) return 'щодня';
  if (d.join() === '1,2,3,4,5') return 'по буднях';
  if (d.join() === '0,6') return 'на вихідних';
  return 'щотижня: ' + WD_ORDER.filter((x) => d.includes(x)).map((x) => WD_SHORT[x].toLowerCase()).join(', ');
}
const RULE_MAX = 400; // далі цього календар повторювані справи не дорисовує
let ruleHorizon = '';  // до якої дати копії вже створені
async function generateInstances(until = '') {
  const base = addDays(S.today, RULE_AHEAD);
  const cap = addDays(S.today, RULE_MAX);
  let end = until > base ? until : base;
  if (end > cap) end = cap;
  if (ruleHorizon > end) end = ruleHorizon;
  ruleHorizon = end;
  const recs = [];
  for (const r of S.rules) {
    for (let d = r.date > S.today ? r.date : S.today; d <= end; d = addDays(d, 1)) {
      if (r.until && d > r.until) break;
      if (!r.repeat.includes(parseKey(d).getDay())) continue;
      const id = instId(r.id, d);
      if (S.taskIds.has(id)) continue;
      // updatedAt: 1 — «найстаріший», тож будь-яка справжня зміна чи видалення з іншого пристрою переможе
      const t = { id, ...pickRule(r), date: d, done: false, doneNote: '', jAt: 0, rule: r.id, repeat: [],
        order: r.order || 0, createdAt: Date.now(), updatedAt: 1, deleted: false, dirty: true };
      recs.push(t); S.tasks.push(t); S.taskIds.add(id);
    }
  }
  if (recs.length) { await db.putMany('tasks', recs.map((t) => ({ ...t }))); scheduleSync(); }
}
// Календар гортнули далі ніж на 30 днів — дорисовуємо копії повторюваних справ до кінця цього місяця
function ensureRulesFor(first) {
  const last = keyOf(new Date(first.getFullYear(), first.getMonth() + 1, 0));
  if (last > ruleHorizon && S.rules.length) generateInstances(last);
}
async function putRule(r) {
  Object.assign(r, { updatedAt: Date.now(), dirty: true });
  await db.put('tasks', { ...r });
  S.taskIds.add(r.id);
  if (r.deleted) S.rules = S.rules.filter((x) => x.id !== r.id);
  else if (!S.rules.includes(r)) S.rules.push(r);
  ruleHorizon = ''; // нове чи змінене правило — копії треба перестворити до потрібної дати
  scheduleSync();
}
async function createRule(fields) {
  const now = Date.now();
  const maxOrder = S.tasks.concat(S.rules).reduce((m, x) => Math.max(m, x.order || 0), 0);
  const r = { id: 't-' + now.toString(36) + Math.random().toString(36).slice(2, 7), ...fields, done: false, doneNote: '', jAt: 0,
    rule: '', until: '', order: maxOrder + 1, createdAt: now, createdOn: S.today, deleted: false };
  await putRule(r);
  await generateInstances();
  return r;
}
// Змінити серію: правило + усі невиконані копії від дати from
async function updateRule(rule, fields, from, exceptId) {
  Object.assign(rule, fields);
  if (rule.date > from) rule.date = from;
  await putRule(rule);
  for (const t of S.tasks.filter((x) => x.rule === rule.id && x.date >= from && !x.done && x.id !== exceptId)) {
    if (!rule.repeat.includes(parseKey(t.date).getDay())) await patchTask(t.id, { deleted: true });
    else await patchTask(t.id, pickRule(rule));
  }
  await generateInstances();
}
// Зупинити серію: копії від дати from видаляються, правило — теж
async function endRule(rule, from, keepId) {
  for (const t of S.tasks.filter((x) => x.rule === rule.id && x.date >= from && !x.done && x.id !== keepId)) await patchTask(t.id, { deleted: true });
  rule.deleted = true;
  await putRule(rule);
}

async function saveTask(data) {
  const now = Date.now();
  let t = data.id ? S.tasks.find((x) => x.id === data.id) : null;
  const time = data.time || '';
  const endTime = time && data.endTime && data.endTime > time ? data.endTime : '';
  const remindAt = data.remind ? data.remindAt || '' : '';
  const fields = { title: data.title, date: data.date, time, endTime, remind: !!remindAt, remindAt,
    note: (data.note || '').slice(0, 500), askNote: !!data.askNote, important: !!data.important };
  if (t) {
    Object.assign(t, fields, { updatedAt: now, dirty: true });
  } else {
    const maxOrder = S.tasks.reduce((m, x) => Math.max(m, x.order || 0), 0);
    t = { id: 't-' + now.toString(36) + Math.random().toString(36).slice(2, 7), ...fields, done: false,
      order: maxOrder + 1, createdAt: now, updatedAt: now, deleted: false, dirty: true };
    S.tasks.push(t);
  }
  await db.put('tasks', { ...t });
  scheduleSync();
  return t;
}
async function patchTask(id, patch) {
  const t = S.tasks.find((x) => x.id === id);
  if (!t) return null;
  Object.assign(t, patch, { updatedAt: Date.now(), dirty: true });
  await db.put('tasks', { ...t });
  if (t.deleted) S.tasks = S.tasks.filter((x) => x.id !== id);
  scheduleSync();
  return t;
}

function planHead(eyebrow, title, actions = '') {
  return headHTML({ eyebrow: cap(eyebrow), title, actions });
}
const settingsBtn = () => `<button class="icon-btn glass press" data-act="settings" aria-label="Налаштування">${I.gear}</button>`;

// нотатка під назвою: після виконання — «як пройшло», інакше — опис завдання
function noteLine(t, compact) {
  const txt = t.done && t.doneNote ? t.doneNote : t.note;
  if (!txt) return '';
  return `<span class="tn${t.done && t.doneNote ? ' res' : ''}${compact ? ' compact' : ''}">${INOTE}${esc(txt)}</span>`;
}
// Старі незроблені справи: один рядок із кількістю, розгортається дотиком (стан памʼятає телефон)
const lateOpen = () => { try { return localStorage.getItem('lateOpen') === '1'; } catch (e) { return false; } };
function carriedHTML(items) {
  if (!items.length) return '';
  const open = lateOpen();
  const sorted = [...items].sort((a, b) => Number(!!b.important) - Number(!!a.important));
  const title = items.every((t) => t.date === addDays(S.today, -1)) ? 'Не зроблено вчора' : 'Не зроблено раніше';
  return `<div class="late-box${open ? ' open' : ''}">
    <button class="late-h" data-act="late-toggle" aria-expanded="${open}"><span class="late-t"><b>${title}</b>${open ? '' : `<small>${esc(sorted.map((t) => t.title).join(', '))}</small>`}</span>
      <span class="late-n" aria-label="Справ: ${items.length}">${items.length}</span>${I.right}</button>
    ${open ? `<div class="late-list">${sorted.map((t, k) => taskRow(t, k, { carried: true, compact: true })).join('')}</div>` : ''}</div>`;
}
function taskRow(t, i, { carried = false, compact = false, line = false } = {}) {
  const meta = carried && t.date !== addDays(S.today, -1) ? 'з ' + fmtShortDM.format(parseKey(t.date)) : '';
  const now = isNow(t);
  const rem = remindAtOf(t);
  const dur = line && t.time && t.endTime ? fmtDur(toMin(t.endTime) - toMin(t.time)).replace(/^0 год /, '') : '';
  const sub = meta || (now ? 'Зараз · до ' + t.endTime : line ? [dur, rem && !t.done ? 'нагадаю о ' + rem : ''].filter(Boolean).join(' · ') : '');
  return `<div class="task${compact ? ' compact' : ' glass'}${t.important ? ' imp' : ''}${t.done ? ' done' : ''}${carried ? ' late' : ''}${now ? ' now' : ''}" data-task="${t.id}" style="--i:${i}">
    <button class="tcheck" data-act="task-toggle" data-id="${t.id}" aria-label="${t.done ? 'Зняти позначку' : 'Виконано'}: ${esc(t.title)}">${I.check}</button>
    <button class="tbody" data-act="task-open" data-id="${t.id}" aria-label="${esc(t.title)}. Затисни, щоб змінити">
      <span class="tt">${t.important ? '<i class="impdot" aria-label="Важливе"></i>' : ''}${esc(t.title)}${t.rule ? `<i class="trep" aria-label="Повторюється">${IREPEAT}</i>` : ''}</span>${sub ? `<span class="tm${meta ? '' : ' soft'}">${esc(sub)}</span>` : ''}
      ${noteLine(t, compact)}
    </button>
    ${t.askNote ? `<button class="tnote${t.doneNote ? ' has' : ''}" data-act="task-note" data-id="${t.id}" aria-label="Нотатка: ${esc(t.title)}">${INOTE}</button>` : ''}
    ${!line && (t.time || rem) ? `<span class="ttime${t.endTime && !now ? ' range' : ''}">${rem && !t.done ? IBELL : ''}${now ? t.time : timeRange(t) || rem}</span>` : ''}
  </div>`;
}

// Що далі сьогодні: вихід на зміну, справа з часом, відбій — найближче за часом
function nextEvent() {
  const now = toMin(nowHM());
  const ev = [];
  for (const t of S.shifts.filter((x) => x.date === S.today && !x.absence)) {
    const p = placeOf(t), lv = leaveAt(t, p);
    if (toMin(lv) > now) ev.push({ at: lv, title: 'Вихід на роботу', sub: `${lv} · ${t.title} о ${t.time}` });
    else if (toMin(t.time) > now) ev.push({ at: t.time, title: t.title, sub: `зміна ${t.time}–${t.endTime}` });
  }
  for (const t of tasksOn(S.today).filter((x) => x.time && !x.done && toMin(x.time) > now)) ev.push({ at: t.time, title: t.title, sub: timeRange(t) + (t.important ? ' · важливе' : '') });
  const p = sleepPlan();
  if (p && bedAbsM(p.bed) > now) ev.push({ at: p.bed, abs: bedAbsM(p.bed), title: 'Відбій', sub: `${p.bed} · план сну` });
  ev.forEach((e) => { e.m = e.abs || toMin(e.at); });
  ev.sort((a, b) => a.m - b.m);
  const e = ev[0];
  if (!e) return null;
  const left = e.m - now;
  e.left = left < 60 ? `через ${left} хв` : `через ${Math.floor(left / 60)} год${left % 60 ? ' ' + (left % 60) + ' хв' : ''}`;
  e.pct = Math.max(4, Math.min(100, Math.round(100 - left / Math.max(left, 180) * 100)));
  return e;
}
function nextHeroHTML() {
  const e = nextEvent();
  if (!e) return '';
  return `<div class="hero shine">
    <div class="hero-top"><span><i class="hero-dot"></i>Далі</span><em>${esc(e.left)}</em></div>
    <div class="hero-mid"><b>${esc(e.title)}</b><small>${esc(e.sub)}</small></div>
    <div class="hero-bar"><i style="width:${e.pct}%"></i></div>
  </div>`;
}
// Шкала дня: підйом, зміни, справи з часом, відбій — одна лінія
function dayTimeline(date, timed, startI) {
  let i = startI;
  const rows = [];
  const p = sleepPlan(date);
  const rec = S.sleepDays[date] || {};
  if (p) rows.push({ m: toMin(p.wake), html: `<div class="tl-plain${rec.wake ? ' done' : ''}"><b>Підйом</b><small>${rec.wake ? 'встав о ' + rec.wake : p.recover ? 'після нічної зміни — без оцінки' : p.shift ? 'раніше через зміну' : 'за планом сну'}</small></div>`, cls: 'sleep' + (rec.wake ? ' done' : ''), time: p.wake });
  for (const t of S.shifts.filter((x) => x.date === date && !x.absence)) rows.push({ m: toMin(t.time), html: shiftCard(t, { i: i }), cls: 'work', time: t.time, end: t.endTime });
  for (const t of timed) rows.push({ m: toMin(t.time), html: taskRow(t, 0, { line: true }), cls: (t.done ? ' done' : '') + (isNow(t) ? ' now' : '') + (t.important ? ' imp' : ''), time: t.time, end: t.endTime, t });
  if (p && !p.night) {
    const sl = fmtDur(sleepMinutes(p.bed, sleepPlan(addDays(date, 1))?.wake || p.wake)) + ' сну';
    rows.push({ m: bedAbsM(p.bed), html: `<div class="tl-plain"><b>Відбій</b><small>${p.early ? `завтра зміна, підйом о ${p.nextWake} · ${sl}` : sl + ' до підйому'}</small></div>`, cls: 'sleep', time: p.bed });
  }
  rows.sort((a, b) => a.m - b.m);
  if (!rows.length) return '';
  // кінець кожного пункту в хвилинах (нічна зміна — через північ)
  for (const r of rows) {
    let e = r.end ? toMin(r.end) : r.m;
    if (r.end && e <= r.m) e += 1440;
    r.e = e;
  }
  const GAP_MIN = 15; // коротша перерва — не вільний час, лінія суцільна
  let out = '';
  let prevEnd = null;
  rows.forEach((r, k) => {
    const free = prevEnd == null ? null : r.m - prevEnd;
    const joinUp = free != null && free < GAP_MIN;
    const next = rows[k + 1];
    const joinDn = next ? next.m - Math.max(prevEnd ?? r.e, r.e) < GAP_MIN : false;
    if (free != null && free >= GAP_MIN) {
      out += `<div class="tl-gap" aria-hidden="true"><span></span><span class="tl-dot"><i class="ln full"></i></span></div>`;
    }
    const span = r.end && r.e > r.m;
    const line = `${k ? `<i class="ln up${joinUp ? ' j' : ''}"></i>` : ''}${span ? '<i class="tl-seg"></i><i class="end"></i>' : ''}${next ? `<i class="ln dn${joinDn ? ' j' : ''}"></i>` : ''}`;
    out += `<div class="tl-row ${r.cls}${span ? ' span' : r.t ? ' pt' : ''}${k === rows.length - 1 ? ' last' : ''}" style="--i:${i++}">
      <span class="tl-time"><b>${r.time}</b>${span ? `<small>${r.end}</small>` : ''}</span><span class="tl-dot" aria-hidden="true">${line}</span>${r.html}</div>`;
    prevEnd = Math.max(prevEnd ?? r.e, r.e);
  });
  return `<div class="tsec tline">${out}</div>`;
}
function renderPlanDay(el) {
  const date = S.planDate;
  const start = weekStart(date); // тиждень обраного дня: пн–нд
  const strip = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(start, i);
    const st = dayState(d);
    strip.push(`<button class="pday${d === date ? ' sel' : ''}${d === S.today ? ' today' : ''}" data-act="plan-day" data-date="${d}" aria-label="${esc(fmtLong.format(parseKey(d)))}${st ? ', завдань: ' + st.total : ''}">
      <span class="wd">${WD_SHORT[parseKey(d).getDay()]}</span><span class="dn">${parseKey(d).getDate()}</span>${dayLines(d, st)}</button>`);
  }
  const list = tasksOn(date);
  const carried = date === S.today ? carriedTasks() : [];
  const timed = list.filter((t) => t.time).sort(byTime);
  const any = list.filter((t) => !t.time).sort((a, b) => a.order - b.order);
  const total = carried.length + list.length;
  const done = list.filter((t) => t.done).length;
  let i = 0;
  const section = (title, items, opts = {}) => (items.length
    ? `<div class="tsec">${title ? `<div class="tsec-h">${title}</div>` : ''}${items.map((t) => taskRow(t, i++, opts)).join('')}</div>` : '');
  const absences = S.shifts.filter((x) => x.date === date && x.absence);
  const line = dayTimeline(date, timed, 0);
  i = 20;
  const hasPlan = list.length || line || absences.length;
  const hasAny = total || hasPlan;
  el.innerHTML = `
    ${planHead(fmtLong.format(parseKey(date)), relDay(date), settingsBtn())}
    ${installBannerHTML()}
    <div class="cols">
    <div class="col">
    <div class="pstrip">${strip.join('')}</div>
    ${date === S.today ? nextHeroHTML() : ''}
    ${absences.length ? `<div class="stagger shifts">${absences.map((t, k) => shiftCard(t, { i: k })).join('')}</div>` : ''}
    ${carriedHTML(carried)}
    ${hasPlan ? `<div class="sched-h"><h2>Розклад</h2>${list.length ? `<span>${done} з ${list.length} ${plural(list.length, 'справи', 'справ', 'справ')}</span>` : ''}</div>` : ''}
    <div class="stagger tlist">
      ${line}
      ${section(line ? (date === S.today ? 'Будь-коли сьогодні' : 'Будь-коли') : '', any)}
    </div>
    ${hasAny ? '' : `<div class="empty glass">${ISUN}<h2>${date < S.today ? 'Нічого не було' : 'Вільний день'}</h2><p>${date < S.today ? 'На цей день справ не планувалось.' : 'На цей день ще нічого не заплановано. Натисни «+» унизу.'}</p></div>`}
    </div>
    <div class="col side-only sticky">${calCardHTML(date)}</div>
    </div>`;
}

// «Наперед»: найближчі справи списком по днях (під календарем)
function aheadHTML() {
  const carried = carriedTasks();
  // повторювані показуємо лише на тиждень уперед, щоб щоденні не заполонили список
  const weekEnd = addDays(S.today, 6);
  const shiftEnd = addDays(S.today, 13);
  const dates = [...new Set(S.tasks.filter((t) => t.date >= S.today && (!t.rule || t.date <= weekEnd)).map((t) => t.date)
    .concat(S.shifts.filter((t) => t.date >= S.today && t.date <= shiftEnd).map((t) => t.date)))].sort();
  if (carried.length && !dates.includes(S.today)) dates.unshift(S.today);
  let i = 0;
  const groups = dates.slice(0, 40).map((d, gi) => {
    const items = (d === S.today ? carried : []).concat(tasksOn(d).filter((t) => !t.rule || d <= weekEnd).sort(byTime));
    const open = items.filter((t) => !t.done).length;
    const sub = d === S.today || d === addDays(S.today, 1) ? fmtWdShortDate.format(parseKey(d)) : fmtDayMonth.format(parseKey(d));
    return `<div class="tgroup glass" style="--i:${gi}">
      <div class="tgroup-h">${items.some((t) => t.important && !t.done) ? '<i class="impdot" aria-label="Є важливе"></i>' : ''}<b class="${d === S.today ? 'lime' : ''}">${relDay(d)}</b><span>${esc(sub)}</span><em>${open ? open + ' ' + plural(open, 'справа', 'справи', 'справ') : items.length ? 'усе ✓' : ''}</em></div>
      ${shiftsHTML(d, { compact: true })}
      ${items.map((t) => taskRow(t, i++, { carried: t.date < S.today, compact: true })).join('')}
    </div>`;
  }).join('');
  return groups ? `<div class="stagger tgroups">${groups}</div>`
    : '<div class="calfree">Наперед поки нічого не заплановано</div>';
}

function calCardHTML(sel = null, { nav = true } = {}) {
  const t0 = parseKey(S.today);
  const first = new Date(t0.getFullYear(), t0.getMonth() + S.calOffset, 1);
  ensureRulesFor(first);
  const days = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const offset = (first.getDay() + 6) % 7;
  const cells = [];
  for (let k = 0; k < offset; k++) cells.push('<div></div>');
  for (let n = 1; n <= days; n++) {
    const d = keyOf(new Date(first.getFullYear(), first.getMonth(), n));
    const st = dayState(d);
    cells.push(`<button class="ccell${st ? ' has' : ''}${st && st.imp ? ' imp' : ''}${d === S.today ? ' today' : ''}${d < S.today ? ' past' : ''}${d === sel ? ' sel' : ''}" data-act="plan-open" data-date="${d}" aria-label="${esc(fmtLong.format(parseKey(d)))}${st ? ', завдань: ' + st.total : ', вільно'}">
      <span>${n}</span>${dayLines(d, st)}</button>`);
  }
  const monthName = cap(new Intl.DateTimeFormat('uk', { month: 'long' }).format(first));
  return `<div class="calcard glass">
      ${nav ? '' : '<!--'}<div class="cal-nav">
        <button class="icon-btn small press" data-act="cal-nav" data-d="-1" aria-label="Попередній місяць">${I.left}</button>
        <span><b>${monthName} ${first.getFullYear()}</b></span>
        <button class="icon-btn small press" data-act="cal-nav" data-d="1" aria-label="Наступний місяць">${I.right}</button>
      </div>${nav ? '' : '-->'}
      <div class="cgrid wds"><span>Пн</span><span>Вт</span><span>Ср</span><span>Чт</span><span>Пт</span><span class="we">Сб</span><span class="we">Нд</span></div>
      <div class="cgrid">${cells.join('')}</div>
    </div>`;
}
const monthsFromToday = (d) => { const p = parseKey(d), n = parseKey(S.today); return (p.getFullYear() - n.getFullYear()) * 12 + p.getMonth() - n.getMonth(); };
function nextCardHTML() {
  const upcoming = S.tasks.filter((t) => !t.done && t.date >= S.today).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : byTime(a, b)))[0];
  return upcoming ? `<button class="nextcard glass press" data-act="plan-open" data-date="${upcoming.date}">
      <span class="nc-date"><small>${WD_SHORT[parseKey(upcoming.date).getDay()]}</small><b>${parseKey(upcoming.date).getDate()}</b></span>
      <span class="nc-txt"><small>Найближче · ${esc(relDay(upcoming.date).toLowerCase())}</small><b>${upcoming.time ? timeRange(upcoming) + ' · ' : ''}${esc(upcoming.title)}</b></span>
      ${I.right}</button>` : '';
}

function renderPlanCal(el) {
  const t0 = parseKey(S.today);
  const first = new Date(t0.getFullYear(), t0.getMonth() + S.calOffset, 1);
  ensureRulesFor(first);
  const sel = S.planDate;
  const list = tasksOn(sel).sort(byTime);
  const busy = new Set(S.tasks.filter((t) => t.date.startsWith(keyOf(first).slice(0, 7))).map((t) => t.date)).size;
  const ym = keyOf(first).slice(0, 7);
  const nShifts = S.shifts.filter((t) => !t.absence && t.date.startsWith(ym)).length;
  const nTasks = S.tasks.filter((t) => t.date.startsWith(ym)).length;
  const eyebrow = [String(first.getFullYear()), nShifts ? `${nShifts} ${plural(nShifts, 'зміна', 'зміни', 'змін')}` : '', nTasks ? `${nTasks} ${plural(nTasks, 'справа', 'справи', 'справ')}` : (busy ? '' : 'справ поки немає')].filter(Boolean).join(' · ');
  const monthName = cap(new Intl.DateTimeFormat('uk', { month: 'long' }).format(first));
  el.innerHTML = `
    ${planHead(eyebrow, monthName, `<button class="icon-btn glass press" data-act="cal-nav" data-d="-1" aria-label="Попередній місяць">${I.left}</button><button class="icon-btn glass press" data-act="cal-nav" data-d="1" aria-label="Наступний місяць">${I.right}</button>`)}
    <div class="cols">
      <div class="col">${calCardHTML(sel, { nav: false })}${hoursCardHTML(sel, first)}</div>
      <div class="col sticky">
        <div class="tsec-h">${esc(cap(fmtLong.format(parseKey(sel))))}</div>
        ${shiftsOn(sel).length ? `<div class="stagger shifts">${shiftsHTML(sel)}</div>` : ''}
        <div class="stagger tlist">${list.length ? list.map((t, i) => taskRow(t, i)).join('') : shiftsOn(sel).length ? '' : `<div class="calfree">${sel < S.today ? 'Справ не було' : 'Вільний день'}</div>`}</div>
        <div class="tsec-h">Наперед</div>
        ${aheadHTML()}
      </div>
    </div>`;
}

// Поле «Додати…» над меню
const planBar = document.createElement('button');
planBar.className = 'planbar fab';
planBar.innerHTML = '<i>' + I.plus + '</i>';
document.getElementById('app').appendChild(planBar);
// День — справа на обраний день; Календар — на обраний майбутній день або одразу з вибором дати наперед
planBar.addEventListener('click', () => {
  const d = S.planDate >= S.today ? S.planDate : S.today;
  if (S.tab === 'cal') openTaskSheet(null, d, { pickDate: d === S.today });
  else openTaskSheet(null, d);
});
function updatePlanBar() {
  const d = S.tab !== 'sleep' ? S.planDate : null;
  planBar.setAttribute('aria-label', d && d >= S.today ? `Додати ${onDay(d)}` : 'Додати завдання');
}

function openTaskSheet(task = null, date = S.today, opts = {}) {
  let sel = task ? task.date : (date < S.today ? S.today : date);
  let time = task ? task.time || '' : '';
  let endTime = task ? task.endTime || '' : '';
  // нагадування: 'off' | хвилин до початку (0, 5, 15…) | 'custom' (свій точний час)
  const OFFSETS = [[0, 'На початку'], [5, 'за 5 хв'], [15, 'за 15 хв'], [30, 'за 30 хв'], [60, 'за 1 год'], [120, 'за 2 год']];
  const toMin = (hm) => { const [h, m] = hm.split(':').map(Number); return h * 60 + m; };
  let remMode = 'off';
  let remAt = '';
  if (task && task.remind) {
    remAt = remindAtOf(task);
    const off = time && remAt ? toMin(time) - toMin(remAt) : null;
    remMode = OFFSETS.some(([m]) => m === off) ? off : 'custom';
  }
  const remindTime = () => (remMode === 'off' ? '' : remMode === 'custom' ? remAt : time ? minusMin(time, remMode) : '');
  const t0 = parseKey(S.today);
  const monthOff = (d) => { const p = parseKey(d); return (p.getFullYear() - t0.getFullYear()) * 12 + p.getMonth() - t0.getMonth(); };
  let calOff = Math.max(0, monthOff(sel));
  const nextMon = addDays(S.today, 7 - ((t0.getDay() + 6) % 7));
  const chipDates = [S.today, addDays(S.today, 1), addDays(S.today, 2)];
  const rule = task && task.rule ? S.rules.find((r) => r.id === task.rule) : null;
  let rep = rule ? [...rule.repeat] : [];
  const repMode = () => {
    const d = [...rep].sort().join();
    if (!rep.length) return 'none';
    if (rep.length === 7) return 'daily';
    if (d === '1,2,3,4,5') return 'weekdays';
    if (rep.length === 1 && rep[0] === parseKey(sel).getDay()) return 'weekly';
    return 'custom';
  };
  let repCustom = repMode() === 'custom';

  openSheet(`
    <h2>${task ? 'Змінити справу' : 'Нова справа'}</h2>
    ${task ? '' : segHTML([['task', 'Справа'], ['shift', 'Робоча зміна']], 'task', 'add-kind', 'Що додати')}
    <label for="t-title" class="sr-only">Що треба зробити</label>
    <input id="t-title" class="big-input" maxlength="120" placeholder="Що треба зробити?" value="${esc(task ? task.title : '')}" autocomplete="off">
    <div class="dchips" data-chips></div>
    <div class="mcal" data-cal hidden></div>
    <div class="set-group opts">
      <div class="set-row trow"><div class="l"><b>${ICLOCK}Час</b></div><div class="timerow" data-timerow></div></div>
      <small class="warn" data-timehint></small>
      <button type="button" class="set-row link" data-open="rem"><div class="l"><b>${IBELL}Нагадування</b></div><span class="v" data-rem-v></span>${I.right}</button>
      <div class="sbody" data-body="rem" hidden><div class="dchips rem" data-remchips></div><div class="remcustom" data-remcustom></div><small data-remhint></small></div>
      <button type="button" class="set-row link" data-open="rep"><div class="l"><b>${IREPEAT}Повторювати</b></div><span class="v" data-rep-v></span>${I.right}</button>
      <div class="sbody" data-body="rep" hidden><div class="dchips" data-repchips></div><div class="wdpick" data-wdpick></div><small data-rephint></small></div>
      <button type="button" class="set-row link" data-open="note"><div class="l"><b>${INOTE}Нотатка</b></div><span class="v" data-note-v>${task?.note ? '' : 'Додати'}</span>${I.right}</button>
      <div class="sbody" data-body="note" ${task?.note ? '' : 'hidden'}><textarea id="t-note" class="note-input" rows="2" maxlength="500" placeholder="Деталі, адреса, що взяти з собою…">${esc(task?.note || '')}</textarea></div>
    </div>
    <div class="set-group">
      <div class="set-row"><div class="l"><b><i class="impdot"></i>Важливе</b></div>
        <button type="button" class="switch red" role="switch" aria-checked="${!!task?.important}" aria-label="Важливе" data-important></button></div>
      <div class="set-row"><div class="l"><b>Спитати «Як пройшло?»</b></div>
        <button type="button" class="switch" role="switch" aria-checked="${!!task?.askNote}" aria-label="Питати нотатку при виконанні" data-asknote></button></div>
    </div>
    ${task?.doneNote ? `<div class="field"><label>Як пройшло</label><button type="button" class="note-item glass" data-open-result><span>${esc(task.doneNote)}</span></button></div>` : ''}
    <button class="btn primary block press" data-save></button>
    ${task ? `<div class="row-actions">${task.done ? '' : `<button class="btn block glass press" data-tomorrow>На завтра</button>`}<button class="btn danger block press" data-del>Видалити</button></div>` : ''}
  `, (sheet) => {
    sheet.querySelector('[data-act="add-kind"][data-v="shift"]')?.addEventListener('click', async () => {
      closeSheet(true);
      await ensurePlaces();
      openWorkShiftSheet(null, sel);
    });
    const title = sheet.querySelector('#t-title');
    const ask = sheet.querySelector('[data-asknote]');
    ask.addEventListener('click', () => ask.setAttribute('aria-checked', ask.getAttribute('aria-checked') !== 'true'));
    const imp = sheet.querySelector('[data-important]');
    imp.addEventListener('click', () => imp.setAttribute('aria-checked', imp.getAttribute('aria-checked') !== 'true'));
    sheet.querySelector('[data-open-result]')?.addEventListener('click', () => openTaskNoteSheet(task));
    // Перемальовуємо частинами: поля часу НЕ чіпаємо, поки людина в них друкує,
    // інакше на компʼютері курсор вилітає з поля після першої цифри.
    const paint = () => { paintDates(); paintTime(); paintRem(true); paintRep(); };
    const paintRep = () => {
      const m = repCustom ? 'custom' : repMode();
      const wd = WD_SHORT[parseKey(sel).getDay()].toLowerCase();
      sheet.querySelector('[data-repchips]').innerHTML = [['none', 'Ні'], ['daily', 'Щодня'], ['weekdays', 'Будні'], ['weekly', 'Щотижня (' + wd + ')'], ['custom', 'Свої дні']]
        .map(([k, l]) => `<button type="button" class="chip glass${m === k ? ' on' : ''}" data-rep="${k}" aria-pressed="${m === k}">${l}</button>`).join('');
      sheet.querySelector('[data-wdpick]').innerHTML = m === 'custom' ? WD_ORDER.map((d) =>
        `<button type="button" class="wd${rep.includes(d) ? ' on' : ''}" data-wd="${d}" aria-pressed="${rep.includes(d)}">${WD_SHORT[d]}</button>`).join('') : '';
      sheet.querySelector('[data-rep-v]').textContent = rep.length ? cap(repeatLabel(rep)) : 'Ні';
      sheet.querySelector('[data-rephint]').textContent = !rep.length ? '' : task && task.rule
        ? `Повторюється ${repeatLabel(rep)}. Зміни застосуються до цього й наступних разів.`
        : `Повторюватиметься ${repeatLabel(rep)}, починаючи з ${sel === S.today ? 'сьогодні' : fmtDayMonth.format(parseKey(sel))}.`;
    };
    const paintDates = () => {
      const other = !chipDates.includes(sel);
      sheet.querySelector('[data-chips]').innerHTML = chipDates.map((d) =>
        `<button type="button" class="chip glass${d === sel ? ' on' : ''}" data-pick="${d}" aria-pressed="${d === sel}">${chipDay(d)}</button>`).join('')
        + `<button type="button" class="chip glass${other ? ' on' : ''}" data-cal-toggle>${ICAL}${other ? esc(fmtShortDM.format(parseKey(sel))) : 'Дата'}</button>`;
      // календар
      const first = new Date(t0.getFullYear(), t0.getMonth() + calOff, 1);
      ensureRulesFor(first);
      const days = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
      const off = (first.getDay() + 6) % 7;
      let cells = '';
      for (let k = 0; k < off; k++) cells += '<span></span>';
      for (let n = 1; n <= days; n++) {
        const d = keyOf(new Date(first.getFullYear(), first.getMonth(), n));
        const st = dayState(d);
        cells += `<button type="button" class="mc${d === sel ? ' on' : ''}${d === S.today ? ' today' : ''}${st && d >= S.today ? ' has' : ''}${st && st.imp && d >= S.today ? ' imp' : ''}" data-pick="${d}" ${d < S.today ? 'disabled' : ''} aria-label="${esc(fmtLong.format(parseKey(d)))}">${n}</button>`;
      }
      sheet.querySelector('[data-cal]').innerHTML = `
        <div class="mc-head"><button type="button" class="icon-btn small" data-cal-d="-1" ${calOff <= 0 ? 'disabled' : ''} aria-label="Попередній місяць">${I.left}</button>
          <b>${esc(cap(fmtMonth.format(first).replace(' р.', '')))}</b>
          <button type="button" class="icon-btn small" data-cal-d="1" aria-label="Наступний місяць">${I.right}</button></div>
        <div class="mc-grid wds"><span>Пн</span><span>Вт</span><span>Ср</span><span>Чт</span><span>Пт</span><span>Сб</span><span>Нд</span></div>
        <div class="mc-grid">${cells}</div>`;
      sheet.querySelector('[data-save]').textContent = (task ? 'Зберегти ' : 'Додати ') + onDay(sel);
      paintRem(false);
    };
    const paintTime = () => {
      // час: початок і (необовʼязково) кінець
      sheet.querySelector('[data-timerow]').innerHTML = !time
        ? `<button type="button" class="tpill" data-add-time>${ICLOCK}<span>Додати час</span></button>`
        : `<div class="tpill on">${ICLOCK}<input type="time" value="${time}" data-time="start" aria-label="Початок"></div>
           <span class="tdash">–</span>
           ${endTime
            ? `<div class="tpill on"><input type="time" value="${endTime}" data-time="end" aria-label="Кінець"><button type="button" class="tclear" data-clear-end aria-label="Без кінця">${I.x}</button></div>`
            : `<button type="button" class="tpill" data-add-end><span>до…</span></button>`}
           <button type="button" class="tclear big" data-clear-time aria-label="Без часу">${I.x}</button>`;
    };
    const paintRem = (rebuildCustom) => {
      // нагадування
      const chips = [['off', 'Ні'], ...(time ? OFFSETS : []), ['custom', 'Свій час']];
      sheet.querySelector('[data-remchips]').innerHTML = chips.map(([v, l]) =>
        `<button type="button" class="chip glass${remMode === v ? ' on' : ''}" data-rem="${v}" aria-pressed="${remMode === v}">${l}</button>`).join('');
      if (rebuildCustom) {
        sheet.querySelector('[data-remcustom]').innerHTML = remMode === 'custom'
          ? `<div class="tpill on">${IBELL}<input type="time" value="${remAt}" data-time="rem" aria-label="Час нагадування"></div>` : '';
      }
      sheet.querySelector('[data-timehint]').textContent = time && endTime && endTime <= time ? 'Кінець має бути пізніше за початок' : '';
      const rt = remindTime();
      sheet.querySelector('[data-rem-v]').textContent = rt ? (remMode === 'custom' ? 'о ' + rt : (OFFSETS.find(([m]) => m === remMode) || [0, 'о ' + rt])[1]) : 'Ні';
      sheet.querySelector('[data-remhint]').textContent = rt
        ? `Нагадаю ${sel === S.today ? 'сьогодні' : sel === addDays(S.today, 1) ? 'завтра' : fmtDayMonth.format(parseKey(sel))} о ${rt}`
        : time ? 'Без нагадування' : 'Додай час, щоб нагадати «за N хвилин», або вибери свій час';
    };
    sheet.addEventListener('click', (e) => {
      const p = e.target.closest('[data-pick]');
      if (p && !p.disabled) {
        if (p.classList.contains('mc')) sheet.querySelector('[data-cal]').hidden = true;
        const was = repMode();
        sel = p.dataset.pick; calOff = Math.max(0, monthOff(sel));
        if (was === 'weekly' && !repCustom) rep = [parseKey(sel).getDay()];
        paint(); return;
      }
      const rp = e.target.closest('[data-rep]');
      if (rp) {
        const k = rp.dataset.rep;
        repCustom = k === 'custom';
        rep = k === 'none' ? [] : k === 'daily' ? [0, 1, 2, 3, 4, 5, 6] : k === 'weekdays' ? [1, 2, 3, 4, 5] : k === 'weekly' ? [parseKey(sel).getDay()] : rep.length ? rep : [parseKey(sel).getDay()];
        paintRep(); return;
      }
      const wdb = e.target.closest('[data-wd]');
      if (wdb) {
        const d = Number(wdb.dataset.wd);
        rep = rep.includes(d) ? rep.filter((x) => x !== d) : rep.concat(d);
        if (!rep.length) repCustom = false;
        paintRep(); return;
      }
      if (e.target.closest('[data-cal-toggle]')) { const c = sheet.querySelector('[data-cal]'); c.hidden = !c.hidden; return; }
      const op = e.target.closest('[data-open]');
      if (op) {
        const b = sheet.querySelector(`[data-body="${op.dataset.open}"]`);
        b.hidden = !b.hidden; op.classList.toggle('open', !b.hidden);
        if (!b.hidden && op.dataset.open === 'note') { sheet.querySelector('[data-note-v]').textContent = ''; sheet.querySelector('#t-note').focus(); }
        return;
      }
      const cd = e.target.closest('[data-cal-d]');
      if (cd && !cd.disabled) { calOff = Math.max(0, calOff + Number(cd.dataset.calD)); paint(); return; }
      if (e.target.closest('[data-add-time]')) { time = '09:00'; paint(); return; }
      if (e.target.closest('[data-add-end]')) { endTime = minusMin(time, -60); if (endTime <= time) endTime = '23:59'; paint(); return; }
      if (e.target.closest('[data-clear-end]')) { endTime = ''; paint(); return; }
      if (e.target.closest('[data-clear-time]')) {
        if (remMode !== 'off' && remMode !== 'custom') { remAt = remindTime(); remMode = remAt ? 'custom' : 'off'; }
        time = ''; endTime = ''; paint(); return;
      }
      const r = e.target.closest('[data-rem]');
      if (r) {
        const v = r.dataset.rem;
        remMode = v === 'off' || v === 'custom' ? v : Number(v);
        if (remMode === 'custom' && !remAt) remAt = time ? minusMin(time, 15) : '09:00';
        paint();
      }
    });
    const onTime = (e) => {
      const k = e.target.dataset.time;
      if (!k || !e.target.value) return; // поле ще не дописане — чекаємо
      if (k === 'start') time = e.target.value;
      if (k === 'end') endTime = e.target.value;
      if (k === 'rem') remAt = e.target.value;
      paintRem(false); // оновлюємо лише підказки, саме поле лишається з курсором
    };
    sheet.addEventListener('input', onTime);
    sheet.addEventListener('change', onTime);
    paint();
    if (opts.pickDate) sheet.querySelector('[data-cal]').hidden = false;
    if (!task && !opts.pickDate) setTimeout(() => title.focus(), 350);
    title.addEventListener('keydown', (e) => { if (e.key === 'Enter') sheet.querySelector('[data-save]').click(); });

    sheet.querySelector('[data-save]').addEventListener('click', async () => {
      const txt = title.value.trim();
      if (!txt) { title.focus(); title.style.borderColor = '#FF8A80'; return; }
      if (time && endTime && endTime <= time) { toast('Кінець має бути пізніше за початок'); return; }
      const rt = remindTime();
      const fields = { title: txt, time, endTime: time && endTime > time ? endTime : '', remind: !!rt, remindAt: rt,
        note: sheet.querySelector('#t-note').value.trim().slice(0, 500), askNote: ask.getAttribute('aria-checked') === 'true',
        important: imp.getAttribute('aria-checked') === 'true' };
      const days = [...new Set(rep)].sort();
      let saved, msg;
      if (days.length && !task) {
        // нова серія
        await createRule({ ...fields, date: sel, repeat: days });
        saved = { ...fields, date: sel }; msg = 'Повторюватиметься ' + repeatLabel(days);
      } else if (task && task.rule && rule) {
        saved = await saveTask({ id: task.id, ...fields, date: sel });
        if (days.length) { await updateRule(rule, { ...fields, repeat: days }, task.date, task.id); msg = 'Збережено для цього й наступних'; }
        else { await patchTask(task.id, { rule: '' }); await endRule(rule, task.date, task.id); msg = 'Більше не повторюється'; }
      } else if (days.length && task) {
        // звичайне завдання стає серією: сама серія замінює його
        await patchTask(task.id, { deleted: true });
        await createRule({ ...fields, date: sel, repeat: days });
        saved = { ...fields, date: sel }; msg = 'Повторюватиметься ' + repeatLabel(days);
      } else {
        saved = await saveTask({ id: task?.id, ...fields, date: sel });
        msg = task ? 'Збережено' : `Додано ${onDay(saved.date)}`;
      }
      closeSheet();
      toast(msg);
      if (saved.remind) ensureTaskPush().catch((e) => toast(e.message || 'Сповіщення не ввімкнено'));
      rerenderAnimated();
    });
    const tm = sheet.querySelector('[data-tomorrow]');
    if (tm) tm.addEventListener('click', async () => {
      const d = addDays(S.today, 1);
      await patchTask(task.id, { date: d });
      closeSheet();
      toast('Перенесено на завтра');
      rerenderAnimated();
    });
    const del = sheet.querySelector('[data-del]');
    if (del) {
      let armed = false;
      del.addEventListener('click', async () => {
        if (task.rule && rule) {
          // серія: тільки цей раз або цей і всі наступні
          del.closest('.row-actions').outerHTML = `<div class="row-actions"><button class="btn block glass press" data-del-one>Тільки цей раз</button><button class="btn danger block press" data-del-all>Цей і наступні</button></div>`;
          sheet.querySelector('[data-del-one]').addEventListener('click', async () => {
            await patchTask(task.id, { deleted: true }); closeSheet(); toast('Видалено цей раз'); rerenderAnimated();
          });
          sheet.querySelector('[data-del-all]').addEventListener('click', async () => {
            await patchTask(task.id, { deleted: true }); await endRule(rule, task.date); closeSheet(); toast('Серію зупинено'); rerenderAnimated();
          });
          return;
        }
        if (!armed) { armed = true; del.textContent = 'Точно видалити?'; return; }
        await patchTask(task.id, { deleted: true });
        closeSheet();
        toast('Завдання видалено');
        rerenderAnimated();
      });
    }
  });
}
function minusMin(hhmm, m) {
  const [h, mi] = hhmm.split(':').map(Number);
  const t = (h * 60 + mi - m + 1440) % 1440;
  return pad(Math.floor(t / 60)) + ':' + pad(t % 60);
}

async function toggleTask(id, btn) {
  const t = S.tasks.find((x) => x.id === id);
  if (!t) return;
  const wasAllDone = todayAllDone();
  // виконане перенесене завдання переїжджає в сьогодні — там його й видно як зроблене
  const patch = t.done ? { done: false } : { done: true, ...(t.date < S.today ? { date: S.today } : {}) };
  const row = btn.closest('.task');
  row?.classList.toggle('done', !t.done);
  popEl(btn);
  if (!t.done) { M.burst(btn, { count: 8, radius: 26 }); M.nudge(row); }
  await patchTask(id, patch);
  const askNow = t.askNote && t.done;
  setTimeout(() => {
    rerender();
    if (askNow) setTimeout(() => openTaskNoteSheet(t, { afterMark: true }), 150);
    if (!wasAllDone && todayAllDone() && S.tab === 'day') {
      confetti(currentView()?.querySelector('.pprog') || null);
      toast('Усі справи на сьогодні зроблено');
    }
  }, 280);
}
function openTaskNoteSheet(t, { afterMark = false } = {}) {
  const when = t.time ? ' · ' + timeRange(t) : '';
  openSheet(`
    ${afterMark ? `<div class="done-head"><span class="done-ic" aria-hidden="true"><u></u><i>${I.check}</i></span><div><h2>Як пройшло?</h2><div class="amount-sub">${esc(t.title)}${esc(when)}</div></div></div>`
      : `<h2>${esc(t.title)}</h2>
    <div class="amount-sub">${esc(relDay(t.date))}${esc(when)} · <b class="${t.done ? 'ok' : ''}">${t.done ? 'Виконано' : 'Ще не виконано'}</b></div>`}
    ${t.note ? `<div class="habit-note-box">${INOTE}<span>${esc(t.note)}</span></div>` : ''}
    <label for="n-text" class="sr-only">Як пройшло</label>
    <textarea id="n-text" class="note-input big" rows="5" maxlength="500" placeholder="${afterMark ? 'Як пройшло? ' : ''}Результат, домовленості, що далі…">${esc(t.doneNote || '')}</textarea>
    <div class="stack-actions">
      <button class="btn primary block press" data-ok>Зберегти</button>
      <button class="btn block ghost press" data-skip>${afterMark ? 'Пропустити' : 'Скасувати'}</button>
    </div>
  `, (sheet) => {
    const ta = sheet.querySelector('#n-text');
    setTimeout(() => ta.focus(), 350);
    sheet.querySelector('[data-skip]').addEventListener('click', () => closeSheet());
    sheet.querySelector('[data-ok]').addEventListener('click', async () => {
      const txt = ta.value.trim();
      await patchTask(t.id, { doneNote: txt });
      closeSheet();
      toast(txt ? 'Нотатку збережено' : 'Нотатку прибрано');
      rerender();
    });
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) sheet.querySelector('[data-ok]').click(); });
  });
}
/* ================= Робочі зміни ================= */
const IBRIEF = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="7" width="18" height="13" rx="3"/><path d="M8.5 7V5.5A2 2 0 0 1 10.5 3.5h3a2 2 0 0 1 2 2V7M3 12.5h18"/></svg>';
const ICROSS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/><rect x="3" y="3" width="18" height="18" rx="5"/></svg>';
const IPALM = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21V9M12 9c-2-3-6-3-8-1 3 0 5 1 8 1zm0 0c2-3 6-3 8-1-3 0-5 1-8 1zm0 0c-1-3-4-5-7-5 2 1 5 3 7 5zm0 0c1-3 4-5 7-5-2 1-5 3-7 5z"/></svg>';
const ISTAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>';
const ABS_ICON = { sick: ICROSS, vacation: IPALM, holiday: ISTAR };
const ABS_COLOR = { sick: '#8A93A6', vacation: '#6FE3D3', holiday: '#B8B4FF' };
const placeList = () => Object.values(S.places).sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
const placeOf = (t) => S.places[t.place] || null;
const shiftColor = (t) => (t.absence ? ABS_COLOR[t.absence] || '#B8B4FF' : (placeOf(t) || {}).color || '#E8C77A');
const shiftsOn = (d) => S.shifts.filter((t) => t.date === d).sort((a, b) => (a.time || '') < (b.time || '') ? -1 : 1);

async function savePlace(data) {
  const now = Date.now();
  let p = data.id ? S.places[data.id] : null;
  if (p) Object.assign(p, data, { updatedAt: now, dirty: true });
  else {
    const list = placeList();
    p = { id: 'p-' + now.toString(36) + Math.random().toString(36).slice(2, 5), name: 'Робота', color: PLACE_COLORS[list.length % PLACE_COLORS.length],
      ...PLACE_DEFAULTS, order: list.reduce((m, x) => Math.max(m, x.order || 0), 0) + 1, createdAt: now, updatedAt: now, deleted: false, dirty: true, ...data };
    p.id = p.id || 'p-' + now.toString(36);
  }
  await db.put('places', { ...p });
  if (p.deleted) delete S.places[p.id]; else S.places[p.id] = p;
  scheduleSync();
  return p;
}
// перші місця — щоб не починати з порожнього
async function ensurePlaces() {
  if (placeList().length) return;
  await savePlace({ id: 'p-kaffeesack', name: 'Kaffeesack', color: '#E8C77A', commute: 20, breakMin: 30, weekly: 25, order: 1 });
  await savePlace({ id: 'p-trinkhalle', name: 'Trinkhalle', color: '#6FE3D3', commute: 20, breakMin: 30, weekly: 0, order: 2 });
}
const findPlaceByName = (name) => placeList().find((p) => p.name.trim().toLowerCase() === String(name || '').trim().toLowerCase());

// одна зміна на місце в день: id з дати й місця — повторне додавання/імпорт оновлює, а не дублює
const shiftId = (date, key) => importId(date, 'shift|' + key);
async function saveShift({ id, date, place, absence = '', time = '', endTime = '', remind = true, note = '' }) {
  const now = Date.now();
  const p = S.places[place] || null;
  const key = absence || place;
  const newId = id || shiftId(date, key);
  let t = S.shifts.find((x) => x.id === newId);
  const fields = { kind: 'shift', date, place: absence ? '' : place, absence, title: absence ? ABSENCES[absence] : (p ? p.name : 'Робота'),
    time: absence ? '' : time, endTime: absence ? '' : endTime, note: note.slice(0, 500), important: false, askNote: false };
  const draft = { ...fields };
  const rem = !absence && remind ? remindForShift(draft, p) : '';
  Object.assign(fields, { remind: !!rem, remindAt: rem });
  if (t) Object.assign(t, fields, { updatedAt: now, dirty: true, deleted: false });
  else {
    t = { id: newId, ...fields, done: false, doneNote: '', jAt: 0, rule: '', repeat: [], until: '', order: 0, createdAt: now, updatedAt: now, deleted: false, dirty: true };
    S.shifts.push(t);
  }
  S.taskIds.add(t.id);
  await db.put('tasks', { ...t });
  scheduleSync();
  return t;
}
async function deleteShift(id) {
  const t = S.shifts.find((x) => x.id === id);
  if (!t) return;
  S.shifts = S.shifts.filter((x) => x.id !== id);
  await db.put('tasks', { ...t, deleted: true, updatedAt: Date.now(), dirty: true });
  scheduleSync();
}
// якщо змінилась дорога — переписати час нагадування в майбутніх змінах цього місця
async function refreshShiftReminders(placeId) {
  for (const t of S.shifts.filter((x) => x.place === placeId && x.date >= S.today && x.remind)) {
    const rem = remindForShift(t, S.places[placeId]);
    if (rem !== t.remindAt) { Object.assign(t, { remindAt: rem, updatedAt: Date.now(), dirty: true }); await db.put('tasks', { ...t }); }
  }
  scheduleSync();
}

// Режим сну: ранній підйом з робочих змін
function shiftWakes() {
  const out = {}, nights = [];
  for (const t of S.shifts) {
    if (!isWork(t)) continue;
    if (isNightShift(t)) { nights.push(t.date); continue; }
    const w = wakeForShift(t, placeOf(t));
    if (!out[t.date] || w < out[t.date]) out[t.date] = w;
  }
  return { wakes: out, nights };
}
// План кожного дня залежить від попередніх ночей, тому в межах одного рендеру рахуємо його раз
let sleepMemo = null;
function sleepCache() {
  if (!sleepMemo) {
    const { wakes, nights } = shiftWakes();
    sleepMemo = { days: withShiftWakes(S.sleepCfg, S.sleepDays, wakes, nights), plans: new Map() };
    queueMicrotask(() => { sleepMemo = null; });
  }
  return sleepMemo;
}
const sleepDaysAll = () => (sleepActive() ? sleepCache().days : S.sleepDays);
// день, коли підйом/відбій не оцінюємо: нічна зміна або ранок після неї
const excusedWake = (p) => !!(p && p.recover);
const excusedBed = (p) => !!(p && p.night);

// Картка зміни: кольорова смужка місця, години, коли виходити
function shiftCard(t, { compact = false, i = 0 } = {}) {
  const c = shiftColor(t);
  if (t.absence) {
    return `<button class="shift abs${compact ? ' compact' : ' glass'}" data-act="shift-edit" data-id="${t.id}" style="--pc:${c};--i:${i}">
      <span class="sh-ic">${ABS_ICON[t.absence] || ISTAR}</span><span class="sh-body"><b>${esc(t.title)}</b>${t.note ? `<small>${esc(t.note)}</small>` : ''}</span></button>`;
  }
  const p = placeOf(t);
  const paid = paidMinutes(t, p);
  const br = breakFor(t, p);
  const past = t.date < S.today || (t.date === S.today && nowHM() >= t.endTime && t.endTime > t.time);
  const now = t.date === S.today && nowHM() >= t.time && (t.endTime > t.time ? nowHM() < t.endTime : true) && !past;
  const leave = leaveAt(t, p);
  const sub = now ? `Зараз · до ${t.endTime}` : past ? `${fmtHours(paid)}${br ? ' · без перерви' : ''}` : `Вихід о ${leave} · ${fmtHours(paid)}`;
  return `<button class="shift${compact ? ' compact' : ' glass'}${now ? ' now' : ''}${past ? ' past' : ''}" data-act="shift-edit" data-id="${t.id}" style="--pc:${c};--i:${i}" aria-label="Зміна ${esc(t.title)} ${t.time}–${t.endTime}">
    <span class="sh-ic">${IBRIEF}</span>
    <span class="sh-body"><b>${esc(t.title)}</b><small>${esc(sub)}</small></span>
    <span class="sh-time">${t.time}<small>${t.endTime}</small></span></button>`;
}
const shiftsHTML = (d, opts = {}) => shiftsOn(d).map((t, k) => shiftCard(t, { ...opts, i: k })).join('');

// Підсумок годин: тиждень обраного дня і місяць календаря
function hoursCardHTML(weekOf, monthFirst) {
  if (!S.shifts.length) {
    return `<button class="hours glass press empty-h" data-act="shift-add"><span class="sh-ic" style="--pc:#E8C77A">${IBRIEF}</span>
      <span class="sh-body"><b>Робочі зміни</b><small>Додай свій графік — побачиш години за тиждень і місяць</small></span>${I.plus}</button>`;
  }
  const ws = weekStart(weekOf), we = addDays(ws, 6);
  const mFrom = keyOf(monthFirst), mTo = keyOf(new Date(monthFirst.getFullYear(), monthFirst.getMonth() + 1, 0));
  const w = summarize(S.shifts, S.places, ws, we);
  const m = summarize(S.shifts, S.places, mFrom, mTo);
  const monthName = new Intl.DateTimeFormat('uk', { month: 'long' }).format(monthFirst);
  const rows = placeList().filter((p) => w.byPlace[p.id] || p.weekly).map((p) => {
    const mins = (w.byPlace[p.id] || {}).minutes || 0;
    const pct = p.weekly ? Math.min(100, Math.round(mins / (p.weekly * 60) * 100)) : 0;
    return `<div class="hr-row" style="--pc:${p.color}"><span class="hr-name"><i></i>${esc(p.name)}</span>
      <span class="hr-val"><b>${hoursShort(mins)}</b>${p.weekly ? ` / ${p.weekly} год` : ' год'}</span>
      ${p.weekly ? `<span class="hr-bar"><u style="width:${pct}%"></u></span>` : ''}</div>`;
  }).join('');
  const extra = [m.sick ? `${m.sick} ${plural(m.sick, 'день', 'дні', 'днів')} лікарняного` : '', m.vacation ? `${m.vacation} ${plural(m.vacation, 'день', 'дні', 'днів')} відпустки` : ''].filter(Boolean).join(' · ');
  const norm = placeList().reduce((a, p) => a + (p.weekly || 0), 0);
  const wpct = norm ? Math.min(100, Math.round(w.total / (norm * 60) * 100)) : 0;
  const several = placeList().filter((p) => w.byPlace[p.id]).length > 1;
  const mExtra = [`${m.count} ${plural(m.count, 'зміна', 'зміни', 'змін')}`, m.sick ? `${m.sick} ${plural(m.sick, 'день', 'дні', 'днів')} лікарняного` : '', m.vacation ? `${m.vacation} ${plural(m.vacation, 'день', 'дні', 'днів')} відпустки` : ''].filter(Boolean).join(' · ');
  return `<div class="hours2">
    <button class="hcard press" data-act="shift-add" aria-label="Тиждень ${parseKey(ws).getDate()}–${fmtShortDM.format(parseKey(we))}: ${hoursShort(w.total)} год">
      <small>${ws <= S.today && S.today <= we ? 'Цей тиждень' : `Тиждень ${parseKey(ws).getDate()}–${parseKey(we).getDate()}`}</small>
      <b>${hoursShort(w.total)} <em>${norm ? '/ ' + norm + ' год' : 'год'}</em></b>
      ${norm ? `<span class="hbar"><i style="width:${wpct}%"></i></span>` : `<span class="hsub">${w.count} ${plural(w.count, 'зміна', 'зміни', 'змін')}</span>`}
    </button>
    <button class="hcard press" data-act="shift-add" aria-label="${esc(cap(monthName))}: ${hoursShort(m.total)} год">
      <small>${esc(cap(monthName))}</small>
      <b>${hoursShort(m.total)} <em>год</em></b>
      <span class="hsub">${esc(mExtra)}</span>
    </button>
    ${several ? `<div class="hplaces">${rows}</div>` : ''}
  </div>`;
}

// Шаблони часу: найчастіші зміни цього місця (або типові)
function shiftTemplates(placeId) {
  const cnt = {};
  S.shifts.filter((t) => t.place === placeId && isWork(t)).forEach((t) => { const k = t.time + '–' + t.endTime; cnt[k] = (cnt[k] || 0) + 1; });
  const top = Object.entries(cnt).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k]) => k.split('–'));
  return top.length ? top : [['09:00', '17:00'], ['09:00', '18:00'], ['07:15', '18:00']];
}

// Нова зміна / зміна: тип, місце, час (шаблони), кілька днів одразу, нагадування «пора виходити»
function openWorkShiftSheet(shift = null, date = S.today) {
  const editing = !!shift;
  let mode = shift ? shift.absence || 'work' : 'work';
  let placeId = shift && shift.place ? shift.place : (placeList()[0] || {}).id;
  let start = shift && shift.time ? shift.time : '';
  let end = shift && shift.endTime ? shift.endTime : '';
  if (!start && placeId) [start, end] = shiftTemplates(placeId)[0];
  const dates = new Set([shift ? shift.date : date]);
  let remind = shift ? !!shift.remind || !!shift.absence : true;
  const t0 = parseKey(S.today);
  let mOff = (() => { const p = parseKey([...dates][0]); return (p.getFullYear() - t0.getFullYear()) * 12 + p.getMonth() - t0.getMonth(); })();

  openSheet(`
    <h2>${editing ? 'Зміна' : 'Робоча зміна'}</h2>
    ${segHTML([['work', 'Робота'], ['sick', 'Лікарняний'], ['vacation', 'Відпустка']].concat(mode === 'holiday' ? [['holiday', 'Свято']] : []), mode, 'ws-mode', 'Тип')}
    <div data-work>
      <div class="gh">Де</div>
      <div class="dchips" data-places></div>
      <div class="gh">Час</div>
      <div class="dchips" data-tpl></div>
      <div class="ws-time"><input type="time" data-s aria-label="Початок"><span>–</span><input type="time" data-e aria-label="Кінець"></div>
      <small class="ws-hint" data-hint></small>
    </div>
    <div class="gh">${editing ? 'День' : 'Дні'} <span class="ws-count" data-count></span></div>
    <div class="wcal" data-cal></div>
    <div class="set-group" data-remrow>
      <div class="set-row"><div class="l"><b>${IBELL}Нагадати, коли виходити</b><span data-remtxt></span></div>
        <button type="button" class="switch" role="switch" aria-checked="${remind}" data-rem aria-label="Нагадати, коли виходити"></button></div>
    </div>
    <button class="btn primary block press" data-ok></button>
    ${editing ? '<button class="btn danger block press" data-del>Видалити</button>' : ''}
  `, (sheet) => {
    const q = (s) => sheet.querySelector(s);
    const draft = () => ({ kind: 'shift', time: start, endTime: end, place: placeId });
    const paintPlaces = () => {
      q('[data-places]').innerHTML = placeList().map((p) =>
        `<button type="button" class="chip glass${p.id === placeId ? ' on' : ''}" data-pl="${p.id}" style="--pc:${p.color}"><i class="pl-dot"></i>${esc(p.name)}</button>`).join('')
        + '<button type="button" class="chip glass" data-pl-new>+ Місце</button>';
    };
    const paintTime = () => {
      q('[data-tpl]').innerHTML = shiftTemplates(placeId).map(([s, e]) =>
        `<button type="button" class="chip glass${s === start && e === end ? ' on' : ''}" data-tp="${s}|${e}">${s}–${e}</button>`).join('');
      const si = q('[data-s]'), ei = q('[data-e]');
      if (document.activeElement !== si) si.value = start;
      if (document.activeElement !== ei) ei.value = end;
      const d = draft();
      const p = S.places[placeId];
      const tot = shiftMinutes(d), paid = paidMinutes(d, p);
      q('[data-hint]').textContent = tot ? `${fmtHours(tot)}${paid !== tot ? ` · оплачувано ${fmtHours(paid)} (перерва ${tot - paid} хв)` : ''}${end < start ? ' · через північ' : ''}` : '';
      q('[data-remtxt]').textContent = tot ? `о ${remindForShift(d, p)} · вихід о ${leaveAt(d, p)}, дорога ${(p || PLACE_DEFAULTS).commute} хв` : '';
    };
    const paintCal = () => {
      const first = new Date(t0.getFullYear(), t0.getMonth() + mOff, 1);
      const n = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
      const off = (first.getDay() + 6) % 7;
      let cells = '';
      for (let k = 0; k < off; k++) cells += '<span></span>';
      for (let k = 1; k <= n; k++) {
        const d = keyOf(new Date(first.getFullYear(), first.getMonth(), k));
        const has = shiftsOn(d).length;
        cells += `<button type="button" class="wc${dates.has(d) ? ' on' : ''}${d === S.today ? ' td' : ''}${has ? ' has' : ''}" data-d="${d}">${k}</button>`;
      }
      q('[data-cal]').innerHTML = `<div class="wc-nav"><button type="button" class="icon-btn small" data-m="-1" aria-label="Попередній місяць">${I.left}</button>
        <b>${esc(cap(new Intl.DateTimeFormat('uk', { month: 'long', year: 'numeric' }).format(first)))}</b>
        <button type="button" class="icon-btn small" data-m="1" aria-label="Наступний місяць">${I.right}</button></div>
        <div class="wc-grid wds"><span>Пн</span><span>Вт</span><span>Ср</span><span>Чт</span><span>Пт</span><span>Сб</span><span>Нд</span></div>
        <div class="wc-grid">${cells}</div>`;
      const n2 = dates.size;
      q('[data-count]').textContent = editing ? '' : n2 > 1 ? `· вибрано ${n2}` : '· тапни кілька днів';
      q('[data-ok]').textContent = editing ? 'Зберегти' : mode === 'work' ? `Додати ${n2} ${plural(n2, 'зміну', 'зміни', 'змін')}` : `Позначити ${n2} ${plural(n2, 'день', 'дні', 'днів')}`;
    };
    const paintMode = () => {
      sheet.querySelectorAll('[data-act="ws-mode"]').forEach((b) => { const on = b.dataset.v === mode; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); });
      q('[data-work]').hidden = mode !== 'work';
      q('[data-remrow]').hidden = mode !== 'work';
      sheet.querySelector('[data-rem]').setAttribute('aria-checked', String(remind));
      paintCal();
    };
    sheet.addEventListener('click', async (e) => {
      const md = e.target.closest('[data-act="ws-mode"]');
      if (md) { e.stopPropagation(); mode = md.dataset.v; paintMode(); return; }
      const pl = e.target.closest('[data-pl]');
      if (pl) { placeId = pl.dataset.pl; const t = shiftTemplates(placeId)[0]; if (!S.shifts.some((x) => x.place === placeId)) [start, end] = t; paintPlaces(); paintTime(); return; }
      if (e.target.closest('[data-pl-new]')) {
        const name = (prompt('Назва місця роботи') || '').trim();
        if (name) { const p = await savePlace({ name: name.slice(0, 40) }); placeId = p.id; paintPlaces(); paintTime(); }
        return;
      }
      const tp = e.target.closest('[data-tp]');
      if (tp) { [start, end] = tp.dataset.tp.split('|'); paintTime(); return; }
      const m = e.target.closest('[data-m]');
      if (m) { mOff += Number(m.dataset.m); paintCal(); return; }
      const dd = e.target.closest('[data-d]');
      if (dd) {
        const d = dd.dataset.d;
        if (editing) { dates.clear(); dates.add(d); }
        else if (dates.has(d)) { if (dates.size > 1) dates.delete(d); }
        else dates.add(d);
        paintCal(); return;
      }
      if (e.target.closest('[data-rem]')) { remind = !remind; e.target.closest('[data-rem]').setAttribute('aria-checked', String(remind)); }
    });
    q('[data-s]').addEventListener('input', (e) => { if (isTime(e.target.value)) { start = e.target.value; paintTime(); } });
    q('[data-e]').addEventListener('input', (e) => { if (isTime(e.target.value)) { end = e.target.value; paintTime(); } });
    q('[data-ok]').addEventListener('click', async () => {
      if (mode === 'work') {
        if (!placeId) { toast('Вибери місце'); return; }
        if (!isTime(start) || !isTime(end) || start === end) { toast('Вкажи час зміни'); return; }
      }
      const list = [...dates].sort();
      if (editing && (shift.date !== list[0] || (shift.absence || 'work') !== mode || (mode === 'work' && shift.place !== placeId))) await deleteShift(shift.id);
      for (const d of list) {
        await saveShift({ id: editing && shift.date === list[0] && (shift.absence || 'work') === mode && (mode !== 'work' || shift.place === placeId) ? shift.id : null,
          date: d, place: placeId, absence: mode === 'work' ? '' : mode, time: start, endTime: end, remind, note: shift ? shift.note || '' : '' });
      }
      closeSheet();
      toast(editing ? 'Зміну збережено' : mode === 'work' ? `Додано змін: ${list.length}` : 'Позначено');
      if (mode === 'work' && remind) ensureTaskPush().catch(() => {});
      rerenderAnimated();
    });
    q('[data-del]')?.addEventListener('click', async () => {
      await deleteShift(shift.id); closeSheet(); toast('Зміну видалено'); rerenderAnimated();
    });
    paintPlaces(); paintTime(); paintMode();
  });
}

// Налаштування робочих місць: назва, колір, дорога, перерва, норма на тиждень
function openPlacesSheet() {
  const rows = placeList().map((p) => `<button class="set-row link" data-pid="${p.id}"><div class="l"><b><i class="pl-dot" style="--pc:${p.color}"></i>${esc(p.name)}</b>
    <span>дорога ${p.commute} хв · перерва ${p.breakMin} хв${p.weekly ? ' · ' + p.weekly + ' год/тиж' : ''}</span></div>${I.right}</button>`).join('');
  openSheet(`<h2>Робочі місця</h2>
    <div class="amount-sub">Дорога — щоб вчасно нагадати «пора виходити» і підняти раніше в режимі сну. Перерва віднімається від змін довших за 6 год.</div>
    <div class="set-group">${rows || '<div class="set-row"><div class="l"><span>Поки порожньо</span></div></div>'}</div>
    <button class="btn primary block press" data-add>Додати місце</button>`, (sheet) => {
    sheet.querySelectorAll('[data-pid]').forEach((b) => b.addEventListener('click', () => openPlaceSheet(S.places[b.dataset.pid])));
    sheet.querySelector('[data-add]').addEventListener('click', () => openPlaceSheet(null));
  });
}
function openPlaceSheet(place) {
  const v = place || { name: '', color: PLACE_COLORS[placeList().length % PLACE_COLORS.length], ...PLACE_DEFAULTS };
  const st = { commute: v.commute, breakMin: v.breakMin, weekly: v.weekly, color: v.color };
  const stepper = (k, label, sub, step, max) => `<div class="set-row"><div class="l"><b>${label}</b><span>${sub}</span></div>
    <div class="stepper"><button type="button" data-k="${k}" data-d="-${step}" aria-label="Менше">−</button><b data-v="${k}"></b><button type="button" data-k="${k}" data-d="${step}" data-max="${max}" aria-label="Більше">+</button></div></div>`;
  openSheet(`<h2>${place ? 'Місце роботи' : 'Нове місце'}</h2>
    <input id="pl-name" class="big-input" maxlength="40" placeholder="Назва, напр. Kaffeesack" value="${esc(v.name)}" autocomplete="off" aria-label="Назва">
    <div class="pl-colors">${PLACE_COLORS.map((c) => `<button type="button" class="pl-c" data-c="${c}" style="--pc:${c}" aria-label="Колір"></button>`).join('')}</div>
    <div class="set-group">
      ${stepper('commute', 'Дорога', 'хвилин від дому', 5, 240)}
      ${stepper('breakMin', 'Перерва', 'хв, якщо зміна довша за 6 год', 5, 120)}
      ${stepper('weekly', 'Норма', 'годин на тиждень за договором', 1, 80)}
    </div>
    <button class="btn primary block press" data-ok>Зберегти</button>
    ${place ? '<button class="btn danger block press" data-del>Видалити місце</button>' : ''}`, (sheet) => {
    const paint = () => {
      ['commute', 'breakMin', 'weekly'].forEach((k) => { sheet.querySelector(`[data-v="${k}"]`).textContent = k === 'weekly' && !st[k] ? '—' : st[k]; });
      sheet.querySelectorAll('[data-c]').forEach((b) => b.classList.toggle('on', b.dataset.c === st.color));
    };
    sheet.addEventListener('click', (e) => {
      const b = e.target.closest('[data-k]');
      if (b) { st[b.dataset.k] = Math.max(0, Math.min(Number(b.dataset.max || 240), st[b.dataset.k] + Number(b.dataset.d))); paint(); return; }
      const c = e.target.closest('[data-c]');
      if (c) { st.color = c.dataset.c; paint(); }
    });
    sheet.querySelector('[data-ok]').addEventListener('click', async () => {
      const name = sheet.querySelector('#pl-name').value.trim();
      if (!name) { toast('Вкажи назву'); return; }
      const p = await savePlace({ id: place && place.id, name, ...st });
      for (const t of S.shifts.filter((x) => x.place === p.id && x.title !== name)) { Object.assign(t, { title: name, updatedAt: Date.now(), dirty: true }); await db.put('tasks', { ...t }); }
      await refreshShiftReminders(p.id);
      closeSheet(); toast('Збережено'); rerender();
    });
    sheet.querySelector('[data-del]')?.addEventListener('click', async () => {
      if (!confirm('Видалити місце? Зміни, що вже є, залишаться.')) return;
      await savePlace({ id: place.id, deleted: true }); closeSheet(); toast('Видалено'); rerender();
    });
    paint();
  });
}

// Імпорт графіка: { kind: "shifts", shifts: [{ date, start, end, place }, { date, absence: "sick" }] }
// Графік Павла на грудень 2026 (Dienstplan Kaffeesack) — додається один раз; видалене не повертається
const SEED_DEC_2026 = [
  ['2026-12-07', '09:55', '17:45'], ['2026-12-08', 'sick'], ['2026-12-09', 'sick'], ['2026-12-10', 'sick'],
  ['2026-12-11', '09:00', '17:00'], ['2026-12-12', '09:00', '17:00'], ['2026-12-15', '09:00', '18:00'],
  ['2026-12-18', '09:00', '18:00'], ['2026-12-19', '09:00', '17:00'], ['2026-12-21', '07:15', '18:00'],
  ['2026-12-22', '09:00', '18:00'], ['2026-12-25', 'holiday', '1. Weihnachtstag'], ['2026-12-26', 'holiday', '2. Weihnachtstag'],
];
async function seedShifts() {
  try { if (localStorage.getItem('seedShiftsDec2026')) return; } catch (e) { return; }
  if (!S.tasks.length && !S.shifts.length) return; // чистий новий застосунок — не підкидаємо чужий графік
  await ensurePlaces();
  const kaffee = findPlaceByName('Kaffeesack');
  const list = SEED_DEC_2026.map(([date, a, b]) => (a === 'sick' || a === 'holiday')
    ? { date, absence: a, note: b || '' }
    : { date, place: 'Kaffeesack', start: a, end: b })
    .filter((it) => !S.taskIds.has(shiftId(it.date, it.absence || (kaffee ? kaffee.id : ''))));
  if (list.length) await importShifts(list);
  try { localStorage.setItem('seedShiftsDec2026', '1'); } catch (e) { /* ок */ }
  if (list.length) rerender();
}

async function importShifts(list) {
  await ensurePlaces();
  const TIME = /^([01]\d|2[0-3]):[0-5]\d$/, DATE = /^\d{4}-\d{2}-\d{2}$/;
  let added = 0, updated = 0;
  for (const it of list) {
    if (!it || !DATE.test(it.date || '')) continue;
    const absence = ['sick', 'vacation', 'holiday'].includes(it.absence) ? it.absence : '';
    let pid = '';
    if (!absence) {
      const s = it.start || it.time, e = it.end || it.endTime;
      if (!TIME.test(s || '') || !TIME.test(e || '')) continue;
      const name = String(it.place || 'Робота').trim().slice(0, 40);
      pid = (findPlaceByName(name) || await savePlace({ name })).id;
      it.start = s; it.end = e;
    }
    const id = shiftId(it.date, absence || pid);
    const existed = S.shifts.some((x) => x.id === id);
    await saveShift({ id, date: it.date, place: pid, absence, time: it.start || '', endTime: it.end || '', remind: it.remind !== false, note: String(it.note || '') });
    existed ? updated++ : added++;
  }
  return { added, updated };
}
const isShiftsPayload = (p) => p && !Array.isArray(p) && p.kind === 'shifts' && Array.isArray(p.shifts);

/* ================= Режим сну ================= */
const IMOON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>';
const IBULB = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/></svg>';
const SLEEP_HABITS = {
  wake: { name: 'Підйом вчасно', full: 'встати за планом', min: 'встати до +1 год' },
  light: { name: 'Світло 20 хв', full: '20 хв денного світла', min: '5 хв світла' },
  coffee: { name: 'Кава до 15:00', full: 'остання кава до 15:00', min: 'остання кава до 16:00' },
  nap: { name: 'Денний сон ≤ 20 хв', full: 'без сну або ≤ 20 хв до 16:00', min: '≤ 30 хв' },
  dim: { name: 'Тьмяний режим', full: 'тепле світло за 2 год до відбою', min: 'за 1 год до відбою' },
  ideas: { name: 'Скинути ідеї', full: '5 хв записати всі ідеї', min: 'хоч одне речення' },
  bed: { name: 'Відбій вчасно', full: 'лягти за планом', min: 'лягти до +30 хв' },
  melatonin: { name: 'Мелатонін', full: 'за призначенням лікаря', min: 'за призначенням лікаря', note: 'Тільки після консультації з лікарем.' }
};
const SLEEP_ORDER = ['wake', 'light', 'coffee', 'nap', 'dim', 'ideas', 'bed'];
const sleepHabit = (key) => S.habits.find((h) => h.sleep === key);
const sleepActive = () => !!(S.sleepCfg && S.sleepCfg.active);
function sleepPlan(date = S.today) {
  if (!sleepActive()) return null;
  const c = sleepCache();
  if (!c.plans.has(date)) c.plans.set(date, planOn(S.sleepCfg, c.days, date));
  return c.plans.get(date);
}
const nowHHMM = () => { const d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
const bedAbsM = (t) => { const m = toMin(t); return m < 12 * 60 ? m + 1440 : m; };
const fmtMin = (m) => (m < 60 ? `${m} хв` : fmtDur(m));
const fmtDur = (m) => (m == null ? '—' : `${Math.floor(m / 60)} год${m % 60 ? ' ' + (m % 60) + ' хв' : ''}`);

async function putSleep(rec) {
  const r = { ...rec, updatedAt: Date.now(), dirty: true };
  await db.put('sleep', r);
  sleepMemo = null;
  if (r.id === 's-cfg') S.sleepCfg = r.deleted ? null : r;
  else if (r.kind === 'day') { if (r.deleted) delete S.sleepDays[r.date]; else S.sleepDays[r.date] = r; }
  else if (r.kind === 'med') { if (r.deleted) delete S.medDays[r.date]; else S.medDays[r.date] = r; }
  else { S.ideas = S.ideas.filter((x) => x.id !== r.id); if (!r.deleted) S.ideas.unshift(r); S.ideas.sort((a, b) => b.createdAt - a.createdAt); }
  scheduleSync();
  return r;
}
const saveSleepCfg = (patch) => putSleep({ id: 's-cfg', kind: 'cfg', ...(S.sleepCfg || {}), ...patch });
const setSleepDay = (date, patch) => putSleep({ id: 's-d-' + date, kind: 'day', date, bed: '', wake: '', shift: '', ...(S.sleepDays[date] || {}), ...patch });

// «Кроки» режиму сну прибрані: старі звички сну видаляємо (журнал сну і час підйому/відбою лишаються)
async function ensureSleepHabits() {
  for (const h of S.habits.filter((x) => x.sleep)) await deleteHabit(h.id);
}

// Підпис звички сну в списку: час береться з плану на день
function sleepSub(h, v, date) {
  const p = sleepPlan(date);
  if (!p) return h.sleep === 'melatonin' ? 'Тільки після консультації з лікарем' : '';
  const day = S.sleepDays[date] || {};
  const nextDay = S.sleepDays[addDays(date, 1)] || {};
  switch (h.sleep) {
    case 'wake': if (p.recover) return day.wake ? `після нічної зміни · встав о <em>${day.wake}</em>` : 'після нічної зміни — без оцінки';
      return day.wake ? `о ${p.wake} · встав о <em>${day.wake}</em>` : `о ${p.wake}${p.shift ? ' · рання зміна' : ''}`;
    case 'light': return `до ${fromMin(toMin(p.wake) + 30)}`;
    case 'coffee': return 'до 15:00';
    case 'nap': return 'до 20 хв, не після 16:00';
    case 'dim': return `з ${fromMin(toMin(p.bed) - 120)}`;
    case 'ideas': return `о ${p.creative}`;
    case 'bed': if (p.night) return 'нічна зміна — без оцінки';
      return nextDay.bed ? `о ${p.bed} · ліг о <em>${nextDay.bed}</em>` : `о ${p.bed}${p.early ? ' · завтра рання зміна' : ''}`;
    case 'melatonin': return 'Тільки після консультації з лікарем';
  }
  return '';
}

// Тап по звичці сну (ще не відміченій): свої віконця замість простої галочки
function sleepTap(h, date) {
  if (!sleepActive()) return false;
  if (h.sleep === 'wake' || h.sleep === 'bed') { openSleepTimeSheet(h, date); return true; }
  if (h.sleep === 'light' && date === S.today) { openLightTimer(h); return true; }
  if (h.sleep === 'ideas') { openIdeasSheet(h, date); return true; }
  return false;
}

async function markSleepHabit(h, date, v) {
  await setMark(h.id, date, v);
  const box = currentView()?.querySelector(`.sstep[data-id="${h.id}"] .tcheck`);
  if (box && v > 0) { popEl(box); M.burst(box, { count: 8, radius: 26 }); }
  setTimeout(rerender, box ? 260 : 0);
}

function openSleepTimeSheet(h, date) {
  const isWake = h.sleep === 'wake';
  // відбій після півночі — це ще «вчорашній» день
  let hDate = date;
  if (!isWake && date === S.today && new Date().getHours() < 6) hDate = addDays(date, -1);
  const p = sleepPlan(hDate);
  const logDate = isWake ? hDate : addDays(hDate, 1); // відбій пишемо в запис ранку, що за ним
  const plan = isWake ? p.wake : p.bed;
  const now = nowHHMM();
  const near = Math.abs(((toMin(now) - toMin(plan) + 1440 + 720) % 1440) - 720) <= 180;
  const start = (S.sleepDays[logDate] || {})[isWake ? 'wake' : 'bed'] || (date === S.today && near ? now : plan);
  openSheet(`
    <h2>${isWake ? 'О котрій встав?' : 'О котрій ліг?'}</h2>
    <div class="amount-sub">${esc(hDate === S.today ? 'Сьогодні' : fmtLong.format(parseKey(hDate)))} · план <b>${plan}</b>${isWake && p.shift ? ' (рання зміна)' : ''}${!isWake && p.early ? ' (завтра рання зміна)' : ''} · вчасно до ${fromMin(toMin(plan) + WAKE_GRACE)}</div>
    <div class="sleep-time"><input type="time" data-st value="${start}" aria-label="Час"></div>
    <div class="amount-status" data-verdict></div>
    <button class="btn primary block press" data-ok>Зберегти</button>
  `, (sheet) => {
    const inp = sheet.querySelector('[data-st]');
    const excused = isWake ? excusedWake(p) : excusedBed(p);
    const verdict = () => {
      if (!isTime(inp.value)) return null;
      if (excused) return 2;
      const late = isWake ? toMin(inp.value) - toMin(plan) : bedAbsM(inp.value) - bedAbsM(plan);
      return late <= WAKE_GRACE ? 2 : 0;
    };
    const paint = () => {
      const v = verdict();
      sheet.querySelector('[data-verdict]').innerHTML = excused && v === 2 ? '<b class="ok">Нічна зміна</b> · без оцінки, зараховано'
        : v === 2 ? '<b class="ok">Вчасно</b> · зараховано повністю'
        : v === 0 ? `Пізніше плану — не зараховано, але час запишу` : '';
    };
    inp.addEventListener('input', paint);
    paint();
    sheet.querySelector('[data-ok]').addEventListener('click', async () => {
      const v = verdict();
      if (v == null) { inp.focus(); return; }
      await setSleepDay(logDate, { [isWake ? 'wake' : 'bed']: inp.value, ...(isWake ? { nosleep: false } : {}) });
      closeSheet();
      await markSleepHabit(h, hDate, v);
      if (hDate !== date) toast('Зараховано за вчора');
      else toast(v === 2 ? (isWake ? 'Встав вчасно' : 'Ліг вчасно') : 'Час записано, але не вчасно');
    });
  });
}

// Таймер світла: 20 хв. Початок памʼятаємо, тож можна вийти із застосунку.
const LIGHT_MS = 20 * 60e3;
const lightStart = () => { try { const v = JSON.parse(localStorage.getItem('lightTimer') || 'null'); return v && v.date === S.today ? v.at : 0; } catch (e) { return 0; } };
function openLightTimer(h) {
  let tick = null;
  const C = 2 * Math.PI * 70;
  openSheet(`
    <h2>Світло 20 хв</h2>
    <div class="amount-sub">Вийди надвір або сядь під яскраву лампу</div>
    <div class="ltimer"><svg viewBox="0 0 160 160"><circle class="track" cx="80" cy="80" r="70"/><circle class="bar" cx="80" cy="80" r="70" stroke-dasharray="${C}" stroke-dashoffset="${C}" data-lbar/></svg>
      <div class="ltime"><b data-lt>20:00</b><small data-ls>готовий</small></div></div>
    <button class="btn primary block press" data-lgo>Старт</button>
    <button class="btn block glass press" data-ldone>Вже зробив</button>
  `, (sheet) => {
    const go = sheet.querySelector('[data-lgo]');
    const finish = async (v) => {
      clearInterval(tick);
      try { localStorage.removeItem('lightTimer'); } catch (e) { /* ок */ }
      closeSheet();
      await markSleepHabit(h, S.today, v);
      toast('Світло зараховано');
    };
    const paint = () => {
      const at = lightStart();
      const left = at ? Math.max(0, LIGHT_MS - (Date.now() - at)) : LIGHT_MS;
      const sec = Math.ceil(left / 1000);
      sheet.querySelector('[data-lt]').textContent = `${pad(Math.floor(sec / 60))}:${pad(sec % 60)}`;
      sheet.querySelector('[data-ls]').textContent = at ? (left ? 'іде' : 'готово!') : 'готовий';
      sheet.querySelector('[data-lbar]').style.strokeDashoffset = C * (left / LIGHT_MS);
      go.textContent = at ? 'Скинути' : 'Старт';
      if (at && !left) { if (navigator.vibrate) navigator.vibrate([200, 100, 200]); finish(2); }
    };
    go.addEventListener('click', () => {
      try {
        if (lightStart()) localStorage.removeItem('lightTimer');
        else localStorage.setItem('lightTimer', JSON.stringify({ date: S.today, at: Date.now() }));
      } catch (e) { /* ок */ }
      paint();
    });
    sheet.querySelector('[data-ldone]').addEventListener('click', () => finish(2));
    tick = setInterval(() => { if (!sheet.isConnected) { clearInterval(tick); return; } paint(); }, 1000);
    paint();
  });
}

// «Скинути ідеї» → окремий список «Нічні ідеї»
function openIdeasSheet(h, date) {
  const today = S.ideas.filter((x) => x.date === date);
  openSheet(`
    <h2>Скинути ідеї</h2>
    <div class="amount-sub">5 хвилин — запиши все, що крутиться в голові. Далі тільки спокійні справи.</div>
    <label for="i-text" class="sr-only">Ідеї</label>
    <textarea id="i-text" class="note-input big" rows="6" maxlength="1000" placeholder="Ідеї, справи на завтра, думки…"></textarea>
    ${today.length ? `<div class="field"><label>${IBULB}Уже записано сьогодні</label><div class="notes-list">${today.map((x) => `<div class="note-item glass"><span>${esc(x.text)}</span></div>`).join('')}</div></div>` : ''}
    <button class="btn primary block press" data-ok>${h ? 'Зберегти і відмітити' : 'Зберегти'}</button>
  `, (sheet) => {
    const ta = sheet.querySelector('#i-text');
    setTimeout(() => ta.focus(), 350);
    sheet.querySelector('[data-ok]').addEventListener('click', async () => {
      const text = ta.value.trim();
      if (text) {
        const now = Date.now();
        await putSleep({ id: 's-i-' + now.toString(36) + Math.random().toString(36).slice(2, 6), kind: 'idea', date, text, createdAt: now });
      }
      closeSheet();
      if (h) await markSleepHabit(h, date, 2);
      else rerender();
      toast(text ? 'Ідеї збережено в «Нічні ідеї»' : 'Готово');
    });
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) sheet.querySelector('[data-ok]').click(); });
  });
}
function openIdeaEdit(idea) {
  openSheet(`
    <h2>Нічна ідея</h2>
    <div class="amount-sub">${esc(fmtLong.format(parseKey(idea.date)))}</div>
    <textarea id="i-text" class="note-input big" rows="6" maxlength="1000">${esc(idea.text)}</textarea>
    <button class="btn primary block press" data-ok>Зберегти</button>
    <button class="btn danger block press" data-del>Видалити</button>
  `, (sheet) => {
    sheet.querySelector('[data-ok]').addEventListener('click', async () => {
      const text = sheet.querySelector('#i-text').value.trim();
      await putSleep({ ...idea, text, deleted: !text });
      closeSheet(); rerender();
    });
    sheet.querySelector('[data-del]').addEventListener('click', async () => {
      await putSleep({ ...idea, deleted: true });
      closeSheet(); toast('Видалено'); rerender();
    });
  });
}

function sleepHint(p) {
  const out = [];
  const need = fmtDur(needOf(S.sleepCfg));
  const y = sleepDaysAll()[addDays(S.today, -1)];
  if (p.night) out.push('Сьогодні нічна зміна — відбій сьогодні не оцінюється');
  if (p.recover) out.push(`Після нічної зміни: відсипайся, але встань до 14:00, щоб увечері заснути. Відбій як зазвичай — ${p.bed}`);
  else if (y && y.shift && !y.recover) out.push(`Після ранньої зміни не відсипайся довше ніж до ${fromMin(toMin(p.planWake) + 60)}`);
  const ws = shiftsOn(S.today).find((t) => isWork(t) && !isNightShift(t));
  if (p.shift && ws) out.push(`Сьогодні зміна о ${ws.time} — підйом о ${p.shift}, вихід о ${leaveAt(ws, placeOf(ws))}`);
  else if (p.shift) out.push(`Сьогодні рання зміна — підйом о ${p.shift}`);
  if (p.early) out.push(`Завтра підйом о ${p.nextWake}, тож сон — ${need}`);
  return out;
}

// Вчасно = записаний підйом не пізніше плану + 15 хв. Дні після нічної зміни не рвуть серію і не рахуються
function wakeOk(d) {
  const w = (S.sleepDays[d] || {}).wake;
  const p = sleepPlan(d);
  const r = S.sleepDays[d] || {};
  return !!(p && isTime(w) && wakeDelta(w, p.wake) <= WAKE_GRACE && !(nightMinutes(r.bed, w) < SHORT_NIGHT));
}
function onTimeIn(from, to) {
  const all = sleepDaysAll();
  let n = 0, total = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if ((all[d] || {}).recover || d < S.sleepCfg.start) continue;
    total++;
    if (wakeOk(d)) n++;
  }
  return { n, total };
}

// Перше відкриття після ночі: «О котрій ліг і прокинувся?»
function maybeAskSleep() {
  if (!sleepActive() || document.visibilityState !== 'visible') return;
  const h = new Date().getHours();
  if (h < 4 || h >= 18) return;
  const rec = S.sleepDays[S.today] || {};
  if ((isTime(rec.wake) && isTime(rec.bed)) || rec.nosleep) return;
  let asked = '';
  try { asked = localStorage.getItem('sleepAsked') || ''; } catch (e) { /* ок */ }
  if (asked === S.today || document.querySelector('#sheet-root .sheet-wrap')) return;
  openMorningSheet();
}
function openMorningSheet(date = S.today) {
  const rec = S.sleepDays[date] || {};
  const p = sleepPlan(date);
  const pPrev = sleepPlan(addDays(date, -1));
  const bed0 = rec.bed || (pPrev && !pPrev.night ? pPrev.bed : '') || '00:00';
  const n = new Date();
  const wake0 = rec.wake || (date === S.today ? pad(n.getHours()) + ':' + pad(Math.floor(n.getMinutes() / 5) * 5) : (p ? p.wake : '08:00'));
  const markAsked = () => { try { localStorage.setItem('sleepAsked', date); } catch (e) { /* ок */ } };
  openSheet(`
    <h2>${date === S.today ? 'Доброго ранку' : esc(fmtLong.format(parseKey(date)))}</h2>
    <div class="amount-sub">${p ? (p.recover ? 'Після нічної зміни — без оцінки, просто запиши.' : `План: відбій <b>${pPrev && !pPrev.night ? pPrev.bed : '—'}</b> · підйом <b>${p.wake}</b>`) : 'Запиши, як спав.'}</div>
    <div class="field-row">
      <div class="field"><label>Ліг о</label><input type="time" data-bed value="${esc(bed0)}"></div>
      <div class="field"><label>Прокинувся о</label><input type="time" data-wake value="${esc(wake0)}"></div>
    </div>
    <div class="amount-status" data-verdict></div>
    <button class="btn primary block press" data-ok>Зберегти</button>
    <button class="btn block press" data-nosleep>Не спав цієї ночі</button>
    <button class="btn block press" data-skip>Не зараз</button>
  `, (sheet) => {
    const q = (k) => sheet.querySelector(k);
    const paint = () => {
      const b = q('[data-bed]').value, w = q('[data-wake]').value;
      const dur = nightMinutes(b, w);
      let v = dur != null ? `Сон: <b class="${dur < SHORT_NIGHT ? 'bad' : 'ok'}">${fmtDur(dur)}</b>` : '';
      if (p && !p.recover && isTime(w) && dur !== 0) v += wakeDelta(w, p.wake) <= WAKE_GRACE ? ' · <b class="ok">встав вчасно</b>' : ' · пізніше плану';
      q('[data-verdict]').innerHTML = v;
      guard.reset();
    };
    const guard = shortGuard(q('[data-ok]'), q('[data-verdict]'));
    sheet.querySelectorAll('input').forEach((i) => i.addEventListener('input', paint));
    paint();
    q('[data-ok]').addEventListener('click', async () => {
      const b = q('[data-bed]').value, w = q('[data-wake]').value;
      if (!isTime(w)) { q('[data-wake]').focus(); return; }
      if (!guard.ok(b, w)) return;
      await setSleepDay(date, { bed: isTime(b) ? b : '', wake: w, nosleep: false });
      markAsked();
      closeSheet();
      toast('Записано');
      rerenderAnimated();
    });
    q('[data-nosleep]').addEventListener('click', async () => {
      await setSleepDay(date, { bed: '', wake: '', nosleep: true });
      markAsked();
      closeSheet();
      toast(p && !p.recover ? 'Записано: ніч без сну · 1 з 10' : 'Записано: ніч без сну');
      rerenderAnimated();
    });
    q('[data-skip]').addEventListener('click', () => { markAsked(); closeSheet(); });
  });
}
// Захист від помилкового запису: однакові відбій і підйом або сну менше години — спершу перепитуємо
function shortGuard(btn, out) {
  const label = btn.textContent;
  let armed = false;
  return {
    reset() { if (armed) { armed = false; btn.textContent = label; } },
    ok(b, w) {
      const d = nightMinutes(b, w);
      if (armed || d == null || d >= 60) return true;
      armed = true;
      out.innerHTML = `<b class="bad">${d === 0 ? 'Відбій і підйом однакові' : 'Менше години сну'}.</b> Помилка в часі? Якщо не спав — натисни «Не спав цієї ночі».`;
      btn.textContent = 'Так, зберегти як є';
      M.nudge?.(out);
      return false;
    }
  };
}
// Рівень вручну: з сьогоднішнього дня, минулі дні лишаються з тим рівнем, що був
async function setSleepLevel(lvl) {
  const steps = (S.sleepCfg.steps || []).filter((x) => x.from !== S.today);
  const from = S.today < S.sleepCfg.start ? S.sleepCfg.start : S.today;
  await saveSleepCfg({ steps: [...steps.filter((x) => x.from !== from), { from, lvl }] });
}

const dec = (x) => (x >= 9.95 ? '10' : x.toFixed(1).replace('.', ','));
function scoreWord(x) {
  return x >= 9 ? 'Точно за планом' : x >= 7.5 ? 'Майже за планом' : x >= 5.5 ? 'Режим тримається' : x >= 4 ? 'Режим хитається' : 'Режим збився';
}
function sleepScore() {
  // сьогоднішня ніч ще не записана — рахуємо 7 ночей до вчора
  const t = S.sleepDays[S.today] || {};
  const last = isTime(t.wake) || t.nosleep ? S.today : addDays(S.today, -1);
  const days = sleepDaysAll();
  return { last, now: scoreOn(S.sleepCfg, days, last), before: scoreOn(S.sleepCfg, days, addDays(last, -7)) };
}
// Характеристика сну за журналом останніх 7 ночей (ті самі, що в оцінці)
function sleepTraits(last) {
  const days = sleepDaysAll();
  const wakes = [], lates = [], beds = [], durs = [], fulls = [], naps = [];
  let nosleep = 0, empty = 0, total = 0;
  const lateByIdx = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(last, -i);
    if (d < S.sleepCfg.start) break;
    const r = S.sleepDays[d] || {}, p = sleepPlan(d);
    if ((days[d] || {}).recover) continue;
    total++;
    if (napMinutes(r)) naps.push(napMinutes(r));
    if (r.nosleep && !isTime(r.wake)) { nosleep++; continue; }
    if (!isTime(r.wake)) { empty++; continue; }
    const w = toMin(r.wake);
    wakes.push(w);
    if (p) { const l = Math.max(0, w - toMin(p.wake)); lates.push(l); lateByIdx.push({ i, l }); }
    if (isTime(r.bed)) { beds.push(bedAbsM(r.bed)); const m = sleepMinutes(r.bed, r.wake); if (m != null) { durs.push(m); fulls.push(m + napMinutes(r)); } }
  }
  const med = (a) => { const x = [...a].sort((m, n) => m - n), h = x.length >> 1; return x.length % 2 ? x[h] : Math.round((x[h - 1] + x[h]) / 2); };
  const r5 = (m) => Math.round(m / 5) * 5;
  const out = { lines: [], title: '' };
  if (!wakes.length) {
    out.title = nosleep ? 'Сну майже немає в журналі' : 'Поки замало даних';
    out.lines.push(nosleep ? `${nosleep} ${plural(nosleep, 'ніч', 'ночі', 'ночей')} без сну, решта не записана.` : 'Запиши кілька ночей — тут зʼявиться опис твого сну.');
    return out;
  }
  const spread = wakes.length > 1 ? Math.max(...wakes) - Math.min(...wakes) : 0;
  const late = lates.length ? med(lates) : null;
  const need = needOf(S.sleepCfg);
  // заголовок
  const onPlan = late != null && late <= WAKE_GRACE, steady = spread <= 90;
  out.title = onPlan && steady ? 'Стабільний і за планом'
    : onPlan ? 'За планом, але нерівний'
    : steady ? 'Стабільний, але зсунутий'
    : spread >= 240 ? 'Режиму поки немає' : 'Режим гуляє';
  // підйом
  out.lines.push(`Встаєш зазвичай о <b>${fromMin(r5(med(wakes)))}</b>` + (late == null ? '.' : late <= WAKE_GRACE ? ' — в межах плану.' : ` — на <b>${fmtMin(r5(late))}</b> пізніше плану.`));
  // розкид
  if (wakes.length > 1) out.lines.push(spread <= 60 ? `Підйом рівний: розкид лише ${fmtMin(r5(spread))}.`
    : `Між найранішим і найпізнішим підйомом — <b>${fmtMin(r5(spread))}</b>${spread >= 240 ? ', тіло не знає, коли ранок' : ''}.`);
  // відбій і тривалість
  if (beds.length) out.lines.push(`Лягаєш зазвичай о <b>${fromMin(r5(med(beds)))}</b>.`);
  if (durs.length) {
    const dm = r5(med(durs)), full = r5(med(fulls)), diff = full - need;
    out.lines.push(`Спиш у середньому <b>${fmtDur(dm)}</b>${full > dm ? ` вночі, разом із денним сном <b>${fmtDur(full)}</b>` : ''} — ${Math.abs(diff) <= 30 ? 'якраз твоя норма' : diff > 0 ? `на ${fmtMin(r5(diff))} більше норми, схоже на відсипання` : `на ${fmtMin(r5(-diff))} менше норми, накопичується недосип`}.`);
    const long = durs.filter((m) => m >= 11 * 60).length;
    if (long) out.lines.push(`${long} ${plural(long, 'раз', 'рази', 'разів')} спав 11+ годин — після такого важко заснути вчасно.`);
  }
  // денний сон
  if (naps.length) out.lines.push(`Удень спав ${naps.length} ${plural(naps.length, 'день', 'дні', 'днів')} із ${total}, зазвичай <b>${fmtMin(r5(med(naps)))}</b>.`);
  const ne = napEffect(days, S.today);
  if (ne) {
    const t = r5(Math.abs(ne.diff));
    out.lines.push(t < 15 ? 'Денний сон після 16:00 майже не зсуває твій відбій.'
      : `У дні зі сном після 16:00 лягаєш на <b>${fmtMin(t)}</b> ${ne.diff > 0 ? 'пізніше' : 'раніше'}, ніж в інші.`);
  }
  // тренд: останні 3 ночі проти решти
  const recent = lateByIdx.filter((x) => x.i < 3).map((x) => x.l), older = lateByIdx.filter((x) => x.i >= 3).map((x) => x.l);
  if (recent.length >= 2 && older.length >= 2) {
    const t = med(recent) - med(older);
    if (Math.abs(t) >= 60) out.lines.push(t > 0 ? `Останні ночі зсуваються ще пізніше (+${fmtMin(r5(t))}).` : `Останні ночі ближчі до плану (−${fmtMin(r5(-t))}) — рухаєшся в правильний бік.`);
  }
  // прогалини
  const gaps = [nosleep && `${nosleep} ${plural(nosleep, 'ніч', 'ночі', 'ночей')} без сну`, empty && `${empty} не ${plural(empty, 'записана', 'записані', 'записано')}`].filter(Boolean);
  if (gaps.length) out.lines.push(cap(gaps.join(', ')) + '.');
  return out;
}
function sleepTraitsHTML(last) {
  const t = sleepTraits(last);
  return `<div class="sl-traits"><b class="st-title">${esc(t.title)}</b><ul>${t.lines.map((l) => `<li>${l}</li>`).join('')}</ul></div>`;
}
const fmtBy = (m) => (m == null ? '—' : Math.abs(m) <= 15 ? 'вчасно' : `${m > 0 ? '+' : '−'}${fmtMin(Math.abs(m))}`);
function openSleepWrapped() {
  const { last, now, before } = sleepScore();
  if (now.score == null) { openScoreSheet(); return; }
  const cols = weekCols(last);
  const chart = (weekChartHTML(last).match(/<svg[\s\S]*<\/svg>/) || [''])[0];
  const avg = (a) => (a.length ? Math.round(a.reduce((x, v) => x + v, 0) / a.length) : null);
  const valid = cols.filter((c) => c.p && !c.p.recover);
  const wakeBy = avg(valid.filter((c) => c.act).map((c) => wakeDelta(c.r.wake, c.p.wake)));
  const bedBy = avg(cols.filter((c) => c.act && c.plan).map((c) => c.act[0] - c.plan[0]));
  const sleepAvg = avg(cols.filter((c) => c.dur != null).map((c) => c.dur)) || 0;
  const need = needOf(S.sleepCfg);
  const dots = cols.map((c) => (!c.p || c.p.recover ? null : c.act ? wakeDelta(c.r.wake, c.p.wake) <= WAKE_GRACE : c.r.nosleep ? false : null));
  const logged = dots.filter((x) => x != null).length, onTime = dots.filter((x) => x === true).length;
  const scored = cols.filter((c) => c.x);
  const night = (c) => c && { d: c.d, wd: cap(fmtWeekday.format(parseKey(c.d))), scoreText: dec(c.x.score), bed: c.r.bed, wake: c.r.wake, nosleep: !!c.x.nosleep };
  const best = night([...scored].sort((a, b) => b.x.score - a.x.score)[0]);
  const worst = night([...scored].sort((a, b) => a.x.score - b.x.score)[0]);
  const trend = before.score != null ? Math.round((now.score - before.score) * 10) / 10 : 0;
  // висновок і одна дія
  const ds = driftState(), p = sleepPlan();
  let verdict;
  if (ds && ds.kind === 'drift') verdict = { title: 'Режим зʼїхав', text: `Підйом пізніше плану на ~${fmtMin(ds.dr.lateMin || Math.max(0, wakeBy || 0))}. Відновлення почнеться з ${ds.dr.start} і щоранку повертатиме тебе ближче до плану.`, action: 'recover', actionLabel: 'Увімкнути відновлення' };
  else if (ds && ds.kind === 'rec') verdict = { title: 'Ти на шляху назад', text: `До плану ${fmtMin(ds.p.recovery.left)}. Завтра головне — підйом о ${ds.p.wake}.`, action: '', actionLabel: '' };
  else if (now.score >= 7.5) verdict = { title: 'Режим тримається', text: `Так тримати. Наступна ціль — підйом о ${p ? p.levelWake : '—'} без запізнень.`, action: '', actionLabel: '' };
  else verdict = { title: 'Режим хитається', text: `Один якір на тиждень: підйом о ${p ? p.wake : '—'} щоранку, навіть після пізнього відбою.`, action: '', actionLabel: '' };
  M.pop?.(document.querySelector('.sn-ring'));
  openWrapped({
    score: now.score, word: scoreWord(now.score), trend, trendText: dec(Math.abs(trend)),
    chart, wakeBy, wakeByText: fmtBy(wakeBy), bedByText: bedBy == null ? '' : fmtBy(bedBy),
    sleepAvg, sleepAvgText: sleepAvg ? fmtDur(sleepAvg) : '—', need, needText: fmtDur(need),
    dots, onTime, logged, onTimeWord: plural(logged, 'ранку', 'ранків', 'ранків'),
    best, worst, nightsText: best && worst && best.d !== worst.d ? `Різниця між ними — ${dec(Number(best.scoreText.replace(',', '.')) - Number(worst.scoreText.replace(',', '.')))} бала.` : 'Рівний тиждень.',
    verdict
  }, {
    onDetails: openScoreSheet,
    onAction: async (k) => {
      if (k === 'recover' && ds && ds.dr) {
        await saveSleepCfg({ recovery: { from: S.today, wake: ds.dr.start, total: ds.dr.left }, pauseUntil: '' });
        toast(`Відновлення: підйом о ${ds.dr.start}, далі раніше`);
        rerenderAnimated();
      }
    }
  });
}
function openScoreSheet() {
  const { last, now, before } = sleepScore();
  const trend = now.score != null && before.score != null ? Math.round((now.score - before.score) * 10) / 10 : null;
  const head = now.score == null
    ? `Запиши ще ${SCORE_MIN - now.nights.length} ${plural(SCORE_MIN - now.nights.length, 'ніч', 'ночі', 'ночей')}, і зʼявиться оцінка.`
    : `<b>${dec(now.score)}</b> з 10 · ${scoreWord(now.score)}${trend ? ` · ${trend > 0 ? 'краще' : 'гірше'} на ${dec(Math.abs(trend))}, ніж тиждень тому` : ''}`;
  openSheet(`<h2>Останні 7 ночей</h2>
    <div class="amount-sub">${head}</div>
    ${weekChartHTML(last) || '<div class="calfree">Ще немає записаних ночей</div>'}
    <details class="sl-how"><summary>Як рахується оцінка</summary>
      <p>Від 1 до 10: режим і скільки ти спав. Підйом важить 45%, відбій 25%, тривалість сну 30%. До 15 хв запізнення — без втрат, від 3 годин — нуль за цю частину.</p>
      <p>Тривалість: повний бал від норми −30 хв до норми +1,5 год, менше — до нуля на 4 год сну, пересип знижує мʼякше. Сну менше 3 год — ніч не вище 2. Ніч без сну — 1.</p>
      <p>Колір стовпчика — оцінка ночі: зелений — за планом, бронзовий — з запізненням, червоний — режим зірвався.</p>
      <p>План трохи підлаштовується під останні ранки, але не більше ніж на ${fmtMin(ADAPT_MAX)}. Новий рівень відкривають ${LEVEL_DAYS} ранків у межах самого рівня. Один зрив прогрес не скидає, два поспіль — скидають.</p>
    </details>`, (sheet) => {
    sheet.querySelectorAll('[data-day]').forEach((b) => b.addEventListener('click', () => openSleepDaySheet(b.dataset.day)));
  });
}

/* ===== Зрив режиму: плашка в розділі «Сон» =====
   стани: відновлення йде · щойно відновлено · пауза · режим зʼїжджає. Немає зсуву — немає плашки. */
const mornWord = (n) => plural(n, 'вдалий ранок', 'вдалі ранки', 'вдалих ранків');
function driftState() {
  const cfg = S.sleepCfg;
  if (!sleepActive()) return null;
  const days = sleepDaysAll();
  const logged = isTime((S.sleepDays[S.today] || {}).wake) || (S.sleepDays[S.today] || {}).nosleep;
  // сьогоднішній ранок записано — дивимось уже «на завтра», щоб прогрес оновився одразу
  const p = sleepPlan(logged ? addDays(S.today, 1) : S.today) || sleepPlan();
  if (p && p.recovery) return { kind: 'rec', p };
  if (p && p.recDone && p.recDone >= addDays(S.today, -2)) return { kind: 'done', p };
  if (cfg.pauseUntil && cfg.pauseUntil >= S.today) return { kind: 'pause', until: cfg.pauseUntil };
  const dr = driftOn(cfg, days, S.today);
  if (!dr) return null;
  let hide = '';
  try { hide = localStorage.getItem('driftHide') || ''; } catch (e) { /* ок */ }
  if (hide && hide >= S.today) return null;
  return { kind: 'drift', dr };
}
function driftBannerHTML(ds = driftState()) {
  if (!ds) return '';
  if (ds.kind === 'rec') {
    const r = ds.p.recovery, total = Math.max(r.left, (S.sleepCfg.recovery.total || r.left));
    const pct = total ? Math.round((1 - r.left / total) * 100) : 0;
    return `<div class="sl-drift rec"><div class="sd-h"><b>Відновлення</b><span>до плану ${fmtMin(r.left)}</span></div>
      <div class="sd-l">Ще ~${r.mornings} ${mornWord(r.mornings)}, і підйом повернеться на ${ds.p.levelWake}.</div>
      <div class="sd-bar"><i style="width:${pct}%"></i></div>
      <div class="sd-row"><span class="sd-l">Підйом о ${ds.p.wake} — це якір. ${r.left <= (r.left > 120 ? 30 : 15) ? 'Ще один вдалий ранок — і план досягнуто.' : `Встав вчасно — і наступний підйом на ${r.left > 120 ? 30 : 15} хв раніше.`}</span>
      <button class="sd-link" data-act="sleep-recover-stop">Зупинити</button></div></div>`;
  }
  if (ds.kind === 'done') return `<div class="sl-drift done"><div class="sd-h"><b>Режим відновлено</b><span>підйом знову о ${ds.p.levelWake}</span></div></div>`;
  if (ds.kind === 'pause') return `<div class="sl-drift pause"><span class="sd-l">Перевірка режиму на паузі до ${esc(fmtDayMonth.format(parseKey(ds.until)))}</span><button class="sd-link" data-act="sleep-unpause">Увімкнути</button></div>`;
  const d = ds.dr;
  const why = d.reason === 'late'
    ? `${d.late} з ${d.of} ранків підйом пізніше плану${d.lateMin ? ` на ~${fmtMin(d.lateMin)}` : ''}.`
    : `Оцінка за тиждень упала на ${dec(d.scoreDrop)}.`;
  return `<div class="sl-drift"><div class="sd-h"><b>Режим зʼїжджає</b><button class="sl-note-x" data-act="sleep-drift-x" aria-label="Сховати на 3 дні">${I.x}</button></div>
    <div class="sd-l">${why}${d.offset ? ` Поки план мʼякший на ${fmtMin(d.offset)}.` : ''}</div>
    <div class="sd-l soft">Відновлення почнеться з ${d.start} і повертатиме підйом раніше після кожного вдалого ранку — ~${d.mornings} ${mornWord(d.mornings)}.</div>
    <div class="sd-btns"><button class="sl-note-btn press" data-act="sleep-recover" data-w="${d.start}" data-left="${d.left}">Відновити</button>
      <button class="sd-link" data-act="sleep-pause">Це свідомо</button></div></div>`;
}

/* ===== Підсумок тижня: графік сну відносно плану + якість ночей ===== */
function weekCols(last) {
  const cfg = S.sleepCfg, days = sleepDaysAll();
  const cols = [];
  for (let i = 6; i >= 0; i--) {
    const d = addDays(last, -i);
    const r = S.sleepDays[d] || {}, p = sleepPlan(d), pp = sleepPlan(addDays(d, -1));
    const x = d >= cfg.start ? nightScore(cfg, days, d) : null;
    const dur = sleepMinutes(r.bed, r.wake);
    const act = dur != null ? sjSpan(r.bed, dur) : null;
    const pdur = p && pp ? sleepMinutes(pp.bed, p.wake) : null;
    const plan = pdur != null ? sjSpan(pp.bed, pdur) : null;
    cols.push({ d, r, p, x, act, plan, dur });
  }
  return cols;
}
function weekChartHTML(last) {
  const cols = weekCols(last);
  const spans = cols.flatMap((c) => [c.act, c.plan].filter(Boolean));
  if (!spans.length) return '';
  let lo = Math.min(...spans.map((s) => s[0])), hi = Math.max(...spans.map((s) => s[1]));
  lo = Math.floor(lo / 180) * 180; hi = Math.ceil(hi / 180) * 180;
  const W = 320, H = 210, top = 18, bot = 22, left = 34, cw = (W - left) / 7;
  const y = (m) => top + (m - lo) / (hi - lo) * (H - top - bot);
  const tone = (sc) => (sc == null ? 'var(--faint)' : sc >= 7.5 ? 'var(--sage)' : sc >= 4 ? 'var(--bronze)' : '#C0705E');
  let g = '';
  for (let m = lo; m <= hi; m += 180) {
    g += `<line x1="${left}" x2="${W}" y1="${y(m)}" y2="${y(m)}" stroke="rgba(242,235,221,.07)"/><text x="${left - 6}" y="${y(m) + 4}" text-anchor="end">${fromMin(m - 360).slice(0, 2)}</text>`;
  }
  cols.forEach((c, i) => {
    const cx = left + cw * i + cw / 2, bw = Math.min(22, cw - 10);
    if (c.plan) g += `<rect x="${cx - bw / 2 - 3}" y="${y(c.plan[0])}" width="${bw + 6}" height="${y(c.plan[1]) - y(c.plan[0])}" rx="7" class="wplan" fill="none" stroke="var(--sand)" stroke-opacity=".45" stroke-dasharray="3 3"/>`;
    if (c.act) g += `<rect class="wbar" style="--i:${i}" x="${cx - bw / 2}" y="${y(c.act[0])}" width="${bw}" height="${Math.max(3, y(c.act[1]) - y(c.act[0]))}" rx="5" fill="${tone(c.x && c.x.score)}"/>`;
    else if (c.r.nosleep) g += `<text x="${cx}" y="${(top + H - bot) / 2}" text-anchor="middle" class="wn">✕</text>`;
    if (c.x) g += `<text x="${cx}" y="${top - 6}" text-anchor="middle" class="ws" fill="${tone(c.x.score)}">${dec(c.x.score)}</text>`;
    g += `<text x="${cx}" y="${H - 6}" text-anchor="middle"${c.d === S.today ? ' class="wt"' : ''}>${WD_SHORT[parseKey(c.d).getDay()]}</text>`;
    g += `<rect class="whit" data-day="${c.d}" x="${left + cw * i}" y="0" width="${cw}" height="${H}" fill="transparent"><title>${esc(cap(fmtWdShortDate.format(parseKey(c.d))))}</title></rect>`;
  });
  // підсумок: середні відбій/підйом проти плану, сон, оцінка проти минулого тижня
  const avg = (a) => (a.length ? Math.round(a.reduce((s, v) => s + v, 0) / a.length) : null);
  const wakeBy = avg(cols.filter((c) => c.act && c.p && !c.p.recover).map((c) => wakeDelta(c.r.wake, c.p.wake)));
  const bedBy = avg(cols.filter((c) => c.act && c.plan).map((c) => c.act[0] - c.plan[0]));
  const sleepAvg = avg(cols.filter((c) => c.dur != null).map((c) => c.dur));
  const loggedCols = cols.filter((c) => c.p && !c.p.recover && (c.act || c.r.nosleep));
  const logged = loggedCols.length;
  const onTime = loggedCols.filter((c) => c.act && wakeDelta(c.r.wake, c.p.wake) <= WAKE_GRACE).length;
  const by = (m) => (m == null ? '—' : Math.abs(m) <= 15 ? 'вчасно' : `${m > 0 ? '+' : '−'}${fmtMin(Math.abs(m))}`);
  return `<div class="sl-week">
    <div class="sl-ch-h"><b>Як рухався сон</b><span>пунктир — план · тапни ніч</span></div>
    <svg class="wchart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Сон за 7 ночей відносно плану">${g}</svg>
    <div class="wsum">
      <span><small>Відбій</small><b>${by(bedBy)}</b></span>
      <span><small>Підйом</small><b>${by(wakeBy)}</b></span>
      <span><small>Сон</small><b>${sleepAvg == null ? '—' : fmtDur(sleepAvg)}</b></span>
      <span><small>Вчасно</small><b>${onTime} з ${logged} ${plural(logged, 'ранку', 'ранків', 'ранків')}</b></span>
    </div></div>`;
}

function renderSleep(el) {
  const cfg = S.sleepCfg;
  if (!sleepActive()) {
    el.innerHTML = `
      ${headHTML({ eyebrow: 'Сон', title: 'Режим сну', actions: settingsBtn() })}
      <div class="empty glass"><span class="jbig sl">${IMOON}</span><h2>Перезапуск сну за 4 рівні</h2>
        <p>Тиждень вчасних ранків — і підйом з відбоєм зсуваються трохи раніше. Якщо режим злізе, план підлаштується. Застосунок нагадає про світло, каву й відбій.</p>
        <button class="btn primary press" data-act="sleep-setup">Налаштувати</button></div>`;
    return;
  }
  const p = sleepPlan();
  const st = p;
  // рівень явно зависокий: три ранки пізніше більш ніж на 3 години — запропонувати крок назад
  let note = '';
  if (st && st.idx > 0 && st.drift > 180) {
    let asked = '';
    try { asked = localStorage.getItem('sleepBackAsked') || ''; } catch (e) { /* ок */ }
    if (asked !== String(st.week)) {
      note = `<div class="sl-note glass"><span>Рівень ${st.idx + 1} поки зарано</span>
        <button class="sl-note-btn press" data-act="sleep-back">На рівень ${st.idx}</button>
        <button class="sl-note-x" data-act="sleep-noback" data-w="${st.week}" aria-label="Ні, лишити">${I.x}</button></div>`;
    }
  }
  const banner = driftBannerHTML();
  if (banner) note = banner;
  const n = tonight();
  el.innerHTML = `
    ${headHTML({ eyebrow: '', title: 'Сон', actions: `${st ? scoreRingHTML() : ''}<button class="icon-btn glass press" data-act="sleep-setup" aria-label="Налаштування режиму сну">${I.gear}</button>` })}
    <div class="cols">
    <div class="col sticky">
    ${n ? tonightHTML(n) : `<div class="sn-card"><div class="sn-l">Програма почнеться ${esc(fmtLong.format(parseKey(cfg.start)))}.</div></div>`}
    ${note}
    ${sleptHTML()}
    </div>
    <div class="col">
    ${st ? sleepDotsHTML() : ''}
    <div class="set-group"><button class="set-row link" data-act="sleep-log"><div class="l"><b>Журнал сну</b><span>${monthAvgText()}</span></div>${I.right}</button></div>
    </div>
    </div>`;
}
// Яка ніч зараз попереду. Після опівночі, поки ніч не записана, — ще та, що почалась учора ввечері
function tonight() {
  const h = new Date().getHours(), r = S.sleepDays[S.today] || {};
  const late = h < 6 && !isTime(r.wake) && !r.nosleep && !!sleepPlan(addDays(S.today, -1));
  const eve = late ? addDays(S.today, -1) : S.today;
  const p = sleepPlan(eve), next = sleepPlan(addDays(eve, 1));
  if (!p) return null;
  const passed = late && !p.night && bedAbsM(nowHHMM()) > bedAbsM(p.bed);
  return { p, wake: next ? next.wake : p.wake, free: !!(next && next.recover), late, passed };
}
function tonightHTML({ p, wake, free, late, passed }) {
  const hints = late ? [] : sleepHint(p).filter((x) => !p.night || !x.startsWith('Сьогодні нічна'));
  const big = p.night ? 'Нічна' : p.bed;
  const sub = p.night ? 'Сьогодні зміна вночі, цю ніч не оцінюю.'
    : free ? 'Завтра відсипаєшся, підйом без оцінки.'
    : `Підйом о <b>${wake}</b>, ${passed ? `зараз лягти — це ${fmtDur(sleepMinutes(nowHHMM(), wake))} сну` : `це ${fmtDur(sleepMinutes(p.bed, wake))} сну`}`;
  return `<div class="sn-card sn-tonight">
      <div class="sn-l">${p.night ? 'Сьогодні без відбою' : passed ? 'Відбій був о' : 'Сьогодні лягай о'}</div>
      <div class="sn-big${p.night ? ' txt' : ''}">${big}</div>
      <div class="sn-sub">${sub}</div>
      ${hints.map((x) => `<div class="sl-hint">${esc(x)}</div>`).join('')}
    </div>`;
}
// Скільки спав: сьогоднішня ніч + денний сон. Уночі, поки сьогоднішню ще не записано, — вчорашня доба
function sleptHTML() {
  const t = S.sleepDays[S.today] || {};
  const has = (r) => sleepMinutes(r.bed, r.wake) != null || !!r.nosleep;
  const d = new Date().getHours() < 6 && !has(t) ? addDays(S.today, -1) : S.today;
  const r = S.sleepDays[d] || {}, nap = napMinutes(r);
  const night = sleepMinutes(r.bed, r.wake) ?? (r.nosleep ? 0 : null);
  const when = d === S.today ? 'За добу ти спав' : 'За вчора ти спав';
  const napBtn = `<button class="sn-btn press" data-act="sleep-nap" data-date="${d}">${nap ? 'Змінити денний сон' : 'Записати денний сон'}</button>`;
  if (night == null) return `<div class="sn-card">
      <div class="sn-row"><span class="sn-l">${d === S.today ? 'Ця ніч' : 'Минула ніч'}</span><b class="sn-none">не записана</b></div>
      ${nap ? `<div class="sn-legend"><span>День ${fmtMin(nap)}</span></div>` : ''}
      <button class="sn-btn main press" data-act="sleep-day" data-date="${d}">Записати ніч</button>${napBtn}
    </div>`;
  return `<div class="sn-card">
      <div class="sn-row"><span class="sn-l">${when}</span><b class="sn-total">${fmtMin(night + nap)}</b></div>
      ${night + nap ? `<div class="sn-bar" aria-hidden="true">${night ? `<i style="flex-grow:${night}"></i>` : ''}${nap ? `<i class="nap" style="flex-grow:${nap}"></i>` : ''}</div>` : ''}
      <div class="sn-legend"><span>${night ? 'Ніч ' + fmtMin(night) : 'Вночі не спав'}</span>${nap ? `<span>День ${fmtMin(nap)}</span>` : ''}</div>
      ${napBtn}
    </div>`;
}
// Оцінка режиму кільцем у шапці; дотик — деталі
function scoreRingHTML() {
  const { now } = sleepScore();
  const v = now.score, L = 2 * Math.PI * 23;
  return `<button class="sn-ring press" data-act="sleep-score" aria-label="${v == null ? 'Оцінка режиму: ще замало записів' : `Оцінка режиму ${dec(v)} з 10`}">
    <svg viewBox="0 0 52 52" aria-hidden="true"><circle cx="26" cy="26" r="23"/>${v == null ? '' : `<circle class="v" cx="26" cy="26" r="23" stroke-dasharray="${(L * v / 10).toFixed(1)} ${L.toFixed(1)}"/>`}</svg><span>${v == null ? '—' : dec(v)}</span></button>`;
}
// Сім останніх ранків: галочка — встав вчасно, порожньо — пізніше плану, пунктир — не записано
function sleepDotsHTML() {
  const { last } = sleepScore();
  const from = addDays(last, -6), ot = onTimeIn(from, last);
  const dots = [];
  for (let d = from; d <= last; d = addDays(d, 1)) {
    const r = S.sleepDays[d] || {}, p = sleepPlan(d);
    const st = !p || excusedWake(p) ? 'free' : wakeOk(d) ? 'ok' : isTime(r.wake) || r.nosleep ? 'late' : 'none';
    dots.push(`<span class="sn-dot ${st}"><i>${st === 'ok' ? I.check : ''}</i><small${d === S.today ? ' class="now"' : ''}>${WD_SHORT[parseKey(d).getDay()]}</small></span>`);
  }
  return `<button class="sn-card sn-week press" data-act="sleep-week" aria-label="${ot.n} із ${ot.total} ранків вчасно. Відкрити тиждень">
      <span class="sn-row"><b>${ot.n} із ${ot.total} ${plural(ot.total, 'ранку', 'ранків', 'ранків')} вчасно</b>${I.right}</span>
      <span class="sn-dots" aria-hidden="true">${dots.join('')}</span></button>`;
}
function openWeekSheet() {
  const { last, now } = sleepScore();
  const cfg = S.sleepCfg, st = sleepPlan();
  const nx = isTime((S.sleepDays[S.today] || {}).wake) ? stageOn(cfg, addDays(S.today, 1), sleepDaysAll()) : null;
  const got = nx ? (nx.idx > st.idx ? LEVEL_DAYS : nx.got) : st.got;
  const left = LEVEL_DAYS - got, top = st.idx === STAGES - 1, goal = stagesOf(cfg)[Math.min(STAGES - 1, st.idx + 1)].wake;
  const shifts = Object.values(S.sleepDays).filter((r) => r.shift && r.date >= S.today).length;
  const link = (k, name, v) => `<button class="set-row link" data-w="${k}"><div class="l"><b>${name}</b></div><span class="v">${v}</span>${I.right}</button>`;
  openSheet(`<h2>Твій тиждень</h2>
    ${sleepTraitsHTML(last)}
    <div class="sn-card sn-prog">
      <div class="sn-row"><b>${left <= 0 ? (top ? 'Ціль тримається' : 'Завтра наступний рівень') : `Ще ${left} ${plural(left, 'вчасний ранок', 'вчасні ранки', 'вчасних ранків')}`}</b><span class="sn-l">${got} із ${LEVEL_DAYS}</span></div>
      <div class="sn-line"><i style="width:${Math.round(got / LEVEL_DAYS * 100)}%"></i></div>
      <div class="sn-l">${top ? (left <= 0 ? `Підйом о ${st.levelWake} уже звичний.` : `І підйом о ${st.levelWake} закріпиться. Це твоя ціль.`) : `${left <= 0 ? 'Підйом' : 'І підйом'} зсунеться на ${goal}. Рівень ${st.idx + 1} з ${STAGES}.`}</div>
    </div>
    <div class="set-group">
      ${link('score', 'Оцінка режиму', now.score == null ? 'замало записів' : `${dec(now.score)} з 10`)}
      ${link('shifts', 'Ранні зміни', shifts || 'немає')}
      ${link('ideas', 'Нічні ідеї', S.ideas.length || 'порожньо')}
    </div>`, (sheet) => {
    const go = { score: openScoreSheet, shifts: openShiftsSheet, ideas: openIdeasListSheet };
    sheet.querySelectorAll('[data-w]').forEach((b) => b.addEventListener('click', () => go[b.dataset.w]()));
  });
}
// Кроки режиму на сьогодні (підйом, світло, кава…) — відмічаються тут
function sleepStepsHTML() {
  if (!sleepPlan()) return '';
  const order = SLEEP_ORDER.concat(['melatonin']);
  const hs = S.habits.filter((h) => h.sleep && h.start <= S.today).sort((a, b) => order.indexOf(a.sleep) - order.indexOf(b.sleep));
  if (!hs.length) return '';
  const done = hs.filter((h) => val(h.id, S.today) > 0).length;
  return `<div class="tsec"><div class="tsec-h">Кроки на сьогодні<span>${done} з ${hs.length}</span></div>
    <div class="stagger tlist">${hs.map((h, i) => {
      const v = val(h.id, S.today);
      return `<button class="task sstep glass${v > 0 ? ' done' : ''}" data-act="sleep-step" data-id="${h.id}" style="--i:${i}" aria-label="${esc(h.name)}${v > 0 ? ', виконано' : ''}">
        <span class="tcheck" aria-hidden="true">${I.check}</span>
        <span class="tbody"><span class="tt">${esc(h.name)}</span><span class="tm soft">${sleepSub(h, v, S.today)}</span></span></button>`;
    }).join('')}</div></div>`;
}

// Журнал: місяць списком. Ліворуч — коли ліг, праворуч — коли встав, між ними смужка сну на тлі плану
const sjPos = (t) => (toMin(t) + 360) % 1440; // хвилини від 18:00 напередодні
// Відбій між 12:00 і 18:00 — теж напередодні (відʼємні хвилини); кінець рахуємо від тривалості, тому сон через 18:00 не губиться
function sjSpan(bed, dur) {
  const m = toMin(bed), from = m >= 720 ? m - 1080 : m + 360;
  return [from, from + dur];
}
function sjNight(d) {
  const r = S.sleepDays[d] || {};
  const p = sleepPlan(d), pp = sleepPlan(addDays(d, -1));
  const bedPlan = p && !p.recover && pp && !pp.night ? pp.bed : '', wakePlan = p && !p.recover ? p.wake : '';
  const dur = sleepMinutes(r.bed, r.wake), nap = napMinutes(r);
  return { d, bed: r.bed || '', wake: r.wake || '', dur, nap, nosleep: !!r.nosleep && !isTime(r.wake), bedPlan, wakePlan, recover: !!(p && p.recover), logged: !!(r.bed || r.wake),
    total: dur != null || r.nosleep ? (dur || 0) + nap : null,
    shift: !!(sleepDaysAll()[d] || {}).shift, sc: sleepActive() ? nightScore(S.sleepCfg, sleepDaysAll(), d) : null,
    plan: bedPlan && wakePlan && sjPos(bedPlan) < sjPos(wakePlan) ? [sjPos(bedPlan), sjPos(wakePlan)] : null,
    sleep: dur != null ? sjSpan(r.bed, dur) : null,
    naps: cleanNaps(r.naps).map((n) => [toMin(n.at) + 360, toMin(n.at) + 360 + n.min]) };
}
// Середній сон за добу (ніч + денний) по записаних днях
const sjAvg = (nights) => { const a = nights.filter((n) => n.total != null).map((n) => n.total); return a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null; };
function sjMonth(ym) {
  const out = [];
  for (let d = ym + '-01'; d.slice(0, 7) === ym && d <= S.today; d = addDays(d, 1)) out.unshift(sjNight(d));
  return out;
}
const sjShift = (ym, n) => { const [y, m] = ym.split('-').map(Number); return keyOf(new Date(y, m - 1 + n, 1)).slice(0, 7); };
function monthAvgText() {
  const a = sjAvg(sjMonth(S.today.slice(0, 7)));
  return a == null ? 'записуй, коли ліг і встав' : `цього місяця в середньому ${fmtDur(a)}`;
}
let sjLast = null; // який місяць і день були відкриті — щоб повернутись після «Змінити»
function openSleepLogSheet(back = null) {
  openSheet('<h2>Журнал сну</h2><div class="sj-wrap" data-sj></div>', (sheet) => {
    const box = sheet.querySelector('[data-sj]');
    const has = (r) => r.bed || r.wake || r.nosleep || napMinutes(r);
    const first = (Object.values(S.sleepDays).filter(has).map((r) => r.date).sort()[0] || S.today).slice(0, 7);
    let ym = back ? back.ym : S.today.slice(0, 7), sel = back ? back.sel : null, anim = !back;
    const paint = () => {
      const nights = sjMonth(ym);
      const ranges = nights.flatMap((n) => [n.logged && n.plan, n.sleep, ...n.naps]).filter(Boolean);
      const lo = ranges.length ? Math.min(...ranges.map((x) => x[0])) : 360, hi = ranges.length ? Math.max(...ranges.map((x) => x[1])) : 960;
      const pc = (m) => (m - lo) / (hi - lo) * 100;
      const span = (cls, [x, y], extra = '') => `<i class="${cls}" style="left:${pc(x).toFixed(2)}%;width:${(pc(y) - pc(x)).toFixed(2)}%${extra}"></i>`;
      // сон у межах плану — світлий, після планового підйому — темніший
      const bar = (n) => {
        const cut = n.sleep && n.plan ? Math.max(0, Math.min(100, (n.plan[1] - n.sleep[0]) / (n.sleep[1] - n.sleep[0]) * 100)) : 100;
        return `<span class="sj-bar">${n.logged && n.plan ? span('pl', n.plan) : ''}${n.sleep ? span('sl', n.sleep, `;--cut:${cut.toFixed(1)}%`) : ''}${n.naps.map((x) => span('nap', x)).join('')}</span>`;
      };
      const avg = sjAvg(nights), anyNap = nights.some((n) => n.nap);
      const det = (n) => `<div class="sj-det" id="sj-d-${n.d}">${[[n.nap ? 'Нічний сон' : 'Сон', n.dur != null ? fmtDur(n.dur) : n.nosleep ? 'не спав' : 'не записано'],
        ...napRows(n.d, n.dur),
        ['План', n.recover ? 'після нічної зміни, вільно' : n.bedPlan && n.wakePlan ? `${n.bedPlan} – ${n.wakePlan}${n.shift ? ', зміна' : ''}` : n.wakePlan ? 'підйом ' + n.wakePlan : 'немає'],
        ...(n.sc ? [['Оцінка', `${dec(n.sc.score)} з 10`]] : [])].map(([k, v]) => `<div class="sj-l"><span>${k}</span><b>${v}</b></div>`).join('')}
        <button class="sn-btn press" data-edit>${n.logged || n.nosleep ? 'Змінити' : 'Записати'}</button></div>`;
      const state = (n) => (n.nosleep ? 'не спав' : 'не записано');
      box.innerHTML = `
        <div class="sj-nav"><button class="press" data-go="-1" aria-label="Попередній місяць"${first < ym ? '' : ' disabled'}>${I.right}</button>
          <span><b>${esc(cap(fmtMonth.format(parseKey(ym + '-01')).replace(' р.', '')))}</b><small>${avg == null ? 'ще немає записів' : 'середній сон ' + fmtDur(avg)}</small></span>
          <button class="press" data-go="1" aria-label="Наступний місяць"${ym < S.today.slice(0, 7) ? '' : ' disabled'}>${I.right}</button></div>
        <div class="sj-week${anim ? ' anim' : ''}">
          <div class="sj-hd" aria-hidden="true"><span></span><span>Відбій</span><span class="sj-leg"><span><i class="sl"></i>сон</span>${anyNap ? '<span><i class="nap"></i>день</span>' : ''}<span><i class="pl"></i>план</span></span><span>Підйом</span></div>
          ${nights.map((n, k) => `<button class="sj-r${n.d === sel ? ' on' : ''}${n.logged ? '' : ' no'}${k && parseKey(n.d).getDay() === 0 ? ' wk' : ''}" data-sel="${n.d}" style="--i:${Math.min(k, 12)}" aria-expanded="${n.d === sel}" aria-label="${esc(fmtLong.format(parseKey(n.d)))}: ${n.logged ? `ліг ${n.bed || 'не записано'}, встав ${n.wake || 'не записано'}` : state(n)}">
            <span class="dy"><b>${WD_SHORT[parseKey(n.d).getDay()]}</b> ${parseKey(n.d).getDate()}</span>
            ${n.logged ? `<span class="hm">${n.bed || '—'}</span>${bar(n)}<span class="hm r">${n.wake || '—'}</span>`
              : n.naps.length ? `<span class="nl one">—</span>${bar(n)}<span class="hm r">—</span>` : `<span class="nl">${state(n)}</span>`}</button>${n.d === sel ? det(n) : ''}`).join('')}
        </div>`;
      anim = false;
    };
    box.addEventListener('click', (e) => {
      const row = e.target.closest('[data-sel]'), go = e.target.closest('[data-go]');
      if (row) {
        sel = sel === row.dataset.sel ? null : row.dataset.sel;
        const key = row.dataset.sel;
        paint();
        box.querySelector(`[data-sel="${key}"]`).focus({ preventScroll: true });
        if (sel) document.getElementById('sj-d-' + sel).scrollIntoView({ block: 'nearest' });
      } else if (go) { ym = sjShift(ym, Number(go.dataset.go)); sel = null; anim = true; paint(); } else if (e.target.closest('[data-edit]')) { sjLast = { ym, sel }; openSleepDaySheet(sel, () => openSleepLogSheet(sjLast)); }
    });
    paint();
    if (sel) document.getElementById('sj-d-' + sel)?.scrollIntoView({ block: 'center' });
  });
}
function openShiftsSheet() {
  const list = Object.values(S.sleepDays).filter((r) => r.shift && r.date >= S.today).sort((a, b) => (a.date < b.date ? -1 : 1));
  openSheet(`<h2>Ранні зміни</h2>
    <div class="amount-sub">У день зміни підйом і світло нагадаю за часом зміни, а відбій — за планом.</div>
    ${list.length ? `<div class="sl-list">${list.map((r) => `<button class="sl-row" data-day="${r.date}"><span class="d">${esc(cap(fmtWdShortDate.format(parseKey(r.date))))}</span><span class="t">підйом ${r.shift}</span><span class="dur"></span></button>`).join('')}</div>` : ''}
    <button class="btn primary block press" data-add>Додати зміну</button>`, (sheet) => {
    sheet.querySelectorAll('[data-day]').forEach((b) => b.addEventListener('click', () => openSleepDaySheet(b.dataset.day)));
    sheet.querySelector('[data-add]').addEventListener('click', () => openShiftSheet());
  });
}
function openIdeasListSheet() {
  openSheet(`<h2>Нічні ідеї</h2>
    ${S.ideas.length ? `<div class="sl-list">${S.ideas.slice(0, 50).map((x) => `<button class="sl-idea" data-id="${x.id}"><small>${esc(fmtShortDM.format(parseKey(x.date)))}</small><span>${esc(x.text)}</span></button>`).join('')}</div>`
      : '<div class="amount-sub">Тут збиратиметься все, що запишеш у «Скинути ідеї».</div>'}
    <button class="btn primary block press" data-add>Записати ідею</button>`, (sheet) => {
    sheet.querySelectorAll('[data-id]').forEach((b) => b.addEventListener('click', () => { const idea = S.ideas.find((x) => x.id === b.dataset.id); if (idea) openIdeaEdit(idea); }));
    sheet.querySelector('[data-add]').addEventListener('click', () => openIdeasSheet(null, S.today));
  });
}

// ---------- Денний сон ----------
const napSpan = (n) => `${n.at}–${fromMin(toMin(n.at) + n.min)}`;
function napRows(date, night) {
  const r = S.sleepDays[date] || {}, m = napMinutes(r);
  if (!m) return [];
  const base = night != null ? night : r.nosleep ? 0 : null;
  return [['Денний сон', cleanNaps(r.naps).map((n) => `${napSpan(n)}, ${fmtMin(n.min)}`).join('<br>')], ...(base != null ? [['За добу', fmtMin(base + m)]] : [])];
}
function openNapSheet(date, done = null) {
  const naps = cleanNaps((S.sleepDays[date] || {}).naps);
  const now = toMin(nowHHMM()), isToday = date === S.today;
  const to0 = isToday ? fromMin(Math.floor(now / 5) * 5) : '15:45';
  const full = naps.length >= NAPS_PER_DAY;
  openSheet(`
    <h2>Денний сон</h2>
    <div class="amount-sub">${isToday ? 'Сьогодні' : esc(cap(fmtLong.format(parseKey(date))))}. На оцінку режиму не впливає.</div>
    ${naps.length ? `<div class="sl-list nap-list">${naps.map((n, i) => `<div class="nap-row"><b>${napSpan(n)}</b><span>${fmtMin(n.min)}</span><button type="button" class="nap-del press" data-del="${i}" aria-label="Видалити сон ${napSpan(n)}">${I.x}</button></div>`).join('')}</div>` : ''}
    ${full ? '' : `<div class="dchips" data-len></div>
    <div class="field-row">
      <div class="field"><label>Заснув</label><input type="time" data-from value="${fromMin(toMin(to0) - 45)}"></div>
      <div class="field"><label>Прокинувся</label><input type="time" data-to value="${to0}"></div>
    </div>
    <div class="amount-status" data-dur aria-live="polite"></div>
    <button class="btn primary block press" data-ok>${naps.length ? 'Додати ще' : 'Зберегти'}</button>`}
  `, (sheet) => {
    const q = (s) => sheet.querySelector(s);
    sheet.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      await setSleepDay(date, { naps: naps.filter((_, i) => i !== Number(b.dataset.del)) });
      closeSheet(); toast('Видалено'); rerender(); if (done) done();
    }));
    if (full) return;
    const from = q('[data-from]'), to = q('[data-to]');
    const check = () => {
      const min = napLength(from.value, to.value);
      if (min == null) return { err: 'Від 5 хв до 6 год' };
      if (isToday && from.value < to.value && toMin(to.value) > now + 5) return { err: 'Цей час ще не настав' };
      if (napOverlaps(naps, from.value, min)) return { err: 'Перетинається з уже записаним' };
      return { min };
    };
    const paint = () => {
      const c = check(), len = napLength(from.value, to.value);
      q('[data-len]').innerHTML = [20, 45, 90].map((m) => `<button type="button" class="chip glass${len === m ? ' on' : ''}" data-m="${m}" aria-pressed="${len === m}">${fmtMin(m)}</button>`).join('');
      q('[data-dur]').innerHTML = c.err ? c.err : `Сон: <b class="ok">${fmtMin(c.min)}</b>`;
      q('[data-ok]').disabled = !!c.err;
    };
    // тривалість відлічуємо назад від «прокинувся»: зазвичай записуєш одразу після сну
    q('[data-len]').addEventListener('click', (e) => {
      const b = e.target.closest('[data-m]');
      if (!b || !isTime(to.value)) return;
      from.value = fromMin(toMin(to.value) - Number(b.dataset.m));
      paint();
    });
    [from, to].forEach((i) => i.addEventListener('input', paint));
    paint();
    q('[data-ok]').addEventListener('click', async () => {
      const c = check();
      if (c.err) return;
      await setSleepDay(date, { naps: cleanNaps([...naps, { at: from.value, min: c.min }]) });
      closeSheet(); toast('Записано'); rerender(); if (done) done();
    });
  });
}

function openSleepDaySheet(date, done = null) {
  const r = S.sleepDays[date] || {};
  openSheet(`
    <h2>Ніч на ${esc(fmtDayMonth.format(parseKey(date)))}</h2>
    <div class="amount-sub">Відбій напередодні ввечері → підйом цього ранку</div>
    <div class="field-row">
      <div class="field"><label>Ліг</label><input type="time" data-bed value="${r.bed || ''}"></div>
      <div class="field"><label>Встав</label><input type="time" data-wake value="${r.wake || ''}"></div>
    </div>
    <div class="field"><label>Рання зміна · свій час підйому <span class="opt">необовʼязково</span></label><input type="time" data-shift value="${r.shift || ''}"></div>
    <div class="amount-status" data-dur></div>
    <button class="btn primary block press" data-ok>Зберегти</button>
    <button class="btn block press" data-nosleep>${r.nosleep ? 'Прибрати «не спав»' : 'Не спав цієї ночі'}</button>
    ${date <= S.today ? `<button class="btn block press" data-nap>Денний сон${napMinutes(r) ? ' · ' + fmtMin(napMinutes(r)) : ''}</button>` : ''}
  `, (sheet) => {
    const q = (s) => sheet.querySelector(s);
    q('[data-nap]')?.addEventListener('click', () => openNapSheet(date, done));
    q('[data-nosleep]').addEventListener('click', async () => {
      await setSleepDay(date, r.nosleep ? { nosleep: false } : { bed: '', wake: '', nosleep: true });
      closeSheet(); toast(r.nosleep ? 'Прибрано' : 'Записано: ніч без сну'); rerender(); if (done) done();
    });
    const guard = shortGuard(q('[data-ok]'), q('[data-dur]'));
    const paint = () => { const d = nightMinutes(q('[data-bed]').value, q('[data-wake]').value); q('[data-dur]').innerHTML = d != null ? `Сон: <b class="${d < SHORT_NIGHT ? 'bad' : 'ok'}">${fmtDur(d)}</b>` : ''; guard.reset(); };
    sheet.querySelectorAll('input').forEach((i) => i.addEventListener('input', paint));
    paint();
    q('[data-ok]').addEventListener('click', async () => {
      const w = q('[data-wake]').value;
      if (!guard.ok(q('[data-bed]').value, w)) return;
      await setSleepDay(date, { bed: q('[data-bed]').value, wake: w, shift: q('[data-shift]').value, ...(isTime(w) ? { nosleep: false } : {}) });
      closeSheet(); toast('Збережено'); rerender(); if (done) done();
    });
  });
}
function openShiftSheet() {
  openSheet(`
    <h2>Рання зміна</h2>
    <div class="amount-sub">Підйом і світло цього дня — за часом зміни, відбій — за планом. Наступного ранку не відсипайся більше ніж +1 год.</div>
    <div class="field-row">
      <div class="field"><label>День</label><input type="date" data-d value="${addDays(S.today, 1)}" min="${S.today}"></div>
      <div class="field"><label>Підйом</label><input type="time" data-t value="06:00"></div>
    </div>
    <button class="btn primary block press" data-ok>Додати</button>
  `, (sheet) => {
    sheet.querySelector('[data-ok]').addEventListener('click', async () => {
      const d = sheet.querySelector('[data-d]').value, t = sheet.querySelector('[data-t]').value;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !isTime(t)) { toast('Вкажи день і час'); return; }
      await setSleepDay(d, { shift: t });
      closeSheet(); toast('Зміну додано'); rerender();
    });
  });
}

function openSleepSetup() {
  const c = { ...SLEEP_DEFAULTS, notif: {}, ...(S.sleepCfg || {}) };
  const active = sleepActive();
  const notif = Object.fromEntries(NOTIFS.map(([k]) => [k, !(c.notif && c.notif[k] === false)]));
  const tIn = (k, label) => `<div class="field"><label>${label}</label><input type="time" data-c="${k}" value="${esc(c[k])}"></div>`;
  openSheet(`
    <h2>Режим сну</h2>
    <div class="amount-sub">4 рівні, кожен трохи раніше. Наступний відкриють 7 ранків у межах рівня. Якщо твої часи інші — зсунь, рівні перерахуються.</div>
    <div class="field-row">${tIn('curBed', 'Зараз засинаю')}${tIn('curWake', 'Зараз встаю')}</div>
    <div class="field-row">${tIn('tgtBed', 'Ціль: відбій')}${tIn('tgtWake', 'Ціль: підйом')}</div>
    <div class="field-row"><div class="field"><label>Старт</label><input type="date" data-start value="${esc(c.start || S.today)}"></div>
      <div class="field"><label>Скільки сну треба</label><select data-need>${[390, 420, 450, 480, 510, 540].map((m) => `<option value="${m}"${m === needOf(c) ? ' selected' : ''}>${fmtDur(m)}</option>`).join('')}</select></div></div>
    <div class="amount-sub">Перед ранньою зміною відбій зсунеться раніше, щоб поспати стільки. Нічні зміни й ранок після них не оцінюються.</div>
    <div class="sl-stages" data-prev></div>
    <div class="field"><label>${IBELL}Сповіщення</label></div>
    <div class="set-group">${NOTIFS.map(([k, l]) => `<div class="set-row"><div class="l"><b>${esc(l)}</b></div><button type="button" class="switch" role="switch" aria-checked="${notif[k]}" data-n="${k}" aria-label="${esc(l)}"></button></div>`).join('')}</div>
    <button class="btn primary block press" data-ok>${active ? 'Зберегти' : 'Почати програму'}</button>
    ${active ? '<button class="btn danger block press" data-off>Завершити програму</button>' : ''}
  `, (sheet) => {
    const val2 = (k) => sheet.querySelector(`[data-c="${k}"]`).value;
    const paint = () => {
      const cfg = {}; Object.keys(SLEEP_DEFAULTS).forEach((k) => { cfg[k] = val2(k); });
      sheet.querySelector('[data-prev]').innerHTML = stagesOf(cfg).map((s, i) => `<div class="sl-stage"><small>Рівень ${i + 1}</small><b>${s.wake}</b><span>${s.bed}</span></div>`).join('');
    };
    sheet.querySelectorAll('[data-c]').forEach((i) => i.addEventListener('input', paint));
    sheet.querySelectorAll('.switch').forEach((sw) => sw.addEventListener('click', () => sw.setAttribute('aria-checked', String(sw.getAttribute('aria-checked') !== 'true'))));
    paint();
    sheet.querySelector('[data-ok]').addEventListener('click', async () => {
      const patch = { active: true, start: sheet.querySelector('[data-start]').value || S.today, steps: S.sleepCfg ? S.sleepCfg.steps || [] : [],
        notif: Object.fromEntries([...sheet.querySelectorAll('[data-n]')].map((sw) => [sw.dataset.n, sw.getAttribute('aria-checked') === 'true'])),
        melatonin: false,
        need: Number(sheet.querySelector('[data-need]').value) || needOf(null) };
      for (const k of Object.keys(SLEEP_DEFAULTS)) { const v = val2(k); if (!isTime(v)) { toast('Заповни всі часи'); return; } patch[k] = v; }
      if (S.sleepCfg && S.sleepCfg.start !== patch.start) patch.steps = [];
      const first = !active;
      await saveSleepCfg(patch);
      await ensureSleepHabits();
      if (first && !S.tasks.some((t) => t.title.startsWith('Записатися до Hausarzt'))) {
        await saveTask({ title: 'Записатися до Hausarzt → направлення до Schlafmediziner', date: S.today, note: 'Мелатонін — тільки після консультації.' });
      }
      closeSheet();
      toast(first ? 'Програму запущено' : 'Збережено');
      if (Object.values(patch.notif).some(Boolean)) ensureTaskPush().catch((e) => toast(e.message || 'Сповіщення не ввімкнено'));
      if (S.tab === 'sleep') rerenderAnimated(); else showTab('sleep');
    });
    sheet.querySelector('[data-off]')?.addEventListener('click', async () => {
      if (!confirm('Завершити програму? Звички сну зникнуть зі списку, журнал і ідеї залишаться.')) return;
      await saveSleepCfg({ active: false });
      for (const k of Object.keys(SLEEP_HABITS)) { const h = sleepHabit(k); if (h) await deleteHabit(h.id); }
      closeSheet(); toast('Програму завершено'); rerenderAnimated();
    });
  });
}






function todayAllDone() {
  const l = tasksOn(S.today);
  return l.length > 0 && l.every((t) => t.done) && carriedTasks().length === 0;
}


/* ================= Події ================= */
views.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-act]');
  if (!t) return;
  const act = t.dataset.act;
  if (act === 'settings') {
    openSettings();
  } else if (act === 'plan-day') {
    S.planDate = t.dataset.date;
    S.calOffset = monthsFromToday(S.planDate);
    rerenderAnimated();
  } else if (act === 'plan-open') {
    S.planDate = t.dataset.date;
    S.calOffset = monthsFromToday(S.planDate);
    if (S.tab === 'cal') { rerender(); return; } // у календарі — показуємо справи дня під ним
    showTab('day');
  } else if (act === 'cal-nav') {
    S.calOffset += Number(t.dataset.d);
    rerenderAnimated();
  } else if (act === 'late-toggle') {
    try { localStorage.setItem('lateOpen', lateOpen() ? '0' : '1'); } catch (err) { /* ок */ }
    rerender();
    currentView()?.querySelector('[data-act="late-toggle"]')?.focus({ preventScroll: true });
  } else if (act === 'task-toggle') {
    await toggleTask(t.dataset.id, t);
  } else if (act === 'task-note') {
    const task = S.tasks.find((x) => x.id === t.dataset.id);
    if (task) openTaskNoteSheet(task);
  } else if (act === 'shift-edit') {
    const sh = S.shifts.find((x) => x.id === t.dataset.id);
    if (sh) openWorkShiftSheet(sh);
  } else if (act === 'shift-add') {
    await ensurePlaces();
    openWorkShiftSheet(null, S.planDate >= S.today ? S.planDate : S.today);
  } else if (act === 'task-open') {
    if (Date.now() - holdFiredAt < 700) return; // щойно спрацювало довге натискання — це не тап
    const task = S.tasks.find((x) => x.id === t.dataset.id);
    if (task) openTaskInfoSheet(task);
  } else if (act === 'sleep-step') {
    const hb = habitById(t.dataset.id);
    if (!hb) return;
    const prevVal = val(hb.id, S.today);
    if (prevVal === 0 && sleepTap(hb, S.today)) return;
    await markSleepHabit(hb, S.today, nextVal(prevVal));
  } else if (act === 'sleep-setup') {
    openSleepSetup();
  } else if (act === 'sleep-score') {
    openSleepWrapped();
  } else if (act === 'sleep-week') {
    openWeekSheet();
  } else if (act === 'sleep-back') {
    const lv = Math.max(0, (sleepPlan()?.idx || 0) - 1);
    await setSleepLevel(lv);
    toast(`Тепер рівень ${lv + 1}`);
    rerenderAnimated();
  } else if (act === 'sleep-recover') {
    const left = Number(t.dataset.left) || 0;
    await saveSleepCfg({ recovery: { from: S.today, wake: t.dataset.w, total: left }, pauseUntil: '' });
    toast(`Відновлення: підйом о ${t.dataset.w}, далі раніше`);
    rerenderAnimated();
  } else if (act === 'sleep-recover-stop') {
    await saveSleepCfg({ recovery: null });
    toast('Відновлення зупинено');
    rerenderAnimated();
  } else if (act === 'sleep-pause') {
    await saveSleepCfg({ pauseUntil: addDays(S.today, DRIFT_PAUSE - 1) });
    toast(`Добре, ${DRIFT_PAUSE} днів без перевірки`);
    rerenderAnimated();
  } else if (act === 'sleep-unpause') {
    await saveSleepCfg({ pauseUntil: '' });
    rerenderAnimated();
  } else if (act === 'sleep-drift-x') {
    try { localStorage.setItem('driftHide', addDays(S.today, 2)); } catch (err) { /* ок */ }
    rerender();
  } else if (act === 'sleep-noback') {
    try { localStorage.setItem('sleepBackAsked', t.dataset.w); } catch (err) { /* ок */ }
    rerender();
  } else if (act === 'sleep-nap') {
    openNapSheet(t.dataset.date || S.today);
  } else if (act === 'sleep-log') {
    openSleepLogSheet();
  } else if (act === 'sleep-shifts') {
    openShiftsSheet();
  } else if (act === 'sleep-ideas') {
    openIdeasListSheet();
  } else if (act === 'sleep-day') {
    openSleepDaySheet(t.dataset.date);
  } else if (act === 'sleep-shift') {
    openShiftSheet();
  } else if (act === 'sleep-idea') {
    openIdeasSheet(null, S.today);
  } else if (act === 'idea-open') {
    const idea = S.ideas.find((x) => x.id === t.dataset.id);
    if (idea) openIdeaEdit(idea);
  } else if (act === 'dismiss-install') {
    localStorage.setItem('installDismissed', '1');
    t.closest('.install').remove();
  } else if (act === 'install' && S.installPrompt) {
    S.installPrompt.prompt();
    S.installPrompt = null;
    t.closest('.install').remove();
  }
});

/* ===== Справа: тап — опис, довге натискання — редагування ===== */
const HOLD_MS = 450;
let hold = null;
let holdFiredAt = 0;
function cancelHold() {
  if (!hold) return;
  clearTimeout(hold.timer);
  hold.el.classList.remove('holding');
  hold = null;
}
views.addEventListener('pointerdown', (e) => {
  const el = e.target.closest('.tbody[data-act="task-open"]');
  if (!el || (e.pointerType === 'mouse' && e.button !== 0)) return;
  cancelHold();
  const id = el.dataset.id;
  el.classList.add('holding');
  hold = { el, x: e.clientX, y: e.clientY, timer: setTimeout(() => {
    const task = S.tasks.find((x) => x.id === id);
    cancelHold();
    if (!task) return;
    holdFiredAt = Date.now();
    try { navigator.vibrate?.(12); } catch (err) { /* ок */ }
    openTaskSheet(task);
  }, HOLD_MS) };
});
views.addEventListener('pointermove', (e) => {
  if (hold && Math.hypot(e.clientX - hold.x, e.clientY - hold.y) > 10) cancelHold(); // це прокрутка або свайп
});
['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => views.addEventListener(ev, cancelHold));
// без системного меню «Копіювати / Поділитися» при затисканні
views.addEventListener('contextmenu', (e) => { if (e.target.closest('.tbody[data-act="task-open"]')) e.preventDefault(); });

function openTaskInfoSheet(t) {
  const when = [relDay(t.date), timeRange(t)].filter(Boolean).join(' · ');
  const rem = remindAtOf(t);
  const rows = [
    rem ? `<div class="set-row"><div class="l"><b>${IBELL}Нагадування</b></div><span class="v">${esc(rem)}</span></div>` : '',
    t.rule ? `<div class="set-row"><div class="l"><b>${IREPEAT}Повторюється</b></div></div>` : '',
  ].join('');
  openSheet(`
    <h2>${t.important ? '<i class="impdot" aria-label="Важливе"></i>' : ''}${esc(t.title)}</h2>
    <div class="amount-sub">${esc(when)} · <b class="${t.done ? 'ok' : ''}">${t.done ? 'Виконано' : 'Ще не виконано'}</b></div>
    ${rows ? `<div class="set-group">${rows}</div>` : ''}
    ${t.note ? `<div class="habit-note-box task-info-note">${INOTE}<span>${esc(t.note)}</span></div>` : ''}
    ${t.doneNote ? `<div class="field"><label>Як пройшло</label><button type="button" class="note-item glass" data-result><span>${esc(t.doneNote)}</span></button></div>` : ''}
    <div class="stack-actions">
      <button class="btn primary block press" data-toggle>${t.done ? 'Зняти позначку' : 'Виконано'}</button>
      <button class="btn block glass press" data-edit>Змінити</button>
    </div>
    <div class="hint">Затисни справу в списку, щоб одразу змінити її</div>
  `, (sheet) => {
    sheet.querySelector('[data-edit]').addEventListener('click', () => { closeSheet(); setTimeout(() => openTaskSheet(t), 250); });
    sheet.querySelector('[data-result]')?.addEventListener('click', () => { closeSheet(); setTimeout(() => openTaskNoteSheet(t), 250); });
    sheet.querySelector('[data-toggle]').addEventListener('click', (e) => {
      closeSheet();
      const rowBtn = currentView()?.querySelector(`.tcheck[data-id="${t.id}"]`);
      toggleTask(t.id, rowBtn || e.currentTarget);
    });
  });
}

/* ===== Свайпи вбік =====
   по смужці тижня — сусідній тиждень, по календарю — сусідній місяць, деінде — сусідня вкладка.
   Слухачі пасивні: вертикальна прокрутка лишається за браузером. */
let swipe = null;
views.addEventListener('touchstart', (e) => {
  if (e.touches.length !== 1) { swipe = null; return; }
  const t = e.touches[0];
  swipe = { x: t.clientX, y: t.clientY, at: Date.now(), axis: '', target: e.target };
}, { passive: true });
views.addEventListener('touchmove', (e) => {
  if (!swipe || swipe.axis) return;
  const t = e.touches[0];
  const dx = t.clientX - swipe.x, dy = t.clientY - swipe.y;
  if (Math.hypot(dx, dy) > 12) swipe.axis = Math.abs(dx) > Math.abs(dy) * 1.3 ? 'x' : 'y';
}, { passive: true });
views.addEventListener('touchend', (e) => {
  const s = swipe;
  swipe = null;
  if (!s || s.axis !== 'x') return;
  const t = e.changedTouches[0];
  const dx = t.clientX - s.x;
  if (Math.abs(dx) < 50 || Date.now() - s.at > 800) return;
  const dir = dx < 0 ? 1 : -1; // вліво — далі
  if (s.target.closest('input, textarea, .schart')) return;
  if (s.target.closest('.pstrip')) {
    S.planDate = addDays(S.planDate, 7 * dir);
    S.calOffset = monthsFromToday(S.planDate);
    slideRerender('.pstrip', dir);
  } else if (s.target.closest('.calcard')) {
    S.calOffset += dir;
    slideRerender('.calcard', dir);
  } else {
    const i = TABS.indexOf(S.tab) + dir;
    if (i < 0 || i >= TABS.length) return;
    if (TABS[i] !== 'sleep' && S.tab === 'sleep') { S.planDate = S.today; S.calOffset = 0; }
    showTab(TABS[i], { dir });
  }
}, { passive: true });
views.addEventListener('touchcancel', () => { swipe = null; }, { passive: true });
function slideRerender(sel, dir) {
  rerender();
  const box = currentView()?.querySelector(sel);
  if (!box || reduceMotion()) return;
  box.classList.add(dir > 0 ? 'slide-l' : 'slide-r');
  box.addEventListener('animationend', () => box.classList.remove('slide-l', 'slide-r'), { once: true });
}

document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
  M.tabBounce(b.querySelector('svg'));
  if (S.tab === b.dataset.tab) { currentView()?.scrollTo({ top: 0, behavior: 'smooth' }); return; }
  if (b.dataset.tab !== 'sleep') { S.planDate = S.today; S.calOffset = 0; }
  showTab(b.dataset.tab);
}));
window.addEventListener('resize', () => { moveIndicator(); });
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); S.installPrompt = e; if (S.tab === 'day') rerender(); });

// Новий день: коли повернувся в застосунок або він просто відкритий опівночі (Mac, проєктор)
function rollDay() {
  const now = todayKey();
  if (now === S.today) return false;
  if (S.planDate === S.today) S.planDate = now;
  S.today = now;
  ruleHorizon = '';
  generateInstances().then(rerenderAnimated).then(maybeAskSleep);
  return true;
}
let midnightTimer = 0;
function armMidnight() {
  clearTimeout(midnightTimer);
  const n = new Date();
  const next = new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1, 0, 0, 5);
  midnightTimer = setTimeout(() => { rollDay(); armMidnight(); }, next - n);
}
armMidnight();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  armMidnight(); // таймери в сні можуть «заснути» разом із пристроєм
  if (!rollDay()) maybeAskSleep();
});

function onServerMerge() {
  loadState().then(generateInstances).then(() => rerender());
}

onSyncStatus((s) => {
  S.sync = s;
  document.querySelectorAll('[data-sync-dot]').forEach((d) => { d.className = syncDotClass(); });
  document.querySelectorAll('[data-sync-text]').forEach((d) => { d.textContent = syncText(); });
});

/* ================= Старт ================= */
async function start() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
    // Нова версія застосунку встановилась — перезапускаємось одразу, а не при наступному відкритті.
    // Якщо відкрите вікно (щось редагується) — після того, як застосунок згорнуть.
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloading) return;
      const reload = () => { if (!reloading) { reloading = true; location.reload(); } };
      if (!document.querySelector('#sheet-root .sheet-wrap')) reload();
      else document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') reload(); });
    });
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data && (e.data.type === 'open-today' || e.data.type === 'open-tab')) {
        const tab = tabOf(e.data.tab);
        if (tab !== 'sleep') S.planDate = S.today;
        showTab(tab);
      }
    });
  }
  requestPersistence();
  await loadState();
  await generateInstances();
  showTab(tabOf(new URLSearchParams(location.search).get('tab')));
  turnOffHabitReminder();
  initSync(onServerMerge);
  // свій графік — після першої синхронізації, щоб не дублювати зміни з іншого пристрою
  setTimeout(() => { seedShifts().catch(() => {}); }, 2500);
  maybeShowIntro();
  if (S.habits.some((h) => h.sleep)) ensureSleepHabits().then(() => rerender()).catch(() => {});
  setTimeout(maybeAskSleep, 1200);
}
start();
