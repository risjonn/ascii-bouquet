// main.js - the page: sizes the character grid to the screen, asks the worker for
// bouquets, runs the render loop (30 fps, or 24 on slow devices), and wires up the controls.

import { Design, THEMES, PAPERS, RIBBONS, Rng, buildForView, giftDesign, DENSITY, MIX } from './builder.js';
import { Renderer, Painter, fitGeometry, layoutFit, ASPECT, TURN_SECONDS, GROW } from './renderer.js';
import { makeStars, placeStars, sweptMask, starLevel } from './stars.js';
import { FLOWERS, MAX_MAINS, MAX_FILLERS, GIFT_VERSION, encodeGift, decodeGift, cleanMessage } from './gift.js';
import { setUpMaker } from './maker.js';

const TAU = Math.PI * 2;
const TILT_LANDSCAPE = 20;        // bouquet.py's tilt
const TILT_PORTRAIT = 28;         // a little more in portrait: looking down into the dome reads rounder and taller
const REDUCED_SPEED = 0.35;       // with "reduce motion" on, the spin starts at about a third of normal speed
// How fine the characters are: columns across the short side of the screen, each character
// between these many CSS px wide and at least `min` device px (fewer turn to mush). The points
// per character are the same at every level, so `points` is only a safety limit.
const LEVELS = {
  standard: { across: 72, css: [5.5, 9], min: 4, points: DENSITY.max },
  high: { across: 120, css: [3.2, 6.5], min: 6, points: 500000 },
  max: { across: 165, css: [2.3, 5], min: 6, points: 900000 },
};
const LEVEL_NAMES = Object.keys(LEVELS), DETAIL_KEY = 'ascii-bouquet.detail';
const TRYOUT_MS = 28;             // a frame may take this long for "high" to be the default (24 fps has 42 ms)
const DPR_CAP = { phone: 3, other: 2 };   // phones draw at their full 3x; bigger screens cap at 2x

// adaptive quality: judged on medians over a window, never right after start, resizes,
// visibility changes or new bouquets. A slow device drops to 24 fps; the point density is
// never cut, so the bouquet always looks the same.
const GOV_WINDOW_MS = 2500;
const GOV_HOLD = { start: 3000, visible: 1500, resize: 1500, swap: 1500, panel: 800, change: 2500 };

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const easeOut = (t) => 1 - (1 - clamp(t, 0, 1)) ** 3;
const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const randomSeed = () => Math.floor(Math.random() * 2 ** 30);
const params = new URLSearchParams(location.search);

const canvas = $('view'), bar = document.querySelector('.bar'), panel = $('panel'), backdrop = $('backdrop');
const toastEl = $('toast'), loadingEl = $('loading'), debugEl = $('debug');
const btn = { new: $('btn-new'), theme: $('btn-theme'), pause: $('btn-pause'), more: $('btn-more'), close: $('btn-close') };
const tiltInput = $('tilt');
const makerEl = $('maker'), giftEl = $('gift'), giftText = $('gift-text'), giftOwn = $('gift-own');

const rend = new Renderer();
const painter = new Painter(canvas);

const state = {
  // which mix of flowers the seed grows: links from before the mix grew have no v, and keep the old one
  mix: params.has('seed') ? clamp(parseInt(params.get('v'), 10) || 1, 1, MIX) : MIX,
  seed: params.has('seed') ? parseInt(params.get('seed'), 10) >>> 0 : randomSeed(),
  recipe: null,           // the bouquet someone made (gift.js), or null for a random one from the seed
  level: 'high', levelWhy: 'the default', levelUser: null,   // detail: what's wanted now, why, and what was chosen in More
  paused: false, speedUser: null, tiltUser: null, zoom: 1, fog: true, shadows: true, highlights: true, stars: true,
};
// a shared link: ?seed=…&theme=…&r=… (r: how many times the colours were changed, so the
// link gives exactly the colours that were on screen)
let firstTheme = params.get('theme');
let firstRecolor = Math.max(0, parseInt(params.get('r'), 10) || 0);
let debug = params.has('debug');
try { const saved = localStorage.getItem(DETAIL_KEY); if (LEVELS[saved]) Object.assign(state, { level: saved, levelUser: saved, levelWhy: 'chosen' }); } catch { /* not remembered */ }
// a gift link: …#g<code>
const GIFT_HASH = /^#g/;
let pageHash = location.hash, gifted = false, brokenLink = false;
if (GIFT_HASH.test(pageHash)) {
  state.recipe = decodeGift(pageHash.slice(2));
  if (state.recipe) {
    gifted = true;
    document.body.classList.add('gifted');
    giftText.textContent = state.recipe.message;   // as text, never as HTML: anyone can write a link
  } else brokenLink = true;
}

let grid = null;          // character grid in device pixels
let current = null;       // the bouquet on screen: { cloud, design, seed, recipe, geo, ms }
let pending = null;       // a finished bouquet waiting for the old one to fade out
let dirty = true;

// motion
let angle = 0, spinVel = 0, tiltOff = 0, drag = null;

// "Reduce motion": a slow default spin, no fling or easing, short transitions. Followed live.
const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
let reduced = motionQuery.matches;
// a speed someone set with the slider always wins over the default
const speed = () => state.speedUser ?? (reduced ? REDUCED_SPEED : 1);
let fade = 0, fadeTarget = 1, fadeIn = 0.6;
let growT0 = null, growFixed = null;   // bloom-in clock for a new bouquet (growFixed: frozen time, for testing)
const view = { K: 1, cx: 0, cy: 0 }, target = { K: 1, cx: 0, cy: 0 };
const VIEW_EASE = 0.22;           // how quickly the view follows its target (time constant, s)
let viewEase = VIEW_EASE;

// colours, blending smoothly when the theme changes
let palPrev = null, palCur = null, palMix = null, palT0 = -1e9;
const recolorRng = (seed, r) => new Rng((seed ^ Math.imul(r, 0x9e3779b9)) >>> 0);

const portrait = () => grid.cssH > grid.cssW;
const tilt = () => state.tiltUser ?? (portrait() ? TILT_PORTRAIT : TILT_LANDSCAPE);

// --------------------------------------------------------------------------
// grid and fitting
// --------------------------------------------------------------------------

// While the maker is open the bouquet has less room, so its characters shrink with it: about as
// many go across it as on the full screen.
let makerScale = 1;

function measureGrid(level = state.level, scale = makerScale) {
  const r = canvas.getBoundingClientRect();
  const cssW = Math.max(1, r.width), cssH = Math.max(1, r.height);
  const phone = window.matchMedia('(pointer: coarse)').matches && Math.min(cssW, cssH) < 600;
  const dprDevice = window.devicePixelRatio || 1, dpr = Math.min(dprDevice, phone ? DPR_CAP.phone : DPR_CAP.other);
  const W = Math.round(cssW * dpr), H = Math.round(cssH * dpr);
  // Cell size comes from the short side in CSS px, so it doesn't change when a phone
  // browser's toolbars slide in and out: ~70 columns on a phone, up to 9px cells on big screens.
  const cols0 = +params.get('cols');
  const L = LEVELS[level], cellCss = clamp(Math.min(cssW, cssH) / L.across, L.css[0], L.css[1]);
  const cw = cols0 > 10 ? Math.max(4, Math.floor(W / cols0)) : Math.max(L.min, Math.round(cellCss * dpr * scale));
  const ch = Math.round(cw * ASPECT);
  const cols = Math.floor(W / cw), rows = Math.floor(H / ch);
  const g = { W, H, cw, ch, cols, rows, offX: (W - cols * cw) >> 1, offY: (H - rows * ch) >> 1, aspect: ch / cw, dpr, dprDevice, cssW, cssH, level };
  // the stars stay on the standard grid
  g.star = level === 'standard' && scale === 1 ? g : measureGrid('standard', 1);
  return g;
}

// Change to a finer or coarser grid without moving the bouquet; the old picture fades out on top.
const ghost = $('ghost');
let ghostTimer = 0;
function regrid(g, crossfade) {
  const old = grid;
  if (crossfade) {
    ghost.width = canvas.width; ghost.height = canvas.height;
    ghost.getContext('2d').drawImage(canvas, 0, 0);
    ghost.classList.add('on');
  }
  for (const v of [view, target]) {
    v.K *= old.cw / g.cw;
    v.cx = (v.cx * old.cw + old.offX - g.offX) / g.cw;
    v.cy = (v.cy * old.ch + old.offY - g.offY) / g.ch;
  }
  useGrid(g);
  if (current) current.geo = geometryFor(current.cloud);
  if (!crossfade) return;
  requestAnimationFrame(() => requestAnimationFrame(() => ghost.classList.remove('on')));
  clearTimeout(ghostTimer);
  ghostTimer = setTimeout(() => { ghost.width = ghost.height = 0; }, 600);
}
function useGrid(g) {
  grid = g;
  painter.configure(g);
  rend.setGrid(g.cols, g.rows);
  frameStats.covered.length = 0;
}

const wide = () => window.matchMedia('(min-width: 900px)').matches;
const sideways = () => window.matchMedia('(max-width: 899px) and (orientation: landscape) and (max-height: 500px)').matches;
const isOpen = (el) => el.classList.contains('open');

// the part of the grid the bouquet should fit in: below the notch, above the bar (and a gift's
// message, or the maker's sheet), and on wide screens left of the open side panel
function fitRegion(g = grid, withMaker = isOpen(makerEl)) {
  const cs = getComputedStyle(bar);
  const safeL = Math.max(0, parseFloat(cs.paddingLeft) - 10), safeR = Math.max(0, parseFloat(cs.paddingRight) - 10);
  const safeT = Math.max(0, parseFloat(getComputedStyle(toastEl).top) - 16);
  let floor = bar.getBoundingClientRect().top - 4, side = 0;
  if (wide() && isOpen(panel)) side = panel.getBoundingClientRect().width;
  let air = 10;
  if (withMaker) {
    if (wide() || sideways()) side = makerEl.offsetWidth;
    else { floor = Math.min(floor, window.innerHeight - makerHeight() - 14); air = 14; }
  }
  if (gifted) {
    if (sideways()) side = giftEl.offsetWidth;
    else floor = giftEl.getBoundingClientRect().top - 12;
  }
  const top = (safeT + air) * g.dpr, bottom = floor * g.dpr;
  const y0 = (top - g.offY) / g.ch, x0 = (safeL * g.dpr - g.offX) / g.cw;
  const w = g.cols - x0 - ((side && !wide() ? side : safeR + side) * g.dpr) / g.cw;
  // portrait is width-limited: small side margin, and let the outermost petal and leaf tips
  // go past the edges at the widest angle so the bouquet fills more of the height
  const p = portrait(), h = Math.max(8, (bottom - g.offY) / g.ch - y0);
  if (withMaker && p) return { x0, y0, w, h, margin: (6 * g.dpr) / g.cw, trim: true };   // with a little air
  return { x0, y0, w, h, margin: p ? 0.3 : 1.5, trim: p };
}

function geometryFor(cloud) {
  return fitGeometry(cloud.P, cloud.n, tilt(), grid.aspect, Math.max(1, Math.floor(cloud.n / 6000)));
}

