// renderer.js - rotate, project, z-buffer and shade the point cloud into a grid of
// coloured characters, then draw that grid onto a canvas (port of bouquet.py's Renderer).
//
// Renderer.frame() works on typed arrays only. Painter turns its output into pixels
// with a pre-rendered glyph atlas, redrawing only the rectangle the bouquet covers.

export const ASPECT = 2.05;          // cells are about twice as tall as they are wide
export const TURN_SECONDS = 9.0;     // time for one full turn
export const TILT_DEG = 20.0;        // default tilt toward the viewer, so you see into the flowers
export const CAMERA_DIST = 95.0;     // world units (the bouquet is about 36 tall)
export const SAMPLE_CELLS = 0.5;     // point spacing, in columns at the nearest point
export const RAMP = ' .:-=+*#%@';
export const BG_TOP = [8, 9, 22];
export const BG_BOTTOM = [22, 24, 44];

// Bloom-in when a bouquet appears (seconds from the start): the wrap fades in, stems grow up
// from the paper rim with the leaves unfolding, then the flower heads open one after another,
// front-facing ones first and the crown last. The builder tags every point with its group,
// how far along its stem or leaf it is and an anchor to grow from; startBloom() orders the heads.
export const GROW_GROUP = { wrap: 0, stem: 1, leaf: 2, dome: 3, head: 4, along: 5 };
export const GROW = {
  wrapFade: 0.25,
  stemStart: 0.08, stemDur: 0.52,
  domeStart: 0.18, domeDur: 0.5,
  leafStart: 0.2, leafDur: 0.5,
  headStart: 0.45, headSpread: 0.8, headDur: 0.45, alongDur: 0.55,
};
GROW.total = GROW.headStart + GROW.headSpread + Math.max(GROW.headDur, GROW.alongDur) + 0.05;

const AMBIENT = 0.12;
const WRAP = 0.35;                   // light wraps a little past the terminator, so shadows aren't black
const FILL_STRENGTH = 0.35;
const OUTLINE = 0.45;                // brightness of cells just behind a nearer object's edge
const OUTLINE_DEPTH = 0.8;           // how much nearer (world units) the other object must be
const SMOOTH_DEPTH = 0.35;           // points this close behind a cell's nearest point are averaged into it
const FOG_MIN = 0.3;                 // brightness left at the very back
const DARKEN_FLOOR = 0.2;            // fog and AO multiply together, but never below this
const SPEC_STRENGTH = 0.9;
const SPEC_POWER = 56.0;
const FOG_RGB = [0, 1, 2].map((i) => (BG_TOP[i] + BG_BOTTOM[i]) / 2);

const normalize = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l); };
const [LX, LY, LZ] = normalize([-0.45, 0.38, 0.81]);   // key light, fixed while the bouquet turns
const [FX, FY, FZ] = normalize([0.4, -0.3, 0.87]);     // weaker fill from near the viewer, a little low

// rotate about the vertical axis, then tilt toward the viewer (rx @ ry), row-major
export function viewMatrix(angle, tiltDeg) {
  const c = Math.cos(angle), s = Math.sin(angle);
  const t = (tiltDeg * Math.PI) / 180, ct = Math.cos(t), st = Math.sin(t);
  return [c, 0, s, st * s, ct, -st * c, -ct * s, st, ct * c];
}

// How big the bouquet gets on screen over a whole turn (in units of K, the cell scale).
// maxX is the widest any point gets; maxXTrim ignores the outermost 0.2% of the horizontal
// extent (petal and leaf tips at the widest angle), for screens where filling the height
// matters more than never trimming a tip. It never scales up by more than TRIM_MAX_GAIN.
const TRIM_PERCENTILE = 0.998;
const TRIM_MAX_GAIN = 1.15;

