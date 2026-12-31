import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeRecords, changedSince, cleanMark, cleanHabit, cleanTask, cleanJournal } from '../api/_lib/merge.js';
import { isDue, buildMessage, localParts, dueTasks, taskMessage } from '../api/_lib/reminder.js';

const m = (habitId, date, value, updatedAt) => cleanMark({ habitId, date, value, updatedAt });

test('новіший запис перемагає, старіший ігнорується', () => {
  const existing = { 'h-abcd|2026-10-11': JSON.stringify({ ...m('h-abcd', '2026-10-11', 2, 200), sv: 1 }) };
  const w1 = mergeRecords(existing, [m('h-abcd', '2026-10-11', 1, 100)], (r) => r.k, 5);
  assert.deepEqual(w1, {});
  const w2 = mergeRecords(existing, [m('h-abcd', '2026-10-11', 1, 300)], (r) => r.k, 5);
  assert.equal(w2['h-abcd|2026-10-11'].value, 1);
  assert.equal(w2['h-abcd|2026-10-11'].sv, 5);
});

test('changedSince віддає тільки нові на сервері записи без поля sv', () => {
  const all = {
    a: JSON.stringify({ k: 'a', updatedAt: 1, sv: 10 }),
    b: { k: 'b', updatedAt: 1, sv: 50 } // Upstash може повертати вже розпарсений об'єкт
  };
  const out = changedSince(all, 20);
  assert.deepEqual(out, [{ k: 'b', updatedAt: 1 }]);
});

test('очищення відкидає сміття', () => {
  assert.equal(cleanMark({ habitId: '../x', date: '2026-10-11', value: 2 }), null);
  assert.equal(cleanMark({ habitId: 'h-abcd', date: '11.10', value: 2 }), null);
  assert.equal(cleanMark({ habitId: 'h-abcd', date: '2026-10-11', value: 9 }).value, 0);
  assert.equal(cleanHabit({ id: 'h-abcd', name: 'x'.repeat(200) }).name.length, 60);
});

test('кількість зберігається при синхронізації', () => {
  assert.equal(cleanMark({ habitId: 'h-abcd', date: '2026-10-11', value: 1, amount: 19 }).amount, 19);
  assert.equal(cleanMark({ habitId: 'h-abcd', date: '2026-10-11', value: 1, amount: -3 }).amount, null);
  assert.equal(cleanMark({ habitId: 'h-abcd', date: '2026-10-11', value: 2 }).amount, null);
  const h = cleanHabit({ id: 'h-abcd', name: 'Читання', kind: 'count', target: 20, minAmount: 1, unit: 'стор.' });
  assert.deepEqual([h.kind, h.target, h.minAmount, h.unit], ['count', 20, 1, 'стор.']);
  assert.equal(cleanHabit({ id: 'h-abcd', name: 'x', kind: 'evil' }).kind, 'check');
});

test('тижнева звичка: нагадування лише коли інакше не встигнути', () => {
  // 2026-10-11 — неділя. Спорт 3×/тиж, створено задовго до цього.
  const habits = { 'h-sport': { id: 'h-sport', name: 'Спорт', start: '2026-09-01', perWeek: 3 } };
  const mk = (...days) => Object.fromEntries(days.map((d) => ['h-sport|' + d, { value: 2 }]));
  // уже 3 рази цього тижня → не нагадуємо
  assert.equal(buildMessage(habits, mk('2026-10-05', '2026-10-07', '2026-10-09'), '2026-10-11'), null);
  // 2 рази, сьогодні останній день → треба сьогодні
  assert.match(buildMessage(habits, mk('2026-10-05', '2026-10-07'), '2026-10-11').body, /^Спорт/);
  // середа, ще жодного разу: треба 3, лишилось 5 днів → не нагадуємо
  assert.equal(buildMessage(habits, {}, '2026-10-07'), null);
  // п'ятниця, 0 разів: треба 3, лишилось 3 дні → нагадуємо
  assert.notEqual(buildMessage(habits, {}, '2026-10-09'), null);
  assert.equal(cleanHabit({ id: 'h-abcd', perWeek: 3 }).perWeek, 3);
  assert.equal(cleanHabit({ id: 'h-abcd', perWeek: 99 }).perWeek, 7);
});

test('часовий пояс рахується правильно', () => {
  const t = Date.UTC(2026, 9, 11, 18, 5); // 18:05 UTC = 20:05 у Берліні (літній час)
  assert.deepEqual(localParts(t, 'Europe/Berlin'), { date: '2026-10-11', minutes: 20 * 60 + 5 });
});

test('нагадування: вчасно, не двічі, не раніше', () => {
  const cfg = { enabled: true, subs: [{ endpoint: 'https://x' }], time: '20:00', tz: 'Europe/Berlin', lastSent: null };
  const at = (h, mi) => Date.UTC(2026, 9, 11, h - 2, mi);
  assert.equal(isDue(cfg, at(19, 50)).due, false);
  assert.equal(isDue(cfg, at(20, 7)).due, true);
  assert.equal(isDue({ ...cfg, lastSent: '2026-10-11' }, at(20, 7)).due, false);
  assert.equal(isDue(cfg, at(23, 30)).due, false);
});

