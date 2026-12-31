// Вкладка «Медитація»: сесія за одне натискання.
// Таймер 3/5/10 хв, дихальне коло (квадратне дихання 4-4-4-4), гонг наприкінці,
// екран не гасне, серія днів. Усе працює офлайн; записи синхронізуються як день сну (s-m-ДАТА).

export const MED_LENGTHS = [3, 5, 10];
export const BREATH = [['Вдих', 4], ['Затримка', 4], ['Видих', 4], ['Пауза', 4]];
const CYCLE = BREATH.reduce((s, [, n]) => s + n, 0);

const pad = (n) => String(n).padStart(2, '0');
const keyOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (k, n) => { const [y, m, d] = k.split('-').map(Number); const x = new Date(y, m - 1, d + n); return keyOf(x); };

/** Серія: скільки днів поспіль є медитація. Якщо сьогодні ще не було — рахуємо від учора (серія не згорає до вечора). */
export function medStreak(days, today) {
  let d = days[today] && days[today].min > 0 ? today : addDays(today, -1);
  let n = 0;
  while (days[d] && days[d].min > 0) { n++; d = addDays(d, -1); }
  return n;
}

/** Фаза дихання на секунді t від початку: назва, № фази, частка всередині фази (0…1). */
export function breathAt(t) {
  let x = ((t % CYCLE) + CYCLE) % CYCLE;
  for (let i = 0; i < BREATH.length; i++) {
    const [name, len] = BREATH[i];
    if (x < len) return { name, i, part: x / len };
    x -= len;
  }
  return { name: BREATH[0][0], i: 0, part: 0 };
}

/* ---------- Звук: м'який гонг, синтезований (офлайн, без файлів) ---------- */
let ac = null;
function audio() {
  try {
    if (!ac) ac = new (window.AudioContext || window.webkitAudioContext)();
    if (ac.state === 'suspended') ac.resume();
  } catch (e) { ac = null; }
  return ac;
}
export function gong(vol = 0.5) {
  const a = audio();
  if (!a) return;
  const t0 = a.currentTime + 0.02;
  const out = a.createGain();
  out.gain.value = vol;
  out.connect(a.destination);
  // кілька негармонійних обертонів, як у справжньої чаші
  [[196, 1, 6], [392.5, 0.5, 4.5], [587, 0.28, 3.2], [784.7, 0.16, 2.4], [1176, 0.08, 1.6]].forEach(([f, g, dur]) => {
    const o = a.createOscillator(), e = a.createGain();
    o.type = 'sine';
    o.frequency.value = f;
    e.gain.setValueAtTime(0.0001, t0);
    e.gain.exponentialRampToValueAtTime(g, t0 + 0.015);
    e.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(e).connect(out);
    o.start(t0);
    o.stop(t0 + dur + 0.1);
  });
}

/* ---------- Екран не гасне ---------- */
let lock = null;
async function keepAwake() {
  try { if ('wakeLock' in navigator) lock = await navigator.wakeLock.request('screen'); } catch (e) { lock = null; }
}
function releaseAwake() { try { lock && lock.release(); } catch (e) { /* ок */ } lock = null; }

/* ---------- Вкладка ---------- */
/**
 * ctx: { S, esc, headHTML, putSleep, reduceMotion, today: () => 'YYYY-MM-DD', onDone() }
 */
export function renderMed(el, ctx) {
  const { S, esc, headHTML } = ctx;
  const today = ctx.today();
  const days = S.medDays || {};
  let len = 5;
  try { const v = Number(localStorage.getItem('medLen')); if (MED_LENGTHS.includes(v)) len = v; } catch (e) { /* ок */ }
  const streak = medStreak(days, today);
  const doneToday = days[today] && days[today].min > 0;
  const total = Object.values(days).reduce((s, d) => s + (d.min || 0), 0);

  // поточний тиждень (з понеділка): зроблено / сьогодні / пропущено / ще попереду
  const WD = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Нд'];
  const [y, m, dd] = today.split('-').map(Number);
  const monday = addDays(today, -((new Date(y, m - 1, dd).getDay() + 6) % 7));
  const week = WD.map((w, i) => {
    const d = addDays(monday, i);
    const st = days[d] && days[d].min > 0 ? 'on' : d === today ? 'now' : d > today ? 'next' : '';
    return `<span class="${st}">${w}<i></i></span>`;
  }).join('');

  el.innerHTML = `
    ${headHTML({ eyebrow: doneToday ? 'Сьогодні вже було ✓' : 'Кілька хвилин тиші', title: 'Медитація' })}
    <div class="med-a">
      <div class="med-center">
        <button class="med-circle" data-m="start" aria-label="Почати медитацію на ${len} хвилин">
          <b>${len}</b><span>${len === 3 ? 'хвилини' : 'хвилин'}</span>
        </button>
        <div class="med-nums" role="radiogroup" aria-label="Тривалість">
          ${MED_LENGTHS.map((n) => `<button class="${n === len ? 'on' : ''}" role="radio" aria-checked="${n === len}" aria-label="${n} хвилин" data-m="len" data-v="${n}">${n}<i></i></button>`).join('')}
        </div>
      </div>
      <div class="med-foot">
        <div class="med-week" aria-label="Цей тиждень">${week}</div>
        <span class="med-sum">${streak} ${dayWord(streak)} · ${Math.round(total)} хв</span>
      </div>
      <button class="btn primary block med-go" data-m="start">Почати</button>
    </div>`;

  el.querySelectorAll('[data-m="len"]').forEach((b) => b.addEventListener('click', () => {
    try { localStorage.setItem('medLen', b.dataset.v); } catch (e) { /* ок */ }
    renderMed(el, ctx);
  }));
  el.querySelectorAll('[data-m="start"]').forEach((b) => b.addEventListener('click', () => startSession(len, ctx)));
  void esc;
}