export function fitGeometry(P, n, tiltDeg, aspect, stride = 3) {
  const D = CAMERA_DIST;
  let maxX = 1e-6, y0 = Infinity, y1 = -Infinity, fmax = 1.0;
  const xs = new Float32Array(Math.ceil(n / stride) * 24);
  let m = 0;
  for (let k = 0; k < 24; k++) {
    const R = viewMatrix((k / 24) * Math.PI * 2, tiltDeg);
    for (let i = 0; i < n; i += stride) {
      const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
      const vx = R[0] * x + R[1] * y + R[2] * z, vy = R[3] * x + R[4] * y + R[5] * z, vz = R[6] * x + R[7] * y + R[8] * z;
      const f = D / (D - vz), X = Math.abs(vx * f), Y = (vy * f) / aspect;
      xs[m++] = X;
      if (X > maxX) maxX = X;
      if (Y < y0) y0 = Y;
      if (Y > y1) y1 = Y;
      if (f > fmax) fmax = f;
    }
  }
  const sorted = xs.subarray(0, m).sort();
  const maxXTrim = Math.max(sorted[Math.floor(TRIM_PERCENTILE * (m - 1))], maxX / TRIM_MAX_GAIN);
  return { maxX, maxXTrim, y0, y1, fmax };
}

// Scale and centre that fit the bouquet into region {x0, y0, w, h, margin, trim} (in cells).
export function layoutFit(geo, region, zoom = 1) {
  const width = region.trim ? geo.maxXTrim : geo.maxX;
  const K = zoom * Math.min((region.w / 2 - (region.margin ?? 1.5)) / width, (region.h - 2) / (geo.y1 - geo.y0));
  return { K, cx: region.x0 + region.w / 2, cy: region.y0 + region.h / 2 + (K * (geo.y1 + geo.y0)) / 2 };
}

const smooth = (a, b, x) => { let t = (x - a) / (b - a); t = t < 0 ? 0 : t > 1 ? 1 : t; return t * t * (3 - 2 * t); };

export class Renderer {
  constructor() { this.c = null; this.w = 0; this.h = 0; }

  // Scratch buffers are kept and reused when the next cloud fits (with some headroom), so
  // swapping in a new bouquet doesn't allocate megabytes on the frame its bloom starts.
  setCloud(c) {
    this.c = c;
    const fit = (a, Type, len) => (a && a.length >= len ? a : new Type(Math.ceil(len * 1.2)));
    this.cell = fit(this.cell, Int32Array, c.n);
    this.zs = fit(this.zs, Float32Array, c.n);
    this.vxs = fit(this.vxs, Float32Array, c.n);
    this.vys = fit(this.vys, Float32Array, c.n);
    this.Pg = fit(this.Pg, Float32Array, c.n * 3);   // grown positions and visibility, used while blooming
    this.Vg = fit(this.Vg, Float32Array, c.n);
    this.anchorDelay = null;
  }

  // Order the flower heads for the bloom, seen from where the bouquet is now: the ones facing the
  // camera open first, the back ones last, and the crown (flower 0) at the very end.
  startBloom(angle, tiltDeg) {
    const c = this.c, R = viewMatrix(angle, tiltDeg), heads = [];
    for (let f = 0; f < c.headAnchor.length; f++) {
      const ax = c.headAxis[f * 3], ay = c.headAxis[f * 3 + 1], az = c.headAxis[f * 3 + 2];
      heads.push({ a: c.headAnchor[f], facing: R[6] * ax + R[7] * ay + R[8] * az, crown: f === 0 ? 1 : 0 });
    }
    heads.sort((p, q) => p.crown - q.crown || q.facing - p.facing);
    const d = new Float32Array(c.anchors.length / 3), last = Math.max(1, heads.length - 1);
    heads.forEach((h, rank) => { d[h.a] = GROW.headStart + (rank / last) * GROW.headSpread; });
    this.anchorDelay = d;
    this.bloomOrder = heads.map((h) => h.a);
    this.headAnchors = heads.map((h) => h.a);
    // parts that have finished growing are written once and then skipped
    this.groupDone = new Uint8Array(6);
    this.anchorDone = new Uint8Array(c.anchors.length / 3);
  }