// fit to the region: in portrait that's the screen width, in landscape the height
function updateTarget(snap = false, ease = VIEW_EASE) {
  if (!current || !grid) return;
  const f = layoutFit(current.geo, fitRegion(), state.zoom);
  Object.assign(target, f);
  viewEase = ease;
  if (snap) Object.assign(view, target);
  dirty = true;
  scheduleStars();   // the bouquet moved or resized: the sky is laid out around it
}

// --------------------------------------------------------------------------
// starfield (stars.js): in the painter's background, behind the bouquet and clear of the bar
// --------------------------------------------------------------------------

let starPool = null, starPoolSeed = null, starMask = null, starMaskKey = '', starTimer = 0, starT = 0;
const starLevelNow = (s) => starLevel(s, performance.now() / 1000, !reduced);

function layoutStars() {
  clearTimeout(starTimer);
  if (!current || !grid) return;
  if (!state.stars && !gifted) { painter.setStars([], starLevelNow); dirty = true; return; }
  if (starPoolSeed !== current.seed) { starPool = makeStars(current.seed); starPoolSeed = current.seed; }
  // the stars have their own grid (the same at every level of detail)
  // The sky is laid out around the bouquet at 100% zoom and kept until something else changes
  // (not when a zoom rebuilds the cloud either), so zooming never moves a star.
  const g = grid.star, region = fitRegion(g), key = JSON.stringify([current.seed, current.recipe?.counts, g.cols, g.rows, g.aspect, region, tilt()]);
  if (key !== starMaskKey) {
    starMask = sweptMask(current.cloud, g.cols, g.rows, g.aspect, layoutFit(starGeo(), region), tilt());
    starMaskKey = key;
  }
  const mask = starMask;
  const limit = (bar.getBoundingClientRect().top - 20) * g.dpr;   // clear of the bar and the hint just above it
  const blocked = [(x, y) => g.offY + (y + 1) * g.ch > limit];
  if (gifted) for (const r of placeGift(mask)) {   // and clear of the message
    const [x0, x1, y0, y1] = [(r.left - 10) * g.dpr - g.offX, (r.right + 10) * g.dpr - g.offX, (r.top - 8) * g.dpr - g.offY, (r.bottom + 8) * g.dpr - g.offY];
    blocked.push((x, y) => (x + 1) * g.cw > x0 && x * g.cw < x1 && (y + 1) * g.ch > y0 && y * g.ch < y1);
  }
  painter.setStars(state.stars ? placeStars(starPool, g.cols, g.rows, (x, y) => blocked.some((f) => f(x, y)), 1, (x, y) => mask[y * g.cols + x] === 1) : [], starLevelNow);
  dirty = true;
}
const starGeo = (k = grid.aspect / grid.star.aspect) => ({ ...current.geo, y0: current.geo.y0 * k, y1: current.geo.y1 * k });
function scheduleStars() { clearTimeout(starTimer); starTimer = setTimeout(layoutStars, 200); }

// --------------------------------------------------------------------------
// building bouquets in a worker
// --------------------------------------------------------------------------

let worker = null, workerBusy = false, noWorker = false, lastReq = null, reqId = 0, growingTimer = 0;

function makeWorker() {
  try {
    const w = new Worker(new URL('./build-worker.js', import.meta.url), { type: 'module' });
    w.onmessage = (e) => {
      workerBusy = false;
      if (e.data.ok) onBuilt(e.data.id, e.data.cloud);
      else console.error('bouquet build failed:', e.data.error);
    };
    w.onerror = (e) => {
      // no module workers here (older browsers): build on the main thread instead
      console.warn('build worker unavailable, building on the main thread', e.message || e);
      e.preventDefault?.();
      noWorker = true; worker = null; workerBusy = false;
      if (lastReq) send(lastReq);
    };
    return w;
  } catch {
    noWorker = true;
    return null;
  }
}

function send(req) {
  if (!noWorker) {
    // a build still running is for a bouquet nobody wants any more: drop it
    if (worker && workerBusy) { worker.terminate(); worker = null; }
    worker = worker || makeWorker();
  }
  if (worker && !noWorker) {
    workerBusy = true;
    worker.postMessage(req.msg);
  } else {
    setTimeout(() => { if (req.id === reqId) onBuilt(req.id, buildForView(req.msg)); }, 30);
  }
}

// kind: 'new' (fade to a different bouquet, which blooms in), 'edit' (the flowers in the maker
// changed: a quick fade) or 'density' (same bouquet, swapped in place)
function requestBuild(kind, seed = state.recipe?.seed ?? state.seed) {
  if (kind === 'edit' && (!current || lastReq?.kind === 'new')) kind = 'new';   // it hasn't bloomed yet
  clearTimeout(editTimer);
  const g = measureGrid();   // the grid it will be shown on
  const id = ++reqId, recipe = kind === 'density' ? current.recipe : state.recipe && { ...state.recipe, counts: { ...state.recipe.counts } };
  lastReq = {
    id, kind, seed, recipe, t0: performance.now(),
    themeName: kind === 'new' ? firstTheme : null, recolor: kind === 'new' ? firstRecolor : 0,
    msg: { id, seed, recipe, mix: kind === 'density' ? current.mix : state.mix, view: { cols: g.cols, rows: g.rows, aspect: g.aspect, region: fitRegion(g), tilt: tilt(), zoom: state.zoom, maxPoints: LEVELS[g.level].points } },
  };
  send(lastReq);
  clearTimeout(growingTimer);
  if (kind === 'new') growingTimer = setTimeout(() => current && toast('growing…', 60000), 450);
}

function onBuilt(id, cloud) {
  if (!lastReq || id !== lastReq.id) return;      // superseded
  const req = lastReq;
  lastReq = null;
  clearTimeout(growingTimer);
  const ms = Math.round(performance.now() - req.t0);
  const inPlace = req.kind === 'density' && current && current.seed === req.seed;
  let design, recolor = 0, recipe = req.recipe;
  const linkTheme = THEMES.find((t) => t.name === req.themeName);
  if (inPlace) ({ design, recolor, recipe } = current);
  else if (recipe) {
    recipe = withColours(recipe);   // they may have changed while it was building
    design = giftDesign(recipe);
  }
  else if (linkTheme && req.recolor > 0) {
    design = new Design(req.seed, null, req.msg.mix);
    design.recolor(recolorRng(req.seed, req.recolor), linkTheme);
    recolor = req.recolor;
  } else design = new Design(req.seed, req.themeName, req.msg.mix);
  const entry = { cloud, design, recolor, seed: req.seed, recipe, mix: req.msg.mix, geo: null, ms, edit: req.kind === 'edit' };
  if (!current && tooSlow(entry)) { requestBuild('new'); return; }
  if (req.kind === 'new') { firstTheme = null; firstRecolor = 0; }
  if (inPlace) swapIn(entry, true);
  else if (!current && gifted && document.hidden) {   // opened in the background: bloom when it's looked at
    document.addEventListener('visibilitychange', () => { if (!current) swapIn(entry); }, { once: true });
  } else if (!current) swapIn(entry);
  else { pending = entry; fadeTarget = 0; }
  if (debug) console.log(`built ${req.kind}: ${cloud.n} points in ${ms} ms`, cloud.budget, cloud.stats);
}

// The first bouquet gets a few trial frames, never shown, to see if this device keeps up with
// "high" (unless a level was chosen in More). After that the governor keeps watching.
function tooSlow(entry) {
  if (state.level !== 'high' || state.levelUser || +params.get('cols')) return false;
  useGrid(measureGrid());
  rend.setCloud(entry.cloud);
  const fit = layoutFit(geometryFor(entry.cloud), fitRegion(), state.zoom), pal = entry.design.palette(entry.cloud.keys);
  let best = Infinity;   // the fastest: the first few also wait for the code to be compiled
  for (let i = 0, t0 = performance.now(); i < 3 || (i < 10 && best > TRYOUT_MS * 0.6 && performance.now() - t0 < 300); i++) {
    const t = performance.now();
    rend.frame({ angle: i * 0.6, tilt: tilt(), ...fit, aspect: grid.aspect, palette: pal, fog: state.fog, ao: state.shadows, spec: state.highlights, fade: 1 });
    painter.paint(rend);
    best = Math.min(best, performance.now() - t);
  }
  useGrid(grid);           // wipe the trial frames
  const slow = best > TRYOUT_MS;
  wantLevel(slow ? 'standard' : 'high', `the default: a trial frame took ${best.toFixed(0)} ms${slow ? ', too slow for high' : ''}`);
  return slow;
}

function wantLevel(level, why) {
  state.level = level;
  state.levelWhy = why;
  gov.log(`detail ${level}: ${why}`);
  syncDetail();
}

// a new level needs its own points, so the grid changes when they arrive
function setLevel(level, why) {
  wantLevel(level, why);
  if (grid) requestBuild(lastReq && lastReq.kind !== 'density' ? lastReq.kind : current ? 'density' : 'new');
}

function swapIn(entry, inPlace = false) {
  const g = measureGrid(), finer = g.cw !== grid.cw;
  if (finer) regrid(g, inPlace && fade > 0);
  rend.setCloud(entry.cloud);
  entry.geo = geometryFor(entry.cloud);
  current = entry;
  pending = null;
  gov.hold(inPlace || entry.edit || reduced ? GOV_HOLD.swap : GROW.total * 1000 + 500);   // don't judge frame times mid-bloom
  frameStats.covered.length = 0;
  if (!inPlace) {
    // in the maker the character size depends on the bouquet's shape, which wasn't known until now
    if (isOpen(makerEl)) {
      scaleForMaker();
      const fitted = measureGrid();
      if (fitted.cw !== grid.cw) { regrid(fitted, false); checkDensity(); }
    }
    palPrev = palCur = entry.design.palette(entry.cloud.keys);
    palMix = new Float32Array(palCur.length);
    palT0 = -1e9;
    // a new bouquet blooms in; with reduced motion, or after an edit, it just fades in quickly
    fadeIn = entry.edit ? 0.3 : 0.6;
    if (reduced || entry.edit) { growT0 = null; fade = 0; } else { growT0 = performance.now(); fade = 1; rend.startBloom(angle, tilt()); }
    fadeTarget = 1;
    updateTarget(true);
    layoutStars();   // a new bouquet gets its own sky
    loadingEl.classList.add('gone');
    const bloomMs = reduced ? 300 : GROW.total * 1000;
    if (gifted) revealGift(bloomMs);
    // the theme name stays up until the bloom is done, so its fade-out doesn't land on the last flowers
    else if (brokenLink) toast('this link looks incomplete', 6000);
    else if (!entry.edit) toast(`~ ${entry.design.theme.name} ~`, reduced ? 1800 : GROW.total * 1000 + 600);
    else toastEl.classList.remove('show');
    brokenLink = false;
    if (!hint.scheduled && !gifted && !isOpen(makerEl)) { hint.scheduled = true; setTimeout(maybeShowHint, reduced ? 700 : GROW.total * 1000 + 300); }   // once it's in
  } else {
    updateTarget(false);
    if (finer) { layoutStars(); draw(performance.now()); }   // right away, under the fading old picture
  }
  dirty = true;
}