test('текст нагадування: тільки невідмічені, нічого якщо все зроблено', () => {
  const habits = {
    'h-aaaa': { id: 'h-aaaa', name: 'Читання', start: '2026-10-01' },
    'h-bbbb': { id: 'h-bbbb', name: 'Спорт', start: '2026-10-01' },
    'h-cccc': { id: 'h-cccc', name: 'Старе', start: '2026-10-01', deleted: true }
  };
  const marks = { 'h-aaaa|2026-10-11': { value: 1 } };
  const msg = buildMessage(habits, marks, '2026-10-11');
  assert.equal(msg.title, 'Залишилось: 1 звичка');
  assert.match(msg.body, /^Спорт\./);
  const done = buildMessage(habits, { ...marks, 'h-bbbb|2026-10-11': { value: 2 } }, '2026-10-11');
  assert.equal(done, null);
});

test('завдання: очищення та синхронізація полів', () => {
  const t = cleanTask({ id: 't-abc123', title: 'Купити квитки', date: '2026-10-12', time: '09:30', remind: true, done: false, order: 1, updatedAt: 5 });
  assert.deepEqual([t.title, t.date, t.time, t.remind, t.done], ['Купити квитки', '2026-10-12', '09:30', true, false]);
  assert.equal(cleanTask({ id: 'h-abcd', date: '2026-10-12' }), null);
  assert.equal(cleanTask({ id: 't-abcd', date: 'завтра' }), null);
  assert.equal(cleanTask({ id: 't-abcd', date: '2026-10-12', time: '25:00', remind: true }).remind, false);
});

test('нагадування про завдання: за 15 хв, один раз, тільки з дзвіночком', () => {
  const tasks = {
    a: { id: 't-aaaa', title: 'Лікар', date: '2026-10-12', time: '09:30', remind: true },
    b: { id: 't-bbbb', title: 'Без дзвіночка', date: '2026-10-12', time: '09:30', remind: false },
    c: { id: 't-cccc', title: 'Зроблено', date: '2026-10-12', time: '09:30', remind: true, done: true },
    d: { id: 't-dddd', title: 'Завтра', date: '2026-10-13', time: '09:30', remind: true }
  };
  const at = (h, m) => ({ date: '2026-10-12', minutes: h * 60 + m });
  assert.deepEqual(dueTasks(tasks, at(9, 0)), []);
  assert.deepEqual(dueTasks(tasks, at(9, 15)).map((t) => t.id), ['t-aaaa']);
  assert.deepEqual(dueTasks(tasks, at(9, 20), { 't-aaaa': '2026-10-12 09:15' }), []);
  // змінили час — нагадає ще раз
  assert.equal(dueTasks({ a: { ...tasks.a, time: '10:00' } }, at(9, 45), { 't-aaaa': '2026-10-12 09:15' }).length, 1);
  assert.deepEqual([taskMessage(tasks.a).title, taskMessage(tasks.a).body], ['Лікар', 'Сьогодні о 09:30']);
  assert.equal(isDue({ enabled: true, daily: false, subs: [{}], time: '20:00', tz: 'UTC' }, Date.UTC(2026, 9, 12, 20, 5)).due, false);
});

test('проміжок часу і свій час нагадування', () => {
  const t = cleanTask({ id: 't-range1', title: 'Робота', date: '2026-10-12', time: '14:20', endTime: '18:00', remind: true, remindAt: '13:20' });
  assert.deepEqual([t.time, t.endTime, t.remindAt, t.remind], ['14:20', '18:00', '13:20', true]);
  // кінець раніше за початок — відкидаємо
  assert.equal(cleanTask({ id: 't-range2', date: '2026-10-12', time: '14:20', endTime: '10:00' }).endTime, '');
  // нагадування без часу завдання — можна
  const n = cleanTask({ id: 't-notime', title: 'Подзвонити', date: '2026-10-12', remind: true, remindAt: '11:00' });
  assert.deepEqual([n.time, n.remind, n.remindAt], ['', true, '11:00']);
  // стара версія застосунку: remind без remindAt → за 15 хв
  assert.equal(cleanTask({ id: 't-old111', date: '2026-10-12', time: '09:30', remind: true }).remindAt, '09:15');
  const at = (h, m) => ({ date: '2026-10-12', minutes: h * 60 + m });
  assert.equal(dueTasks({ n }, at(11, 2)).length, 1);
  assert.equal(dueTasks({ t }, at(13, 20)).length, 1);
  assert.equal(dueTasks({ t }, at(13, 0)).length, 0);
  assert.equal(taskMessage(t).body, 'Сьогодні о 14:20–18:00');
});

