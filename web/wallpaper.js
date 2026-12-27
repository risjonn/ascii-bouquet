// wallpaper.js - one still picture of a bouquet, sized for a phone, tablet or desktop screen.
//
// Same renderer and characters as the live view on a much finer grid. The heavy part (Still:
// building the points and shading them into characters) has no DOM in it and runs in
// wall-worker.js; the page turns the characters into pixels and adds the stars and the message.
// While the framing is being adjusted, Quick draws the same scene small and coarse on the page.
// Both follow one frame (frameBouquet), measured in pixels of the full picture.

import { buildForView } from './builder.js';
import { Renderer, Painter, fitGeometry, ASPECT, FONT_STACK, STAR_CHARS } from './renderer.js';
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
// The margins, and where the middle of the bouquet rests, in fractions of the screen. Upright
// screens leave room at the bottom for the lock screen's flashlight and camera buttons; clocks
// differ from phone to phone, so the bouquet just rests a little low and can be moved.
const CLEAR = { upright: { top: 0.05, bottom: 0.08, side: 0.03, rest: 0.54 }, wide: { top: 0.06, bottom: 0.06, side: 0.06, rest: 0.5 } };
const STAR_CELLS = 2;             // stars sit on a grid this many times coarser, to look as big as in the app
const STAR_EXTRA = 1.5;           // more stars than the live sky per cell, as the bouquet hides some of them
const CELL_MIN = 5;               // px; characters any narrower turn to mush
const QUICK = { side: 620, across: 90 };   // the quick preview: px along its short side, characters across
const WIDE_LIFT = 0.04;           // wide screens have no spare height: let the bouquet move this much of it

export const isWide = (W, H) => W > H * 0.85;

// the whole screen in device pixels (some phones swap width and height when held sideways)
export function screenSize(phone) {
  const dpr = window.devicePixelRatio || 1;
  let W = Math.round(screen.width * dpr), H = Math.round(screen.height * dpr);
  if (phone && W > H) [W, H] = [H, W];
  const k = Math.min(1, Math.sqrt(MAX_PIXELS / (W * H)));
  return { label: 'this screen', W: Math.floor(W * k), H: Math.floor(H * k) };
}

// The character grid, and the space for the bouquet (and its message) in pixels. A quick layout is
// a smaller, coarser picture of the same scene: `scale` is its size, and `area` stays full size.
export function wallLayout(W, H, quick = false) {
  const c = isWide(W, H) ? CLEAR.wide : CLEAR.upright;
  const area = { x: W * c.side, y: H * c.top, w: W * (1 - 2 * c.side), h: H * (1 - c.top - c.bottom) };
  const scale = quick ? Math.min(1, QUICK.side / Math.min(W, H)) : 1, w = Math.round(W * scale), h = Math.round(H * scale);
  const cw = Math.max(CELL_MIN, Math.round((Math.min(W, area.h * 1.1) * scale) / (quick ? QUICK.across : ACROSS))), ch = Math.round(cw * ASPECT);
  const cols = Math.floor(w / cw), rows = Math.floor(h / ch);
  return { W: w, H: h, cw, ch, cols, rows, offX: (w - cols * cw) >> 1, offY: (h - rows * ch) >> 1, aspect: ch / cw, area, scale, full: { W, H } };
}

// Where the bouquet and its message go, in full-size pixels.
// geo: fitGeometry with aspect 1, which covers a whole turn, so turning never changes the size.
// lift: 0 is the resting place, 1 and -1 the top and bottom of the space (or, for a bouquet zoomed
// past it, as far as shows its ends).
export function frameBouquet(geo, { angle, tilt, zoom, lift }, { area, full: { W, H } }, text) {
  const reserve = text ? text.gap + text.height : 0, tall = geo.y1 - geo.y0;
  const K = zoom * Math.min(area.w / 2 / geo.maxXTrim, (area.h - reserve) / tall);
  const wide = isWide(W, H), spare = area.h - reserve - K * tall, ends = [area.y, area.y + spare].sort((a, b) => a - b);
  const middle = H * (wide ? CLEAR.wide : CLEAR.upright).rest - (K * tall) / 2;
  const rest = spare > 0 ? Math.min(ends[1], Math.max(ends[0], middle)) : area.y + spare / 2, least = wide ? H * WIDE_LIFT : 0;
  const top = rest - lift * Math.max(least, lift > 0 ? rest - ends[0] : ends[1] - rest), bottom = top + K * tall;
  // the message moves with the bouquet, but never out of the clear space
  const textTop = text ? Math.max(area.y, Math.min(bottom + text.gap, area.y + area.h - text.height)) : null;
  return { angle, tilt, K, cx: area.x + area.w / 2, cy: top + K * geo.y1, fmax: geo.fmax, textTop, overlap: !!text && textTop < bottom };
}

