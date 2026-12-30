// «Режим сну» — чиста логіка без DOM. Її використовують і застосунок, і сервер (нагадування).

export const SLEEP_DEFAULTS = { curBed: '03:00', curWake: '11:00', tgtBed: '00:30', tgtWake: '08:00' };
// Готовий план для стандартних часів (03:00/11:00 → 00:30/08:00)
const TABLE = [['10:30', '02:30'], ['09:45', '02:00'], ['09:00', '01:15'], ['08:00', '00:30']];
export const STAGES = 4;
export const WAKE_GRACE = 15;      // «встав вчасно»: допуск +15 хв
export const CREATIVE_BEFORE = 45; // кінець творчості = відбій − 45 хв
export const COFFEE_LAST = '15:00';
export const NEED_DEFAULT = 450;   // скільки сну треба, хв (7 год 30 хв)
export const needOf = (cfg) => (cfg && Number.isInteger(cfg.need) && cfg.need >= 360 && cfg.need <= 600 ? cfg.need : NEED_DEFAULT);
export const NAP_LAST = '16:00';

export const NOTIFS = [
  ['wake', 'Підйом'],
  ['light', 'Вийди на світло (+5 хв)'],
  ['coffee', 'Кава — останній шанс (14:45)'],
  ['dim', 'Приглуш світло (відбій − 2 год)'],
  ['ideas', 'Час скинути ідеї'],
  ['bed', 'Відбій через 15 хв']
];

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const isTime = (s) => TIME_RE.test(s || '');
export const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
export const fromMin = (m) => {
  const x = ((Math.round(m) % 1440) + 1440) % 1440;
  return String(Math.floor(x / 60)).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0');
};
// відбій рахуємо «від вечора»: 00:30 = 24:30, щоб 23:30 → 00:30 був рухом на годину
const bedAbs = (t) => { const m = toMin(t); return m < 12 * 60 ? m + 1440 : m; };
const round5 = (m) => Math.round(m / 5) * 5;

// Підйом відносно цілі (хв): + пізніше, − раніше. Раніше більш ніж на 4 год — це вже не «рано», а збій
// (напр. «прокинувся о 00:00» при плані 09:25), тож рахуємо як відхилення.
export const EARLY_OK = 240;
export const wakeDeltaM = (w, t) => { const d = w - t; return d >= -EARLY_OK ? d : -d - EARLY_OK; };
export const wakeDelta = (wake, target) => wakeDeltaM(toMin(wake), toMin(target));
/** Скільки хвилин сну: однакові відбій і підйом — 0 (а не 24 год) */
export const nightMinutes = (bed, wake) => (isTime(bed) && bed === wake ? 0 : sleepMinutes(bed, wake));

const dayNum = (k) => { const [y, mo, d] = k.split('-').map(Number); return Math.round(Date.UTC(y, mo - 1, d) / 864e5); };
export const daysBetween = (a, b) => dayNum(b) - dayNum(a);

/** Етапи програми: [{wake, bed, creative}] × 4 */
export function stagesOf(cfg) {
  const c = { ...SLEEP_DEFAULTS, ...pick(cfg) };
  const isDefault = Object.keys(SLEEP_DEFAULTS).every((k) => c[k] === SLEEP_DEFAULTS[k]);
  const out = [];
  for (let i = 1; i <= STAGES; i++) {
    let wake, bed;
    if (isDefault) [wake, bed] = TABLE[i - 1];
    else {
      wake = fromMin(round5(toMin(c.curWake) + (toMin(c.tgtWake) - toMin(c.curWake)) * i / STAGES));
      bed = fromMin(round5(bedAbs(c.curBed) + (bedAbs(c.tgtBed) - bedAbs(c.curBed)) * i / STAGES));
    }
    out.push({ wake, bed, creative: fromMin(toMin(bed) - CREATIVE_BEFORE) });
  }
  return out;
}
function pick(cfg) {
  const o = {};
  for (const k of Object.keys(SLEEP_DEFAULTS)) if (cfg && isTime(cfg[k])) o[k] = cfg[k];
  return o;
}

