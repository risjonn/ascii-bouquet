// wallpaper.js - one still picture of a bouquet, sized for a phone, tablet or desktop screen.
//
// Same renderer and characters as the live view on a much finer grid. The heavy part (Still:
// building the points and shading them into characters) has no DOM in it and runs in
// wall-worker.js; the page turns the characters into pixels and adds the stars and the message.

import { buildForView } from './builder.js';
import { Renderer, Painter, viewMatrix, ASPECT, CAMERA_DIST, FONT_STACK, STAR_CHARS } from './renderer.js';
import { makeStars, placeStars, starLevel } from './stars.js';

export const FILE_NAME = 'ascii-bouquet-wallpaper.png';
export const SIZES = {
  phone: { label: 'phone', W: 1290, H: 2796 },
  desktop: { label: 'desktop 16:9', W: 2560, H: 1440 },
  tablet: { label: 'tablet', W: 2048, H: 2732 },
};
const MAX_PIXELS = 16_000_000;    // iOS refuses canvases much larger than this
const ACROSS = 180;               // characters across the bouquet's space
const MAX_POINTS = 900_000;
// Upright screens leave room for the lock screen: its clock and widgets at the top, the
// flashlight and camera buttons at the bottom. On wide ones the bouquet is centred.
const CLEAR = { upright: { top: 0.3, bottom: 0.12, side: 0.03 }, wide: { top: 0.06, bottom: 0.06, side: 0.06 } };
const CLOCK_STARS = 0.45;         // stars behind the clock are this bright
const STAR_CELLS = 2;             // stars sit on a grid this many times coarser, to look as big as in the app
const CELL_MIN = 5;               // px; characters any narrower turn to mush

export const isWide = (W, H) => W > H * 0.85;

// the whole screen in device pixels (some phones swap width and height when held sideways)
export function screenSize(phone) {
  const dpr = window.devicePixelRatio || 1;
  let W = Math.round(screen.width * dpr), H = Math.round(screen.height * dpr);
  if (phone && W > H) [W, H] = [H, W];
  const k = Math.min(1, Math.sqrt(MAX_PIXELS / (W * H)));
  return { label: 'this screen', W: Math.floor(W * k), H: Math.floor(H * k) };
}

// the character grid, and the space for the bouquet (and its message) in pixels
export function wallLayout(W, H) {
  const c = isWide(W, H) ? CLEAR.wide : CLEAR.upright;
  const area = { x: W * c.side, y: H * c.top, w: W * (1 - 2 * c.side), h: H * (1 - c.top - c.bottom) };
  const cw = Math.max(CELL_MIN, Math.round(Math.min(W, area.h * 1.1) / ACROSS)), ch = Math.round(cw * ASPECT);
  const cols = Math.floor(W / cw), rows = Math.floor(H / ch);
  return { W, H, cw, ch, cols, rows, offX: (W - cols * cw) >> 1, offY: (H - rows * ch) >> 1, aspect: ch / cw, area };
}

// Scale and position that fill the space from one angle. A live bouquet has to fit all the way
// round; a still one can be larger.
function fitStill(P, n, angle, tilt, g, reserve) {
  const R = viewMatrix(angle, tilt), D = CAMERA_DIST;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, fmax = 1;
  for (let i = 0; i < n; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    const f = D / (D - (R[6] * x + R[7] * y + R[8] * z));
    const X = (R[0] * x + R[1] * y + R[2] * z) * f, Y = ((R[3] * x + R[4] * y + R[5] * z) * f) / g.aspect;
    if (X < x0) x0 = X;
    if (X > x1) x1 = X;
    if (Y < y0) y0 = Y;
    if (Y > y1) y1 = Y;
    if (f > fmax) fmax = f;
  }
  const { area } = g, w = area.w / g.cw - 1, h = (area.h - reserve) / g.ch - 1;
  const K = Math.min(w / (x1 - x0), h / (y1 - y0));
  const midX = (area.x + area.w / 2 - g.offX) / g.cw, midY = (area.y + (area.h - reserve) / 2 - g.offY) / g.ch;
  return { K, cx: midX - (K * (x0 + x1)) / 2, cy: midY + (K * (y0 + y1)) / 2, fmax };
}

// The part that runs in the worker. build() returns the material keys, for the page to colour;
// draw() can then be called again (with or without a message) without another build.
export class Still {
  // job: { seed, mix, recipe, angle, tilt, layout }
  build({ seed, mix, recipe, angle, tilt, layout: g }) {
    Object.assign(this, { angle, tilt, g });
    this.cloud = buildForView({ seed, mix, recipe, view: {
      cols: g.cols, rows: g.rows, aspect: g.aspect, tilt, zoom: 1, angle, maxPoints: MAX_POINTS,
      fit: (P, n) => fitStill(P, n, angle, tilt, g, 0),
    } });
    return this.cloud.keys;
  }

  // look: { palette, fog, ao, spec }; reserve: pixels to keep free under the bouquet
  draw(look, reserve) {
    const { cloud, g } = this, rend = new Renderer();
    rend.setCloud(cloud);
    rend.setGrid(g.cols, g.rows);
    const { K, cx, cy } = fitStill(cloud.P, cloud.n, this.angle, this.tilt, g, reserve);
    rend.frame({ ...look, angle: this.angle, tilt: this.tilt, K, cx, cy, aspect: g.aspect, fade: 1 });
    return { w: g.cols, h: g.rows, glyph: rend.glyph, rgb: rend.rgb, box: rend.box, points: cloud.n, covered: rend.covered };
  }
}

