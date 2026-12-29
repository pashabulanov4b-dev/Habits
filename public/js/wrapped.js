// «Сон Wrapped» — підсумок 7 ночей сторіз-слайдами (як Spotify Wrapped, але стисло).
// Дані готує app.js; тут лише показ, жести й анімації (anime.js, локально).
import anime from './vendor/anime.es.js';

const reduce = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const DUR = 5600; // скільки триває слайд
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const X = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

/**
 * data: { score, scoreText, word, trend, chart (svg), wakeBy, bedBy, sleepAvg, sleepAvgText, need, needText,
 *         onTime, logged, dots:[bool|null], best, worst, verdict:{title, text, action, actionLabel} }
 * opts: { onAction(action), onDetails() }
 */
export function openWrapped(data, opts = {}) {
  const slides = [slideScore, slideChart, slideNights, slideRhythm, slideVerdict].map((f) => f(data)).filter(Boolean);
  const root = document.createElement('div');
  root.className = 'wr';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', 'Підсумок сну за 7 ночей');
  root.innerHTML = `
    <div class="wr-bars">${slides.map(() => '<i><b></b></i>').join('')}</div>
    <button type="button" class="wr-x" aria-label="Закрити">${X}</button>
    <div class="wr-stage">${slides.map((s, i) => `<section class="wr-s ${s.cls}" data-i="${i}" aria-hidden="true">${s.html}</section>`).join('')}</div>
    <button type="button" class="wr-nav prev" aria-label="Назад"></button>
    <button type="button" class="wr-nav next" aria-label="Далі"></button>`;
  document.body.appendChild(root);
  document.body.classList.add('wr-open');

  const secs = [...root.querySelectorAll('.wr-s')];
  const fills = [...root.querySelectorAll('.wr-bars b')];
  let cur = -1, timer = null, start = 0, left = DUR, paused = false, anims = [];

  const stopAnims = () => { anims.forEach((a) => a.pause()); anims = []; };
  const setFill = (i, p) => { fills[i].style.transform = `scaleX(${p})`; };
  const tick = () => {
    if (paused) return;
    const p = Math.min(1, 1 - (left - (performance.now() - start)) / DUR);
    setFill(cur, p);
    if (p >= 1) { go(cur + 1); return; }
    timer = requestAnimationFrame(tick);
  };
  const run = () => { cancelAnimationFrame(timer); start = performance.now(); timer = requestAnimationFrame(tick); };

  function go(i) {
    if (i >= secs.length) { close(); return; }
    if (i < 0) i = 0;
    cancelAnimationFrame(timer);
    stopAnims();
    fills.forEach((f, k) => setFill(k, k < i ? 1 : 0));
    const prev = secs[cur];
    if (prev && prev !== secs[i]) { prev.classList.remove('on'); prev.setAttribute('aria-hidden', 'true'); }
    cur = i; left = DUR;
    const s = secs[i];
    s.classList.add('on'); s.setAttribute('aria-hidden', 'false');
    root.classList.toggle('light', s.classList.contains('c5'));
    anims = animate(s, slides[i].kind);
    // на останньому слайді — кнопки, тож не гортаємо самі
    if (i === secs.length - 1) { setFill(i, 1); return; }
    run();
  }
  function pause() { if (paused || cur === secs.length - 1) return; paused = true; left -= performance.now() - start; cancelAnimationFrame(timer); }
  function resume() { if (!paused) return; paused = false; start = performance.now(); timer = requestAnimationFrame(tick); }
  function close() {
    cancelAnimationFrame(timer); stopAnims();
    document.removeEventListener('keydown', onKey);
    document.body.classList.remove('wr-open');
    if (reduce()) { root.remove(); return; }
    anime({ targets: root, opacity: [1, 0], scale: [1, 0.96], duration: 260, easing: 'easeInQuad', complete: () => root.remove() });
  }

  // жести: тап ліворуч/праворуч, утримання — пауза, свайп вниз — закрити
  let down = null, held = false, skipClick = 0;
  root.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.wr-x, .wr-act, .wr-link')) return;
    down = { x: e.clientX, y: e.clientY, t: Date.now() }; held = false;
    setTimeout(() => { if (down && Date.now() - down.t >= 240) { held = true; pause(); } }, 250);
  });
  root.addEventListener('pointerup', (e) => {
    if (!down) return;
    const dy = e.clientY - down.y, dx = e.clientX - down.x;
    const wasHeld = held; down = null;
    if (wasHeld) { skipClick = Date.now(); resume(); return; }
    if (dy > 90 && Math.abs(dy) > Math.abs(dx)) { skipClick = Date.now(); close(); return; }
    if (Math.abs(dx) > 50) { skipClick = Date.now(); go(cur + (dx < 0 ? 1 : -1)); return; }
  });
  root.addEventListener('pointercancel', () => { down = null; resume(); });
  const tap = (dir) => () => { if (Date.now() - skipClick < 400) return; go(cur + dir); };
  root.querySelector('.prev').addEventListener('click', tap(-1));
  root.querySelector('.next').addEventListener('click', tap(1));
  root.querySelector('.wr-x').addEventListener('click', close);
  root.addEventListener('click', (e) => {
    const a = e.target.closest('[data-wr]');
    if (!a) return;
    const k = a.dataset.wr;
    close();
    setTimeout(() => (k === 'details' ? opts.onDetails && opts.onDetails() : opts.onAction && opts.onAction(k)), 280);
  });
  const onKey = (e) => {
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowRight') go(cur + 1);
    else if (e.key === 'ArrowLeft') go(cur - 1);
  };
  document.addEventListener('keydown', onKey);

  if (!reduce()) anime({ targets: root, opacity: [0, 1], scale: [1.04, 1], duration: 380, easing: 'easeOutCubic' });
  go(0);
  root.querySelector('.wr-x').focus({ preventScroll: true });
}