// ---------- рівні й адаптація ----------
export const LEVEL_DAYS = 7;       // стільки ранків у межах рівня відкривають наступний
export const ADAPT_MAX = 90;       // план відступає від рівня не більше ніж на стільки хвилин
const ADAPT_LOOK = 5;              // дивимось на останні 5 днів…
const ADAPT_N = 3;                 // …і беремо з них до 3 записаних ранків
const median = (a) => { const x = [...a].sort((m, n) => m - n), h = x.length >> 1; return x.length % 2 ? x[h] : (x[h - 1] + x[h]) / 2; };

/**
 * Проходить програму день за днем. at(date) — стан на ранок date (дати — лише за зростанням):
 *  idx — рівень (0…3), got — зараховані ранки, offset — на скільки хвилин план сьогодні мʼякший за рівень.
 * Ранок зараховано, якщо підйом не пізніше часу САМОГО РІВНЯ + 15 хв (не помʼякшеного плану), тому послаблення не наближає наступний рівень.
 * Один зрив прогрес не скидає, два поспіль (або два незаписані дні) — скидають. Ранок після нічної зміни не рахується.
 * cfg.steps: [{from, lvl}] — рівень, вибраний вручну з певної дати.
 */
function walker(cfg, days) {
  if (!cfg || !cfg.active || !cfg.start) return null;
  const stages = stagesOf(cfg);
  const steps = new Map((cfg.steps || []).map((x) => [x.from, x.lvl]));
  let d = cfg.start, n = 0, idx = 0, got = 0, miss = 0, recent = [];
  // Режим відновлення: cfg.recovery = {from, wake}. Підйом — якір: кожен вдалий ранок −15 хв (−30, поки до плану > 2 год)
  const R = cfg.recovery && cfg.recovery.from && isTime(cfg.recovery.wake) ? cfg.recovery : null;
  let rec = null, recDone = '';
  const enter = () => {
    if (steps.has(d)) { idx = Math.min(STAGES - 1, Math.max(0, steps.get(d))); got = 0; miss = 0; }
    if (R && d === R.from && !recDone) rec = Math.max(toMin(stages[idx].wake), toMin(R.wake));
  };
  const feed = (r) => {
    if (r && r.recover) return;
    if (rec != null) {
      const lvl = toMin(stages[idx].wake);
      // У відновленні ранній підйом — це мета, тож «раніше на 7 год» теж успіх (не збій, як у wakeDeltaM).
      // Відсікаємо лише явно хибні записи: підйом до 04:00.
      const w = r && isTime(r.wake) ? toMin(r.wake) : null;
      const ok = w != null && w >= RECOVER_EARLIEST && w - rec <= WAKE_GRACE;
      // ранок дня старту рахуємо, лише якщо він помітно раніше якоря (якір і так узято з реальних підйомів)
      if (d === R.from && !(ok && w < rec - WAKE_GRACE)) return;
      // вдалий ранок: якір −30/−15 хв, а якщо реально встав ще раніше — якір одразу переїжджає на цей час
      if (ok) rec = Math.max(lvl, Math.min(rec - (rec - lvl > 120 ? RECOVER_FAST : RECOVER_STEP), round5(w)));
      if (rec <= lvl) { rec = null; recDone = d; recent = []; }
      return;
    }
    const lvl = toMin(stages[idx].wake);
    const ok = !!(r && isTime(r.wake)) && wakeDeltaM(toMin(r.wake), Math.max(lvl, isTime(r.shift) ? toMin(r.shift) : 0)) <= WAKE_GRACE;
    // медіана з трьох: один вимушений ранній підйом (чи один зрив) план не зрушить
    if (r && isTime(r.wake) && wakeDeltaM(toMin(r.wake), lvl) >= -EARLY_OK) { recent.push({ n, wake: toMin(r.wake) }); recent = recent.slice(-ADAPT_N); }
    if (ok) { got = Math.min(LEVEL_DAYS, got + 1); miss = 0; } else if (++miss >= 2) got = 0;
    if (got >= LEVEL_DAYS && idx < STAGES - 1) { idx++; got = 0; miss = 0; }
  };
  enter();
  return {
    at(date) {
      if (date < cfg.start) return null;
      while (d < date) { feed(days && days[d]); d = nextDate(d); n++; enter(); }
      const late = recent.filter((x) => n - x.n <= ADAPT_LOOK).map((x) => Math.max(0, x.wake - toMin(stages[idx].wake)));
      const drift = late.length ? Math.round(median(late)) : 0;
      const base = { week: Math.floor(n / 7), idx, got, drift, stage: stages[idx], recDone };
      // під час відновлення план = поточна точка відновлення (може бути далі за ADAPT_MAX)
      if (rec != null) {
        const left = rec - toMin(stages[idx].wake);
        return { ...base, offset: left, recovery: { left, mornings: recoverMornings(left), from: R.from } };
      }
      return { ...base, offset: drift > WAKE_GRACE ? Math.min(ADAPT_MAX, round5(drift / 2)) : 0 };
    }
  };
}
export const RECOVER_STEP = 15, RECOVER_FAST = 30, RECOVER_EARLIEST = 240;
/** Скільки вдалих ранків до плану, якщо лишилось left хв */
export function recoverMornings(left) {
  let n = 0;
  for (let m = left; m > 0; n++) m -= m > 120 ? RECOVER_FAST : RECOVER_STEP;
  return n;
}