// the same frame in the cells of a grid
const inCells = (f, g) => ({ K: (f.K * g.scale) / g.cw, cx: (f.cx * g.scale - g.offX) / g.cw, cy: (f.cy * g.scale - g.offY) / g.ch, fmax: f.fmax });

function shade(rend, look, frame, g) {
  const { K, cx, cy } = inCells(frame, g);
  rend.frame({ ...look, angle: frame.angle, tilt: frame.tilt, K, cx, cy, aspect: g.aspect, fade: 1 });
}

// The part that runs in the worker. build() returns the material keys, for the page to colour;
// draw() can then be called again for other frames without another build.
export class Still {
  // job: { seed, mix, recipe, frame, layout }
  build({ seed, mix, recipe, frame, layout: g }) {
    this.g = g;
    this.cloud = buildForView({ seed, mix, recipe, view: {
      cols: g.cols, rows: g.rows, aspect: g.aspect, tilt: frame.tilt, zoom: 1, angle: frame.angle, maxPoints: MAX_POINTS,
      fit: () => inCells(frame, g),
    } });
    return this.cloud.keys;
  }

  // look: { palette, fog, ao, spec }
  draw({ look, frame }) {
    const { cloud, g } = this, rend = new Renderer();
    rend.setCloud(cloud);
    rend.setGrid(g.cols, g.rows);
    shade(rend, look, frame, g);
    return { w: g.cols, h: g.rows, glyph: rend.glyph, rgb: rend.rgb, box: rend.box, points: cloud.n, covered: rend.covered };
  }
}

// --------------------------------------------------------------------------
// on the page: pixels, stars and the message
// --------------------------------------------------------------------------

// The quick preview, drawn on the page from a bouquet that's already built.
export class Quick {
  constructor(canvas, cloud, look) {
    Object.assign(this, { cloud, look, painter: new Painter(canvas), rend: new Renderer(), geos: new Map() });
    this.rend.setCloud(cloud);
  }

  resize(W, H) {
    this.g = wallLayout(W, H, true);
    this.painter.configure(this.g);
    this.rend.setGrid(this.g.cols, this.g.rows);
  }

  geometry(tilt) {
    const { P, n } = this.cloud;
    if (!this.geos.has(tilt)) {
      this.outer ||= outermost(P, n);
      const all = fitGeometry(P, n, tilt, 1, Math.max(1, Math.floor(n / 3000))), tips = fitGeometry(this.outer, this.outer.length / 3, tilt, 1, 1);
      this.geos.set(tilt, { ...all, y0: Math.min(all.y0, tips.y0), y1: Math.max(all.y1, tips.y1), fmax: Math.max(all.fmax, tips.fmax) });
    }
    return this.geos.get(tilt);
  }

  // Returns what the full picture needs to match this one: the frame, and the outline the stars avoid.
  draw(view, text, starSeed) {
    const { g, rend, painter } = this, frame = frameBouquet(this.geometry(view.tilt), view, g, text);
    shade(rend, this.look, frame, g);
    const outline = outlineOf(rend, g);
    paintWallpaper(painter, { layout: g, still: rend, frame, outline, text, starSeed });
    return { frame, outline };
  }
}

// The farthest point in each of many directions: thin tips and ribbon ends that a sample can miss.
function outermost(P, n) {
  const A = 48, B = 24, far = new Float32Array(A * B), at = new Int32Array(A * B).fill(-1);
  for (let i = 0; i < n; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2], r = Math.hypot(x, y, z) || 1e-6;
    const k = Math.min(B - 1, Math.floor(((y / r + 1) / 2) * B)) * A + Math.min(A - 1, Math.floor(((Math.atan2(z, x) / Math.PI + 1) / 2) * A));
    if (r > far[k]) { far[k] = r; at[k] = i; }
  }
  return Float32Array.from([...at].filter((i) => i >= 0).flatMap((i) => [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]));
}