/* ---------- слайди ---------- */
function slideScore(d) {
  const trend = d.trend ? `<span class="wr-chip ${d.trend > 0 ? 'up' : 'down'}">${d.trend > 0 ? '↑' : '↓'} ${esc(d.trendText)} за тиждень</span>` : '';
  return { kind: 'score', cls: 'c1', html: `
    <p class="wr-k">Твої 7 ночей</p>
    <div class="wr-ring">
      <svg viewBox="0 0 200 200" aria-hidden="true"><circle cx="100" cy="100" r="86" class="bg"/><circle cx="100" cy="100" r="86" class="fg" style="--p:${Math.max(0, Math.min(1, d.score / 10))}"/></svg>
      <b class="wr-num" data-to="${d.score}">0</b><small>з 10</small>
    </div>
    <h2 class="wr-h">${esc(d.word)}</h2>
    ${trend}` };
}
function slideChart(d) {
  if (!d.chart) return null;
  return { kind: 'chart', cls: 'c2', html: `
    <p class="wr-k">Як рухався сон</p>
    <h2 class="wr-h sm">Підйом <em>${esc(d.wakeByText)}</em>${d.wakeBy > 15 ? ' від плану' : ''}</h2>
    <div class="wr-chart">${d.chart}</div>
    <p class="wr-p">Стовпчик — коли ти спав, пунктир — план. Колір — оцінка ночі.</p>` };
}
function slideNights(d) {
  if (!d.best) return null;
  const card = (n, label, cls) => `<div class="wr-night ${cls}"><small>${label}</small><b>${esc(n.wd)}</b>
    <span class="wr-sc">${esc(n.scoreText)}</span><em>${n.nosleep ? 'ніч без сну' : `${esc(n.bed)} → ${esc(n.wake)}`}</em></div>`;
  return { kind: 'nights', cls: 'c3', html: `
    <p class="wr-k">Ночі тижня</p>
    <div class="wr-pair">${card(d.best, 'Найкраща', 'best')}${d.worst && d.worst.d !== d.best.d ? card(d.worst, 'Найважча', 'worst') : ''}</div>
    <p class="wr-p">${esc(d.nightsText)}</p>` };
}
function slideRhythm(d) {
  const pct = d.need ? Math.min(1.25, d.sleepAvg / d.need) : 0;
  return { kind: 'rhythm', cls: 'c4', html: `
    <p class="wr-k">Сон і ранки</p>
    <div class="wr-big"><b>${esc(d.sleepAvgText)}</b><small>у середньому за ніч · норма ${esc(d.needText)}</small></div>
    <div class="wr-meter"><i style="--w:${Math.round(pct / 1.25 * 100)}%"></i><u style="left:${Math.round(100 / 1.25)}%"></u></div>
    <div class="wr-dots">${d.dots.map((x) => `<i class="${x === true ? 'ok' : x === false ? 'no' : 'na'}"></i>`).join('')}</div>
    <p class="wr-p"><b>${d.onTime} з ${d.logged}</b> ${esc(d.onTimeWord)} вчасно${d.bedByText ? ` · відбій ${esc(d.bedByText)}` : ''}</p>` };
}
function slideVerdict(d) {
  const v = d.verdict;
  return { kind: 'verdict', cls: 'c5', html: `
    <p class="wr-k">Підсумок</p>
    <h2 class="wr-h">${esc(v.title)}</h2>
    <p class="wr-p lg">${esc(v.text)}</p>
    <div class="wr-btns">
      ${v.action ? `<button type="button" class="wr-act" data-wr="${esc(v.action)}">${esc(v.actionLabel)}</button>` : ''}
      <button type="button" class="wr-link" data-wr="details">Деталі по ночах</button>
    </div>` };
}