// ---------- зрив режиму ----------
export const DRIFT_LATE = 45;   // ранок «зірвався», якщо підйом пізніше рівня на стільки хв
export const DRIFT_NEED = 3;    // …стільки таких ранків…
export const DRIFT_LOOK = 5;    // …з останніх стількох записаних
export const DRIFT_SCORE = 2;   // або тижнева оцінка впала на стільки балів
export const DRIFT_PAUSE = 5;   // «Це свідомо» — пауза на стільки днів
/**
 * Чи збивається режим на дату (дивимось на ранки до неї включно).
 * {on, late, of, lateMin (медіана запізнення), start (з чого почати відновлення), scoreDrop, reason} | null
 */
export function driftOn(cfg, days, date) {
  if (!cfg || !cfg.active || !cfg.start || date < cfg.start) return null;
  if (cfg.pauseUntil && date <= cfg.pauseUntil) return null;
  const w = walker(cfg, days), now = w.at(date);
  if (!now || now.recovery) return null;
  const marks = [];
  for (let d = date, i = 0; i < 14 && marks.length < DRIFT_LOOK && d >= cfg.start; d = prevDate(d), i++) {
    const r = days && days[d];
    if (!r || r.recover || r.night) continue;
    if (r.nosleep && !isTime(r.wake)) { marks.push({ d, late: true, wake: null, by: null }); continue; }
    if (!isTime(r.wake)) continue;
    if (isTime(r.shift) && wakeDelta(r.wake, r.shift) <= WAKE_GRACE) { marks.push({ d, late: false }); continue; }
    const lvl = toMin(stagesOf(cfg)[stageOn(cfg, d, days).idx].wake);
    const by = wakeDeltaM(toMin(r.wake), lvl);
    const dur = nightMinutes(r.bed, r.wake);
    if (dur != null && dur < SHORT_NIGHT) { marks.push({ d, late: true, wake: null, by: null }); continue; }
    marks.push({ d, late: by >= DRIFT_LATE, wake: toMin(r.wake), by });
  }
  const late = marks.filter((m) => m.late);
  const a = scoreOn(cfg, days, date), b = scoreOn(cfg, days, addDaysK(date, -7));
  const scoreDrop = a.score != null && b.score != null ? Math.round((b.score - a.score) * 10) / 10 : 0;
  const byLate = late.length >= DRIFT_NEED, byScore = scoreDrop >= DRIFT_SCORE;
  if (!byLate && !byScore) return null;
  const bys = late.filter((m) => m.by != null).map((m) => m.by);
  const lateMin = bys.length ? Math.round(median(bys)) : 0;
  const wakes = late.filter((m) => m.wake != null && m.by >= 0).map((m) => m.wake);
  // старт відновлення — як ти реально встаєш зараз (медіана), але не раніше рівня
  const lvlNow = toMin(now.stage.wake);
  const startMin = wakes.length ? Math.max(lvlNow, round5(median(wakes))) : lvlNow + now.offset;
  return { on: true, late: late.length, of: marks.length, lateMin, scoreDrop, reason: byLate ? 'late' : 'score',
    offset: now.offset, start: fromMin(startMin), left: startMin - lvlNow, mornings: recoverMornings(startMin - lvlNow) };
}
const fmtDur = (m) => `${Math.floor(m / 60)} год${m % 60 ? ' ' + (m % 60) + ' хв' : ''}`;
const addDaysK = (k, n) => { let d = k; for (let i = 0; i < Math.abs(n); i++) d = n < 0 ? prevDate(d) : nextDate(d); return d; };