test('нотатки: до звички і до дня', () => {
  const h = cleanHabit({ id: 'h-note1', name: 'Спорт', note: 'Для спини', askNote: true });
  assert.deepEqual([h.note, h.askNote], ['Для спини', true]);
  assert.equal(cleanHabit({ id: 'h-note2', name: 'x' }).askNote, false);
  assert.equal(cleanMark({ habitId: 'h-note1', date: '2026-10-12', value: 2, note: 'Біг 5 км' }).note, 'Біг 5 км');
  assert.equal(cleanMark({ habitId: 'h-note1', date: '2026-10-12', value: 2, note: 'x'.repeat(900) }).note.length, 500);
  assert.equal(cleanMark({ habitId: 'h-note1', date: '2026-10-12', value: 2, note: 42 }).note, '');
});

test('нотатки до завдань', () => {
  const t = cleanTask({ id: 't-note1', title: 'Лікар', date: '2026-10-12', note: 'Взяти паспорт', askNote: true, doneNote: 'Все добре' });
  assert.deepEqual([t.note, t.askNote, t.doneNote], ['Взяти паспорт', true, 'Все добре']);
  const e = cleanTask({ id: 't-note2', title: 'x', date: '2026-10-12' });
  assert.deepEqual([e.note, e.askNote, e.doneNote], ['', false, '']);
});

test('щоденник: власні записи і позначка «в щоденнику»', () => {
  const j = cleanJournal({ id: 'j-abc123', date: '2026-10-15', text: 'Гарний день', createdAt: 1, updatedAt: 2 });
  assert.deepEqual([j.date, j.text, j.deleted], ['2026-10-15', 'Гарний день', false]);
  assert.equal(cleanJournal({ id: 't-abc123', date: '2026-10-15' }), null);
  assert.equal(cleanJournal({ id: 'j-abc123', date: 'вчора' }), null);
  assert.equal(cleanMark({ habitId: 'h-note1', date: '2026-10-12', value: 2, note: 'x', jAt: 77 }).jAt, 77);
  assert.equal(cleanMark({ habitId: 'h-note1', date: '2026-10-12', value: 2 }).jAt, 0);
  assert.equal(cleanTask({ id: 't-note1', date: '2026-10-12', doneNote: 'ok', jAt: 5 }).jAt, 5);
  assert.equal(cleanTask({ id: 't-imp1', date: '2026-10-12', important: 1 }).important, true);
  assert.equal(cleanTask({ id: 't-imp2', date: '2026-10-12' }).important, false);
});

import { stagesOf, stageOn, planOn, dueSleep, sleepMinutes, scoreOn, nightScore } from '../public/js/sleepcore.js';
import { cleanSleep } from '../api/_lib/merge.js';

test('режим сну: етапи за замовчуванням і перерахунок', () => {
  const st = stagesOf({});
  assert.deepEqual(st.map((s) => [s.wake, s.bed, s.creative]), [
    ['10:30', '02:30', '01:45'], ['09:45', '02:00', '01:15'], ['09:00', '01:15', '00:30'], ['08:00', '00:30', '23:45']]);
  // інші вхідні часи → рівномірно: 01:00/09:00 → 23:00/07:00
  const u = stagesOf({ curBed: '01:00', curWake: '09:00', tgtBed: '23:00', tgtWake: '07:00' });
  assert.deepEqual(u.map((s) => [s.wake, s.bed]), [['08:30', '00:30'], ['08:00', '00:00'], ['07:30', '23:30'], ['07:00', '23:00']]);
});

const logOf = (from, wakes) => Object.fromEntries(wakes.map((w, i) => { const d = new Date(Date.parse(from) + i * 864e5).toISOString().slice(0, 10); return [d, { date: d, wake: w || '' }]; }));

test('режим сну: рівень відкривають 7 ранків у межах рівня', () => {
  const cfg = { active: true, start: '2026-10-12' }; // рівень 1 — підйом 10:30
  assert.equal(stageOn(cfg, '2026-10-11'), null);
  // час сам по собі рівень не піднімає
  assert.deepEqual(stageOn(cfg, '2026-12-30', {}), { week: 11, idx: 0, got: 0 });
  const ok7 = logOf('2026-10-12', Array(7).fill('10:40'));
  assert.equal(stageOn(cfg, '2026-10-18', ok7).got, 6);
  assert.deepEqual(stageOn(cfg, '2026-10-19', ok7), { week: 1, idx: 1, got: 0 });
  // один зрив не скидає, але й не рахується; два поспіль — з нуля
  assert.equal(stageOn(cfg, '2026-10-18', logOf('2026-10-12', ['10:30', '10:30', '10:30', '13:00', '10:30', '10:30'])).got, 5);
  assert.equal(stageOn(cfg, '2026-10-18', logOf('2026-10-12', ['10:30', '10:30', '10:30', '13:00', '', '10:30'])).got, 1);
  // ранок у межах помʼякшеного плану, але не рівня, не зараховується
  assert.equal(stageOn(cfg, '2026-10-19', logOf('2026-10-12', Array(7).fill('11:30'))).got, 0);
  // рівень вручну
  const back = { ...cfg, steps: [{ from: '2026-10-21', lvl: 0 }] };
  assert.equal(stageOn(back, '2026-10-20', ok7).idx, 1);
  assert.equal(stageOn(back, '2026-10-21', ok7).idx, 0);
  const p = planOn(cfg, { '2026-10-13': { shift: '06:00' } }, '2026-10-13');
  assert.deepEqual([p.wake, p.planWake, p.bed], ['06:00', '10:30', '02:30']);
});