function palette(now) {
  const k = (now - palT0) / (reduced ? 150 : 900);
  if (k >= 1) return palCur;
  const e = easeOut(k);
  for (let i = 0; i < palCur.length; i++) palMix[i] = palPrev[i] + (palCur[i] - palPrev[i]) * e;
  return palMix;
}

// rebuild if zoom, tilt or a resize left the cloud far from the target density
let densityTimer = 0;
function checkDensity() {
  clearTimeout(densityTimer);
  densityTimer = setTimeout(() => {
    if (!current) return;
    if (lastReq || pending || drag || growT0 !== null) { checkDensity(); return; }   // look again once things settle
    const covered = median(frameStats.covered.slice(-5));   // the latest frames: older ones are from before the change
    if (!covered) return;
    const per = current.cloud.n / covered;
    if ((per < DENSITY.target * 0.85 && current.cloud.n < LEVELS[grid.level].points * 0.9) || per > DENSITY.target * 1.4) {
      gov.log(`density ${per.toFixed(0)}/cell after view change: rebuilding`);
      requestBuild('density', current.seed);
    }
  }, 600);
}

// --------------------------------------------------------------------------
// actions
// --------------------------------------------------------------------------

function newBouquet() {
  if (gifted) return;
  if (isOpen(makerEl)) { surprise(); return; }
  state.recipe = null;
  state.mix = MIX;
  state.seed = randomSeed();
  requestBuild('new');
}

function nextTheme() {
  if (!current || gifted) return;
  if (state.recipe) {
    state.recipe.theme = (state.recipe.theme + 1) % THEMES.length;
    maker.show(state.recipe);
    recolour();
    toast(`~ ${THEMES[state.recipe.theme].name} ~`);
    return;
  }
  const now = performance.now();
  const theme = THEMES[(THEMES.indexOf(current.design.theme) + 1) % THEMES.length];
  palPrev = Float32Array.from(palette(now));
  current.design.recolor(recolorRng(current.seed, ++current.recolor), theme);
  palCur = current.design.palette(current.cloud.keys);
  palT0 = now;
  toast(`~ ${theme.name} ~`);
  dirty = true;
}

function togglePause() {
  state.paused = !state.paused;
  btn.pause.setAttribute('aria-pressed', String(state.paused));
  btn.pause.setAttribute('aria-label', state.paused ? 'Play' : 'Pause');
  btn.pause.querySelector('.lbl').textContent = state.paused ? 'play' : 'pause';
  dirty = true;
}

let toastTimer = 0;
function toast(msg, ms = 1800) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
}

// --------------------------------------------------------------------------
// adaptive quality
// --------------------------------------------------------------------------

const frameStats = { render: [], paint: [], covered: [], fpsFrames: 0, fpsT: 0, fps: 0 };

const gov = {
  fps: 30,
  holdUntil: 0,
  samples: [],          // { t, work, gap }
  events: [],           // what the governor did, for the debug overlay
  t0: performance.now(),
  hold(ms) { this.holdUntil = Math.max(this.holdUntil, performance.now() + ms); this.samples.length = 0; },
  log(msg) {
    this.events.push(`${((performance.now() - this.t0) / 1000).toFixed(1)}s ${msg}`);
    if (this.events.length > 6) this.events.shift();
    if (debug) console.log('quality:', msg);
  },
  sample(work, gap, now) {
    if (now < this.holdUntil || lastReq || exporting) return;   // an export competes for the CPU: don't judge
    this.samples.push({ t: now, work, gap });
    if (now - this.samples[0].t < GOV_WINDOW_MS) return;
    const w = median(this.samples.map((s) => s.work)), g = median(this.samples.map((s) => s.gap));
    this.samples.length = 0;
    const budgetMs = 1000 / this.fps;
    const why = `median frame ${w.toFixed(1)} ms work, ${g.toFixed(0)} ms apart`;
    // Only our own work is helped by drawing less often. Frames that arrive late while the work
    // is small are the browser's doing (power saving, compositing, a busy page), so that is
    // only reported.
    const heavy = w > budgetMs * 0.75 || (g > budgetMs * 1.3 && w > budgetMs * 0.4);
    if (!heavy) {
      if (g > budgetMs * 1.3 && !this.lateNoted) { this.log(`frames arrive late but work is small: not downgrading (${why})`); this.lateNoted = true; }
      return;
    }
    if (this.fps > 24) {
      this.fps = 24;
      this.log(`30→24 fps (${why})`);
      this.hold(GOV_HOLD.change);
    } else if (grid.level !== 'standard' && state.level === grid.level && !+params.get('cols') && !this.keepLevel) {
      // then coarser characters, one level at a time: that's fewer points, but as many per character
      this.fps = 30;
      setLevel(LEVEL_NAMES[LEVEL_NAMES.indexOf(grid.level) - 1], `lowered from ${grid.level}, too slow at 24 fps (${why})`);
      this.hold(GOV_HOLD.change);
    } else if (!this.slowNoted) {
      this.log(`still slow at 24 fps; points per character are kept, not cut (${why})`);
      this.slowNoted = true;
    }
  },
};

// --------------------------------------------------------------------------
// render loop
// --------------------------------------------------------------------------

let running = false, raf = 0, lastFrame = 0, nextDue = 0;

function start() {
  if (running || wall.el.open) return;   // it stands still behind the wallpaper sheet, which needs the time
  running = true;
  lastFrame = nextDue = performance.now();
  raf = requestAnimationFrame(tick);
}

function stop() {
  running = false;
  cancelAnimationFrame(raf);
}

function step(dt, now) {
  // spin: after a drag (or pause/speed change) ease back to the auto-spin speed
  const want = state.paused ? 0 : (speed() * TAU) / TURN_SECONDS;
  if (!drag) {
    if (reduced) spinVel = want;   // pause, speed changes and letting go of a drag take effect at once
    else {
      spinVel += (want - spinVel) * (1 - Math.exp(-dt / 0.7));
      if (Math.abs(spinVel - want) < 1e-4) spinVel = want;
    }
    angle = (angle + spinVel * dt) % TAU;
    if (!reduced) {                // with reduced motion a dragged tilt stays where it was let go
      tiltOff *= Math.exp(-dt / 0.45);
      if (Math.abs(tiltOff) < 0.02) tiltOff = 0;
    }
  }
  // fade out the old bouquet, swap, fade the new one in
  if (fade !== fadeTarget) {
    const [tin, tout] = reduced ? [0.25, 0.12] : [fadeIn, 0.3];   // the old bouquet fades out in 0.3 s
    fade = fadeTarget > fade ? Math.min(fadeTarget, fade + dt / tin) : Math.max(fadeTarget, fade - dt / tout);
    dirty = true;
  }
  if (pending && fade <= 0) swapIn(pending);
  // ease the view toward its target (resizes, zoom, tilt refits, panel)
  const k = reduced ? 1 : 1 - Math.exp(-dt / viewEase);   // refits (resize, zoom, panel) snap with reduced motion
  let moving = false;
  for (const key of ['K', 'cx', 'cy']) {
    const d = target[key] - view[key];
    if (Math.abs(d) > 1e-3) { view[key] += d * k; moving = true; } else view[key] = target[key];
  }
  return moving || drag || spinVel !== 0 || tiltOff !== 0 || now - palT0 < 1000 || growT0 !== null || growFixed !== null || dirty;
}

function tick(now) {
  if (!running) return;
  raf = requestAnimationFrame(tick);
  // pace to the target frame rate with an accumulator, so 24 fps averages out on 60/120 Hz screens
  const frameMs = 1000 / gov.fps;
  if (now < nextDue - 2) return;
  nextDue = now - nextDue > frameMs ? now + frameMs : nextDue + frameMs;
  const gap = now - lastFrame;
  lastFrame = now;
  const animating = step(Math.min(gap / 1000, 0.1), now);
  if (!current || !grid) return;
  // a few stars twinkle (10 times a second is plenty for slow swells), even while paused
  if (state.stars && !reduced && now - starT >= 100) { starT = now; painter.twinkle(starLevelNow, rend); }
  if (!animating) { gov.samples.length = 0; return; }   // paused and still: draw nothing
  const work = draw(now);
  if (fade >= 1) gov.sample(work, gap, now);
}

// one frame of the bouquet; returns how long it took
function draw(now) {
  let grow = growFixed;
  if (grow === null && growT0 !== null) {
    grow = (now - growT0) / 1000;
    if (grow >= GROW.total) { grow = null; growT0 = null; }
  }
  const t0 = performance.now();
  rend.frame({
    angle, tilt: tilt() + tiltOff, K: view.K, cx: view.cx, cy: view.cy, aspect: grid.aspect,
    palette: palette(now), fog: state.fog, ao: state.shadows, spec: state.highlights,
    fade: fadeTarget === 0 ? fade : easeOut(fade), grow,   // the exit fades evenly over its 0.3 s
  });
  const t1 = performance.now();
  painter.paint(rend);
  const t2 = performance.now();
  dirty = false;

  const fs = frameStats;
  for (const [arr, v] of [[fs.render, t1 - t0], [fs.paint, t2 - t1], [fs.covered, rend.covered]]) { arr.push(v); if (arr.length > 60) arr.shift(); }
  fs.fpsFrames++;
  if (now - fs.fpsT >= 1000) { fs.fps = (fs.fpsFrames * 1000) / (now - fs.fpsT); fs.fpsFrames = 0; fs.fpsT = now; }
  if (debug) drawDebug();
  return t2 - t0;
}

const REASONS = {
  cells: (b) => `${b.covered.toLocaleString()} cells × ${DENSITY.target}/cell`,
  max: (b) => `capped at the ${(b.points / 1000).toFixed(0)}k maximum`,
  min: () => `raised to the ${(DENSITY.min / 1000).toFixed(0)}k minimum`,
};

function drawDebug() {
  const c = current.cloud, b = c.budget, fs = frameStats, cov = median(fs.covered);
  debugEl.textContent = [
    `${fs.fps.toFixed(1)} fps (target ${gov.fps})   render ${median(fs.render).toFixed(1)} + paint ${median(fs.paint).toFixed(1)} ms`,
    `${c.n.toLocaleString()} pts   ${cov.toLocaleString()} cells   ${(c.n / Math.max(1, cov)).toFixed(0)} pts/cell   zoom ${Math.round(state.zoom * 100)}%`,
    `budget ${b.points.toLocaleString()}: ${REASONS[b.reason](b)}`,
    `detail ${grid.level}: ${state.levelWhy}`,
    `grid ${grid.cols}×${grid.rows}${makerScale < 1 ? ` (${Math.round(makerScale * 100)}% for the maker)` : ''}   cell ${grid.cw}×${grid.ch}px = ${(grid.cw / grid.dpr).toFixed(1)} css px   dpr ${grid.dpr} (device ${grid.dprDevice})`,
    `font weight ${painter.weight}, ink ${painter.ink.toFixed(3)}   tilt ${tilt()}°   built ${current.ms} ms`,
    `stars ${state.stars ? painter.stars.length : 'off'}   reduced motion ${reduced ? 'on: slow start, no fling, short transitions' : 'off'}   speed ${speed().toFixed(2)}×${state.speedUser === null ? ' (default)' : ' (set)'}`,
    ...(isOpen(makerEl) && window.visualViewport ? [`page ${Math.round(pageEnd.getBoundingClientRect().bottom)}, inner ${window.innerHeight}, visible ${Math.round(visualViewport.height)} from ${Math.round(visualViewport.offsetTop)}   keyboard ${keyboard ? keyboard.covered : 'closed'}`] : []),
    ...(gov.events.length ? gov.events : ['no downgrades']),
  ].join('\n');
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) stop();
  else { gov.hold(GOV_HOLD.visible); start(); }
});