/** Рівень на ранок дати; null — програма ще не почалась / вимкнена */
export function stageOn(cfg, date, days) {
  const w = walker(cfg, days), s = w && w.at(date);
  return s ? { week: s.week, idx: s.idx, got: s.got } : null;
}

/**
 * План на дату: часи рівня, помʼякшені за останніми ночами (offset), + рання зміна (свій час підйому).
 * Відбій рахується від завтрашнього підйому: якщо завтра рання зміна і за етапом сну не вистачить,
 * відбій зсувається раніше (підйом − скільки сну треба). Нічна зміна (night) і день після неї (recover) — без оцінки.
 */
export function planOn(cfg, days, date) {
  const w = walker(cfg, days), st = w && w.at(date);
  return st ? planFrom(cfg, days, date, st) : null;
}
function planFrom(cfg, days, date, { stage, ...st }) {
  const s = { wake: fromMin(toMin(stage.wake) + st.offset), bed: fromMin(toMin(stage.bed) + st.offset) };
  // у відновленні відбій — від якоря підйому мінус скільки сну треба (а не відбій рівня + весь зсув:
  // інакше при якорі 14:00 відбій їхав на 08:20 і ночі лишалось 5 год 40 хв)
  if (st.recovery) s.bed = fromMin(Math.floor((toMin(s.wake) - needOf(cfg)) / 5) * 5);
  const day = (days && days[date]) || {};
  const shift = isTime(day.shift) ? day.shift : '';
  const night = !!day.night, recover = !!day.recover;
  let bed = s.bed, early = false, nextWake = '';
  const nd = days && days[nextDate(date)];
  if (!night && nd && isTime(nd.shift) && !nd.recover) {
    const latest = toMin(nd.shift) + 1440 - needOf(cfg);
    if (bedAbs(s.bed) > latest) { bed = fromMin(Math.floor(latest / 5) * 5); early = true; }
    nextWake = nd.shift;
  }
  return { ...st, levelWake: stage.wake, levelBed: stage.bed, bed, creative: fromMin(toMin(bed) - CREATIVE_BEFORE), stageBed: s.bed,
    planWake: s.wake, wake: shift || s.wake, shift, early, nextWake, night, recover };
}

/**
 * Робочі зміни → ранній підйом. shiftWakes: { 'YYYY-MM-DD': 'HH:MM' } (підйом, порахований із зміни).
 * Береться, лише якщо він раніше за запланований підйом; ручна «рання зміна» з журналу сну має перевагу.
 * nights: дати нічних змін → та ніч (night) і наступний ранок (recover) без оцінки.
 */