test('режим сну: план підлаштовується трохи й повертається до рівня', () => {
  const cfg = { active: true, start: '2026-10-12' };
  const plan = (w) => { const d = logOf('2026-10-12', w); const p = planOn(cfg, d, new Date(Date.parse('2026-10-12') + w.length * 864e5).toISOString().slice(0, 10)); return [p.wake, p.bed, p.offset]; };
  assert.deepEqual(plan(['11:30', '11:30', '11:30']), ['11:00', '03:00', 30]);   // половина запізнення
  assert.deepEqual(plan(['15:19', '14:20', '17:20']), ['12:00', '04:00', 90]);   // не більше 90 хв
  assert.deepEqual(plan(['10:30', '14:00', '10:35']), ['10:30', '02:30', 0]);    // один зрив план не рушить
  assert.deepEqual(plan(['14:00', '14:00', '14:00', '10:30', '10:30']), ['10:30', '02:30', 0]);
  assert.deepEqual(plan(['14:00', '', '', '', '', '', '']), ['10:30', '02:30', 0]); // старе забувається
});

test('режим сну: оцінка 1–10', () => {
  const cfg = { active: true, start: '2026-10-12' };
  const full = (w, b) => { const d = logOf('2026-10-12', Array(7).fill(w)); for (const r of Object.values(d)) r.bed = b; return d; };
  assert.equal(scoreOn(cfg, full('10:30', '02:30'), '2026-10-18').score, 10);
  // режим зірваний, але 9 год сну — лишається лише бал за тривалість
  assert.ok(scoreOn(cfg, full('18:00', '09:00'), '2026-10-18').score < 4);
  const few = logOf('2026-10-12', ['10:30', '10:30']);
  assert.equal(scoreOn(cfg, few, '2026-10-18').score, null);
  assert.equal(nightScore(cfg, few, '2026-10-12').score, 10);  // відбій не записано — лише підйом
  assert.equal(nightScore(cfg, { ...few, '2026-10-13': { wake: '15:00', recover: true } }, '2026-10-13'), null);
  // раніше за план — не штраф
  assert.equal(scoreOn(cfg, full('07:00', '23:00'), '2026-10-18').score, 10);
});

test('режим сну: сповіщення вчасно, один раз, вимикаються окремо', () => {
  const cfg = { active: true, start: '2026-10-12', notif: { coffee: false } };
  const at = (h, m) => ({ date: '2026-10-13', minutes: h * 60 + m });
  assert.deepEqual(dueSleep(cfg, {}, at(10, 33)).map((n) => n.key), ['wake']);
  assert.deepEqual(dueSleep(cfg, {}, at(10, 36), { wake: Date.now() }).map((n) => n.key), ['light']);
  assert.deepEqual(dueSleep(cfg, {}, at(14, 50)), []); // кава вимкнена
  assert.deepEqual(dueSleep(cfg, {}, at(0, 35)).map((n) => n.key), ['dim']); // відбій 02:30 → 00:30
  assert.deepEqual(dueSleep(cfg, {}, at(2, 16)).map((n) => n.key), ['bed']);
  assert.equal(sleepMinutes('02:30', '10:30'), 480);
  assert.equal(sleepMinutes('23:30', '07:00'), 450);
});

test('режим сну: очищення записів', () => {
  const c = cleanSleep({ id: 's-cfg', active: true, start: '2026-10-12', curBed: '03:00', notif: { coffee: false }, repeats: 2, steps: [{ from: '2026-10-20', lvl: 1 }, { from: 'x', lvl: 1 }, { from: '2026-10-21', lvl: 9 }] });
  assert.deepEqual(c.steps, [{ from: '2026-10-20', lvl: 1 }]);
  assert.deepEqual([c.active, c.curBed, c.notif.coffee, c.notif.wake, c.repeats], [true, '03:00', false, true, 2]);
  assert.equal(cleanSleep({ id: 's-d-2026-10-13', wake: '10:41', bed: '25:00' }).bed, '');
  assert.equal(cleanSleep({ id: 's-x' }), null);
  assert.equal(cleanSleep({ id: 's-i-abcd12', text: 'ідея', date: '2026-10-13' }).text, 'ідея');
  const med = cleanSleep({ id: 's-m-2027-01-01', min: 5.04, n: 2, junk: 1 });
  assert.deepEqual([med.kind, med.date, med.min, med.n, med.junk], ['med', '2027-01-01', 5, 2, undefined]);
  assert.equal(cleanSleep({ id: 's-m-2027-01-01', min: -3 }).min, 0);
  assert.equal(cleanSleep({ id: 's-m-bad' }), null);
});