/* ---------- анімації слайдів ---------- */
function animate(s, kind) {
  const q = (sel) => s.querySelectorAll(sel);
  const out = [];
  const add = (o) => { const a = anime(o); out.push(a); return a; };
  if (reduce()) {
    const n = s.querySelector('.wr-num');
    if (n) n.textContent = fmt(Number(n.dataset.to));
    return out;
  }
  // загальне: підпис і заголовок випливають
  add({ targets: q('.wr-k, .wr-h, .wr-p, .wr-chip, .wr-btns'), translateY: [22, 0], opacity: [0, 1], delay: anime.stagger(90, { start: 80 }), duration: 700, easing: 'easeOutCubic' });
  if (kind === 'score') {
    const n = s.querySelector('.wr-num'), o = { v: 0 }, to = Number(n.dataset.to);
    add({ targets: o, v: to, duration: 1500, delay: 250, easing: 'easeOutExpo', update: () => { n.textContent = fmt(o.v); } });
    const fg = s.querySelector('.fg'), L = 2 * Math.PI * 86;
    fg.style.strokeDasharray = L;
    add({ targets: fg, strokeDashoffset: [L, L * (1 - Math.max(0, Math.min(1, to / 10)))], duration: 1600, delay: 250, easing: 'easeOutExpo' });
    add({ targets: s.querySelector('.wr-ring'), scale: [0.8, 1], opacity: [0, 1], duration: 900, easing: 'spring(1, 90, 12, 0)' });
  } else if (kind === 'chart') {
    add({ targets: q('.wbar'), scaleY: [0, 1], opacity: [0, 1], delay: anime.stagger(110, { start: 350 }), duration: 800, easing: 'easeOutBack' });
    add({ targets: q('.wplan'), opacity: [0, 1], delay: anime.stagger(110, { start: 250 }), duration: 500, easing: 'linear' });
    add({ targets: q('.ws'), opacity: [0, 1], translateY: [6, 0], delay: anime.stagger(110, { start: 700 }), duration: 500, easing: 'easeOutQuad' });
  } else if (kind === 'nights') {
    add({ targets: q('.wr-night'), rotateY: [70, 0], opacity: [0, 1], delay: anime.stagger(260, { start: 250 }), duration: 1000, easing: 'spring(1, 80, 13, 0)' });
    add({ targets: q('.wr-sc'), scale: [0.4, 1], delay: anime.stagger(260, { start: 650 }), duration: 900, easing: 'spring(1, 140, 10, 0)' });
  } else if (kind === 'rhythm') {
    add({ targets: s.querySelector('.wr-big b'), scale: [0.7, 1], opacity: [0, 1], duration: 900, delay: 150, easing: 'spring(1, 100, 12, 0)' });
    add({ targets: s.querySelector('.wr-meter i'), scaleX: [0, 1], duration: 1200, delay: 450, easing: 'easeOutExpo' });
    add({ targets: q('.wr-dots i'), scale: [0, 1], delay: anime.stagger(90, { start: 900 }), duration: 600, easing: 'spring(1, 160, 11, 0)' });
  } else if (kind === 'verdict') {
    add({ targets: s.querySelector('.wr-act'), scale: [0.85, 1], duration: 900, delay: 650, easing: 'spring(1, 120, 10, 0)' });
  }
  return out;
}
const fmt = (x) => (x >= 9.95 ? '10' : x.toFixed(1).replace('.', ','));