export function withShiftWakes(cfg, days, shiftWakes, nights = []) {
  const out = { ...(days || {}) };
  for (const d of nights || []) {
    out[d] = { ...(out[d] || {}), date: d, night: true };
    const n = nextDate(d);
    out[n] = { ...(out[n] || {}), date: n, recover: true };
  }
  // за зростанням дат: план кожного дня залежить від попередніх
  const w = walker(cfg, out);
  for (const [date, wake] of Object.entries(shiftWakes || {}).sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (!isTime(wake)) continue;
    if (out[date] && (isTime(out[date].shift) || out[date].recover)) continue;
    const st = w && w.at(date);
    if (!st || toMin(wake) >= toMin(st.stage.wake) + st.offset) continue;
    out[date] = { ...(out[date] || {}), date, shift: wake, auto: true };
  }
  return out;
}

const EVENING = new Set(['dim', 'ideas', 'bed']);

/** Сповіщення на сьогодні: [{key, at, title, body}] */
export function sleepNotifs(plan, cfg) {
  if (!plan) return [];
  const need = needOf(cfg);
  const dur = `${Math.floor(need / 60)} год${need % 60 ? ' ' + (need % 60) + ' хв' : ''}`;
  const all = [
    { key: 'wake', at: plan.wake, title: 'Час вставати', body: `Підйом за планом — ${plan.wake}. Одразу на світло.` },
    { key: 'light', at: fromMin(toMin(plan.wake) + 5), title: 'Вийди на світло', body: '20 хвилин денного світла — так сон зсувається швидше.' },
    { key: 'coffee', at: '14:45', title: 'Кава — останній шанс', body: 'Після 15:00 уже без кави.' },
    { key: 'dim', at: fromMin(toMin(plan.bed) - 120), title: plan.early ? 'Завтра рання зміна' : 'Приглуш світло',
      body: plan.early ? `Підйом о ${plan.nextWake}. Відбій сьогодні о ${plan.bed}, щоб поспати ${dur}. Приглуш світло.` : 'До відбою 2 години: тепле світло, Night Shift.' },
    { key: 'ideas', at: plan.creative, title: 'Час скинути ідеї', body: '5 хвилин — запиши все в «Нічні ідеї», далі тільки спокійні справи.' },
    { key: 'bed', at: fromMin(toMin(plan.bed) - 15), title: 'Відбій через 15 хв',
      body: plan.early ? `Лягай о ${plan.bed} — завтра підйом о ${plan.nextWake}.` : `Лягай о ${plan.bed}.` }
  ];
  return all.filter((n) => !(plan.night && EVENING.has(n.key)) && !(plan.recover && (n.key === 'wake' || n.key === 'light')));
}

/**
 * Які сповіщення надіслати зараз (крон кожні ~15 хв).
 * local: {date, minutes}; sent: {key: timestampMs}; now: ms
 */
export function dueSleep(cfg, days, local, sent = {}, now = Date.now()) {
  // вечірні сповіщення після півночі належать до плану вчорашньої ночі
  const today = planOn(cfg, days, local.date);
  const prev = planOn(cfg, days, prevDate(local.date));
  const list = [
    ...sleepNotifs(today, cfg).filter((n) => !(EVENING.has(n.key) && toMin(n.at) < 720)),
    ...sleepNotifs(prev, cfg).filter((n) => EVENING.has(n.key) && toMin(n.at) < 720)
  ];
  const on = cfg.notif || {};
  // зрив режиму — один пуш у час «приглуш світло», не частіше ніж раз на 3 дні
  const dr = today && !today.night && on.drift !== false ? driftOn(cfg, days, local.date) : null;
  if (dr && !(sent.drift && now - sent.drift < 3 * 864e5)) {
    const why = dr.reason === 'late' ? `${dr.late} з ${dr.of} ранків підйом пізніше плану${dr.lateMin ? ' на ~' + fmtDur(dr.lateMin) : ''}.` : 'Оцінка за тиждень помітно впала.';
    list.push({ key: 'drift', at: fromMin(toMin(today.bed) - 120), title: 'Режим зʼїжджає', body: why + ' Відкрий «Сон» — можна ввімкнути відновлення.', long: true });
  }
  // відновлення завершилось — привітати на ранок
  if (today && today.recDone && today.recDone >= prevDate(local.date) && !(sent.recdone && now - sent.recdone < 3 * 864e5)) {
    list.push({ key: 'recdone', at: fromMin(toMin(today.wake) + 5), title: 'Режим відновлено', body: `Підйом знову за планом — ${today.levelWake}. Тримай!`, long: true });
  }
  const out = list.filter((n) => {
    if (on[n.key] === false) return false;
    const diff = (local.minutes - toMin(n.at) + 1440) % 1440;
    if (!(diff <= 25 || diff >= 1440 - 7)) return false;
    return n.long || !(sent[n.key] && now - sent[n.key] < 3 * 3600e3);
  });
  // «світло» не шлемо разом із «підйомом» — воно прийде наступним запуском
  return out.some((n) => n.key === 'wake') ? out.filter((n) => n.key !== 'light') : out;
}
export function nextDate(k) {
  const [y, m, d] = k.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}