  // Where every point is t seconds into the bloom, and how visible it is (0 = not there yet).
  // Only runs while a bouquet is growing; afterwards frames use the cloud as is.
  grow(t) {
    if (!this.anchorDelay) this.startBloom(0, 20);
    const c = this.c, n = c.n, P = c.P, A = c.anchors, { ag, at, aa } = c, ad = this.anchorDelay, G = GROW, GG = GROW_GROUP;
    const Pg = this.Pg, V = this.Vg, gd = this.groupDone, hd = this.anchorDone;
    const cl = (x) => (x < 0 ? 0 : x > 1 ? 1 : x), out = (x) => 1 - (1 - x) ** 3;
    // a gentle overshoot as a head opens (about 5% past full size)
    const back = (x) => { const c1 = 1.1, c3 = c1 + 1, u = x - 1; return 1 + c3 * u * u * u + c1 * u * u; };
    // per-group values that are the same for every point in the group
    const wrapV = cl(t / G.wrapFade);
    const stemFront = out(cl((t - G.stemStart) / G.stemDur)) * 1.08;
    const leafK = cl((t - G.leafStart) / G.leafDur), leafS = 0.25 + 0.75 * out(leafK), leafFront = leafK * 1.1;
    const domeK = cl((t - G.domeStart) / G.domeDur), domeS = 0.35 + 0.65 * out(domeK), domeV = cl(domeK * 2);
    for (let i = 0; i < n; i++) {
      const g = ag[i];
      if (g < GG.head ? gd[g] : hd[aa[i]]) continue;   // finished growing: already in its final place
      let s = 1, v;
      if (g === GG.wrap) v = wrapV;
      else if (g === GG.stem) v = at[i] < 0 ? domeV : cl((stemFront - at[i]) / 0.08);   // inside the wrap: with the foliage
      else if (g === GG.leaf) { v = cl((leafFront - at[i]) / 0.1); s = leafS; }
      else if (g === GG.dome) { v = domeV; s = domeS; }
      else if (g === GG.head) {
        const k = (t - ad[aa[i]]) / G.headDur;
        if (k <= 0) v = 0;
        else { v = cl(k * 4); s = k >= 1 ? 1 : 0.04 + 0.96 * back(k); }
      } else {   // lavender, baby's breath: grow out along their length
        const k = cl((t - ad[aa[i]]) / G.alongDur);
        v = cl((out(k) * 1.1 - at[i]) / 0.1); s = 0.7 + 0.3 * out(k);   // reaches the tips fully by the end
      }
      const j = i * 3;
      V[i] = v;
      if (s === 1) { Pg[j] = P[j]; Pg[j + 1] = P[j + 1]; Pg[j + 2] = P[j + 2]; }
      else {
        const a = aa[i] * 3;
        Pg[j] = A[a] + (P[j] - A[a]) * s; Pg[j + 1] = A[a + 1] + (P[j + 1] - A[a + 1]) * s; Pg[j + 2] = A[a + 2] + (P[j + 2] - A[a + 2]) * s;
      }
    }
    // mark what this pass left fully grown (stems inside the wrap follow the foliage)
    if (wrapV >= 1) gd[GG.wrap] = 1;
    if (stemFront >= 1.08 && domeV >= 1) gd[GG.stem] = 1;
    if (leafK >= 1) gd[GG.leaf] = 1;
    if (domeK >= 1) gd[GG.dome] = 1;
    const headEnd = Math.max(G.headDur, G.alongDur);
    for (const a of this.headAnchors) if (t - ad[a] >= headEnd) hd[a] = 1;
  }

  setGrid(w, h) {
    this.w = w; this.h = h;
    const size = w * h;
    this.zbuf = new Float32Array(size);
    this.og = new Int16Array(size);
    this.cnt = new Uint32Array(size);
    this.sl = new Float32Array(size);
    this.sr = new Float32Array(size);
    this.sg = new Float32Array(size);
    this.sb = new Float32Array(size);
    this.glyph = new Uint8Array(size);          // index into RAMP, 0 = empty
    this.rgb = new Uint8Array(size * 3);
    this.box = null;                            // covered cells {x0, y0, x1, y1}, ends exclusive
  }