// --------------------------------------------------------------------------
// resizing
// --------------------------------------------------------------------------

let resizeTimer = 0;
function applyResize() {
  let g = measureGrid();
  if (isOpen(makerEl) && current) { const old = grid; grid = g; scaleForMaker(); grid = old; g = measureGrid(); }
  gov.hold(GOV_HOLD.resize);
  if (grid && g.W === grid.W && g.H === grid.H && g.cw === grid.cw) { updateTarget(); return; }
  const wasPortrait = grid && portrait();
  const aspectChanged = !grid || g.aspect !== grid.aspect;
  useGrid(g);
  syncTiltSlider();
  if (!current) return;
  placeHint();
  if (aspectChanged || wasPortrait !== portrait()) current.geo = geometryFor(current.cloud);
  updateTarget(true);
  layoutStars();
  checkDensity();
}
new ResizeObserver(() => { clearTimeout(resizeTimer); resizeTimer = setTimeout(applyResize, grid ? 120 : 0); }).observe(canvas);

// --------------------------------------------------------------------------
// input: drag to turn, pinch to zoom, keyboard, buttons, settings
// --------------------------------------------------------------------------

// One finger (or the mouse) turns the bouquet, two pinch to zoom. `drag` is the gesture going on;
// whenever a finger lands or lifts it starts afresh from where the fingers are now, so going
// from one finger to two or back never jumps.
const fingers = new Map();        // pointers down on the canvas, oldest first: id -> { x, y }
const TAP = { ms: 250, move: 10, gapMs: 320, gapDist: 40 };
let tap = null, lastTap = null;   // a press that may still be a tap; the previous tap

// distance between two fingers; the floor stops tiny distances from making the zoom twitchy
const spread = (a, b) => Math.max(24, Math.hypot(a.x - b.x, a.y - b.y));

function regrip(t) {
  const [a, b] = fingers.values();
  if (!a) drag = null;
  else drag = { a, b, x: a.x, y: a.y, t, w: 0, dist: b ? spread(a, b) : 0, t0: t, afterPinch: !!drag?.b };
  canvas.classList.toggle('dragging', !!drag);
}

canvas.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' && (e.button !== 0 || fingers.size)) return;
  canvas.setPointerCapture(e.pointerId);
  fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  tap = fingers.size === 1 ? { x: e.clientX, y: e.clientY, t: e.timeStamp } : null;
  if (!tap) lastTap = null;
  regrip(e.timeStamp);
});
canvas.addEventListener('pointermove', (e) => {
  const f = fingers.get(e.pointerId);
  if (!f) return;
  f.x = e.clientX; f.y = e.clientY;
  if (tap && Math.hypot(f.x - tap.x, f.y - tap.y) > TAP.move) tap = null;
  if (drag.b) {
    if (pageZoomed()) return;
    // step by step rather than from the start, so turning back at a limit responds at once
    const d = spread(drag.a, drag.b);
    if (d !== drag.dist) setZoom(state.zoom * (d / drag.dist), ZOOM_EASE.pinch);
    drag.dist = d;
    return;
  }
  const dx = f.x - drag.x, dy = f.y - drag.y, dt = Math.max(8, e.timeStamp - drag.t) / 1000;
  const k = 2.6 / Math.min(grid.cssW, grid.cssH, 700);    // radians per CSS pixel
  angle += dx * k;
  tiltOff = clamp(tiltOff + dy * 0.18, -10 - tilt(), 60 - tilt());
  drag.w = drag.w * 0.5 + ((dx * k) / dt) * 0.5;          // smoothed fling speed
  drag.x = f.x; drag.y = f.y; drag.t = e.timeStamp;
  dirty = true;
});
function endDrag(e) {
  if (!fingers.delete(e.pointerId)) return;
  if (!fingers.size && !reduced) {
    // a flick keeps it turning and it eases back into the spin; with reduced motion it just stops
    // being dragged and carries on at the normal (slow) speed from where it was let go. The last
    // finger to leave a pinch often slips a little: that isn't a flick.
    const slip = drag.b || (drag.afterPinch && e.timeStamp - drag.t0 < 150);
    spinVel = slip || e.timeStamp - drag.t > 90 ? 0 : clamp(drag.w, -9, 9);
  }
  regrip(e.timeStamp);
  const tapped = tap && e.type === 'pointerup' && e.timeStamp - tap.t < TAP.ms ? tap : null;
  tap = null;
  if (tapped && lastTap && tapped.t - lastTap.t < TAP.gapMs && Math.hypot(tapped.x - lastTap.x, tapped.y - lastTap.y) < TAP.gapDist) {
    lastTap = null;
    setZoom(1, ZOOM_EASE.reset);
  } else lastTap = tapped && { x: tapped.x, y: tapped.y, t: e.timeStamp };
}
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);
canvas.addEventListener('lostpointercapture', endDrag);

// --- zoom: pinch, double-tap, wheel and trackpad, all through setZoom ------

const zoomInput = $('zoom'), ZOOM_MIN = +zoomInput.min, ZOOM_MAX = +zoomInput.max;
// how quickly the view follows (time constant, s); with reduced motion it always snaps
const ZOOM_EASE = { pinch: 0.04, wheel: 0.08, reset: 0.12 };

function setZoom(z, ease) {
  state.zoom = clamp(z, ZOOM_MIN, ZOOM_MAX);
  zoomInput.value = state.zoom;
  syncZoom();
  updateTarget(false, ease);
  checkDensity();
}

// The page itself can be zoomed by pinching the panel or the bar. While it is, pinches on the
// canvas go to the browser, or there'd be no way back out once the canvas fills the screen.
const pageZoomed = () => (window.visualViewport?.scale ?? 1) > 1.01;
window.visualViewport?.addEventListener('resize', () => { canvas.style.touchAction = pageZoomed() ? 'pinch-zoom' : ''; });

// a trackpad pinch arrives as ctrl+wheel with small deltas; a mouse wheel sends about 100 a notch.
// A pinch that starts by zooming the page back out stays with the page until it ends. Nothing says
// when a pinch ends, so a pause does; while still pinching out it has to be a longer one, as a
// hiccup in the browser would otherwise hand the rest of the pinch to the bouquet.
const PINCH_GAP = { ms: 250, pageOut: 600 };
let pinchT = -1e9, pinchPage = false;
canvas.addEventListener('wheel', (e) => {
  if (e.ctrlKey) {
    if (e.timeStamp - pinchT > (pinchPage && e.deltaY > 0 ? PINCH_GAP.pageOut : PINCH_GAP.ms)) pinchPage = pageZoomed();
    pinchT = e.timeStamp;
    if (pinchPage) return;
  }
  e.preventDefault();
  const px = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1);
  if (!px) return;
  const step = e.ctrlKey ? clamp(px, -20, 20) * 0.01 : clamp(px, -200, 200) * 0.0008;
  setZoom(state.zoom * Math.exp(-step), e.ctrlKey ? ZOOM_EASE.pinch : ZOOM_EASE.wheel);
}, { passive: false });

// Safari's own gesture events: cancelling them stops iOS zooming the page. On a Mac they are
// how a trackpad pinch arrives; on iOS the fingers above have already done the zooming.
let gestureScale = 1, gesturePage = false;
for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
  canvas.addEventListener(type, (e) => {
    if (type === 'gesturestart') gesturePage = pageZoomed();
    if (gesturePage) return;
    e.preventDefault();
    if (type === 'gesturechange' && !fingers.size && navigator.maxTouchPoints === 0) setZoom(state.zoom * (e.scale / gestureScale), ZOOM_EASE.pinch);
    gestureScale = e.scale || 1;
  }, { passive: false });
}

window.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || wall.el.open) return;   // the wallpaper sheet has its own Escape
  if (e.key === 'Escape') {
    if (e.isComposing) return;
    if (isOpen(panel)) closePanel(true);
    else if (isOpen(makerEl)) closeMaker(true);
    return;
  }
  const tag = e.target.tagName;
  if (tag === 'TEXTAREA') return;   // writing a message
  if ((tag === 'BUTTON' || tag === 'INPUT') && (e.key === ' ' || e.key === 'Enter')) return;   // let the control have it
  if (tag === 'INPUT' && e.key.startsWith('Arrow')) return;
  const key = e.key.toLowerCase();
  if (key === ' ') { e.preventDefault(); togglePause(); }
  else if (key === 'n') newBouquet();
  else if (key === 'c') nextTheme();
  else if (key === 'd') { debug = !debug; debugEl.hidden = !debug; if (debug && current) drawDebug(); }
  else if (key === 'f' && fullscreenSupported) toggleFullscreen();
});

// tapped buttons drop focus, so space goes back to pausing instead of pressing them again
function onTap(el, fn) {
  el.addEventListener('click', (e) => { fn(e); if (e.detail > 0) el.blur(); });
}
onTap(btn.new, newBouquet);
onTap(btn.theme, nextTheme);
onTap(btn.pause, togglePause);
onTap(btn.more, () => {
  if (isOpen(makerEl)) closeMaker();
  if (isOpen(panel)) closePanel(); else openPanel();
});
onTap(btn.close, () => closePanel(true));
backdrop.addEventListener('click', () => closePanel());

function openPanel() {
  panel.classList.add('open');
  panel.setAttribute('aria-hidden', 'false');
  btn.more.setAttribute('aria-expanded', 'true');
  if (!wide()) {
    backdrop.hidden = false;
    requestAnimationFrame(() => backdrop.classList.add('show'));
  }
  panel.focus({ preventScroll: true });
  gov.hold(GOV_HOLD.panel);
  updateTarget();
}

function closePanel(returnFocus = false) {
  panel.classList.remove('open');
  panel.setAttribute('aria-hidden', 'true');
  btn.more.setAttribute('aria-expanded', 'false');
  backdrop.classList.remove('show');
  setTimeout(() => { if (!backdrop.classList.contains('show')) backdrop.hidden = true; }, 260);
  if (returnFocus || panel.contains(document.activeElement)) btn.more.focus({ preventScroll: true });
  if (!returnFocus) btn.more.blur();
  gov.hold(GOV_HOLD.panel);
  updateTarget();
}

// swipe a sheet down to close it
function swipeToClose(grab, sheet, close) {
  let sheetDrag = null;
  grab.addEventListener('pointerdown', (e) => {
    sheetDrag = { id: e.pointerId, y: e.clientY, dy: 0 };
    grab.setPointerCapture(e.pointerId);
    sheet.classList.add('dragging');
  });
  grab.addEventListener('pointermove', (e) => {
    if (!sheetDrag || e.pointerId !== sheetDrag.id) return;
    sheetDrag.dy = Math.max(0, e.clientY - sheetDrag.y);
    sheet.style.transform = `translateY(${sheetDrag.dy}px)`;
  });
  const endSheet = (e) => {
    if (!sheetDrag || e.pointerId !== sheetDrag.id) return;
    sheet.classList.remove('dragging');
    sheet.style.transform = '';
    if (sheetDrag.dy > 70) close();
    sheetDrag = null;
  };
  grab.addEventListener('pointerup', endSheet);
  grab.addEventListener('pointercancel', endSheet);
}
swipeToClose($('grab'), panel, () => closePanel());