export function prevDate(k) {
  const [y, m, d] = k.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d - 1));
  return t.toISOString().slice(0, 10);
}

/** Тривалість сну в хвилинах: відбій (напередодні) → підйом */
export function sleepMinutes(bed, wake) {
  if (!isTime(bed) || !isTime(wake)) return null;
  let d = toMin(wake) - toMin(bed);
  if (d <= 0) d += 1440;
  return d > 20 * 60 ? null : d;
}

// ---------- денний сон ----------
// days[date].naps: [{at: 'HH:MM', min}] — на оцінку режиму не впливає, лише на «сон за добу»
export const NAP_MIN = 5, NAP_MAX = 360, NAPS_PER_DAY = 4;
export const NAP_GROUP = 5;        // стільки вечорів треба в кожній групі, щоб порівнювати
export function cleanNaps(list) {
  return (Array.isArray(list) ? list : [])
    .filter((n) => n && isTime(n.at) && Number.isInteger(n.min) && n.min >= NAP_MIN && n.min <= NAP_MAX)
    .slice(0, NAPS_PER_DAY).map((n) => ({ at: n.at, min: n.min })).sort((a, b) => (a.at < b.at ? -1 : 1));
}
export const napMinutes = (r) => cleanNaps(r && r.naps).reduce((s, n) => s + n.min, 0);
/** Тривалість від «заснув» до «прокинувся» (може бути через північ); null — не схоже на денний сон */
export function napLength(from, to) {
  if (!isTime(from) || !isTime(to)) return null;
  const m = (toMin(to) - toMin(from) + 1440) % 1440;
  return m >= NAP_MIN && m <= NAP_MAX ? m : null;
}
/** Чи перетинається новий сон із уже записаними того ж дня */
export function napOverlaps(list, at, min) {
  const a = toMin(at);
  return cleanNaps(list).some((n) => { const b = toMin(n.at); return a < b + n.min && b < a + min; });
}
/** Пізній — закінчився після 16:00 (сон посеред ночі не рахуємо) */
export const napIsLate = (n) => toMin(n.at) >= 300 && toMin(n.at) + n.min > toMin(NAP_LAST);
/**
 * Чи лягаєш пізніше після пізнього денного сну: різниця медіан відбою, хв (+ пізніше).
 * Рахуємо від першого записаного денного сну: раніше «немає запису» не означає «не спав».
 */
export function napEffect(days, to, look = 60) {
  const late = [], rest = [];
  const first = Object.keys(days || {}).filter((d) => cleanNaps(days[d].naps).length).sort()[0];
  if (!first) return null;
  for (let i = 1, d = prevDate(to); i <= look && d >= first; i++, d = prevDate(d)) {
    const day = days[d] || {}, next = days[nextDate(d)] || {};
    if (day.night || day.recover || !isTime(next.bed)) continue;
    (cleanNaps(day.naps).some(napIsLate) ? late : rest).push(bedAbs(next.bed));
  }
  if (late.length < NAP_GROUP || rest.length < NAP_GROUP) return null;
  return { diff: Math.round(median(late) - median(rest)), late: late.length, rest: rest.length };
}