function dayWord(n) {
  const a = n % 10, b = n % 100;
  if (a === 1 && b !== 11) return 'день';
  if (a >= 2 && a <= 4 && (b < 12 || b > 14)) return 'дні';
  return 'днів';
}

function startSession(len, ctx) {
  audio(); // розблокувати звук на iOS у момент натискання
  gong(0.25);
  keepAwake();
  const total = len * 60;
  const started = performance.now();
  const calm = ctx.reduceMotion();
  const ov = document.createElement('div');
  ov.className = 'med-session' + (calm ? ' calm' : '');
  ov.innerHTML = `
    <div class="med-top"><span class="med-left" aria-live="off">${len}:00</span></div>
    <div class="med-big">
      <svg class="med-prog" viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="48"/><circle class="arc" cx="50" cy="50" r="48" pathLength="1"/></svg>
      <span class="med-breath"></span>
      <span class="med-mid"><span class="med-phase">Вдих</span><span class="med-sec">4</span></span>
    </div>
    <button class="med-stop" aria-label="Завершити">Завершити</button>`;
  document.getElementById('app').appendChild(ov);
  requestAnimationFrame(() => ov.classList.add('in'));
  const circle = ov.querySelector('.med-breath'), phase = ov.querySelector('.med-phase'), left = ov.querySelector('.med-left');
  const sec = ov.querySelector('.med-sec'), arc = ov.querySelector('.arc');
  let raf = 0, finished = false, lastPhase = -1;

  const tick = () => {
    const t = (performance.now() - started) / 1000;
    if (t >= total) return finish(true);
    const b = breathAt(t);
    // розмір кола: вдих росте, затримка велике, видих меншає, пауза мале
    const s = b.i === 0 ? 0.55 + 0.45 * ease(b.part) : b.i === 1 ? 1 : b.i === 2 ? 1 - 0.45 * ease(b.part) : 0.55;
    if (!calm) circle.style.transform = `scale(${s.toFixed(4)})`;
    if (b.i !== lastPhase) { phase.textContent = b.name; lastPhase = b.i; ov.dataset.phase = b.i; }
    sec.textContent = Math.max(1, Math.ceil(BREATH[b.i][1] * (1 - b.part)));
    arc.style.strokeDashoffset = (1 - t / total).toFixed(4);
    const rest = Math.ceil(total - t);
    left.textContent = `${Math.floor(rest / 60)}:${pad(rest % 60)}`;
    raf = requestAnimationFrame(tick);
  };
  const onVis = () => { if (document.visibilityState === 'visible' && !finished) keepAwake(); };
  document.addEventListener('visibilitychange', onVis);

  async function finish(full) {
    if (finished) return;
    finished = true;
    cancelAnimationFrame(raf);
    document.removeEventListener('visibilitychange', onVis);
    releaseAwake();
    const minutes = Math.min(len, (performance.now() - started) / 60000);
    // зараховуємо, якщо посидів хоча б хвилину
    if (minutes >= 1) {
      const date = ctx.today();
      const prev = (ctx.S.medDays || {})[date] || {};
      await ctx.putSleep({ id: 's-m-' + date, kind: 'med', date,
        min: Math.round(((prev.min || 0) + minutes) * 10) / 10, n: (prev.n || 0) + 1 });
    }
    if (full) {
      gong(0.55);
      ov.classList.add('done');
      phase.textContent = 'Готово';
      sec.textContent = `${len} хв тиші`;
      arc.style.strokeDashoffset = 0;
      left.textContent = 'Гарна робота';
      ov.querySelector('.med-stop').textContent = 'Закрити';
      ov.querySelector('.med-stop').onclick = close;
    } else close();
  }
  function close() {
    ov.classList.remove('in');
    setTimeout(() => ov.remove(), 400);
    ctx.onDone();
  }
  ov.querySelector('.med-stop').onclick = () => finish(false);
  raf = requestAnimationFrame(tick);
}

const ease = (x) => 0.5 - Math.cos(Math.PI * x) / 2;