// --- the maker's sheet: full height, or short (tabs and buttons) for a bigger bouquet -----------

const mkGrab = $('mk-grab'), mkPages = makerEl.querySelector('.pages');
let pagesRest = null;             // the height its pages are moving to, while they move

// the sheet's height once it has settled (or right now, while it's being dragged)
const makerHeight = () => makerEl.offsetHeight + (pagesRest === null ? 0 : pagesRest - mkPages.offsetHeight);

function setSheet(short, animate = true) {
  const from = mkPages.offsetHeight;
  mkPages.classList.remove('moving');
  mkPages.style.height = '';
  makerEl.classList.toggle('short', short);
  const to = mkPages.offsetHeight;
  mkGrab.setAttribute('aria-expanded', String(!short));
  mkGrab.setAttribute('aria-label', short ? 'Show the choices' : 'Make the bouquet bigger');
  if (animate && from !== to) {
    pagesRest = to;
    mkPages.style.height = `${from}px`;
    mkPages.classList.add('moving');
    void mkPages.offsetHeight;    // start from here
    mkPages.style.height = `${to}px`;
    const run = (setSheet.run = {});
    setTimeout(() => { if (setSheet.run === run) { mkPages.classList.remove('moving'); mkPages.style.height = ''; pagesRest = null; } }, 280);
  } else { setSheet.run = null; pagesRest = null; }
  fitMaker();
}

// how much smaller the bouquet is above the sheet than on the full screen, and characters to match
function scaleForMaker() {
  const g = grid.star, geo = starGeo();
  makerScale = isOpen(makerEl) ? clamp(layoutFit(geo, fitRegion(g)).K / layoutFit(geo, fitRegion(g, false)).K, 0.4, 1) : 1;
}
function fitMaker() {
  if (!current || !grid) return;
  scaleForMaker();
  const g = measureGrid();
  if (g.cw !== grid.cw && g.level === grid.level) {
    regrid(g, fade > 0);
    updateTarget();
    layoutStars();
    draw(performance.now());
  } else updateTarget();
  checkDensity();
}

let mkDrag = null;
mkGrab.addEventListener('pointerdown', (e) => {
  const short = makerEl.classList.contains('short'), now = mkPages.offsetHeight;
  setSheet.run = null; pagesRest = null;
  mkPages.classList.remove('moving');
  makerEl.classList.remove('short');
  mkPages.style.height = '';
  mkDrag = { id: e.pointerId, y: e.clientY, dy: 0, short, from: now, full: mkPages.offsetHeight };
  mkPages.style.height = `${now}px`;
  mkPages.classList.add('dragged');
  mkGrab.setPointerCapture(e.pointerId);
  makerEl.classList.add('dragging');
});
mkGrab.addEventListener('pointermove', (e) => {
  if (!mkDrag || e.pointerId !== mkDrag.id) return;
  mkDrag.dy = e.clientY - mkDrag.y;
  mkPages.style.height = `${clamp(mkDrag.from - mkDrag.dy, 0, mkDrag.full)}px`;
  makerEl.style.transform = `translateY(${Math.max(0, mkDrag.dy - mkDrag.from)}px)`;   // past short: on its way out
  updateTarget();
});
function endMakerDrag(e) {
  if (!mkDrag || e.pointerId !== mkDrag.id) return;
  const { dy, short, from } = mkDrag;
  mkDrag = null;
  mkGrab.moved = dy;
  mkPages.classList.remove('dragged');
  makerEl.classList.remove('dragging');
  makerEl.style.transform = '';
  if (dy - from > 50) { closeMaker(); return; }
  setSheet(short ? dy > -40 : dy > 50);
}
mkGrab.addEventListener('pointerup', endMakerDrag);
mkGrab.addEventListener('pointercancel', endMakerDrag);
// a tap or Enter switches too; choosing a tab brings the sheet back up
mkGrab.addEventListener('click', (e) => {
  if (e.detail > 0) mkGrab.blur();
  if (Math.abs(mkGrab.moved || 0) < 6) setSheet(!makerEl.classList.contains('short'));
  mkGrab.moved = 0;
});
makerEl.querySelector('.tabs').addEventListener('click', () => { if (makerEl.classList.contains('short')) setSheet(false); });

function bindSlider(id, fmt, apply) {
  const input = $(id), out = $(`out-${id}`);
  const sync = () => {
    const v = +input.value;
    input.style.setProperty('--p', `${((v - input.min) / (input.max - input.min)) * 100}%`);
    out.textContent = fmt(v);
    return v;
  };
  input.addEventListener('input', () => { apply(sync()); dirty = true; });
  input.addEventListener('change', checkDensity);
  sync();
  return sync;
}
const syncSpeed = bindSlider('speed', (v) => `${v.toFixed(v < 1 ? 2 : 1)}×`, (v) => { state.speedUser = v; });
// until the speed slider is moved, it shows the default (slower with reduced motion)
function syncSpeedSlider() {
  if (state.speedUser !== null) return;
  $('speed').value = speed();
  syncSpeed();
}
const onMotionPref = () => { reduced = motionQuery.matches; syncSpeedSlider(); layoutStars(); dirty = true; };
if (motionQuery.addEventListener) motionQuery.addEventListener('change', onMotionPref);
else motionQuery.addListener(onMotionPref);   // older Safari
const syncTilt = bindSlider('tilt', (v) => `${v}°`, (v) => {
  state.tiltUser = v;
  if (current) { current.geo = geometryFor(current.cloud); updateTarget(); }
});
const syncZoom = bindSlider('zoom', (v) => `${Math.round(v * 100)}%`, (v) => { state.zoom = v; updateTarget(); });

// until the tilt slider is moved, it follows the orientation (more tilt in portrait)
function syncTiltSlider() {
  if (state.tiltUser !== null) return;
  tiltInput.value = tilt();
  syncTilt();
}

for (const id of ['fog', 'shadows', 'highlights']) {
  $(id).addEventListener('change', (e) => { state[id] = e.target.checked; dirty = true; });
}
// detail: the choice is remembered, and shows the level in use until one is chosen
function syncDetail() {
  $(`detail-${state.level}`).checked = true;
  $('detail-note').textContent = state.levelUser && state.levelUser !== state.level ? `${state.levelUser} was too slow here` : '';
}
for (const name of LEVEL_NAMES) {
  $(`detail-${name}`).addEventListener('change', () => {
    gov.keepLevel = state.levelUser === name;   // asked for again after it was lowered: leave it
    state.levelUser = name;
    try { localStorage.setItem(DETAIL_KEY, name); } catch { /* this visit only */ }
    gov.fps = 30;
    gov.slowNoted = false;
    gov.hold(GOV_HOLD.change);
    setLevel(name, 'chosen');
  });
}
$('stars').addEventListener('change', (e) => { state.stars = e.target.checked; layoutStars(); });

// --------------------------------------------------------------------------
// make a bouquet for someone (maker.js is the sheet, gift.js the recipe and its link)
// --------------------------------------------------------------------------

const EDIT_MS = 250;              // a few quick taps on + make one rebuild
let draft = null, editTimer = 0;  // the draft is kept while the page is open

const maker = setUpMaker(makerEl, {
  onFlowers: () => { clearTimeout(editTimer); editTimer = setTimeout(() => state.recipe && requestBuild('edit'), EDIT_MS); },
  onColours: recolour,
  onMessage: syncExportLabels,
});

// the flowers of a random bouquet, within the maker's limits and at most `max` of a kind, with paper and ribbon of any colour
function randomRecipe(message = '') {
  const seed = Math.floor(Math.random() * 2 ** 24), counts = {}, left = { false: MAX_MAINS, true: MAX_FILLERS };
  const design = new Design(seed, null, MIX), pick = (list) => Math.floor(Math.random() * list.length);
  for (const { kind } of design.flowers) {
    const f = FLOWERS.find((x) => x.kind === kind), group = String(!!f.filler);
    if (left[group] > 0 && (counts[kind] || 0) < f.max) { counts[kind] = (counts[kind] || 0) + 1; left[group]--; }
  }
  if (left.false === MAX_MAINS) counts.rose = 1;
  return { v: GIFT_VERSION, seed, counts, theme: THEMES.indexOf(design.theme), paper: pick(PAPERS), ribbon: pick(RIBBONS), message };
}

function surprise() {
  messageBox.blur();
  state.recipe = draft = randomRecipe(draft?.message);
  maker.show(draft);
  requestBuild('new');
}

// a recipe with the colours chosen last, if it's the one being made
function withColours(recipe) {
  const { seed, theme, paper, ribbon } = state.recipe || {};
  return seed === recipe.seed ? { ...recipe, theme, paper, ribbon } : recipe;
}

// colours don't need a rebuild: blend to them, here and in a bouquet that's about to fade in
function recolour() {
  for (const entry of [current, pending]) {
    if (!entry?.recipe || entry.seed !== state.recipe?.seed) continue;
    entry.recipe = withColours(entry.recipe);
    entry.design = giftDesign(entry.recipe);
    if (entry !== current) continue;
    const now = performance.now();
    palPrev = Float32Array.from(palette(now));
    palCur = entry.design.palette(entry.cloud.keys);
    palT0 = now;
  }
  dirty = true;
}

function openMaker() {
  if (isOpen(panel)) closePanel();
  if (gifted) leaveGift();
  makerEl.classList.add('open');
  makerEl.setAttribute('aria-hidden', 'false');
  makerEl.focus({ preventScroll: true });
  maker.firstTab();
  gov.hold(GOV_HOLD.panel);
  setSheet(false, false);
  if (!draft) surprise();
  else {
    maker.show(draft);
    if (state.recipe !== draft) { state.recipe = draft; requestBuild('new'); }
    else checkDensity();
  }
  syncExportLabels();
}

function closeMaker(returnFocus = false) {
  const focused = makerEl.contains(document.activeElement);
  makerEl.classList.remove('open');
  makerEl.setAttribute('aria-hidden', 'true');
  if (returnFocus || focused) btn.more.focus({ preventScroll: true });
  if (!returnFocus) btn.more.blur();
  gov.hold(GOV_HOLD.panel);
  fitMaker();       // the bouquet has more room now
}