  // opts: { angle, tilt, K, cx, cy, aspect, palette, fog, ao, spec, fade, grow }
  // grow: seconds into the bloom-in, or null/undefined for the fully grown bouquet
  frame(o) {
    const c = this.c, w = this.w, h = this.h, D = CAMERA_DIST;
    const { N, ma, mb, mt, obj, aoF, aoB, spec: specMat, n } = c;
    let P = c.P, V = null;
    if (o.grow != null) { this.grow(o.grow); P = this.Pg; V = this.Vg; }
    const aoBuild = c.ao, pal = o.palette;
    const R = viewMatrix(o.angle, o.tilt);
    const [r00, r01, r02, r10, r11, r12, r20, r21, r22] = R;
    const K = o.K, Ky = o.K / o.aspect, cx = o.cx, cy = o.cy;
    const { cell, zs, vxs, vys, zbuf, og, cnt, sl, sr, sg, sb } = this;

    // pass 1: project every point and keep the nearest depth per cell
    zbuf.fill(-Infinity);
    for (let i = 0; i < n; i++) {
      if (V !== null && V[i] === 0) { cell[i] = -1; continue; }   // not grown in yet
      const k = i * 3, x = P[k], y = P[k + 1], z = P[k + 2];
      const vz = r20 * x + r21 * y + r22 * z, f = D / (D - vz);
      const vx = r00 * x + r01 * y + r02 * z;
      const fx = cx + K * vx * f;
      if (fx < 0 || fx >= w) { cell[i] = -1; continue; }
      const vy = r10 * x + r11 * y + r12 * z;
      const fy = cy - Ky * vy * f;
      if (fy < 0 || fy >= h) { cell[i] = -1; continue; }
      const ci = (fy | 0) * w + (fx | 0);
      cell[i] = ci; zs[i] = vz; vxs[i] = vx; vys[i] = vy;
      if (vz > zbuf[ci]) zbuf[ci] = vz;
    }

    // pass 2: shade every point on the front surface of its cell and average them, which
    // smooths the shading like supersampling
    og.fill(-1); cnt.fill(0); sl.fill(0); sr.fill(0); sg.fill(0); sb.fill(0);
    const fogOn = o.fog, aoOn = o.ao, specOn = o.spec;
    const zc = r21 * c.centreY, invRad = 1 / c.radius;
    const fr = FOG_RGB[0], fg = FOG_RGB[1], fb = FOG_RGB[2];
    for (let i = 0; i < n; i++) {
      const ci = cell[i];
      if (ci < 0) continue;
      const pz = zs[i], zb = zbuf[ci];
      if (pz < zb - SMOOTH_DEPTH) continue;
      if (pz === zb) og[ci] = obj[i];
      const k = i * 3, ax = N[k], ay = N[k + 1], az = N[k + 2];
      let nx = r00 * ax + r01 * ay + r02 * az, ny = r10 * ax + r11 * ay + r12 * az, nz = r20 * ax + r21 * ay + r22 * az;
      const wx = -vxs[i], wy = -vys[i], wz = D - pz;               // toward the camera
      const flip = nx * wx + ny * wy + nz * wz < 0;
      if (flip) { nx = -nx; ny = -ny; nz = -nz; }
      let diff = (nx * LX + ny * LY + nz * LZ + WRAP) / (1 + WRAP);
      const fl = nx * FX + ny * FY + nz * FZ;
      if (fl > 0) diff += FILL_STRENGTH * (fl > 1 ? 1 : fl);
      diff = diff < 0 ? 0 : diff > 1 ? 1 : diff;
      const a = aoBuild[i];
      let lum = (AMBIENT + (1 - AMBIENT) * diff) * a;
      const t = mt[i], m0 = ma[i] * 3, m1 = mb[i] * 3, kk = (0.28 + 0.82 * diff) * a;
      let r = (pal[m0] * (1 - t) + pal[m1] * t) * kk;
      let g = (pal[m0 + 1] * (1 - t) + pal[m1 + 1] * t) * kk;
      let b = (pal[m0 + 2] * (1 - t) + pal[m1 + 2] * t) * kk;

      let fog = 1;
      if (fogOn || aoOn) {
        // depth relative to the rotated centre, in bouquet radii: full brightness from a little in
        // front of the centre forward, easing down to FOG_MIN by 0.65 radii behind it
        let dark = 1;
        if (fogOn) { fog = 1 - (1 - FOG_MIN) * (1 - smooth(-0.65, 0.25, (pz - zc) * invRad)); dark = fog; }
        if (aoOn) dark *= flip ? aoB[i] : aoF[i];        // baked AO for the side facing the camera
        if (dark < DARKEN_FLOOR) dark = DARKEN_FLOOR;
        lum *= dark;
        r = fr + (r - fr) * dark; g = fg + (g - fg) * dark; b = fb + (b - fb) * dark;
      }
      if (specOn) {
        const sm = specMat[ma[i]];
        if (sm > 0) {
          // Blinn-Phong: half vector between the key light and the direction to the camera
          const wl = 1 / Math.sqrt(wx * wx + wy * wy + wz * wz);
          const hx = wx * wl + LX, hy = wy * wl + LY, hz = wz * wl + LZ;
          const ndh = (nx * hx + ny * hy + nz * hz) / Math.sqrt(hx * hx + hy * hy + hz * hz);
          if (ndh > 0.9) {
            const s = SPEC_STRENGTH * sm * ndh ** SPEC_POWER * fog;
            lum += s;
            const sc = s < 1 ? s : 1;
            if (r > 255) r = 255;
            if (g > 255) g = 255;
            if (b > 255) b = 255;
            r += (255 - r) * sc; g += (255 - g) * sc; b += (255 - b) * sc;   // tint toward white
          }
        }
      }
      if (V !== null && V[i] < 1) {   // still fading in as it grows
        const v = V[i];
        lum *= v; r = fr + (r - fr) * v; g = fg + (g - fg) * v; b = fb + (b - fb) * v;
      }
      cnt[ci]++; sl[ci] += lum; sr[ci] += r; sg[ci] += g; sb[ci] += b;
    }

    // pass 3: average per cell, outline edges, pick characters
    const glyph = this.glyph, rgb = this.rgb, fade = o.fade ?? 1;
    const steps = RAMP.length - 1;
    let x0 = w, y0 = h, x1 = -1, y1 = -1, covered = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const ci = y * w + x, nc = cnt[ci];
        if (!nc) { glyph[ci] = 0; continue; }
        const inv = 1 / nc;
        covered++;
        let lum = sl[ci] * inv, r = sr[ci] * inv, g = sg[ci] * inv, b = sb[ci] * inv;
        // darken cells sitting just behind the edge of a different, nearer object
        const ob = og[ci], zt = zbuf[ci] + OUTLINE_DEPTH;
        if ((x + 1 < w && og[ci + 1] >= 0 && og[ci + 1] !== ob && zbuf[ci + 1] > zt) ||
            (x > 0 && og[ci - 1] >= 0 && og[ci - 1] !== ob && zbuf[ci - 1] > zt) ||
            (y + 1 < h && og[ci + w] >= 0 && og[ci + w] !== ob && zbuf[ci + w] > zt) ||
            (y > 0 && og[ci - w] >= 0 && og[ci - w] !== ob && zbuf[ci - w] > zt)) {
          lum *= OUTLINE; r *= OUTLINE; g *= OUTLINE; b *= OUTLINE;
        }
        if (fade < 1) {
          lum *= fade;
          r = fr + (r - fr) * fade; g = fg + (g - fg) * fade; b = fb + (b - fb) * fade;
        }
        let q = Math.floor(lum * steps);
        q = q < 0 ? 0 : q > steps - 1 ? steps - 1 : q;
        glyph[ci] = 1 + q;
        rgb[ci * 3] = r > 255 ? 255 : r < 0 ? 0 : r;
        rgb[ci * 3 + 1] = g > 255 ? 255 : g < 0 ? 0 : g;
        rgb[ci * 3 + 2] = b > 255 ? 255 : b < 0 ? 0 : b;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        y1 = y;
      }
    }
    this.box = x1 >= 0 ? { x0, y0, x1: x1 + 1, y1: y1 + 1 } : null;
    this.covered = covered;
  }
}