test('повторювані завдання: правило і копії', () => {
  const r = cleanTask({ id: 't-rule123', title: 'Спортзал', date: '2026-10-16', time: '18:00', remind: true, remindAt: '17:45', repeat: [1, 3, 3, 9, 5] });
  assert.deepEqual(r.repeat, [1, 3, 5]);
  const c = cleanTask({ id: 't-rule123r20261016', date: '2026-10-16', rule: 't-rule123', time: '18:00', remind: true, remindAt: '17:45' });
  assert.equal(c.rule, 't-rule123');
  const at = { date: '2026-10-16', minutes: 17 * 60 + 46 };
  // нагадує тільки копія, не саме правило
  assert.deepEqual(dueTasks({ a: r, b: c }, at).map((t) => t.id), ['t-rule123r20261016']);
});

import { cleanPlace } from '../api/_lib/merge.js';
import { shiftMinutes, paidMinutes, leaveAt, remindForShift, wakeForShift, summarize } from '../public/js/workcore.js';
import { withShiftWakes } from '../public/js/sleepcore.js';

test('робочі зміни: очищення, години, перерва, нічна зміна', () => {
  const s = cleanTask({ id: 't-sh1234', kind: 'shift', place: 'p-kaffee', title: 'Kaffeesack', date: '2026-12-11', time: '09:00', endTime: '17:00' });
  assert.deepEqual([s.kind, s.place, s.absence, s.endTime], ['shift', 'p-kaffee', '', '17:00']);
  const night = cleanTask({ id: 't-sh9999', kind: 'shift', place: 'p-trink', date: '2026-12-11', time: '18:00', endTime: '01:00' });
  assert.equal(night.endTime, '01:00');
  assert.equal(cleanTask({ id: 't-x12345', date: '2026-12-11', time: '18:00', endTime: '01:00' }).endTime, ''); // звичайна справа — ні
  assert.equal(cleanTask({ id: 't-sick1', kind: 'shift', date: '2026-12-08', absence: 'sick' }).absence, 'sick');
  assert.equal(cleanTask({ id: 't-plain1', date: '2026-12-08', absence: 'sick', place: 'p-kaffee' }).place, '');
  const p = { breakMin: 30, commute: 25 };
  assert.equal(shiftMinutes(s), 480);
  assert.equal(paidMinutes(s, p), 450);                       // 8 год − 30 хв
  assert.equal(paidMinutes({ ...s, endTime: '13:00' }, p), 240); // 4 год — без перерви
  assert.equal(paidMinutes({ ...s, time: '07:15', endTime: '18:00' }, p), 645 - 45); // > 9 год — 45 хв
  assert.equal(shiftMinutes(night), 420);
  assert.deepEqual([leaveAt(s, p), remindForShift(s, p), wakeForShift(s, p)], ['08:35', '08:25', '07:35']);
  const pl = cleanPlace({ id: 'p-kaffee', name: 'Kaffeesack', color: '#E8C77A', commute: 25, weekly: 25 });
  assert.deepEqual([pl.commute, pl.breakMin, pl.weekly], [25, 30, 25]);
  assert.equal(cleanPlace({ id: 'bad' }), null);
  const sum = summarize([s, { ...s, id: 't-2', date: '2026-12-12' }, { id: 't-3', kind: 'shift', absence: 'sick', date: '2026-12-10' }], { 'p-kaffee': p }, '2026-12-07', '2026-12-13');
  assert.deepEqual([sum.total, sum.count, sum.sick], [900, 2, 1]);
});

test('рання зміна зсуває підйом у режимі сну, але не пізніший', () => {
  const cfg = { active: true, start: '2026-12-01', steps: [{ from: '2026-12-01', lvl: 1 }] }; // рівень 2 — підйом 09:45
  const d = withShiftWakes(cfg, {}, { '2026-12-11': '05:55', '2026-12-12': '10:30' });
  assert.equal(d['2026-12-11'].shift, '05:55');
  assert.equal(d['2026-12-12'], undefined);
  const manual = withShiftWakes(cfg, { '2026-12-11': { date: '2026-12-11', shift: '06:30' } }, { '2026-12-11': '05:55' });
  assert.equal(manual['2026-12-11'].shift, '06:30');
  const c = cleanTask({ id: 't-sh1234', kind: 'shift', title: 'Kaffeesack', date: '2026-12-11', time: '09:00', endTime: '17:00', remind: true, remindAt: '08:25' });
  assert.deepEqual([taskMessage(c).title, taskMessage(c).body], ['Через 10 хв виходити', 'Kaffeesack · зміна 09:00–17:00']);
});