// While the message is being typed, keep the sheet inside the part of the page that the on-screen
// keyboard and its toolbar leave visible. Phones cover the page without resizing it, and iOS may
// also scroll the visible part down (offsetTop). The page's own bottom edge is measured with a
// fixed element, as iOS can shrink window.innerHeight along with the keyboard.
const messageBox = $('mk-text'), pageEnd = $('page-end');
let keyboard = null;              // what the sheet was last fitted to: { covered, top, height }
let pressing = false;             // a press on the sheet: it stays put until that ends, or the tap would miss
function fitKeyboard() {
  const vv = window.visualViewport;
  if (!vv || (pressing && keyboard)) return;
  let next = null;
  // only while typing: iOS can go on reporting the old size after the keyboard has closed
  if (isOpen(makerEl) && document.activeElement === messageBox) {
    const zoomed = pageZoomed(), top = zoomed ? 0 : Math.max(0, vv.offsetTop), height = vv.height * (zoomed ? vv.scale : 1);
    const covered = Math.round(pageEnd.getBoundingClientRect().bottom - top - height);
    if (covered > 4) next = { covered, top: Math.round(top), height: Math.round(height) };
  }
  if (JSON.stringify(next) === JSON.stringify(keyboard)) return;
  const closed = keyboard && !next;
  keyboard = next;
  makerEl.classList.toggle('lifted', !!next);
  makerEl.classList.toggle('tight', !!next && next.height < 280);
  if (next) {
    makerEl.style.setProperty('--kb', `${next.covered}px`);
    makerEl.style.setProperty('--visible-top', `${next.top}px`);
    makerEl.style.setProperty('--visible', `${next.height}px`);
    // the message box in view within the sheet
    const pages = makerEl.querySelector('.pages');
    pages.scrollTop += Math.max(0, messageBox.getBoundingClientRect().bottom + 2 - pages.getBoundingClientRect().bottom);
  }
  if (closed) {
    makerEl.querySelector('.pages').scrollTop = 0;
    window.scrollTo(0, 0);        // iOS sometimes leaves the page scrolled
    updateTarget();
  }
}
// the keyboard slides, and its events can come early or not at all: look every frame for a while
let watchUntil = 0;
function watchKeyboard() {
  if (!isOpen(makerEl) && !keyboard) return;
  const idle = performance.now() > watchUntil;
  watchUntil = performance.now() + 1200;
  if (!idle) return;
  const look = () => { fitKeyboard(); if (performance.now() < watchUntil) requestAnimationFrame(look); };
  requestAnimationFrame(look);
}
window.visualViewport?.addEventListener('resize', fitKeyboard);
window.visualViewport?.addEventListener('scroll', fitKeyboard);
messageBox.addEventListener('focus', watchKeyboard);
// a moment later, as some browsers send a tap's click after its pointerup
messageBox.addEventListener('blur', () => setTimeout(watchKeyboard, 150));
// tapping anywhere else puts the keyboard away (iOS doesn't always do that itself)
window.addEventListener('pointerdown', (e) => {
  pressing = makerEl.contains(e.target);
  if (document.activeElement === messageBox && !e.target.closest?.('textarea, button, label')) messageBox.blur();
}, true);
for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, () => { pressing = false; setTimeout(watchKeyboard, 150); }, true);

function giftUrl(recipe) {
  const u = new URL(location.href);
  u.search = '';
  u.hash = `g${encodeGift({ ...recipe, message: cleanMessage(recipe.message) })}`;
  return u.toString();
}

let sentTimer = 0;
async function sendGift() {
  messageBox.blur();
  if (await shareLink(giftUrl(draft), 'a bouquet for you') !== 'copied') return;
  $('mk-send').textContent = 'link copied';
  clearTimeout(sentTimer);
  sentTimer = setTimeout(() => { $('mk-send').textContent = 'send'; }, 2000);
}

// screenshots and videos are the canvas only
function syncExportLabels() {
  const only = !!state.recipe?.message;
  if (!$('act-video').disabled) $('act-video-sub').textContent = only ? 'bouquet only' : 'one turn, loops';
  $('act-shot-sub').textContent = only ? 'bouquet only' : 'png';
}

onTap($('act-make'), openMaker);
onTap(giftOwn, openMaker);
onTap($('mk-close'), () => closeMaker(true));
onTap($('mk-surprise'), surprise);
onTap($('mk-send'), sendGift);

// --- opening a gift: the bouquet blooms, then the message, then "make your own" ---

let giftTimers = [];
function revealGift(bloomMs) {
  const steps = reduced ? [0, 400] : [250, 1700];
  giftTimers = [giftText, giftOwn].map((el, i) => setTimeout(() => el.classList.add('show'), bloomMs + steps[giftText.textContent ? i : 0]));
}

// The bouquet is fitted above the message; here the message moves up to sit just below it.
// Returns the areas that stars should leave clear.
function placeGift(mask) {
  giftEl.style.right = wide() && isOpen(panel) ? `${panel.offsetWidth}px` : '';
  giftText.style.transform = '';
  if (giftText.textContent && !sideways()) {
    const g = grid.star, row = Math.floor(mask.lastIndexOf(1) / g.cols) + 1;
    const up = giftText.getBoundingClientRect().top - (g.offY + row * g.ch) / g.dpr - 22;
    if (up > 0) giftText.style.transform = `translateY(${-Math.round(up)}px)`;
  }
  return [giftText, giftOwn].map((el) => el.getBoundingClientRect()).filter((r) => r.width);
}

function leaveGift() {
  gifted = false;
  giftTimers.forEach(clearTimeout);
  document.body.classList.remove('gifted');
  state.recipe = null;
  // a new history entry, so Back returns to the gift
  pageHash = '';
  history.pushState(null, '', location.pathname + location.search);
}
function followHash() {
  if (location.hash === pageHash) return;
  if (GIFT_HASH.test(location.hash) || GIFT_HASH.test(pageHash)) location.reload();
}
window.addEventListener('popstate', followHash);
window.addEventListener('hashchange', followHash);

// --------------------------------------------------------------------------
// first-visit hint: "drag to spin", once, just above the bar
// --------------------------------------------------------------------------
// It's a DOM element over the canvas, so screenshots (canvas pixels) and video exports
// (drawn offscreen) never contain it. ?hint in the URL shows it again for testing.

const HINT_KEY = 'ascii-bouquet.hint-seen';
const HINT_MS = 4000;
const hint = { el: $('hint'), text: $('hint-text'), timers: [], scheduled: false, done: false };

// without storage (private mode, blocked site data) it shows once per page load instead
function hintSeen() { try { return localStorage.getItem(HINT_KEY) === '1'; } catch { return false; } }
function markHintSeen() { try { localStorage.setItem(HINT_KEY, '1'); } catch { /* once per page load */ } }

// sit right on top of the bar: the bouquet is fitted to end at least a row of cells above it
function placeHint() {
  if (!hint.el.hidden) hint.el.style.bottom = `${Math.max(0, window.innerHeight - bar.getBoundingClientRect().top)}px`;
}

function maybeShowHint() {
  if (hint.done) return;
  if (document.hidden) {   // wait until someone is looking
    document.addEventListener('visibilitychange', () => setTimeout(maybeShowHint, 400), { once: true });
    return;
  }
  hint.done = true;
  if (!params.has('hint') && hintSeen()) return;
  markHintSeen();
  const mouse = window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  hint.text.textContent = mouse ? 'drag to spin · space to pause' : 'drag to spin';
  hint.el.hidden = false;
  placeHint();
  requestAnimationFrame(() => requestAnimationFrame(() => hint.el.classList.add('show')));
  hint.timers.push(setTimeout(() => hideHint(false), 700 + HINT_MS));
}

function hideHint(quick = true) {
  hint.timers.forEach(clearTimeout);
  hint.timers = [];
  if (hint.el.hidden) return;
  hint.el.classList.toggle('quick', quick);
  hint.el.classList.remove('show');
  hint.timers.push(setTimeout(() => { hint.el.hidden = true; hint.el.classList.remove('quick'); }, quick ? 200 : 800));
}

// a drag hides it, and a drag before it appears means it isn't needed at all
canvas.addEventListener('pointerdown', () => {
  if (!hint.el.hidden) hideHint();
  else if (!hint.done) { hint.done = true; markHintSeen(); }
});
window.addEventListener('pointerdown', (e) => { if (e.target.closest && e.target.closest('button')) hideHint(); }, true);
window.addEventListener('keydown', () => hideHint(), true);

// --------------------------------------------------------------------------
// share and export: screenshot, video, link, fullscreen
// --------------------------------------------------------------------------

const coarse = () => window.matchMedia('(pointer: coarse)').matches;
const fileName = (ext) => `bouquet-${current.seed}-${current.design.theme.name}.${ext}`;
const canShareFile = (file) => coarse() && !!navigator.canShare && navigator.canShare({ files: [file] });

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// phones get the share sheet (Save Image / Save Video / send to someone); elsewhere it downloads
async function shareOrSave(file) {
  if (canShareFile(file)) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  download(file, file.name);
}

function dataUrlToBlob(url) {
  const [head, b64] = url.split(',');
  const bin = atob(b64), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: head.slice(5, head.indexOf(';')) });
}

function screenshot() {
  if (!current) return;
  // synchronous, so the share sheet still counts as a response to the tap
  const file = new File([dataUrlToBlob(canvas.toDataURL('image/png'))], fileName('png'), { type: 'image/png' });
  shareOrSave(file);
  toast('screenshot');
}

function shareUrl() {
  if (current.recipe) return giftUrl(state.recipe ?? current.recipe);
  const u = new URL(location.href);
  u.search = '';
  u.searchParams.set('seed', current.seed);
  if (current.mix > 1) u.searchParams.set('v', current.mix);
  u.searchParams.set('theme', current.design.theme.name);
  if (current.recolor) u.searchParams.set('r', current.recolor);
  u.hash = '';
  return u.toString();
}

function copyLink() {
  if (current) shareLink(shareUrl(), 'ASCII Bouquet');
}

// the share sheet on phones, the clipboard elsewhere; resolves to 'copied' if it was copied
async function shareLink(url, title) {
  if (coarse() && navigator.share) {
    try { await navigator.share({ title, url }); return 'shared'; } catch (e) { if (e.name === 'AbortError') return 'cancelled'; }
  }
  try {
    await navigator.clipboard.writeText(url);
    toast('link copied');
    return 'copied';
  } catch {
    // no async clipboard (e.g. not a secure context): the old way
    const ta = Object.assign(document.createElement('textarea'), { value: url, readOnly: true });
    ta.style.cssText = 'position:fixed;opacity:0;left:0;top:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand && document.execCommand('copy');
    ta.remove();
    if (ok) { toast('link copied'); return 'copied'; }
    window.prompt('Copy this link', url);
    return 'shown';
  }
}

const fullscreenSupported = !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement;
function toggleFullscreen() {
  const el = document.documentElement;
  if (fsElement()) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  else (el.requestFullscreen || el.webkitRequestFullscreen).call(el);
}
for (const ev of ['fullscreenchange', 'webkitfullscreenchange'])
  document.addEventListener(ev, () => { $('act-fs-label').textContent = fsElement() ? 'exit fullscreen' : 'fullscreen'; });

// --- video ---------------------------------------------------------------

const job = {
  el: $('job'), text: $('job-text'), fill: $('job-fill'), bar: $('job-bar'), cancel: $('job-cancel'),
  done: $('job-done'), share: $('job-share'), save: $('job-save'), close: $('job-close'), note: $('job-note'),
};
let exporting = null, exported = null;

function showJob(text, note = '') {
  job.el.hidden = false;
  job.text.textContent = text;
  job.note.textContent = note;
  job.note.hidden = !note;
}