// --------------------------------------------------------------------------
// on the page: pixels, stars and the message
// --------------------------------------------------------------------------

const textFont = (px) => `400 ${px}px ${FONT_STACK}`;

// The message in evenly long lines: { lines, px, lineH, height, gap }, or null without one.
export function layoutMessage(message, g) {
  if (!message) return null;
  const wide = isWide(g.W, g.H), unit = Math.min(g.W, g.area.h * 1.1);
  const px = Math.round(unit * (wide ? 0.024 : 0.034)), lineH = Math.round(px * 1.6), gap = Math.round(px * 1.5);
  const ctx = document.createElement('canvas').getContext('2d');
  ctx.font = textFont(px);
  const width = (s) => ctx.measureText(s).width, max = unit * 0.76;
  // break between words, and inside one only if it's longer than a line (or has no spaces, like Chinese)
  const letters = (s) => (typeof Intl !== 'undefined' && Intl.Segmenter ? Array.from(new Intl.Segmenter().segment(s), (x) => x.segment) : [...s]);
  const wrap = (limit) => {
    const lines = [];
    let line = '';
    for (const word of message.split(' ')) {
      const next = line ? `${line} ${word}` : word;
      if (width(next) <= limit) { line = next; continue; }
      if (line && width(word) <= limit) { lines.push(line); line = word; continue; }
      line = line ? `${line} ` : '';
      for (const c of letters(word)) {
        if (line && width(line + c) > limit) { lines.push(line.trimEnd()); line = ''; }
        line += c;
      }
    }
    if (line) lines.push(line);
    return lines;
  };
  // the narrowest width that doesn't need another line
  const count = wrap(max).length;
  let lo = max / 3, hi = max;
  for (let i = 0; i < 12 && count > 1; i++) { const mid = (lo + hi) / 2; if (wrap(mid).length <= count) hi = mid; else lo = mid; }
  const lines = wrap(hi);
  return { lines, px, lineH, gap, height: lines.length * lineH };
}

// scene: { layout, still (from draw), text (from layoutMessage), starSeed (null: no stars) }
export function paintWallpaper({ layout: g, still, text, starSeed }) {
  const canvas = document.createElement('canvas'), painter = new Painter(canvas), ctx = painter.ctx;
  painter.configure(g);
  painter.paint(still);
  const textTop = still.box ? g.offY + still.box.y1 * g.ch + (text ? text.gap : 0) : g.area.y;
  if (starSeed !== null) drawStars(ctx, g, still, starSeed, text && { top: textTop - text.px, bottom: textTop + text.height + text.px });
  if (text) {
    ctx.font = textFont(text.px);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.direction = /^[^\p{L}]*[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(text.lines[0]) ? 'rtl' : 'ltr';
    ctx.fillStyle = 'rgba(240, 234, 250, 0.88)';
    text.lines.forEach((line, i) => ctx.fillText(line, g.W / 2, textTop + (i + 0.5) * text.lineH));
  }
  return canvas;
}

function drawStars(ctx, g, still, seed, textBand) {
  const cw = g.cw * STAR_CELLS, ch = g.ch * STAR_CELLS, cols = Math.floor(g.W / cw), rows = Math.floor(g.H / ch);
  // on each row, from the bouquet's first character to its last (stars don't shine through gaps)
  const span = Array.from({ length: g.rows }, () => [Infinity, -Infinity]);
  for (let y = 0; y < g.rows; y++) for (let x = 0; x < g.cols; x++) if (still.glyph[y * g.cols + x]) { span[y][0] = Math.min(span[y][0], x); span[y][1] = x; }
  const blocked = (cx, cy) => {
    const top = cy * ch, x0 = (cx * cw - g.offX) / g.cw - 3, x1 = ((cx + 1) * cw - g.offX) / g.cw + 3;
    if (textBand && top + ch > textBand.top && top < textBand.bottom) return true;
    for (let y = Math.max(0, Math.floor((top - g.offY) / g.ch) - 1); y <= Math.min(g.rows - 1, Math.ceil((top + ch - g.offY) / g.ch) + 1); y++) if (x1 > span[y][0] && x0 < span[y][1]) return true;
    return false;
  };
  ctx.font = `400 100px ${FONT_STACK}`;
  ctx.font = `400 ${(100 * cw) / ctx.measureText('M').width}px ${FONT_STACK}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const wide = isWide(g.W, g.H), clock = CLEAR.upright.top;
  for (const s of placeStars(makeStars(seed), cols, rows, blocked)) {
    const { b, char } = starLevel(s, 0, false), y = (s.cy + 0.5) * ch;
    // dim behind the clock, easing back to full just below it
    const k = wide ? 1 : CLOCK_STARS + (1 - CLOCK_STARS) * Math.min(1, Math.max(0, (y / g.H - clock) / 0.08));
    ctx.fillStyle = `rgba(${s.rgb.join(',')},${(b * k).toFixed(3)})`;
    ctx.fillText(STAR_CHARS[char], (s.cx + 0.5) * cw, y);
  }
}