test('MCP: initialize, add_task, add_shift, list_schedule, update/delete', async () => {
  const { makeMcp, serveMcp } = await import('../api/_lib/mcp.js');
  const db = { t: {}, p: {} };
  const sj = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, JSON.stringify(v)]));
  const h = makeMcp({ tasks: async () => db.t, putTasks: async (u, w) => Object.assign(db.t, sj(w)), places: async () => db.p, putPlaces: async (u, w) => Object.assign(db.p, sj(w)) });
  const uid = 'u-' + 'a'.repeat(32);
  const init = await serveMcp({ method: 'POST', uid, body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } } }, h);
  assert.equal(init.json.result.protocolVersion, '2025-03-26');
  assert.equal((await serveMcp({ method: 'POST', uid, body: { jsonrpc: '2.0', method: 'notifications/initialized' } }, h)).status, 202);
  assert.equal((await serveMcp({ method: 'POST', uid: null, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } }, h)).status, 404);
  const call = async (name, args) => (await serveMcp({ method: 'POST', uid, body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } } }, h)).json.result;
  const a = await call('add_task', { title: 'Hausarzt', date: '2026-12-11', time: '18:30', end_time: '19:00', remind_minutes_before: 30, important: true });
  assert.equal(a.structuredContent.added.remind_at, '18:00');
  const s = await call('add_shift', { dates: ['2026-12-12'], start: '09:00', end: '17:00', place: 'Kaffeesack' });
  assert.equal(s.structuredContent.added[0].leave_at, '08:40');
  assert.ok(db.p['p-kaffeesack']);
  const bad = await call('add_task', { title: '', date: 'x' });
  assert.equal(bad.isError, true);
  const id = a.structuredContent.added.id;
  await call('update_task', { id, done: true });
  assert.equal(JSON.parse(db.t[id]).done, true);
  await call('delete_task', { id });
  const l = await call('list_schedule', { date: '2026-12-11', days: 2 });
  assert.equal(l.structuredContent.days[0].items.length, 0);
  assert.equal(l.structuredContent.days[1].items[0].type, 'shift');
});