// --------------------------------------------------------------------------
// drawing the grid onto a canvas
// --------------------------------------------------------------------------

// share of the cell that '#', '%' and '@' light up in the desktop reference (Cascadia Mono in Chrome on Windows)
const INK_TARGET = 0.33;
export const STAR_CHARS = ['.', '·', '+', '*'];   // the starfield's characters (see stars.js)
export const FONT_STACK = 'ui-monospace, "SF Mono", Menlo, "Cascadia Mono", Consolas, "Roboto Mono", "DejaVu Sans Mono", monospace';

export class Painter {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
  }

  // g: { W, H, cw, ch, cols, rows, offX, offY } in device pixels. g.star, optional, is the same for
  // the stars' own grid: they keep their size and place when the characters get finer.
  configure(g) {
    const sameSize = this.img && this.W === g.W && this.H === g.H;
    Object.assign(this, g);
    this.star = g.star || g;
    const { W, H } = g;
    if (sameSize) {   // only the characters changed
      this.base.set(this.grad);
      this.stars = [];
      this.rowFrom = this.rowTo = undefined;
      this.buildAtlas();
      this.prev = null;
      this.pix.set(this.base);
      this.ctx.putImageData(this.img, 0, 0);
      return;
    }
    this.canvas.width = W; this.canvas.height = H;
    this.img = this.ctx.createImageData(W, H);
    this.pix = new Uint32Array(this.img.data.buffer);
    // background gradient, one colour per pixel row
    this.bgR = new Uint8Array(H); this.bgG = new Uint8Array(H); this.bgB = new Uint8Array(H);
    this.base = new Uint32Array(W * H);
    for (let y = 0; y < H; y++) {
      const t = H > 1 ? y / (H - 1) : 0;
      const r = Math.round(BG_TOP[0] + (BG_BOTTOM[0] - BG_TOP[0]) * t);
      const gg = Math.round(BG_TOP[1] + (BG_BOTTOM[1] - BG_TOP[1]) * t);
      const b = Math.round(BG_TOP[2] + (BG_BOTTOM[2] - BG_TOP[2]) * t);
      this.bgR[y] = r; this.bgG[y] = gg; this.bgB[y] = b;
      this.base.fill((0xff000000 | (b << 16) | (gg << 8) | r) >>> 0, y * W, (y + 1) * W);
    }
    this.grad = this.base.slice();   // the plain gradient, to redraw the background from
    this.stars = [];
    this.rowFrom = this.rowTo = undefined;
    this.buildAtlas();
    this.prev = null;
    this.pix.set(this.base);
    this.ctx.putImageData(this.img, 0, 0);
  }

  // --- starfield: stars live in the background buffer, so the bouquet is drawn over them and
  // screenshots include them; only twinkling stars are redrawn, as small patches.

  // stars: from stars.js placeStars; level(s) -> { b, char } for their current brightness
  setStars(stars, level) {
    this.base.set(this.grad);
    this.stars = stars;
    for (const s of stars) {
      s.cells = this.cellsUnder(s);
      s.hidden = false;
      const L = level(s);
      s.key = this.starKey(L);
      this.drawStar(s, L);
    }
    this.prev = { x0: 0, y0: 0, x1: this.cols, y1: this.rows };   // the next paint redraws everything
  }

  // Hide the stars the bouquet is in front of: any in a row of characters between its first and
  // last, so none shine through the gaps between flowers.
  hideStars(rend) {
    const { W, pix, base, grad } = this, { cw, ch, offX, offY } = this.star, box = rend.box, cols = this.cols;
    const from = (this.rowFrom ??= new Int32Array(this.rows)).fill(cols), to = (this.rowTo ??= new Int32Array(this.rows)).fill(-1);
    if (box) {
      for (let y = box.y0; y < box.y1; y++) {
        let a = box.x0, b = box.x1 - 1;
        while (a <= b && !rend.glyph[y * cols + a]) a++;
        while (b >= a && !rend.glyph[y * cols + b]) b--;
        if (a <= b) { from[y] = a; to[y] = b; }
      }
    }
    for (const s of this.stars) {
      const hidden = s.cells.some((ci) => { const y = (ci / cols) | 0, x = ci - y * cols; return x >= from[y] && x <= to[y]; });
      s.changed = hidden !== s.hidden;
      s.hidden = hidden;
      if (!hidden && !s.changed) continue;
      const X = offX + s.cx * cw, Y = offY + s.cy * ch, look = hidden ? grad : base;
      for (let y = Y; y < Y + ch; y++) pix.set(look.subarray(y * W + X, y * W + X + cw), y * W + X);
    }
  }

  // the characters a star shares pixels with
  cellsUnder(s) {
    const { cw, ch, cols, rows, offX, offY, star: g } = this, X = g.offX + s.cx * g.cw - offX, Y = g.offY + s.cy * g.ch - offY, out = [];
    for (let y = Math.max(0, Math.floor(Y / ch)); y <= Math.min(rows - 1, Math.floor((Y + g.ch - 1) / ch)); y++)
      for (let x = Math.max(0, Math.floor(X / cw)); x <= Math.min(cols - 1, Math.floor((X + g.cw - 1) / cw)); x++) out.push(y * cols + x);
    return out;
  }

  starKey(L) { return ((L.b * 48) | 0) * 4 + L.char; }

  drawStar(s, L) {
    const { W, base, bgR, bgG, bgB } = this, { cw, ch, offX, offY } = this.star;
    const G = this.starGlyphs[L.char], a = G.a, k0 = Math.round(L.b * 256);
    const [r, g, b] = s.rgb, X = offX + s.cx * cw, Y = offY + s.cy * ch;
    for (let py = 0; py < ch; py++) {
      const yy = Y + py, br = bgR[yy], bgc = bgG[yy], bb = bgB[yy], row = yy * W + X, mrow = py * cw;
      const plain = (0xff000000 | (bb << 16) | (bgc << 8) | br) >>> 0;
      for (let px = 0; px < cw; px++) {
        const al = a[mrow + px];
        if (!al) { base[row + px] = plain; continue; }
        const k = (al * k0) >> 8;   // glyph coverage x brightness, 0..255
        base[row + px] = 0xff000000 | ((bb + (((b - bb) * k) >> 8)) << 16) | ((bgc + (((g - bgc) * k) >> 8)) << 8) | (br + (((r - br) * k) >> 8));
      }
    }
  }

  // redraw stars whose brightness or character changed; ones the bouquet hides right now
  // only update the background (the next paint shows them when uncovered)
  twinkle(level) {
    const { W, pix, base } = this, { cw, ch, offX, offY } = this.star;
    for (const s of this.stars) {
      if (!s.tw && !s.sp) continue;
      const L = level(s), key = this.starKey(L);
      if (key === s.key) continue;
      s.key = key;
      this.drawStar(s, L);
      if (s.hidden) continue;
      const X = offX + s.cx * cw, Y = offY + s.cy * ch;
      for (let y = Y; y < Y + ch; y++) pix.set(base.subarray(y * W + X, y * W + X + cw), y * W + X);
      this.ctx.putImageData(this.img, 0, 0, X, Y, cw, ch);
    }
  }

  // Every ramp character rendered once as an alpha mask the size of a cell. Monospace fonts
  // differ in stroke weight between platforms (and thin strokes read dim on small cells), so
  // if the glyphs light up less of the cell than the desktop reference, step the weight up.
  buildAtlas() {
    for (const weight of [400, 500, 600, 700]) {
      this.renderAtlas(weight);
      if (this.ink >= INK_TARGET * 0.93) break;
    }
  }

  renderAtlas(weight) {
    this.glyphs = this.glyphMasks(RAMP, weight, this);
    this.starGlyphs = this.glyphMasks(STAR_CHARS, weight, this.star);
    const { cw, ch } = this;
    // the three densest: # % @
    this.ink = this.glyphs.slice(-3).reduce((t, G) => t + G.a.reduce((s, v) => s + v, 0), 0) / (3 * 255 * cw * ch);
    this.weight = weight;
  }

  glyphMasks(chars, weight, { cw, ch }) {
    const c = document.createElement('canvas');
    c.width = cw; c.height = ch;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.font = `${weight} 100px ${FONT_STACK}`;
    const size = (100 * cw) / x.measureText('M').width;
    x.font = `${weight} ${size}px ${FONT_STACK}`;
    x.textAlign = 'center';
    x.textBaseline = 'alphabetic';
    const m = x.measureText('M');
    const asc = m.fontBoundingBoxAscent ?? size * 0.8, desc = m.fontBoundingBoxDescent ?? size * 0.2;
    const baseline = (ch - (asc + desc)) / 2 + asc;
    x.fillStyle = '#fff';
    return Array.from(chars, (chr) => {
      x.clearRect(0, 0, cw, ch);
      x.fillText(chr, cw / 2, baseline);
      const d = x.getImageData(0, 0, cw, ch).data;
      const a = new Uint8Array(cw * ch);
      let r0 = ch, r1 = 0;
      for (let p = 0; p < cw * ch; p++) {
        a[p] = d[p * 4 + 3];
        if (a[p]) { const row = (p / cw) | 0; if (row < r0) r0 = row; r1 = row + 1; }
      }
      return { a, r0, r1 };
    });
  }

  paint(rend) {
    const { W, cw, ch, offX, offY, pix, base, bgR, bgG, bgB } = this;
    const box = rend.box, prev = this.prev;
    if (!box && !prev) return;
    // redraw the union of what the bouquet covers now and covered last frame
    const u = box && prev
      ? { x0: Math.min(box.x0, prev.x0), y0: Math.min(box.y0, prev.y0), x1: Math.max(box.x1, prev.x1), y1: Math.max(box.y1, prev.y1) }
      : box || prev;
    const px0 = offX + u.x0 * cw, px1 = offX + u.x1 * cw, py0 = offY + u.y0 * ch, py1 = offY + u.y1 * ch;
    for (let y = py0; y < py1; y++) pix.set(base.subarray(y * W + px0, y * W + px1), y * W + px0);
    if (this.stars.length) this.hideStars(rend);

    if (box) {
      const cols = rend.w, glyph = rend.glyph, rgb = rend.rgb, glyphs = this.glyphs;
      for (let cy = box.y0; cy < box.y1; cy++) {
        for (let cx = box.x0; cx < box.x1; cx++) {
          const ci = cy * cols + cx, gi = glyph[ci];
          if (!gi) continue;
          const G = glyphs[gi], a = G.a;
          const r = rgb[ci * 3], g = rgb[ci * 3 + 1], b = rgb[ci * 3 + 2];
          const X = offX + cx * cw, Y = offY + cy * ch;
          for (let py = G.r0; py < G.r1; py++) {
            const yy = Y + py, br = bgR[yy], bgc = bgG[yy], bb = bgB[yy];
            const row = yy * W + X, mrow = py * cw;
            for (let px = 0; px < cw; px++) {
              const al = a[mrow + px];
              if (!al) continue;
              const k = al * 257;
              const rr = br + (((r - br) * k + 32768) >> 16);
              const gg = bgc + (((g - bgc) * k + 32768) >> 16);
              const bl = bb + (((b - bb) * k + 32768) >> 16);
              pix[row + px] = 0xff000000 | (bl << 16) | (gg << 8) | rr;
            }
          }
        }
      }
    }
    this.ctx.putImageData(this.img, 0, 0, px0, py0, px1 - px0, py1 - py0);
    // a star that just came or went may reach outside that area
    const g = this.star;
    for (const s of this.stars) if (s.changed) this.ctx.putImageData(this.img, 0, 0, g.offX + s.cx * g.cw, g.offY + s.cy * g.ch, g.cw, g.ch);
    this.prev = box;
  }
}
