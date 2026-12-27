// stars.js - a faint ASCII starfield behind the bouquet.
//
// Each bouquet seed gets its own pool of stars, placed in screen fractions, so the same seed
// gives the same sky on any screen and it reflows on resize. Stars are placed on the character
// grid and kept dim; the painter hides the ones the bouquet is in front of. A few twinkle (slowly
// brighten and dim) and the odd one sparkles; with reduced motion they stay still.

import { Rng } from './builder.js';
import { viewMatrix, CAMERA_DIST, STAR_CHARS } from './renderer.js';

export { STAR_CHARS };   // indexes into it: 0 '.', 1 '·', 2 '+', 3 '*'
const COLOURS = [[214, 218, 240], [178, 198, 242], [238, 198, 222]];   // soft white, pale blue, pale pink
const DENSITY = 0.012;            // stars per character cell
const POOL = 900;

export function makeStars(seed) {
  const rng = new Rng((seed ^ 0x51a7f00d) >>> 0), pool = [];
  for (let i = 0; i < POOL; i++) {
    const r = rng.random();
    const char = r < 0.5 ? 0 : r < 0.83 ? 1 : r < 0.97 ? 2 : 3;
    const c = rng.random();
    pool.push({
      x: rng.random(), y: rng.random(), char,
      rgb: COLOURS[c < 0.6 ? 0 : c < 0.82 ? 1 : 2],
      base: 0.2 + 0.2 * rng.random() + (char >= 2 ? 0.05 : 0),   // dim: about a fifth to two fifths of full
      // some slowly swell and fade now and then; a few give a brief sparkle
      tw: rng.random() < 0.35 ? { period: 4 + 6 * rng.random(), phase: rng.random(), amp: 0.6 + 0.6 * rng.random() } : null,
      sp: rng.random() < 0.07 ? { period: 7 + 9 * rng.random(), offset: rng.random() } : null,
    });
  }
  return pool;
}

// Cells the bouquet covers at some point over a full turn (plus one cell around it).
export function sweptMask(cloud, cols, rows, aspect, fit, tiltDeg) {
  const mask = new Uint8Array(cols * rows), P = cloud.P, D = CAMERA_DIST;
  const stride = Math.max(1, Math.floor(cloud.n / 5000));
  for (let k = 0; k < 16; k++) {
    const R = viewMatrix((k / 16) * Math.PI * 2, tiltDeg);
    for (let i = 0; i < cloud.n; i += stride) {
      const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
      const f = D / (D - (R[6] * x + R[7] * y + R[8] * z));
      const cx = Math.floor(fit.cx + fit.K * (R[0] * x + R[1] * y + R[2] * z) * f);
      const cy = Math.floor(fit.cy - (fit.K / aspect) * (R[3] * x + R[4] * y + R[5] * z) * f);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const X = cx + dx, Y = cy + dy;
        if (X >= 0 && X < cols && Y >= 0 && Y < rows) mask[Y * cols + X] = 1;
      }
    }
  }
  return mask;
}

// Stars for a grid: about DENSITY per cell, skipping blocked cells (the bar, a message). Stars in
// cells that are `behind` the bouquet (its sweep) come on top of that number, as thick as the rest.
export function placeStars(pool, cols, rows, blocked, density = 1, behind = () => false) {
  const want = Math.round(cols * rows * DENSITY * density), taken = new Set(), out = [];
  let open = 0;
  for (const s of pool) {
    if (open >= want) break;
    const cx = Math.min(cols - 1, Math.floor(s.x * cols)), cy = Math.min(rows - 1, Math.floor(s.y * rows));
    const ci = cy * cols + cx;
    if (blocked(cx, cy) || taken.has(ci)) continue;
    taken.add(ci);
    if (!behind(cx, cy)) open++;
    out.push({ ...s, cx, cy, ci, key: -1 });
  }
  return out;
}

// Brightness (0..1) and character of a star at time t (seconds). loop > 0 makes every
// twinkle and sparkle repeat a whole number of times in that many seconds (seamless videos).
export function starLevel(s, t, animate, loop = 0) {
  if (!animate) return { b: s.base, char: s.char };
  const fit = (p) => (loop > 0 ? loop / Math.max(1, Math.round(loop / p)) : p);
  let b = s.base, char = s.char;
  if (s.tw) {
    const w = Math.sin(2 * Math.PI * (t / fit(s.tw.period) + s.tw.phase));
    b *= 1 + s.tw.amp * Math.max(0, w) ** 3;   // mostly steady, swelling now and then
  }
  if (s.sp) {
    const P = fit(s.sp.period), ph = (((t / P + s.sp.offset) % 1) + 1) % 1 * P;   // seconds into this cycle
    if (ph < 0.4) {
      const k = 1 - Math.abs(ph / 0.2 - 1);   // up and back down over 0.4 s
      b += (0.75 - b) * k;
      if (k > 0.5) char = 3;
    }
  }
  return { b: Math.min(b, 0.75), char };
}