function hideJob() {
  job.el.hidden = true;
  exported = null;
}

// build the bouquet again for the video's own grid, in a worker of its own
function buildForVideo(msg, signal) {
  if (noWorker) return Promise.resolve(buildForView(msg));
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./build-worker.js', import.meta.url), { type: 'module' });
    const stop = () => { w.terminate(); reject(new DOMException('Export cancelled', 'AbortError')); };
    signal.addEventListener('abort', stop, { once: true });
    w.onmessage = (e) => {
      signal.removeEventListener('abort', stop);
      w.terminate();
      if (e.data.ok) resolve(e.data.cloud); else reject(new Error(e.data.error));
    };
    w.onerror = (e) => { w.terminate(); e.preventDefault?.(); resolve(buildForView(msg)); };
    w.postMessage({ id: 1, ...msg });
  });
}

async function exportVideo() {
  if (!current || exporting) return;
  closePanel();
  const ac = new AbortController();
  exporting = ac;
  exported = null;
  job.done.hidden = true;
  job.save.hidden = false;
  job.cancel.hidden = false;
  job.bar.hidden = false;
  job.fill.style.width = '0%';
  showJob('preparing video…');
  const started = performance.now();
  const { seed, design, mix, recipe } = current;
  try {
    const ex = await import('./export.js');
    const path = await ex.supportedPath();
    if (!path) throw new Error('this browser can’t make videos');
    if (path === 'mediarecorder') showJob('preparing video…', 'This browser has no WebCodecs, so the video is recorded in real time and may stutter.');
    const view = ex.videoView();
    const vt = state.tiltUser ?? TILT_PORTRAIT;    // the video is portrait
    const cloud = await buildForVideo({ seed, mix, recipe, view: { cols: view.cols, rows: view.rows, aspect: view.aspect, region: view.region, tilt: vt, zoom: state.zoom } }, ac.signal);
    // one full turn at the speed chosen with the slider; reduced motion doesn't slow the video
    const seconds = TURN_SECONDS / clamp(state.speedUser || 1, 0.5, 2);
    const run = path === 'webcodecs' ? ex.encodeLoop : ex.recordLoop;
    const result = await run({
      cloud, view, palette: design.palette(cloud.keys), tilt: vt, zoom: state.zoom,
      fog: state.fog, ao: state.shadows, spec: state.highlights, seconds, signal: ac.signal,
      starPool: state.stars ? makeStars(seed) : null,
      onProgress: (p) => { job.fill.style.width = `${(p * 100).toFixed(1)}%`; job.text.textContent = `rendering video · ${Math.round(p * 100)}%`; },
    });
    const name = `bouquet-${seed}-${design.theme.name}.${result.ext}`;
    exported = new File([result.blob], name, { type: result.blob.type });
    const mb = (result.blob.size / 1e6).toFixed(1), secs = ((performance.now() - started) / 1000).toFixed(0);
    showJob(`video ready · ${seconds.toFixed(0)} s loop, ${mb} MB`, job.note.hidden ? '' : job.note.textContent);
    job.cancel.hidden = true;
    job.bar.hidden = true;
    job.done.hidden = false;
    job.share.hidden = !canShareFile(exported);
    window.bouquetLastExport = { name, size: result.blob.size, frames: result.frames, codec: result.codec, ms: performance.now() - started };
    if (debug) console.log(`video: ${result.frames} frames, ${result.codec}, ${mb} MB in ${secs} s`);
  } catch (e) {
    if (e.name === 'AbortError') hideJob();
    else {
      console.error(e);
      showJob(`couldn’t make the video: ${e.message || e}`);
      job.cancel.hidden = true; job.bar.hidden = true; job.done.hidden = false;
      job.share.hidden = true; job.save.hidden = true;
    }
  } finally {
    exporting = null;
  }
}

// --- wallpaper -----------------------------------------------------------
// A preview sheet with its own view of the bouquet, starting from the live one. Every change shows
// at once in a quick, coarser preview; once it settles, the real picture is drawn and takes its
// place. What's saved is that picture's own file, so saving is one tap and never a surprise.

const wall = {
  el: $('wall'), frame: $('wall-frame'), img: $('wall-img'), wait: $('wall-wait'), status: $('wall-text'), bar: $('wall-bar'), fill: $('wall-fill'),
  sizes: $('wall-sizes'), msgRow: $('wall-msg-row'), msg: $('wall-msg'), save: $('wall-save'),
  quickEl: $('wall-quick'), reset: $('wall-reset'),
  lib: null, worker: null, subject: null, size: 'screen', built: null, file: null, url: '', run: 0, waitTimer: 0, savedTimer: 0,
  view: null, start: null, quick: null, quickFrame: 0, text: null, shown: null, drag: null, settleTimer: 0, loading: null,
};
const isPhone = () => coarse() && Math.min(screen.width, screen.height) < 600;

// what to draw: the bouquet being made, else the one on screen, from the angle it has right now
function wallSubject() {
  const mine = state.recipe && { ...state.recipe, counts: { ...state.recipe.counts } };
  return {
    seed: mine ? mine.seed : current.seed, mix: current.mix, recipe: mine || current.recipe,
    design: mine ? giftDesign(mine) : current.design,
    message: mine ? cleanMessage(mine.message) : '',
    look: { fog: state.fog, ao: state.shadows, spec: state.highlights }, stars: state.stars,
  };
}

async function openWall() {
  if (!current || wall.el.open) return;
  messageBox.blur();
  if (isOpen(panel)) closePanel();
  const s = wall.subject = wallSubject(), loading = wall.loading = new AbortController();
  wall.start = { angle, tilt: tilt() + tiltOff, zoom: state.zoom, lift: 0 };
  wall.view = { ...wall.start };
  syncWallView();
  wall.msg.checked = false;
  wall.msgRow.hidden = !s.message;
  wall.img.hidden = wall.quickEl.hidden = true;
  wall.sizes.hidden = isPhone();
  if (isPhone()) wall.size = 'screen';
  const cssW = Math.min(screen.width, screen.height), cssH = Math.max(screen.width, screen.height);
  if (isPhone()) setWallShape(cssW, cssH); else setWallShape(screen.width, screen.height);   // until the real size is known
  if (wall.el.showModal) wall.el.showModal(); else wall.el.setAttribute('open', '');
  stop();
  wall.el.focus({ preventScroll: true });   // rather than its first button
  noFile();
  waitForWall();
  try {
    const lib = wall.lib ||= await import('./wallpaper.js');
    // the quick preview uses the bouquet on screen, unless that's not (yet) the one to draw
    const flowers = (x) => JSON.stringify([x.seed, x.recipe ? Object.entries(x.recipe.counts).filter(([, n]) => n).sort() : x.mix]);
    const { cols, rows, aspect } = grid, cloud = flowers(s) === flowers(current) ? current.cloud
      : await buildForVideo({ seed: s.seed, mix: s.mix, recipe: s.recipe, view: { cols, rows, aspect, region: { x0: 0, y0: 0, w: cols, h: rows * 0.6, trim: true }, tilt: tilt(), zoom: 1 } }, loading.signal);
    if (loading.signal.aborted) return;
    if (!wall.sizes.childElementCount) addWallSizes(lib);
    wall.quick = new lib.Quick(wall.quickEl, cloud, { ...s.look, palette: s.design.palette(cloud.keys) });
    resizeWall();
  } catch (e) { if (!loading.signal.aborted) wallFailed(e); }
}

const WALL_SETTLE = 250;          // ms after the last change before the real picture is drawn

function noFile() {
  wall.run++;                      // the picture being drawn is out of date
  wall.file = null;
  wall.save.disabled = true;
  wall.save.textContent = 'save';
}

// a different screen size, or the message switched on or off
function resizeWall() {
  if (!wall.quick) return;
  const { lib } = wall, { W, H } = wall.size === 'screen' ? lib.screenSize(isPhone()) : lib.SIZES[wall.size];
  setWallShape(W, H);
  const was = wall.layout;
  wall.layout = lib.wallLayout(W, H);
  if (!was || was.W !== W || was.H !== H) stopWallWorker();
  if (!wall.quick.g || wall.quick.g.full.W !== W || wall.quick.g.full.H !== H) wall.quick.resize(W, H);
  wall.text = wall.msg.checked ? lib.layoutMessage(wall.subject.message, wall.layout) : null;
  quickWall();
  drawWall();
}

function quickWall() {
  wall.shown = wall.quick.draw(wall.view, wall.text, wall.subject.stars ? wall.subject.seed : null);
  wall.quickEl.hidden = false;
  clearTimeout(wall.waitTimer);
  wall.wait.hidden = true;
}

// the view was changed by hand: the quick preview now, the real picture once it has settled
function adjustWall(change) {
  if (!wall.view) return;
  Object.assign(wall.view, change);
  syncWallView();
  if (!wall.quick) return;         // still loading: it will start from this view
  noFile();
  if (!wall.quickFrame) wall.quickFrame = requestAnimationFrame(() => { wall.quickFrame = 0; if (wall.quick) quickWall(); });
  settleWall();
}
function settleWall() {
  clearTimeout(wall.settleTimer);
  wall.settleTimer = setTimeout(() => { if (wall.drag) settleWall(); else if (wall.quickFrame) settleWall(); else drawWall(); }, WALL_SETTLE);
}

function setWallShape(W, H) {
  wall.frame.style.setProperty('--w', W);
  wall.frame.style.setProperty('--h', H);
  wall.frame.classList.toggle('wide', W > H * 0.85);
}

function closeWall() {
  if (wall.el.close) wall.el.close(); else { wall.el.removeAttribute('open'); wallClosed(); }
}
function wallClosed() {
  wall.run++;                      // whatever is still being drawn isn't wanted any more
  wall.loading?.abort();
  stopWallWorker();
  clearTimeout(wall.waitTimer);
  clearTimeout(wall.settleTimer);
  cancelAnimationFrame(wall.quickFrame);
  wall.quickFrame = 0;
  wall.file = wall.subject = wall.view = wall.quick = wall.drag = wall.text = wall.shown = wall.layout = null;
  wall.quickEl.width = wall.quickEl.height = 0;
  wall.img.removeAttribute('src');
  if (wall.url) URL.revokeObjectURL(wall.url);
  wall.url = '';
  gov.hold(GOV_HOLD.visible);
  if (!document.hidden) start();
}

function stopWallWorker() {
  wall.worker?.stop();
  wall.worker = wall.built = null;
}

// Ask the worker for one step; without module workers the same code runs here instead.
function wallWorker(Still) {
  let w = null, local = null, next = 0;
  const waiting = new Map();
  const here = (m) => new Promise((r) => setTimeout(r, 30)).then(() => { local ||= new Still(); return m.build ? local.build(m.build) : local.draw(m.draw); });
  if (!noWorker) {
    try {
      w = new Worker(new URL('./wall-worker.js', import.meta.url), { type: 'module' });
      w.onmessage = ({ data }) => { const p = waiting.get(data.id); waiting.delete(data.id); if (data.error) p.reject(new Error(data.error)); else p.resolve(data.result); };
      w.onerror = (e) => { e.preventDefault?.(); w = null; for (const p of waiting.values()) here(p.m).then(p.resolve, p.reject); waiting.clear(); };
    } catch { w = null; }
  }
  return {
    ask: (m) => (w ? new Promise((resolve, reject) => { waiting.set(++next, { resolve, reject, m }); w.postMessage({ id: next, ...m }); }) : here(m)),
    stop: () => w?.terminate(),
  };
}