// ---------- оцінка режиму 1–10 ----------
export const SCORE_MIN = 3;        // менше записаних ночей — оцінки ще немає
const SCORE_ZERO = 180;            // запізнення на 3 год і більше — нуль за цю частину
const part = (late) => (late <= WAKE_GRACE ? 1 : Math.max(0, 1 - (late - WAKE_GRACE) / (SCORE_ZERO - WAKE_GRACE)));

// Оцінка ночі = підйом 45% + відбій 25% + тривалість сну 30% (є лише те, що записано — ваги перераховуються).
// Тривалість: повний бал від норми −30 хв до норми +1,5 год; менше — до нуля на 4 год; пересип знижує мʼякше.
// Сну менше 3 год — оцінка не вище 2: вчасний підйом після безсонної ночі не робить її хорошою.
export const SHORT_NIGHT = 180, SHORT_CAP = 2;
const W = { wake: 0.45, bed: 0.25, dur: 0.30 };
export function durPart(dur, need) {
  if (dur == null) return null;
  const lo = need - 30, hi = need + 90;
  if (dur < lo) return Math.max(0, (dur - 240) / (lo - 240));
  if (dur > hi) return 1 - 0.5 * Math.min(1, (dur - hi) / 240);
  return 1;
}
/** Одна ніч: підйом, відбій і тривалість проти плану. null — не записано або після нічної зміни. nosleep — 1. */
export function nightScore(cfg, days, date) {
  const r = days && days[date];
  const p = planOn(cfg, days, date);
  if (!p || p.recover || !r) return null;
  // «Не спав»: ніч без сну — найнижча оцінка, часів немає
  if (r.nosleep && !isTime(r.wake)) return { date, score: 1, wakeLate: null, bedLate: null, dur: 0, nosleep: true };
  if (!isTime(r.wake)) return null;
  const wakeLate = Math.max(0, wakeDelta(r.wake, p.wake));
  const prev = planOn(cfg, days, prevDate(date));
  const bedLate = prev && !prev.night && isTime(r.bed) ? Math.max(0, bedAbs(r.bed) - bedAbs(prev.bed)) : null;
  const dur = nightMinutes(r.bed, r.wake);
  const parts = [[W.wake, part(wakeLate)], [W.bed, bedLate == null ? null : part(bedLate)], [W.dur, durPart(dur, needOf(cfg))]].filter((x) => x[1] != null);
  const sum = parts.reduce((a, x) => a + x[0], 0);
  let score = 1 + 9 * parts.reduce((a, x) => a + x[0] * x[1], 0) / sum;
  if (dur != null && dur < SHORT_NIGHT) score = Math.min(score, SHORT_CAP);
  return { date, score, wakeLate, bedLate, dur, short: dur != null && dur < SHORT_NIGHT };
}
/** Оцінка за 7 ночей, що закінчуються датою to: {score|null, nights, total, wakeLate, bedLate} */
export function scoreOn(cfg, days, to) {
  const list = [];
  let total = 0;
  for (let i = 0, d = to; i < 7; i++, d = prevDate(d)) {
    if (!cfg || d < cfg.start || (days && days[d] && days[d].recover)) continue;
    total++;
    const n = nightScore(cfg, days, d);
    if (n) list.push(n);
  }
  const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  return { score: list.length >= SCORE_MIN ? Math.round(avg(list.map((n) => n.score)) * 10) / 10 : null, nights: list, total,
    wakeLate: avg(list.filter((n) => n.wakeLate != null).map((n) => n.wakeLate)), bedLate: avg(list.filter((n) => n.bedLate != null).map((n) => n.bedLate)) };
}
