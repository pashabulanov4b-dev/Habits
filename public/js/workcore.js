// Робочі зміни — чиста логіка без DOM (використовують і застосунок, і сервер).
// Зміна зберігається серед справ з kind: 'shift'; робоче місце — окремий запис (p-…).

export const ABSENCES = {
  sick: 'Лікарняний',
  vacation: 'Відпустка',
  holiday: 'Свято'
};
export const PLACE_COLORS = ['#E8C77A', '#6FE3D3', '#B8B4FF', '#FF9F7A', '#8FD3FF', '#F2A7D8'];
export const PLACE_DEFAULTS = { commute: 20, breakMin: 30, weekly: 0 };
export const PREP_MIN = 60; // скільки часу на збори між підйомом і виходом

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const fromMin = (m) => {
  const x = ((Math.round(m) % 1440) + 1440) % 1440;
  return String(Math.floor(x / 60)).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0');
};
export const isShift = (t) => !!t && t.kind === 'shift';
export const isWork = (t) => isShift(t) && !t.absence && TIME_RE.test(t.time || '') && TIME_RE.test(t.endTime || '');

/** Тривалість зміни в хвилинах (нічна зміна через північ теж рахується) */
export function shiftMinutes(t) {
  if (!isWork(t)) return 0;
  let d = toMin(t.endTime) - toMin(t.time);
  if (d <= 0) d += 1440;
  return d;
}
/** Перерва, яку віднімаємо: якщо зміна довша за 6 год — перерва місця; довша за 9 год — щонайменше 45 хв (ArbZG) */
export function breakFor(t, place) {
  const d = shiftMinutes(t);
  const b = place && Number.isFinite(place.breakMin) ? place.breakMin : PLACE_DEFAULTS.breakMin;
  if (d > 9 * 60) return Math.max(b, b ? 45 : 0);
  if (d > 6 * 60) return b;
  return 0;
}
/** Оплачувані хвилини: тривалість мінус перерва */
export const paidMinutes = (t, place) => Math.max(0, shiftMinutes(t) - breakFor(t, place));

/** Коли виходити з дому і коли нагадати (за 10 хв до виходу) */
export function leaveAt(t, place) {
  if (!isWork(t)) return '';
  const c = place && Number.isFinite(place.commute) ? place.commute : PLACE_DEFAULTS.commute;
  return fromMin(toMin(t.time) - c);
}
export const remindForShift = (t, place) => (isWork(t) ? fromMin(toMin(leaveAt(t, place)) - 10) : '');

/** Нічна зміна: переходить через північ і закінчується після 02:00 — сон тієї ночі й підйом наступного ранку не оцінюємо */
export const isNightShift = (t) => isWork(t) && toMin(t.endTime) < toMin(t.time) && toMin(t.endTime) >= 120;

/** Підйом у день зміни: вихід мінус час на збори */
export function wakeForShift(t, place) {
  if (!isWork(t)) return '';
  return fromMin(Math.floor((toMin(leaveAt(t, place)) - PREP_MIN) / 5) * 5);
}

/** «7 год 30 хв» */
export function fmtHours(min) {
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  if (!h) return `${m} хв`;
  return m ? `${h} год ${m} хв` : `${h} год`;
}
/** «7,5» — коротко для підсумків */
export const hoursShort = (min) => String(Math.round(min / 6) / 10).replace('.', ',');

/** Підсумок за період: оплачувані хвилини, кількість змін, днів лікарняного/відпустки — по кожному місцю й разом */
export function summarize(shifts, places, from, to) {
  const byPlace = {};
  let total = 0, count = 0, sick = 0, vacation = 0;
  for (const t of shifts) {
    if (!isShift(t) || t.deleted || t.date < from || t.date > to) continue;
    if (t.absence === 'sick') { sick++; continue; }
    if (t.absence === 'vacation') { vacation++; continue; }
    if (!isWork(t)) continue;
    const p = places[t.place];
    const m = paidMinutes(t, p);
    total += m; count++;
    const k = t.place || '_';
    byPlace[k] = byPlace[k] || { minutes: 0, count: 0 };
    byPlace[k].minutes += m; byPlace[k].count++;
  }
  return { total, count, sick, vacation, byPlace };
}