// each row of characters, from the bouquet's first to its last (stars don't shine through gaps), in full-size pixels
function outlineOf({ glyph }, g) {
  const spans = [];
  for (let y = 0; y < g.rows; y++) {
    let a = -1, b = -1;
    for (let x = 0; x < g.cols; x++) if (glyph[y * g.cols + x]) { if (a < 0) a = x; b = x; }
    spans.push(a < 0 ? [Infinity, -Infinity] : [(g.offX + a * g.cw) / g.scale, (g.offX + (b + 1) * g.cw) / g.scale]);
  }
  return { spans, y0: g.offY / g.scale, rowH: g.ch / g.scale };
}

const textFont = (px) => `400 ${px}px ${FONT_STACK}`;

// The message in evenly long lines: { lines, px, lineH, height, gap }, or null without one.
export function layoutMessage(message, g) {
  if (!message) return null;
  const { W, H } = g.full, wide = isWide(W, H), unit = Math.min(W, g.area.h * 1.1);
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

// scene: { layout, still (the characters), frame, outline, text (from layoutMessage), starSeed (null: no stars) }
export function paintWallpaper(painter, { layout: g, still, frame, outline, text, starSeed }) {
  const ctx = painter.ctx;
  painter.prev = { x0: 0, y0: 0, x1: g.cols, y1: g.rows };   // redraw all of it
  painter.paint(still);
  ctx.save();
  ctx.scale(g.scale, g.scale);     // the rest is in full-size pixels
  if (starSeed !== null) drawStars(ctx, wallLayout(g.full.W, g.full.H), outline, starSeed, text && { top: frame.textTop - text.px, bottom: frame.textTop + text.height + text.px });
  if (text) {
    ctx.font = textFont(text.px);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.direction = /^[^\p{L}]*[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(text.lines[0]) ? 'rtl' : 'ltr';
    const write = () => text.lines.forEach((line, i) => ctx.fillText(line, g.full.W / 2, frame.textTop + (i + 0.5) * text.lineH));
    if (frame.overlap) {           // over the flowers: a soft shadow keeps it readable
      ctx.shadowColor = 'rgb(6, 6, 18)';
      ctx.shadowBlur = text.px * 0.7 * g.scale;
      ctx.fillStyle = 'rgb(6, 6, 18)';
      for (let i = 0; i < 4; i++) write();
      ctx.shadowBlur = 0;
    }
    ctx.fillStyle = 'rgba(240, 234, 250, 0.88)';
    write();
  }
  ctx.restore();
}

// g: the full-size layout, whatever size is being drawn, so every star keeps its place
function drawStars(ctx, g, { spans, y0, rowH }, seed, textBand) {
  const cw = g.cw * STAR_CELLS, ch = g.ch * STAR_CELLS, cols = Math.floor(g.W / cw), rows = Math.floor(g.H / ch), pad = 3 * g.cw;
  const hidden = ({ cx, cy }) => {
    const top = cy * ch, x0 = cx * cw - pad, x1 = (cx + 1) * cw + pad;
    if (textBand && top + ch > textBand.top && top < textBand.bottom) return true;
    for (let y = Math.max(0, Math.floor((top - y0) / rowH) - 1); y <= Math.min(spans.length - 1, Math.ceil((top + ch - y0) / rowH)); y++) if (x1 > spans[y][0] && x0 < spans[y][1]) return true;
    return false;
  };
  ctx.font = `400 100px ${FONT_STACK}`;
  ctx.font = `400 ${(100 * cw) / ctx.measureText('M').width}px ${FONT_STACK}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  // placed first and hidden after, so turning the bouquet covers stars but never moves one
  for (const s of placeStars(makeStars(seed), cols, rows, () => false, STAR_EXTRA)) {
    if (hidden(s)) continue;
    const { b, char } = starLevel(s, 0, false), y = (s.cy + 0.5) * ch;
    ctx.fillStyle = `rgba(${s.rgb.join(',')},${b.toFixed(3)})`;
    ctx.fillText(STAR_CHARS[char], (s.cx + 0.5) * cw, y);
  }
}