function wallProgress(share) { wall.fill.style.width = `${share * 100}%`; }

function waitForWall() {
  wallProgress(0.05);
  wall.bar.hidden = false;
  wall.status.textContent = 'drawing your wallpaper…';
  clearTimeout(wall.waitTimer);
  wall.waitTimer = setTimeout(() => { wall.wait.hidden = false; }, 300);   // only if it takes more than a moment
}
function wallFailed(e) {
  console.error(e);
  clearTimeout(wall.waitTimer);
  wall.wait.hidden = false;
  wall.bar.hidden = true;
  wall.status.textContent = 'couldn’t make the wallpaper';
  stopWallWorker();
}

// the real picture, exactly as the quick preview framed it
async function drawWall() {
  noFile();
  clearTimeout(wall.settleTimer);
  const run = wall.run, s = wall.subject, stale = () => run !== wall.run;
  const { lib, layout, text, shown: { frame, outline } } = wall;
  wall.save.textContent = 'drawing…';
  const t0 = performance.now(), times = {};
  try {
    // a much larger bouquet needs more points, and a much smaller one is quicker with fewer
    const k = wall.built ? frame.K / wall.built.K : 0;
    if (k < 0.8 || k > 1.15) {
      if (!wall.worker || wall.worker.busy) { stopWallWorker(); wall.worker = wallWorker(lib.Still); }   // don't wait for one nobody wants
      const w = wall.worker, { seed, mix, recipe } = s;
      wall.built = null;
      w.busy = true;
      const keys = await w.ask({ build: { seed, mix, recipe, frame, layout } });
      w.busy = false;
      if (wall.worker === w) wall.built = { K: frame.K, palette: s.design.palette(keys) };
      if (stale()) return;
    }
    times.build = performance.now() - t0;
    const still = await wall.worker.ask({ draw: { look: { ...s.look, palette: wall.built.palette }, frame } });
    if (stale()) return;
    times.draw = performance.now() - t0;
    await new Promise((r) => setTimeout(r, 20));   // let the page breathe before the pixels
    if (stale()) return;
    const picture = document.createElement('canvas'), painter = new Painter(picture);
    painter.configure(layout);
    lib.paintWallpaper(painter, { layout, still, frame, outline, text, starSeed: s.stars ? s.seed : null });
    times.paint = performance.now() - t0;
    const blob = await new Promise((r) => picture.toBlob(r, 'image/png'));
    picture.width = picture.height = 0;            // iOS is slow to give canvas memory back
    if (stale()) return;
    if (!blob) throw new Error('the picture is too large for this browser');
    const url = URL.createObjectURL(blob), next = Object.assign(new Image(), { src: url });
    await next.decode().catch(() => {});           // so it replaces the quick preview without a gap
    if (stale()) { URL.revokeObjectURL(url); return; }
    times.total = performance.now() - t0;
    const old = wall.url;
    wall.img.src = wall.url = url;
    wall.img.hidden = false;
    await wall.img.decode().catch(() => {});
    if (old) URL.revokeObjectURL(old);
    if (stale()) return;
    wall.file = new File([blob], lib.FILE_NAME, { type: 'image/png' });
    wall.quickEl.hidden = true;
    wall.save.disabled = false;
    wall.save.textContent = 'save';
    window.bouquetLastWallpaper = { W: layout.W, H: layout.H, cols: layout.cols, points: still.points, covered: still.covered, box: still.box, size: blob.size, layout, text, frame, times };
    if (debug) console.log(`wallpaper: ${layout.W}×${layout.H}, ${still.points} points, ${Math.round(times.total)} ms`, times);
  } catch (e) { if (!stale()) wallFailed(e); }
}

function addWallSizes(lib) {
  const here = lib.screenSize(false);
  for (const [key, { label, W, H }] of [['screen', here], ...Object.entries(lib.SIZES)]) {
    const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'wall-size', value: key, checked: key === wall.size });
    const look = Object.assign(document.createElement('span'), { textContent: label });
    look.append(Object.assign(document.createElement('small'), { textContent: `${W} × ${H}` }));
    const row = document.createElement('label');
    row.append(input, look);
    input.addEventListener('change', () => { wall.size = key; resizeWall(); });
    wall.sizes.append(row);
  }
}

async function saveWall() {
  const file = wall.file;
  if (!file) return;
  if (canShareFile(file)) {
    try { await navigator.share({ files: [file] }); closeWall(); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  download(file, file.name);
  wall.save.textContent = 'saved';
  clearTimeout(wall.savedTimer);
  wall.savedTimer = setTimeout(() => { if (wall.file) wall.save.textContent = 'save'; }, 2000);
}

wall.el.addEventListener('close', wallClosed);
wall.el.addEventListener('click', (e) => { if (e.target === wall.el && (e.clientX < wall.el.offsetLeft || e.clientX > wall.el.offsetLeft + wall.el.offsetWidth)) closeWall(); });
wall.msg.addEventListener('change', resizeWall);

const syncWall = {
  tilt: bindSlider('wall-tilt', (v) => `${v}°`, (tilt) => adjustWall({ tilt })),
  zoom: bindSlider('wall-zoom', (v) => `${Math.round(v * 100)}%`, (zoom) => adjustWall({ zoom })),
  lift: bindSlider('wall-lift', (v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}`, (lift) => adjustWall({ lift })),
};
function syncWallView() {
  const { view, start } = wall, turn = Math.round((((view.angle % TAU) + TAU) % TAU) * 180 / Math.PI) % 360;
  for (const [key, sync] of Object.entries(syncWall)) if (document.activeElement !== $(`wall-${key}`) || +$(`wall-${key}`).value !== view[key]) { $(`wall-${key}`).value = view[key]; sync(); }
  wall.frame.setAttribute('aria-valuenow', turn);
  wall.frame.setAttribute('aria-valuetext', `${turn}°`);
  wall.reset.disabled = Object.keys(start).every((key) => view[key] === start[key]);
}
onTap(wall.reset, () => adjustWall({ ...wall.start }));

// drag the picture to turn the bouquet: once across is half a turn
wall.frame.addEventListener('pointerdown', (e) => {
  if (wall.drag || !wall.view || e.button > 0) return;
  wall.drag = { id: e.pointerId, x: e.clientX };
  wall.frame.setPointerCapture(e.pointerId);
});
wall.frame.addEventListener('pointermove', (e) => {
  if (!wall.drag || e.pointerId !== wall.drag.id || e.clientX === wall.drag.x) return;
  const dx = e.clientX - wall.drag.x;
  wall.drag.x = e.clientX;
  adjustWall({ angle: wall.view.angle + (dx / wall.frame.clientWidth) * Math.PI });
});
for (const ev of ['pointerup', 'pointercancel']) wall.frame.addEventListener(ev, (e) => { if (wall.drag?.id === e.pointerId) wall.drag = null; });
wall.frame.addEventListener('keydown', (e) => {
  const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
  if (!by || !wall.view) return;
  e.preventDefault();
  adjustWall({ angle: wall.view.angle + by * TAU / 72 });
});
onTap($('wall-cancel'), closeWall);
onTap(wall.save, saveWall);
onTap($('act-wall'), openWall);
onTap($('mk-wall'), openWall);

job.cancel.addEventListener('click', () => exporting && exporting.abort());
job.close.addEventListener('click', () => { job.save.hidden = false; hideJob(); });
job.save.addEventListener('click', () => exported && download(exported, exported.name));
job.share.addEventListener('click', () => exported && shareOrSave(exported));

onTap($('act-video'), exportVideo);
onTap($('act-shot'), screenshot);
onTap($('act-link'), copyLink);
onTap($('act-fs'), toggleFullscreen);
$('act-fs').hidden = !fullscreenSupported;   // e.g. iPhone Safari
if (coarse() && navigator.share) $('act-link-label').textContent = 'share link';
if (typeof MediaRecorder === 'undefined' && typeof VideoEncoder === 'undefined') {
  $('act-video').disabled = true;
  $('act-video-sub').textContent = 'not supported here';
}

// installable app: cache the files so it opens offline (only on https or localhost)
if ('serviceWorker' in navigator && window.isSecureContext) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).catch((e) => console.warn('service worker:', e));
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController) toast('updated · reload for the new version', 4000); });
}

// --------------------------------------------------------------------------
// go
// --------------------------------------------------------------------------

debugEl.hidden = !debug;
useGrid(measureGrid());
syncDetail();
syncTiltSlider();
syncSpeedSlider();
syncExportLabels();
spinVel = (speed() * TAU) / TURN_SECONDS;   // start at full speed, or slowly with reduced motion
gov.hold(GOV_HOLD.start);
requestBuild('new');
start();

// for testing from the console / automation
window.bouquet = {
  state,
  stats: () => ({
    stars: painter.stars.length, reducedMotion: reduced, speed: speed(), speedUser: state.speedUser, spinVel, tiltOff, angle, zoom: state.zoom, view: { ...view }, growing: growT0 !== null,
    fps: frameStats.fps, targetFps: gov.fps, renderMs: median(frameStats.render), paintMs: median(frameStats.paint),
    points: current?.cloud.n ?? 0, covered: median(frameStats.covered), budget: current?.cloud.budget,
    grid: grid && { cols: grid.cols, rows: grid.rows, cw: grid.cw, ch: grid.ch, cellCss: grid.cw / grid.dpr, dpr: grid.dpr },
    level: grid?.level, levelWhy: state.levelWhy, across: rend.box ? rend.box.x1 - rend.box.x0 : 0, box: rend.box && { ...rend.box }, off: grid && [grid.offX, grid.offY], star: grid && { cw: grid.star.cw, ch: grid.star.ch, dpr: grid.dpr },
    ink: painter.ink, weight: painter.weight, tilt: tilt(), events: gov.events.slice(),
    buildMs: current?.ms, theme: current?.design.theme.name, seed: current?.seed, recipe: current?.recipe, ready: !!current && fade >= 1,
  }),
  setAngle: (a) => { angle = a; dirty = true; },
  starCells: () => painter.stars.map((s) => [s.cx, s.cy, s.char]),   // testing: where the stars are
  // testing: hold the bloom at t seconds, as if it started at the current pose (null to release)
  freezeGrow: (t) => { if (t !== null) rend.startBloom(angle, tilt()); growFixed = t; dirty = true; },
  // mean character (ramp index 1-9) and mean colour over the covered cells of the last frame
  brightness: () => {
    let n = 0, g = 0, c = 0;
    for (let i = 0; i < rend.glyph.length; i++) if (rend.glyph[i]) { n++; g += rend.glyph[i]; c += (rend.rgb[i * 3] + rend.rgb[i * 3 + 1] + rend.rgb[i * 3 + 2]) / 3; }
    return { ramp: g / n, colour: c / n, cells: n };
  },
  debugText: () => debugEl.textContent,
};