test('MCP: get_sleep показує журнал сну', async () => {
  const { makeMcp, serveMcp } = await import('../api/_lib/mcp.js');
  const sj = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, JSON.stringify(v)]));
  const sl = sj({ 's-d-2026-12-25': { id: 's-d-2026-12-25', kind: 'day', date: '2026-12-25', bed: '04:30', wake: '13:00', naps: [{ at: '18:00', min: 30 }] },
    's-d-2026-12-24': { id: 's-d-2026-12-24', kind: 'day', date: '2026-12-24', nosleep: true } });
  const h = makeMcp({ tasks: async () => ({}), putTasks: async () => {}, places: async () => ({}), putPlaces: async () => {}, sleep: async () => sl });
  const r = (await serveMcp({ method: 'POST', uid: 'u-' + 'a'.repeat(32), body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_sleep', arguments: { date: '2026-12-25', days: 3 } } } }, h)).json.result;
  assert.equal(r.isError, false);
  const d = r.structuredContent.days;
  assert.deepEqual(d.map((x) => x.date), ['2026-12-23', '2026-12-24', '2026-12-25']);
  assert.equal(d[0].logged, false);
  assert.equal(d[1].no_sleep, true);
  assert.deepEqual([d[2].went_to_bed, d[2].woke_up, d[2].slept, d[2].nap_total], ['04:30', '13:00', '8 год 30 хв', '0 год 30 хв']);
});

import { isNightShift } from '../public/js/workcore.js';

test('режим сну: перед ранньою зміною відбій раніше, нічна зміна без оцінки', () => {
  const cfg = { active: true, start: '2026-12-01', need: 450, steps: [{ from: '2026-12-01', lvl: 2 }] }; // рівень 3: підйом 09:00, відбій 01:15
  // завтра зміна, підйом 06:25 → відбій не пізніше 22:55
  const d = withShiftWakes(cfg, {}, { '2026-12-21': '06:25' });
  const p = planOn(cfg, d, '2026-12-20');
  assert.deepEqual([p.bed, p.early, p.nextWake, p.stageBed, p.creative], ['22:55', true, '06:25', '01:15', '22:10']);
  // у сам день зміни відбій за етапом, «рання зміна завтра» не показується
  const q = planOn(cfg, d, '2026-12-21');
  assert.deepEqual([q.wake, q.bed, q.early], ['06:25', '01:15', false]);
  // ще вистачає сну — відбій не чіпаємо
  const ok = planOn(cfg, withShiftWakes(cfg, {}, { '2026-12-21': '08:50' }), '2026-12-20');
  assert.deepEqual([ok.bed, ok.early], ['01:15', false]);
  // нічна зміна 23.12 18:00–06:00
  const night = { kind: 'shift', time: '18:00', endTime: '06:00' };
  assert.equal(isNightShift(night), true);
  assert.equal(isNightShift({ kind: 'shift', time: '18:00', endTime: '01:00' }), false);
  assert.equal(isNightShift({ kind: 'shift', time: '09:00', endTime: '18:00' }), false);
  const n = withShiftWakes(cfg, {}, {}, ['2026-12-23']);
  assert.equal(planOn(cfg, n, '2026-12-23').night, true);
  assert.equal(planOn(cfg, n, '2026-12-24').recover, true);
  const at = (date, h, m) => ({ date, minutes: h * 60 + m });
  // ввечері 23.12 немає «приглуш світло» і «відбій», 24.12 немає «підйом»
  assert.deepEqual(dueSleep(cfg, n, at('2026-12-23', 23, 20)), []);
  assert.deepEqual(dueSleep(cfg, n, at('2026-12-24', 1, 2)), []);
  assert.deepEqual(dueSleep(cfg, n, at('2026-12-24', 9, 3)), []);
  // попередження перед ранньою зміною
  const w = dueSleep(cfg, d, at('2026-12-20', 20, 58));
  assert.deepEqual(w.map((x) => x.key), ['dim']);
  assert.match(w[0].body, /06:25/);
  assert.deepEqual(dueSleep(cfg, d, at('2026-12-20', 22, 42)).map((x) => x.key), ['bed']);
});

test('сон: ніч без сну — оцінка 1 і рахується в тижні', async () => {
  const { cleanSleep } = await import('../api/_lib/merge.js');
  const cfg = { active: true, start: '2026-10-12' };
  const days = {};
  for (let i = 12; i <= 17; i++) days['2026-10-' + i] = { wake: '10:30', bed: '02:30' };
  days['2026-10-18'] = { bed: '', wake: '', nosleep: true };
  const n = nightScore(cfg, days, '2026-10-18');
  assert.equal(n.score, 1);
  const s = scoreOn(cfg, days, '2026-10-18');
  assert.equal(s.nights.length, 7);
  assert.ok(s.score < 10 && s.score > 8);
  assert.ok(Number.isFinite(s.wakeLate));
  // записаний підйом важливіший за позначку
  assert.equal(nightScore(cfg, { ...days, '2026-10-18': { wake: '10:30', nosleep: true } }, '2026-10-18').score, 10);
  // після нічної зміни — так само без оцінки
  assert.equal(nightScore(cfg, { ...days, '2026-10-18': { nosleep: true, recover: true } }, '2026-10-18'), null);
  // сервер не губить позначку при синхронізації
  assert.equal(cleanSleep({ id: 's-d-2026-10-18', nosleep: true }).nosleep, true);
  assert.equal(cleanSleep({ id: 's-d-2026-10-18' }).nosleep, undefined);
});

test('денний сон: сервер зберігає, оцінка не змінюється, пізній сон порівнюється з відбоєм', async () => {
  const { cleanSleep } = await import('../api/_lib/merge.js');
  const { cleanNaps, napMinutes, napLength, napOverlaps, napIsLate, napEffect, nightScore, nextDate } = await import('../public/js/sleepcore.js');
  const rec = cleanSleep({ id: 's-d-2026-12-22', wake: '08:00', naps: [{ at: '17:30', min: 45, x: 1 }, { at: '13:00', min: 20 }, { at: '99:00', min: 20 }, { at: '10:00', min: 900 }] });
  assert.deepEqual(rec.naps, [{ at: '13:00', min: 20 }, { at: '17:30', min: 45 }]);
  assert.equal('naps' in cleanSleep({ id: 's-d-2026-12-22', naps: [] }), false);
  assert.equal(napMinutes(rec), 65);
  assert.equal(napMinutes(undefined), 0);
  assert.deepEqual(cleanNaps('x'), []);
  assert.equal(napLength('23:30', '00:15'), 45);
  assert.equal(napLength('15:00', '15:00'), null);
  assert.equal(napLength('16:00', '15:00'), null);
  assert.equal(napOverlaps(rec.naps, '17:00', 45), true);
  assert.equal(napOverlaps(rec.naps, '17:00', 30), false);
  assert.equal(napIsLate({ at: '15:00', min: 60 }), false);
  assert.equal(napIsLate({ at: '15:30', min: 45 }), true);
  const cfg = { active: true, start: '2026-12-01' };
  const d = { '2026-12-02': { bed: '03:00', wake: '10:30' } };
  assert.deepEqual(nightScore(cfg, d, '2026-12-02'), nightScore(cfg, { '2026-12-02': { ...d['2026-12-02'], naps: rec.naps } }, '2026-12-02'));
  // через день: пізній сон → відбій о 01:30, без сну → 00:30; до першого запису — відбої о 05:00, їх не беремо
  const days = {};
  let k = '2026-11-01';
  for (let i = 0; i < 22; i++) {
    const nap = i >= 10 && i % 2 === 0;
    days[k] = { ...days[k], ...(nap ? { naps: [{ at: '17:00', min: 60 }] } : {}) };
    days[nextDate(k)] = { bed: i < 10 ? '05:00' : nap ? '01:30' : '00:30' };
    k = nextDate(k);
  }
  assert.deepEqual(napEffect(days, k), { diff: 60, late: 6, rest: 6 });
  assert.equal(napEffect(days, '2026-11-15'), null);
  assert.equal(napEffect({}, k), null);
});

import { driftOn, recoverMornings, dueSleep as dueSleep2 } from '../public/js/sleepcore.js';
test('Сон: зрив режиму і відновлення', () => {
  const cfg = { active: true, start: '2026-12-17', curBed: '03:00', curWake: '11:00', tgtBed: '00:00', tgtWake: '06:30' };
  const days = {};
  const put = (d, bed, wake) => { days[d] = { date: d, bed, wake }; };
  for (let i = 17; i <= 22; i++) put(`2026-12-${i}`, '02:30', '10:00'); // тримається
  assert.equal(driftOn(cfg, days, '2026-12-22'), null);
  ['24', '25', '26', '27', '28'].forEach((d) => put('2026-12-' + d, '05:00', '14:00'));
  const dr = driftOn(cfg, days, '2026-12-28');
  assert.ok(dr && dr.on && dr.late >= 3 && dr.start === '14:00');
  // пауза «Це свідомо»
  assert.equal(driftOn({ ...cfg, pauseUntil: '2026-12-30' }, days, '2026-12-28'), null);
  // відновлення: старт з реального підйому, −30 хв за вдалий ранок, зрив не відкидає назад
  const c2 = { ...cfg, recovery: { from: '2026-12-28', wake: '14:00' } };
  assert.equal(planOn(c2, days, '2026-12-29').wake, '14:00');
  put('2026-12-29', '06:30', '14:00');
  assert.equal(planOn(c2, days, '2026-12-30').wake, '13:30');
  put('2026-12-30', '06:00', '15:30'); // зрив
  assert.equal(planOn(c2, days, '2026-12-31').wake, '13:30');
  assert.equal(driftOn(c2, days, '2026-12-31'), null); // під час відновлення плашки «зʼїжджає» немає
  assert.equal(recoverMornings(150), 9); // 150 → 120 (−30), далі по 15
  // відбій у відновленні = якір − норма сну, а не «відбій рівня + зсув» (було 08:20 при якорі 14:00)
  const pr = planOn(c2, days, '2026-12-31');
  assert.equal(pr.bed, '06:00');
  // встав набагато раніше якоря — це успіх, і якір одразу переїжджає на реальний підйом
  put('2026-12-31', '03:00', '10:00');
  assert.equal(planOn(c2, days, '2027-01-01').wake, '10:00');
  // ранній підйом у день старту теж рахується, а нижче рівня якір не йде — відновлення завершено
  const c3 = { ...cfg, recovery: { from: '2026-12-31', wake: '14:00' } };
  const p3 = planOn(c3, days, '2027-01-01');
  assert.equal(p3.wake, '10:00');
  put('2027-01-01', '03:09', '07:00');
  const p4 = planOn(c3, days, '2027-01-02');
  assert.ok(!p4.recovery && p4.recDone === '2027-01-01');
  // підйом «о 01:00» — хибний запис, не успіх
  put('2027-01-01', '00:30', '01:00');
  assert.equal(planOn(c3, days, '2027-01-02').wake, '10:00');
  // пуш про зрив у час «приглуш світло», раз на 3 дні
  const p = planOn(cfg, days, '2026-12-28');
  const at = (p.bed.slice(0, 2) * 60 + Number(p.bed.slice(3)) - 120 + 1440) % 1440;
  const n = dueSleep2({ ...cfg, notif: {} }, days, { date: '2026-12-28', minutes: at + 3 }, {}, Date.now());
  assert.ok(n.some((x) => x.key === 'drift'));
  const n2 = dueSleep2({ ...cfg, notif: {} }, days, { date: '2026-12-28', minutes: at + 3 }, { drift: Date.now() - 864e5 }, Date.now());
  assert.ok(!n2.some((x) => x.key === 'drift'));
});

import { nightScore as ns2, durPart, wakeDelta } from '../public/js/sleepcore.js';
test('Сон: оцінка враховує тривалість, короткі ночі й підйом «через північ»', () => {
  const cfg = { active: true, start: '2026-12-20', curBed: '03:00', curWake: '11:00', tgtBed: '00:00', tgtWake: '06:30' };
  const days = {};
  // план першого рівня: підйом 09:55, відбій 02:15
  days['2026-12-21'] = { date: '2026-12-21', bed: '02:15', wake: '09:55' };      // за планом, 7 год 40 хв
  days['2026-12-22'] = { date: '2026-12-22', bed: '00:00', wake: '00:00' };      // той самий баг: 0 год
  days['2026-12-23'] = { date: '2026-12-23', bed: '07:00', wake: '09:55' };      // вчасно, але 2 год 55 хв сну
  days['2026-12-24'] = { date: '2026-12-24', bed: '22:00', wake: '09:55' };      // 11 год 55 хв — пересип
  const s = (d) => ns2(cfg, days, d).score;
  assert.ok(s('2026-12-21') > 9.9);
  assert.ok(s('2026-12-22') <= 2, 'ніч на 0 год не може мати 10: ' + s('2026-12-22'));
  assert.ok(s('2026-12-23') <= 2);
  assert.ok(s('2026-12-24') < 9.5 && s('2026-12-24') > 7);
  assert.equal(wakeDelta('00:00', '09:25') > 0, true);  // 00:00 — не «раніше плану»
  assert.equal(wakeDelta('08:00', '09:25'), -85);       // справжній ранній підйом лишається раннім
  assert.equal(durPart(450, 450), 1);
  assert.equal(durPart(240, 450), 0);
});
