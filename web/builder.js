// builder.js - the bouquet as a point cloud (port of the builder half of bouquet.py).
//
// A Design is a random layout (which flowers, where they sit, leaves, paper, ribbon,
// colours). design.build(s) samples every surface about every s world units into a
// cloud of points with normals and materials, and bakeAO() darkens points that face
// filled space. Nothing here touches the DOM, so it runs inside a Web Worker.

import { fitGeometry, layoutFit, viewMatrix, SAMPLE_CELLS, CAMERA_DIST, GROW_GROUP } from './renderer.js';

export const TAU = Math.PI * 2;
const UP = [0, 1, 0];

export const HEAD_SCALE = 1.65;       // flower heads are modelled at 1.0 and scaled up into the bouquet
export const FILLER_SCALE = 1.25;     // same for lavender and baby's breath
const FOLIAGE_DIM = 0.45;             // stems, leaves and the green dome are darkened so the heads stand out
const PETAL_SATURATION = 1.4;         // flower colours are pushed more vivid than the theme swatches
const PETAL_BRIGHTNESS = 1.2;

export const AO_STRENGTH = 1.0;       // baked ambient occlusion: surfaces facing filled space darken
const AO_MIN = 0.35;                  // brightness of the most occluded points
const AO_RADIUS = 1.4;                // how far out (world units) each point looks for neighbouring surfaces
// AO is looked up on a fixed voxel grid filled from a fixed-spacing probe cloud, so the shadows
// (and so the overall brightness) are the same however many points are drawn. bouquet.py sizes
// the voxels from the point spacing; at its usual ~260k points that comes to about this.
const AO_CELL = 0.47;
export const AO_PROBE_SPACING = 0.35;
export const AO_PART_STRENGTH = {     // AO scaled per part (missing parts count as 1.0)
  lavender: 0.3,                      // packed buds would otherwise occlude each other and dull the spike
  paper: 0.5,
  // a flower's own parts can differ from the rest of it: 'kind.role'
  'hibiscus.column': 0.2, 'hibiscus.pollen': 0.15, 'hibiscus.stigma': 0.15,   // sticks out of the trumpet, so keep it bright
  sunflower: 0.25, 'sunflower.seed': 0, 'sunflower.seed2': 0,         // flat layers of rays would dull each other; the disc has its own shading
  orchid: 0.6, 'orchid.lip': 0.3, 'orchid.lip2': 0.3,
};
export const SPEC_PART = {            // glossiness per part (missing parts count as 0)
  rose: 1.0, tulip: 1.0, lily: 0.6, daisy: 0.25, lavender: 0.2, babys: 0.2,
  stem: 0.2, leaf: 0.25, paper: 0.0, ribbon: 0.9,
  hibiscus: 0.35, 'hibiscus.column': 0.5, 'hibiscus.pollen': 0, 'hibiscus.stigma': 0.6,   // silky petals, dusty pollen
  sunflower: 0.2, 'sunflower.seed': 0, 'sunflower.seed2': 0,
  orchid: 0.5, 'orchid.lip': 0.9, 'orchid.lip2': 0.9,                                     // waxy, with a shiny lip
};

// --------------------------------------------------------------------------
// seeded random numbers (mulberry32), with the bits of Python's random we use
// --------------------------------------------------------------------------

export class Rng {
  constructor(seed) { this.a = seed >>> 0; this.spare = null; }
  random() {
    let t = (this.a = (this.a + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  uniform(a, b) { return a + (b - a) * this.random(); }
  randint(a, b) { return a + Math.floor(this.random() * (b - a + 1)); }   // inclusive, like Python
  randrange(n) { return Math.floor(this.random() * n); }
  choice(arr) { return arr[Math.floor(this.random() * arr.length)]; }
  choices(items, weights, k) {
    const total = weights.reduce((a, b) => a + b, 0);
    const out = [];
    for (let i = 0; i < k; i++) {
      let r = this.random() * total, j = 0;
      while (j < items.length - 1 && r >= weights[j]) r -= weights[j++];
      out.push(items[j]);
    }
    return out;
  }
  gauss(mu, sigma) {
    if (this.spare !== null) { const z = this.spare; this.spare = null; return mu + sigma * z; }
    let u = 0;
    while (u === 0) u = this.random();
    const v = this.random(), r = Math.sqrt(-2 * Math.log(u));
    this.spare = r * Math.sin(TAU * v);
    return mu + sigma * r * Math.cos(TAU * v);
  }
}

// --------------------------------------------------------------------------
// colours
// --------------------------------------------------------------------------

export const THEMES = [
  { name: 'meadow', petals: ['#e94f64', '#f6a5c0', '#ffd166', '#8ecae6', '#b392f0', '#ff8c42'],
    lights: ['#ffffff', '#fff3c4', '#ffe0ec'] },
  { name: 'sunset', petals: ['#ff6b35', '#ff3c38', '#ffb627', '#e86a92', '#f7c59f'],
    lights: ['#fff1d6', '#ffe5b4', '#ffffff'] },
  { name: 'pastel', petals: ['#ffc8dd', '#bde0fe', '#cdb4db', '#ffafcc', '#a2d2ff', '#fdffb6'],
    lights: ['#ffffff', '#fdf0ff'] },
  { name: 'berry', petals: ['#d00000', '#c9184a', '#9d4edd', '#e0aaff', '#ff4d6d', '#ff758f'],
    lights: ['#ffe5ec', '#ffffff'] },
  { name: 'ocean', petals: ['#4361ee', '#4cc9f0', '#7209b7', '#90e0ef', '#b8c0ff', '#48bfe3'],
    lights: ['#e0fbfc', '#ffffff'] },
  { name: 'moonlight', petals: ['#ffffff', '#f1f1f1', '#ffe8a3', '#e9d8a6', '#cfd8ff'],
    lights: ['#ffffff', '#fffbea'] },
];

// gift links store positions in THEMES, PAPERS and RIBBONS, so never reorder them
export const PAPERS = ['#c9a27a', '#efb8c2', '#c3b6e8', '#f1e7d3', '#b5cfae', '#bcd0ee'];
export const RIBBONS = ['#ffd166', '#ffffff', '#e63946', '#ff8fab', '#c77dff', '#80ffdb'];
const GREENS = ['#4caf50', '#5fae55', '#3e8e41', '#6aa84f', '#5a9e57'];
const LEAVES = ['#5fb760', '#4f9d4a', '#6cbf5a', '#3f8f4f'];
const CENTRES = ['#ffcf40', '#ffb703', '#f4c430', '#ffd23f'];
const VIVID_ROLES = new Set(['petal', 'petal2', 'center', 'center2', 'throat', 'anther', 'lav', 'lav2', 'bloom',
  'pollen', 'stigma2', 'lip', 'lip2']);
const GLOBAL_ROLES = new Set(['stem', 'stem2', 'leaf', 'leaf2', 'paper', 'paper2', 'ribbon', 'ribbon2']);

const clamp = (v, lo = 0, hi = 1) => (v < lo ? lo : v > hi ? hi : v);
const hexc = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const mix = (a, b, t) => a.map((v, i) => Math.floor(clamp(v + (b[i] - v) * t, 0, 255)));
const shade = (c, f) => c.map((v) => Math.floor(clamp(v * f, 0, 255)));
const jitter = (c, rng, amt = 16) => c.map((v) => Math.floor(clamp(v + rng.randint(-amt, amt), 0, 255)));

function vivid(rgb) {
  // colorsys.rgb_to_hsv -> boost -> hsv_to_rgb (whites stay white)
  const [r, g, b] = rgb.map((x) => x / 255);
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  let h = 0, s = 0;
  const v = mx;
  if (mx !== mn) {
    s = (mx - mn) / mx;
    const rc = (mx - r) / (mx - mn), gc = (mx - g) / (mx - mn), bc = (mx - b) / (mx - mn);
    h = r === mx ? bc - gc : g === mx ? 2 + rc - bc : 4 + gc - rc;
    h = ((h / 6) % 1 + 1) % 1;
  }
  const s2 = Math.min(1, s * PETAL_SATURATION), v2 = Math.min(1, v * PETAL_BRIGHTNESS);
  let out;
  if (s2 === 0) out = [v2, v2, v2];
  else {
    const i = Math.floor(h * 6), f = h * 6 - i;
    const p = v2 * (1 - s2), q = v2 * (1 - s2 * f), t = v2 * (1 - s2 * (1 - f));
    out = [[v2, t, p], [q, v2, p], [p, v2, t], [p, q, v2], [t, p, v2], [v2, p, q]][i % 6];
  }
  return out.map((x) => Math.floor(x * 255));
}

function flowerColors(kind, theme, rng) {
  const pick = (pool, amt = 12) => jitter(hexc(rng.choice(pool)), rng, amt);
  if (kind === 'daisy') {
    const petal = rng.random() < 0.7 ? pick(theme.lights, 6) : pick(theme.petals);
    const centre = hexc(rng.choice(CENTRES));
    return { petal, petal2: mix(petal, [255, 214, 120], 0.45), center: centre, center2: mix(centre, [140, 70, 10], 0.6) };
  }
  if (kind === 'lily') {
    const petal = pick(theme.lights.concat(theme.petals.slice(0, 3)), 8);
    const accent = hexc(rng.choice(['#d6336c', '#e8577a', '#c77dff', '#f08c00']));
    return { petal, petal2: mix(petal, accent, 0.6), throat: mix(hexc('#e9f5a1'), petal, 0.25),
      filament: hexc('#dfe8b0'), anther: hexc('#b5541c'), stigma: hexc('#9cc26b') };
  }
  if (kind === 'rose') {
    const petal = pick(theme.petals);
    return { petal, petal2: mix(shade(petal, 0.5), [70, 0, 30], 0.15) };
  }
  if (kind === 'tulip') {
    const petal = pick(theme.petals);
    return { petal, petal2: mix(petal, [255, 226, 110], 0.5) };
  }
  if (kind === 'lavender') {
    const tint = hexc(rng.choice(theme.petals));
    return { lav: mix(hexc('#a487dc'), tint, 0.18), lav2: mix(hexc('#56388a'), tint, 0.12) };
  }
  if (kind === 'hibiscus') {
    // bunga raya: usually red, leaning toward the theme's own reddest colour
    const redness = (h) => { const [r, g, b] = hexc(h); return r - 0.6 * g - 0.5 * b; };
    const reddest = theme.petals.reduce((a, b) => (redness(b) > redness(a) ? b : a));
    const petal = rng.random() < 0.75 ? jitter(mix(hexc(reddest), [226, 24, 38], 0.55), rng, 10) : pick(theme.petals);
    return { petal, petal2: mix(shade(petal, 0.36), [80, 0, 24], 0.5), column: mix(petal, [255, 236, 214], 0.72),
      pollen: hexc('#ffd02e'), stigma2: hexc('#e0142c') };
  }
  if (kind === 'sunflower') {
    const petal = jitter(mix(hexc('#ffc414'), hexc(rng.choice(theme.petals)), 0.08), rng, 8);
    return { petal, petal2: mix(petal, [226, 104, 0], 0.6), seed: hexc('#4a2010'), seed2: hexc('#cf7a34') };
  }
  if (kind === 'orchid') {
    const petal = rng.random() < 0.5 ? pick(theme.lights, 5) : mix(pick(theme.petals), [255, 255, 255], 0.35);
    const lip = hexc(rng.choice(['#d6127c', '#b5179e', '#c9184a']));
    return { petal, petal2: mix(petal, lip, 0.5), lip, lip2: hexc('#ffc928'), bud: mix(petal, [150, 190, 90], 0.45) };
  }
  return { bloom: pick(theme.lights, 6), twig: hexc('#93b47c') };   // baby's breath
}

// --------------------------------------------------------------------------
// small vector helpers (plain [x, y, z] arrays)
// --------------------------------------------------------------------------

const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => Math.sqrt(dot(a, a));
const unit = (a) => mul(a, 1 / Math.max(norm(a), 1e-12));
const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const val = (x, u) => (typeof x === 'function' ? x(u) : x);
const rad = (d) => (d * Math.PI) / 180;

// 3x3 matrix, row-major, whose columns are the local x, y and z axes in world space
const fromColumns = (cx, cy, cz) => [cx[0], cy[0], cz[0], cx[1], cy[1], cz[1], cx[2], cy[2], cz[2]];

function frame(axis, twist = 0) {
  const a = unit(axis);
  const ref = Math.abs(a[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const ex = unit(cross(a, ref));
  const ez = cross(ex, a);
  const c = Math.cos(twist), s = Math.sin(twist);
  return fromColumns(add(mul(ex, c), mul(ez, s)), a, add(mul(ex, -s), mul(ez, c)));
}

// Like frame(), but the local z axis points as far up as it can, for flowers with a right way up.
function uprightFrame(axis) {
  const a = unit(axis);
  if (Math.abs(a[1]) > 0.995) return frame(axis);
  const ez = unit(sub(UP, mul(a, a[1])));
  return fromColumns(cross(a, ez), a, ez);
}

// --------------------------------------------------------------------------
// surfaces: each returns { n, P, N, U, V } with flat Float64Arrays
// --------------------------------------------------------------------------

// Sample a parametric surface fn(u, v, out, o) about every s units.
function grid(fn, s, nmin = 2, nmax = 700) {
  const c = 13, C = new Float64Array(c * c * 3);
  for (let i = 0; i < c; i++) for (let j = 0; j < c; j++) fn(i / 12, j / 12, C, (i * c + j) * 3);
  const d = (a, b) => Math.hypot(C[b] - C[a], C[b + 1] - C[a + 1], C[b + 2] - C[a + 2]);
  let lu = 0, lv = 0;
  for (let j = 0; j < c; j++) {
    let t = 0;
    for (let i = 0; i < c - 1; i++) t += d((i * c + j) * 3, ((i + 1) * c + j) * 3);
    lu = Math.max(lu, t);
  }
  for (let i = 0; i < c; i++) {
    let t = 0;
    for (let j = 0; j < c - 1; j++) t += d((i * c + j) * 3, (i * c + j + 1) * 3);
    lv = Math.max(lv, t);
  }
  const nu = clamp(Math.ceil(lu / s) + 1, nmin, nmax), nv = clamp(Math.ceil(lv / s) + 1, nmin, nmax);
  const n = nu * nv;
  const P = new Float64Array(n * 3), N = new Float64Array(n * 3), U = new Float64Array(n), V = new Float64Array(n);
  for (let i = 0; i < nu; i++) {
    const u = i / (nu - 1);
    for (let j = 0; j < nv; j++) {
      const k = i * nv + j, v = j / (nv - 1);
      fn(u, v, P, k * 3);
      U[k] = u; V[k] = v;
    }
  }
  // normals from central differences (np.gradient), one-sided at the edges
  for (let i = 0; i < nu; i++) {
    const i0 = Math.max(i - 1, 0), i1 = Math.min(i + 1, nu - 1);
    for (let j = 0; j < nv; j++) {
      const j0 = Math.max(j - 1, 0), j1 = Math.min(j + 1, nv - 1);
      const a0 = (i0 * nv + j) * 3, a1 = (i1 * nv + j) * 3, b0 = (i * nv + j0) * 3, b1 = (i * nv + j1) * 3;
      const ux = P[a1] - P[a0], uy = P[a1 + 1] - P[a0 + 1], uz = P[a1 + 2] - P[a0 + 2];
      const vx = P[b1] - P[b0], vy = P[b1 + 1] - P[b0 + 1], vz = P[b1 + 2] - P[b0 + 2];
      const k = (i * nv + j) * 3;
      N[k] = uy * vz - uz * vy; N[k + 1] = uz * vx - ux * vz; N[k + 2] = ux * vy - uy * vx;
    }
  }
  return { n, P, N, U, V };
}

// A petal around the local y axis. The centreline runs (radius rF(u), height hF(u)) at
// azimuth phi, and the petal is halfF(u) radians wide either side of it. cup curls the
// edges toward the inner face, fold makes a V along the midrib, bulge pushes the middle out.
function petalFn(phi, rF, hF, halfF, cup = 0, fold = 0, bulge = 0) {
  return (u, v, out, o) => {
    const w = 2 * v - 1, r = rF(u), h = hF(u);
    const u0 = clamp(u - 1e-3), u1 = clamp(u + 1e-3);
    const dr = rF(u1) - rF(u0), dh = hF(u1) - hF(u0);
    const ln = Math.sqrt(dr * dr + dh * dh) + 1e-12;
    const nr = -dh / ln, nh = dr / ln;              // inner face normal of the centreline
    const half = halfF(u), width = r * half;
    const off = (val(cup, u) * w * w + val(fold, u) * Math.abs(w)) * width;
    const R = r + off * nr + val(bulge, u) * width * (1 - w * w);
    const ang = phi + half * w;
    out[o] = R * Math.cos(ang); out[o + 1] = h + off * nh; out[o + 2] = R * Math.sin(ang);
  };
}

// Integrate a curve whose angle from the axis is thetaF(t); returns r(u), h(u).
function centerline(thetaF, length, r0 = 0, h0 = 0, n = 257) {
  const r = new Float64Array(n), h = new Float64Array(n), ds = length / (n - 1);
  r[0] = r0; h[0] = h0;
  let pth = thetaF(0);
  for (let i = 1; i < n; i++) {
    const th = thetaF(i / (n - 1));
    r[i] = r[i - 1] + (Math.sin(th) + Math.sin(pth)) * 0.5 * ds;
    h[i] = h[i - 1] + (Math.cos(th) + Math.cos(pth)) * 0.5 * ds;
    pth = th;
  }
  const interp = (arr) => (u) => {
    const x = clamp(u) * (n - 1), i = Math.min(Math.floor(x), n - 2), f = x - i;
    return arr[i] + (arr[i + 1] - arr[i]) * f;
  };
  return [interp(r), interp(h)];
}

// A round tube of constant radius along curve(u) -> [x, y, z].
function tube(curve, radius, s, aroundMin = 4) {
  let length = 0, prev = curve(0);
  for (let k = 1; k < 48; k++) { const p = curve(k / 47); length += norm(sub(p, prev)); prev = p; }
  const nu = Math.max(2, Math.ceil(length / s) + 1);
  const nv = Math.max(aroundMin, Math.ceil((TAU * radius) / s));
  const C = [];
  for (let i = 0; i < nu; i++) C.push(curve(i / (nu - 1)));
  const n = nu * nv;
  const P = new Float64Array(n * 3), N = new Float64Array(n * 3), U = new Float64Array(n);
  for (let i = 0; i < nu; i++) {
    const T = unit(sub(C[Math.min(i + 1, nu - 1)], C[Math.max(i - 1, 0)]));
    const ref = Math.abs(T[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    const B1 = unit(cross(T, ref)), B2 = cross(T, B1);
    for (let j = 0; j < nv; j++) {
      const th = (TAU * j) / nv, c = Math.cos(th), sn = Math.sin(th);
      const k = (i * nv + j) * 3;
      for (let a = 0; a < 3; a++) {
        const ring = c * B1[a] + sn * B2[a];
        N[k + a] = ring;
        P[k + a] = C[i][a] + radius * ring;
      }
      U[i * nv + j] = i / (nu - 1);
    }
  }
  return { n, P, N, U, V: U };
}

function ellipsoid(center, radii, s, M = null) {
  const [rx, ry, rz] = radii;
  const g = grid((u, v, out, o) => {
    const th = Math.PI * u, ph = TAU * v;
    out[o] = rx * Math.sin(th) * Math.cos(ph); out[o + 1] = ry * Math.cos(th); out[o + 2] = rz * Math.sin(th) * Math.sin(ph);
  }, s, 4);
  const { P, N } = g;
  for (let k = 0; k < g.n * 3; k += 3) {
    let x = P[k], y = P[k + 1], z = P[k + 2];
    let nx = x / (rx * rx), ny = y / (ry * ry), nz = z / (rz * rz);
    if (M) {
      [x, y, z] = [M[0] * x + M[1] * y + M[2] * z, M[3] * x + M[4] * y + M[5] * z, M[6] * x + M[7] * y + M[8] * z];
      [nx, ny, nz] = [M[0] * nx + M[1] * ny + M[2] * nz, M[3] * nx + M[4] * ny + M[5] * nz, M[6] * nx + M[7] * ny + M[8] * nz];
    }
    P[k] = x + center[0]; P[k + 1] = y + center[1]; P[k + 2] = z + center[2];
    N[k] = nx; N[k + 1] = ny; N[k + 2] = nz;
  }
  return g;
}

function bezier(...pts) {
  return (u) => {
    const w = pts.length === 2 ? [1 - u, u]
      : pts.length === 3 ? [(1 - u) ** 2, 2 * (1 - u) * u, u * u]
        : [(1 - u) ** 3, 3 * (1 - u) ** 2 * u, 3 * (1 - u) * u * u, u ** 3];
    const out = [0, 0, 0];
    for (let i = 0; i < pts.length; i++) for (let a = 0; a < 3; a++) out[a] += w[i] * pts[i][a];
    return out;
  };
}

// --------------------------------------------------------------------------
// point cloud
// --------------------------------------------------------------------------

class Buf {
  constructor(Type, cap = 1 << 15) { this.Type = Type; this.a = new Type(cap); this.n = 0; }
  reserve(k) {
    if (this.n + k <= this.a.length) return;
    let cap = this.a.length * 2;
    while (cap < this.n + k) cap *= 2;
    const b = new this.Type(cap);
    b.set(this.a.subarray(0, this.n));
    this.a = b;
  }
  done() { return this.a.slice(0, this.n); }
}

// a per-point value: a constant, or a function of the point index
const getter = (x) => (typeof x === 'function' ? x : () => x);

// Collects surface samples: position, normal, two materials + blend, occlusion, object id.
class Cloud {
  constructor() {
    this.keys = []; this.kidx = new Map(); this.obj = 0;
    this.P = new Buf(Float32Array); this.N = new Buf(Float32Array);
    this.ma = new Buf(Uint16Array); this.mb = new Buf(Uint16Array);
    this.mt = new Buf(Float32Array); this.ao = new Buf(Float32Array); this.ob = new Buf(Int16Array);
    // bloom-in tags: group, position along a stem/leaf (0 base .. 1 tip; below 0: hidden in the
    // wrap), and an anchor to grow from (each flower head has its own)
    this.ag = new Buf(Uint8Array); this.at = new Buf(Float32Array); this.aa = new Buf(Uint16Array);
    this.anchors = [];
    this.tag = { g: GROW_GROUP.wrap, alongU: false, a: 0 };
  }

  anchor(p) { this.anchors.push(p); return this.anchors.length - 1; }

  mat(key) {
    if (!this.kidx.has(key)) { this.kidx.set(key, this.keys.length); this.keys.push(key); }
    return this.kidx.get(key);
  }

  add(g, ma, mb = ma, mt = 0, ao = 1, { M = null, T = null, scale = 1, obj = this.obj } = {}) {
    const { n, P, N } = g;
    const fa = getter(ma), fb = getter(mb), ft = getter(mt), fo = getter(ao);
    for (const b of [this.P, this.N]) b.reserve(n * 3);
    for (const b of [this.ma, this.mb, this.mt, this.ao, this.ob, this.ag, this.at, this.aa]) b.reserve(n);
    const OP = this.P.a, ON = this.N.a, p0 = this.P.n, i0 = this.ma.n;
    const tg = this.tag, U = tg.alongU ? g.U : null;
    for (let i = 0; i < n; i++) {
      const k = i * 3;
      let x = P[k] * scale, y = P[k + 1] * scale, z = P[k + 2] * scale;
      let nx = N[k], ny = N[k + 1], nz = N[k + 2];
      const ln = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (ln > 1e-9) { nx /= ln; ny /= ln; nz /= ln; } else { nx = 0; ny = 1; nz = 0; }
      if (M) {
        const x2 = M[0] * x + M[1] * y + M[2] * z, y2 = M[3] * x + M[4] * y + M[5] * z, z2 = M[6] * x + M[7] * y + M[8] * z;
        const a2 = M[0] * nx + M[1] * ny + M[2] * nz, b2 = M[3] * nx + M[4] * ny + M[5] * nz, c2 = M[6] * nx + M[7] * ny + M[8] * nz;
        x = x2; y = y2; z = z2; nx = a2; ny = b2; nz = c2;
      }
      if (T) { x += T[0]; y += T[1]; z += T[2]; }
      const o = p0 + k;
      OP[o] = x; OP[o + 1] = y; OP[o + 2] = z;
      ON[o] = nx; ON[o + 1] = ny; ON[o + 2] = nz;
      this.ma.a[i0 + i] = fa(i); this.mb.a[i0 + i] = fb(i);
      this.mt.a[i0 + i] = ft(i); this.ao.a[i0 + i] = fo(i); this.ob.a[i0 + i] = obj;
      this.ag.a[i0 + i] = tg.g; this.at.a[i0 + i] = U ? U[i] : 0; this.aa.a[i0 + i] = tg.a;
    }
    this.P.n += n * 3; this.N.n += n * 3;
    for (const b of [this.ma, this.mb, this.mt, this.ao, this.ob, this.ag, this.at, this.aa]) b.n += n;
  }

  arrays() {
    return { n: this.ma.n, P: this.P.done(), N: this.N.done(), ma: this.ma.done(), mb: this.mb.done(),
      mt: this.mt.done(), ao: this.ao.done(), obj: this.ob.done(), keys: this.keys.slice(),
      ag: this.ag.done(), at: this.at.done(), aa: this.aa.done(), anchors: Float32Array.from(this.anchors.flat()) };
  }
}

// Adds local flower geometry to the cloud at a head position and orientation.
class Placer {
  constructor(cloud, M, T, idx, scale = 1) { Object.assign(this, { cloud, M, T, idx, scale }); }
  m(role) { return this.cloud.mat(GLOBAL_ROLES.has(role) ? role : `${this.idx}:${role}`); }
  // give the parts that follow an object id of their own (0: back to the head's), so the
  // renderer draws an outline where they pass in front of the rest of the flower
  own(k) { this.cloud.obj = k ? k + this.idx : 10 + this.idx; }
  add(g, ma, mb, mt, ao) { this.cloud.add(g, ma, mb, mt, ao, { M: this.M, T: this.T, scale: this.scale }); }
}

// --------------------------------------------------------------------------
// flower heads (local coordinates: the head faces up the +y axis)
// --------------------------------------------------------------------------

function receptacle(pl, s, topR, depth) {
  const g = grid((u, v, out, o) => {
    const th = TAU * v, r = 0.18 + (topR - 0.18) * u ** 0.8;
    out[o] = r * Math.cos(th); out[o + 1] = -depth + (depth + 0.05) * u; out[o + 2] = r * Math.sin(th);
  }, s);
  pl.add(g, pl.m('stem'), pl.m('stem2'), (i) => 0.5 * (1 - g.U[i]));
}

function buildDaisy(pl, rng, s) {
  const n = rng.randint(14, 20), rc = rng.uniform(0.8, 0.95), L = rng.uniform(2.4, 2.8), W = rng.uniform(0.26, 0.31);
  const r0 = rc * 0.7;
  for (let k = 0; k < n; k++) {
    const phi = (TAU * k) / n + rng.uniform(-0.07, 0.07);
    const lift = rng.uniform(0.2, 0.55), droop = rng.uniform(0.55, 0.95), Lk = L * rng.uniform(0.92, 1.06);
    const rF = (u) => r0 + Lk * u;
    const hF = (u) => 0.12 + lift * u - droop * u * u;
    const halfF = (u) => { u = clamp(u, 1e-4, 1); return (W * u ** 0.3 * Math.sqrt(clamp(1 - u ** 6))) / (r0 + Lk * u); };
    const g = grid(petalFn(phi, rF, hF, halfF, 0.35), s);
    pl.add(g, pl.m('petal'), pl.m('petal2'), (i) => 0.7 * (1 - g.U[i]) ** 3,
      (i) => 0.7 + 0.3 * (1 - Math.abs(2 * g.V[i] - 1) ** 4));
  }
  const dome = rng.uniform(0.45, 0.6);
  const g = grid((u, v, out, o) => {
    const th = TAU * v, r = rc * u;
    out[o] = r * Math.cos(th); out[o + 1] = 0.12 + dome * (1 - u * u); out[o + 2] = r * Math.sin(th);
  }, s);
  pl.add(g, pl.m('center'), pl.m('center2'), (i) => 0.85 * (1 - g.U[i]) ** 2);
  receptacle(pl, s, rc * 0.95, 0.7);
}

function buildLily(pl, rng, s) {
  const L = rng.uniform(5.2, 5.9);
  const th0 = rad(rng.uniform(8, 14)), th1 = rad(rng.uniform(100, 115)), p = rng.uniform(1.9, 2.5);
  const [rF, hF] = centerline((t) => th0 + (th1 - th0) * t ** p, L, 0.22);
  const base = rng.uniform(0, TAU);
  for (let k = 0; k < 6; k++) {
    const inner = k % 2, W = (inner ? 0.98 : 0.78) * rng.uniform(0.95, 1.05), sc = inner ? 0.94 : 1.0;
    const phi = base + (k * Math.PI) / 3 + rng.uniform(-0.05, 0.05);
    const rk = (u) => rF(u) * sc, hk = (u) => hF(u) * sc - 0.05 * inner;
    const half = (u) => {
      u = clamp(u);
      const w = W * 2.6 * u ** 0.55 * (1 - u) ** 0.9;
      return Math.min(w / Math.max(rF(u) * sc, 1e-3), 0.6);
    };
    const g = grid(petalFn(phi, rk, hk, half, 0.12, 0.22), s);
    const stripe = (i) => clamp(1 - Math.abs(2 * g.V[i] - 1) / 0.3) * clamp(g.U[i] * 3);
    const throat = (i) => clamp(1 - g.U[i] / 0.32);
    const mThroat = pl.m('throat'), mP2 = pl.m('petal2');
    pl.add(g, pl.m('petal'), (i) => (throat(i) > stripe(i) ? mThroat : mP2),
      (i) => Math.max(throat(i), 0.65 * stripe(i)), (i) => 0.72 + 0.28 * clamp(g.U[i] * 2.5));
  }
  // stamens with anthers, and the pistil
  const Ls = L * rng.uniform(0.78, 0.86);
  for (let k = 0; k < 6; k++) {
    const phi = base + (k * Math.PI) / 3 + Math.PI / 6, spread = rad(rng.uniform(14, 22));
    const d = [Math.sin(spread) * Math.cos(phi), Math.cos(spread), Math.sin(spread) * Math.sin(phi)];
    const out = [Math.cos(phi), 0, Math.sin(phi)];
    const a = [0.1 * Math.cos(phi), 0.3, 0.1 * Math.sin(phi)];
    const tip = add(add(a, mul(d, Ls)), mul(out, 0.5));
    pl.add(tube(bezier(a, add(a, mul(d, Ls * 0.6)), tip), 0.055, s, 4), pl.m('filament'));
    const tang = [-Math.sin(phi), 0, Math.cos(phi)], ud = unit(d);
    const M = fromColumns(tang, ud, cross(tang, ud));
    pl.add(ellipsoid(add(tip, mul(d, 0.08)), [0.42, 0.13, 0.15], s, M), pl.m('anther'));
  }
  const tip = [0, 0.3 + Ls * 1.05, 0];
  pl.add(tube(bezier([0, 0.2, 0], [0.15, Ls * 0.6, 0], tip), 0.07, s), pl.m('filament'));
  pl.add(ellipsoid(tip, [0.2, 0.17, 0.2], s), pl.m('stigma'));
  receptacle(pl, s, 0.45, 0.9);
}

// Three layers: a tightly wrapped spiral bud, a ring of cupped petals curving in at the
// rim, and a ring of open outer petals curling back.
function buildRose(pl, rng, s) {
  const ph0 = rng.uniform(0, TAU), sz = rng.uniform(1.08, 1.22);
  const petals = [];
  for (let k = 0; k < 3; k++)
    petals.push({ phi: ph0 + k * 2.2, rt: (0.38 + 0.17 * k) * sz, H: 2.35 - 0.08 * k, A: 2.3, bow: 0.6, open: 0, curl: 0, tone: 1 });
  for (let k = 0; k < 4; k++)
    petals.push({ phi: ph0 + 0.6 + k * 1.75 + rng.uniform(-0.1, 0.1), rt: (1.15 + 0.1 * k) * sz, H: 2.2 - 0.05 * k,
      A: 1.1, bow: 0.68, open: 0.15, curl: 0, tone: 0.45 });
  for (let k = 0; k < 5; k++)
    petals.push({ phi: ph0 + 0.3 + (k * TAU) / 5 + rng.uniform(-0.15, 0.15), rt: (1.95 + 0.07 * k) * sz, H: 1.6 - 0.04 * k,
      A: 0.82, bow: 0, open: 1.1 * sz, curl: 0.9, tone: 0 });
  for (const p of petals) {
    const rF = (u) => {
      u = clamp(u);
      const prof = p.bow ? Math.sin(Math.PI * p.bow * u) / Math.sin(Math.PI * p.bow) : u ** 0.8;
      return p.rt * (0.15 + 0.85 * prof) + p.open * u * u;
    };
    const hF = (u) => p.H * u - p.open * 0.35 * u ** 3;
    const half = (u) => { u = clamp(u); return p.A * (0.6 + 0.4 * Math.sin((Math.PI / 2) * u)) * Math.sqrt(clamp(1 - u ** 8)); };
    const cup = (u) => -p.curl * u ** 2.5;
    const g = grid(petalFn(p.phi, rF, hF, half, cup), s);
    pl.add(g, pl.m('petal'), pl.m('petal2'), (i) => clamp(0.55 * p.tone + 0.5 * (1 - g.U[i]) ** 1.5),
      (i) => 0.15 + 0.85 * g.U[i] ** 1.6);
  }
  // sepals curling down, and the round hip
  for (let k = 0; k < 5; k++) {
    const phi = ph0 + (k * TAU) / 5;
    const half = (u) => { u = clamp(u); return (0.38 * (1 - u) ** 0.8 * u ** 0.2) / (0.5 + 2.0 * u); };
    const g = grid(petalFn(phi, (u) => 0.5 + 2.0 * u, (u) => 0.1 - 1.3 * u * u, half), s);
    pl.add(g, pl.m('stem'), pl.m('leaf'), 0.4);
  }
  pl.add(ellipsoid([0, -0.35, 0], [0.75, 0.6, 0.75], s), pl.m('stem'));
}

function buildTulip(pl, rng, s) {
  const n = rng.randint(3, 6), H = rng.uniform(4.9, 5.5), Rm = rng.uniform(1.75, 1.95), ph0 = rng.uniform(0, TAU);
  for (let k = 0; k < n; k++) {
    const inner = n === 6 && k % 2 === 1, sc = inner ? 0.93 : 1.0;
    const A = n === 6 ? (Math.PI / 3) * 1.05 : (Math.PI / n) * 1.22;
    const phi = ph0 + (k * TAU) / n;
    const rF = (u) => {
      u = clamp(u);
      const rise = Math.sin((Math.PI / 2) * Math.min(u / 0.35, 1)) ** 0.5;
      return sc * (0.3 + (Rm - 0.3) * rise) * (1 - 0.12 * smoothstep(0.5, 1.0, u));
    };
    const hF = (u) => H * u * (sc < 1 ? 1.04 : 1.0);
    const half = (u) => { u = clamp(u); return A * (1 - smoothstep(0.55, 1.0, u) ** 1.4); };
    const g = grid(petalFn(phi, rF, hF, half, 0, 0, 0.25), s);
    pl.add(g, pl.m('petal'), pl.m('petal2'), (i) => 0.75 * (1 - g.U[i]) ** 3,
      (i) => (0.55 + 0.45 * (1 - Math.abs(2 * g.V[i] - 1) ** 6)) * (0.8 + 0.2 * g.U[i]));
  }
  receptacle(pl, s, 0.5, 0.6);
}

function buildLavender(pl, rng, s) {
  const Hs = rng.uniform(5.5, 7.0), nw = Math.floor(Hs / 0.48);
  pl.add(tube(bezier([0, -0.5, 0], [0, Hs + 0.3, 0]), 0.1, s), pl.m('stem'));
  for (let j = 0; j < nw; j++) {
    const t = j / (nw - 1), y = 0.3 + t * Hs, rr = 0.48 * (1 - 0.55 * t), rs = 0.36 * (1 - 0.4 * t);
    const cnt = t < 0.6 ? 6 : t < 0.85 ? 5 : 3;
    for (let q = 0; q < cnt; q++) {
      const a = (TAU * q) / cnt + j * 0.6;
      const g = ellipsoid([rr * Math.cos(a), y, rr * Math.sin(a)], [rs, rs * 1.15, rs], s);
      pl.add(g, pl.m('lav'), pl.m('lav2'), (i) => 0.25 + 0.5 * (1 - t) + 0.25 * g.U[i]);
    }
  }
}

function buildBabys(pl, rng, s) {
  const branches = rng.randint(4, 6);
  for (let b = 0; b < branches; b++) {
    const th = rad(rng.uniform(0, 55)), ph = rng.uniform(0, TAU);
    const d = [Math.sin(th) * Math.cos(ph), Math.cos(th), Math.sin(th) * Math.sin(ph)];
    const end = mul(d, rng.uniform(1.3, 2.3));
    pl.add(tube(bezier([0, -0.3, 0], add(mul(end, 0.5), [0, 0.2, 0]), end), 0.05, s, 3), pl.m('twig'));
    const blooms = rng.randint(6, 9);
    for (let q = 0; q < blooms; q++) {
      const off = unit([rng.gauss(0, 1), Math.abs(rng.gauss(0.6, 0.6)), rng.gauss(0, 1)]);
      const p = add(end, mul(off, rng.uniform(0.35, 0.95)));
      pl.add(tube(bezier(end, p), 0.035, s, 3), pl.m('twig'));
      const r = rng.uniform(0.24, 0.32);
      const g = ellipsoid(p, [r, r, r], s);
      pl.add(g, pl.m('bloom'), pl.m('twig'), (i) => (g.U[i] > 0.75 ? 0.25 : 0), (i) => 0.75 + 0.25 * (1 - g.U[i]));
    }
  }
}

// Bunga raya: five broad overlapping petals flaring from a trumpet, each with one edge over its
// neighbour, and the long staminal column. The column is an object of its own, so the renderer
// outlines it against the petals.
function buildHibiscus(pl, rng, s) {
  const L = rng.uniform(4.5, 4.9), th0 = rad(rng.uniform(16, 22)), th1 = rad(rng.uniform(92, 102));
  const [rF, hF] = centerline((t) => th0 + (th1 - th0) * t ** 0.9, L, 0.3);
  const base = rng.uniform(0, TAU), A = rng.uniform(0.76, 0.82);
  for (let k = 0; k < 5; k++) {
    const phi = base + (k * TAU) / 5 + rng.uniform(-0.05, 0.05), wave = rng.uniform(0, TAU);
    const half = (u) => { u = clamp(u); return A * (0.8 + 0.12 * u) * Math.sqrt(clamp(1 - u ** 4.5)); };
    const petal = petalFn(phi, rF, hF, half, 0.05);
    const g = grid((u, v, out, o) => {
      petal(u, v, out, o);
      const w = 2 * v - 1;
      out[o + 1] += 0.45 * w * u + 0.17 * u ** 3 * Math.sin(5.5 * Math.PI * v + wave);   // overlap, and the ruffled rim
    }, s);
    const vein = (i) => 0.22 * (0.5 + 0.5 * Math.cos(9 * Math.PI * (2 * g.V[i] - 1))) * (1 - g.U[i]);
    pl.add(g, pl.m('petal'), pl.m('petal2'), (i) => Math.max(1 - smoothstep(0.24, 0.46, g.U[i]), vein(i)),
      (i) => (0.5 + 0.5 * smoothstep(0.1, 0.5, g.U[i])) * (0.3 + 0.85 * smoothstep(0.02, 0.6, g.V[i])));   // the edge under its neighbour is in shadow
  }
  receptacle(pl, s, 0.5, 0.9);

  pl.own(1000);
  const b = rng.uniform(0, TAU), lean = rng.uniform(1.5, 1.9), H = rng.uniform(5.2, 5.6);
  const e = [Math.cos(b), 0, Math.sin(b)];
  const curve = bezier([0, 0.2, 0], [0, H * 0.55, 0], add(mul(e, lean), [0, H, 0]));
  pl.add(tube(curve, 0.2, s, 5), pl.m('column'), pl.m('column'), 0, 1.4);
  const nPollen = 30;
  for (let k = 0; k < nPollen; k++) {
    const u = 0.46 + (0.46 * k) / (nPollen - 1), a = k * 2.4, c = curve(u), rr = 0.46;
    const g = ellipsoid(add(c, [rr * Math.cos(a), 0.08, rr * Math.sin(a)]), [0.19, 0.19, 0.19], s);
    pl.add(g, pl.m('pollen'), pl.m('pollen'), 0, 1.6);
  }
  const tip = curve(1), T = unit(sub(tip, curve(0.95))), F = frame(T);
  for (let k = 0; k < 5; k++) {
    const a = (TAU * k) / 5, q = [0.36 * Math.cos(a), 0.14, 0.36 * Math.sin(a)];
    const at = [0, 1, 2].map((i) => tip[i] + F[i * 3] * q[0] + F[i * 3 + 1] * q[1] + F[i * 3 + 2] * q[2]);
    pl.add(ellipsoid(at, [0.25, 0.22, 0.25], s), pl.m('stigma2'), pl.m('stigma2'), 0, 1.3);
  }
  pl.own(0);
}

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

// Sunflower: florets on the disc sit at golden-angle steps, which makes the Fibonacci spirals.
// On a phone the disc is only about 14 characters wide, too few to show the real spirals, so
// there are few, large seeds, shaded in two broad arms that wind out from the centre.
function buildSunflower(pl, rng, s) {
  const rc = rng.uniform(2.35, 2.5), Ro = rng.uniform(4.35, 4.6), hand = rng.random() < 0.5 ? 1 : -1;
  for (const [n, sc, y, tone] of [[17, 1.0, 0.1, 0], [17, 0.94, -0.18, 0.3]]) {
    for (let k = 0; k < n; k++) {
      const phi = (TAU * (k + (tone ? 0.5 : 0))) / n + rng.uniform(-0.05, 0.05), r0 = rc * 0.88;
      const Lk = (Ro - r0) * sc * rng.uniform(0.94, 1.04), lift = rng.uniform(0.35, 0.7), droop = rng.uniform(0.5, 1.0);
      const W = rng.uniform(0.56, 0.64), radius = (u) => r0 + Lk * u;
      const half = (u) => { u = clamp(u); return (W * Math.sin(Math.PI * (0.16 + 0.84 * u) ** 0.8)) / radius(u); };
      const g = grid(petalFn(phi, radius, (u) => y + lift * u - droop * u * u, half, 0.15, 0.2), s);
      pl.add(g, pl.m('petal'), pl.m('petal2'), (i) => clamp(tone + 0.6 * (1 - g.U[i]) ** 4),
        (i) => (tone ? 0.5 : 0.85 + 0.35 * g.U[i]) * (0.7 + 0.3 * smoothstep(0, 0.3, Math.min(g.V[i], 1 - g.V[i]))));
    }
  }
  const N = 34, ARMS = 2, TURN = 3.6, fx = new Float64Array(N), fz = new Float64Array(N), fr = rc / Math.sqrt(N);
  for (let k = 0; k < N; k++) {
    const r = rc * Math.sqrt((k + 0.5) / N), a = hand * k * GOLDEN_ANGLE;
    fx[k] = r * Math.cos(a); fz[k] = r * Math.sin(a);
  }
  const nearest = (x, z) => {
    let best = 0, d = Infinity;
    for (let k = 0; k < N; k++) { const q = (x - fx[k]) ** 2 + (z - fz[k]) ** 2; if (q < d) { d = q; best = k; } }
    return [best, Math.min(1, Math.sqrt(d) / (fr * 1.05))];   // 0 at a floret's centre, 1 between florets
  };
  const g = grid((u, v, out, o) => {
    const a = TAU * v, r = rc * u, x = r * Math.cos(a), z = r * Math.sin(a);
    out[o] = x; out[o + 2] = z;
    out[o + 1] = 0.3 + 0.55 * Math.sin(Math.PI * Math.min(1, 0.32 + 0.68 * u)) + 0.1 * (1 - nearest(x, z)[1] ** 2);
  }, s);
  const near = new Float32Array(g.n), arm = new Float32Array(g.n);
  for (let i = 0; i < g.n; i++) {
    near[i] = nearest(g.P[i * 3], g.P[i * 3 + 2])[1];
    arm[i] = smoothstep(-0.35, 0.35, Math.cos(ARMS * (TAU * g.V[i] - hand * TURN * g.U[i])));
  }
  pl.add(g, pl.m('seed'), pl.m('seed2'), (i) => arm[i] * (1 - 0.3 * near[i] ** 2),
    (i) => (0.28 + 1.12 * arm[i]) * (1 - 0.3 * near[i] ** 3) * (1 - 0.45 * smoothstep(0.88, 1, g.U[i])));   // dark rim against the rays
  receptacle(pl, s, rc * 0.95, 0.9);
}

// Moth orchid: 3 to 5 blooms along an arching spray, with a couple of buds at its tip. Local z
// is up (see uprightFrame), so the lips hang at the bottom.
function buildOrchid(pl, rng, s) {
  const side = rng.random() < 0.5 ? 1 : -1, n = rng.randint(3, 5);
  const flip = (p) => [p[0] * side, p[1], p[2]];
  const start = flip([-1.6, -0.2, -3.0]);
  const spray = bezier(start, flip([-5.4, 1.0, 2.4]), flip([0.6, 1.8, 6.6]), flip([4.7, 1.0, -1.6]));
  pl.add(tube(bezier([0, -0.5, 0], [start[0] * 0.3, -0.5, -2.2], start), 0.12, s), pl.m('stem'));
  pl.add(tube(spray, 0.12, s), pl.m('stem'), pl.m('leaf'), 0.4);
  const blade = (ang, L, W, y0, curl, round) => (u, v, out, o) => {
    const w = (2 * v - 1) * W * Math.sin(Math.PI * clamp(u) ** round) ** 0.6, c = Math.cos(ang), sn = Math.sin(ang);
    out[o] = c * L * u - sn * w; out[o + 2] = sn * L * u + c * w;
    out[o + 1] = y0 + curl * u * u - 0.12 * w * w;
  };
  for (let k = 0; k < n; k++) {
    const u = 0.3 + (0.6 * k) / (n - 1), size = (n === 3 ? 1.95 : n === 4 ? 1.75 : 1.6) * (1.06 - 0.14 * (k / (n - 1)));
    const c = spray(u), at = add(c, [0, k % 2 ? 1.25 : 0.45, -0.1]);   // every other one stands forward, so they don't merge
    const f = unit([rng.uniform(-0.16, 0.16) + 0.05 * c[0], 1, rng.uniform(-0.22, 0.02)]);
    const roll = rng.uniform(-0.12, 0.12), up = unit(sub([Math.sin(roll), 0, Math.cos(roll)], mul(f, dot([Math.sin(roll), 0, Math.cos(roll)], f))));
    const M = fromColumns(cross(f, up), f, up), q = [0, 0, 0];
    const put = (fn) => grid((a, b, out, o) => {
      fn(a, b, q, 0);
      for (let i = 0; i < 3; i++) out[o + i] = at[i] + size * (M[i * 3] * q[0] + M[i * 3 + 1] * q[1] + M[i * 3 + 2] * q[2]);
    }, s);
    pl.own(1000 + 50 * (k + 1));
    pl.add(tube(bezier(c, at), 0.07, s, 3), pl.m('stem'));
    for (const deg of [90, 228, 312]) {   // sepals: one up, two down and out
      const g = put(blade(rad(deg), 1.02, 0.27, 0, -0.08, 0.85));
      pl.add(g, pl.m('petal'), pl.m('petal2'), (i) => 0.4 + 0.4 * (1 - g.U[i]) ** 2, 0.62);
    }
    for (const deg of [12, 168]) {        // the two broad round petals, in front of the sepals
      const g = put(blade(rad(deg), 1.12, 0.5, 0.14, 0.1, 0.8));
      pl.add(g, pl.m('petal'), pl.m('petal2'), (i) => 0.8 * (1 - g.U[i]) ** 3, (i) => 0.8 + 0.4 * smoothstep(0, 0.4, g.U[i]));
    }
    // the lip: a tongue hanging forward, two side lobes and a yellow throat; and the small column above
    const lip = put((a, b, out, o) => {
      const w = (2 * b - 1) * 0.3 * Math.sin(Math.PI * (0.12 + 0.86 * clamp(a)) ** 0.75);
      out[o] = w; out[o + 1] = 0.2 + 0.5 * Math.sin(Math.PI * 0.75 * a) - 0.5 * Math.abs(w); out[o + 2] = -0.05 - 0.72 * a;
    });
    pl.add(lip, pl.m('lip'), pl.m('lip2'), (i) => 0.5 * (1 - lip.U[i]) ** 3, 1.3);
    const E = (p, rr, role) => {
      const x = [0, 1, 2].map((i) => at[i] + size * (M[i * 3] * p[0] + M[i * 3 + 1] * p[1] + M[i * 3 + 2] * p[2]));
      pl.add(ellipsoid(x, mul(rr, size), s, M), pl.m(role));
    };
    for (const x of [-0.2, 0.2]) E([x, 0.42, -0.14], [0.13, 0.16, 0.17], 'lip');
    E([0, 0.45, -0.08], [0.11, 0.12, 0.1], 'lip2');
    E([0, 0.32, 0.1], [0.1, 0.2, 0.12], 'petal');
  }
  pl.own(0);
  for (const [u, r] of [[0.97, 0.34], [1, 0.26]]) {
    const c = spray(u);
    pl.add(ellipsoid(add(c, [0.15 * side * (u === 1 ? 2 : -1), 0.15, -0.25]), [r, r, r * 1.3], s), pl.m('bud'));
  }
}

const BUILDERS = { daisy: buildDaisy, lily: buildLily, rose: buildRose, tulip: buildTulip, lavender: buildLavender, babys: buildBabys,
  hibiscus: buildHibiscus, sunflower: buildSunflower, orchid: buildOrchid };
const SIZES = { daisy: 3.5, lily: 4.6, rose: 3.7, tulip: 2.7, lavender: 1.5, babys: 2.4, hibiscus: 4.1, sunflower: 4.5, orchid: 4.4 };
const MAIN_KINDS = [['daisy', 3.0], ['rose', 2.6], ['tulip', 2.4], ['lily', 2.0]];
// The mix is versioned because a share link only carries a seed: links made before the newer
// flowers were added (mix 1) still grow the same bouquet.
// Both are live: their weights, sizes, angles and placement can't change. A new mix is a new number.
export const MIX = 2;
// weights set by measuring how often each kind ends up in a bouquet: lilies about 60%, bunga
// raya 40%, orchids 40%, and the three common kinds level with each other
const MAIN_KINDS_2 = [['daisy', 2.55], ['rose', 1.91], ['tulip', 3.36], ['lily', 0.90], ['hibiscus', 0.48], ['orchid', 0.74]];
const MAX_OF_KIND = { daisy: 3, rose: 3, tulip: 3, lily: 2, hibiscus: 2, orchid: 1 };
const CROWNS = ['rose', 'daisy', 'tulip'];   // the kinds that look good from above; every bouquet has one for the top
const FACES_OUT = { sunflower: [50, 64], orchid: [35, 68], hibiscus: [24, 74], lily: [40, 72] };   // head angles from vertical that suit them
const SUNFLOWER_CHANCE = 0.3;         // a feature flower: never more than one
const FILLER_KINDS = [['lavender', 1.0], ['babys', 1.2]];
// these grow out along their length in the bloom-in instead of opening from the centre
const growsAlong = (kind) => kind === 'lavender' || kind === 'babys' || kind === 'orchid';
const headScale = (kind) => (kind === 'lavender' || kind === 'babys' ? FILLER_SCALE : HEAD_SCALE);

// --------------------------------------------------------------------------
// the bouquet design: random layout, built into a point cloud at any density
// --------------------------------------------------------------------------

// the round bouquet from bouquet.py (the web version has no tall layout)
const ROUND = {
  G: [0, -4.5, 0],                  // where the stems cross, behind the ribbon
  DOME_C: [0, 3.0, 0],              // the flower heads sit on this half ellipsoid
  DOME_R: [12.5, 10.0, 12.5],
  RIM_Y: 3.0,
  PAPER: { yb: -7.0, rb: 2.2, rt: 9.4 },
  RIBBON_Y: -3.6,
  STEM_TAIL: 4.5,                   // how far the stems run on below where they cross
  PAPER_LOBE: 2.6,                  // height of the peaks around the paper's rim
  TISSUE_LIFT: 1.6,                 // how far the inner tissue rises above the paper
  HEAD_MUL: 1.0,                    // extra scale on every flower head
  COUNTS: [[7, 9], [4, 6]],         // how many main flowers and fillers to try to place
  SPREAD: [76, 80],                 // widest head angle from vertical: main flowers, fillers
  SPACING: [0.8, 0.68],             // how close heads may sit, as a share of their sizes
  LEAF: { rad: [6.0, 8.0], rise: [0.35, 0.9], length: [5.0, 6.5] },
};

export class Design {
  constructor(seed, themeName = null, mix = MIX) {
    const rng = new Rng(seed);
    this.seed = seed;
    this.mix = mix;
    Object.assign(this, ROUND);
    this.theme = rng.choice(THEMES);
    const pool = mix >= 2 ? MAIN_KINDS_2 : MAIN_KINDS, kinds = pool.map((k) => k[0]), weights = pool.map((k) => k[1]);
    const tooMany = (list) => mix >= 2 && Object.entries(MAX_OF_KIND).some(([k, m]) => list.filter((x) => x === k).length > m);
    let mains;
    do mains = rng.choices(kinds, weights, rng.randint(...this.COUNTS[0]));
    while (new Set(mains).size < 3 || tooMany(mains));
    if (mix >= 2) {
      if (rng.random() < SUNFLOWER_CHANCE) mains[0] = 'sunflower';
      if (!mains.some((k) => CROWNS.includes(k))) mains[mains.length - 1] = rng.choice(CROWNS);
    }
    mains.sort((a, b) => SIZES[b] - SIZES[a]);
    if (mix >= 2) {   // the crown on top is one of the kinds that suit it, not simply the biggest flower
      const crown = rng.choice(CROWNS.filter((k) => mains.includes(k)));
      mains.unshift(...mains.splice(mains.indexOf(crown), 1));
    }
    const fillers = rng.choices(FILLER_KINDS.map((k) => k[0]), FILLER_KINDS.map((k) => k[1]), rng.randint(...this.COUNTS[1]));

    this.flowers = [];
    // the biggest flower crowns the top, the rest spread over the dome
    mains.forEach((kind, j) => this.place(rng, kind, this.SPREAD[0], this.SPACING[0], j === 0));
    for (const kind of fillers) this.place(rng, kind, this.SPREAD[1], this.SPACING[1]);

    this.growLeaves(rng);
    if (themeName) {
      const t = THEMES.find((x) => x.name === themeName);
      if (t) this.theme = t;
    }
    this.colors = this.makeColors(this.theme, rng);
  }

  growLeaves(rng, extra = 0) {
    this.leaves = [];
    const nl = rng.randint(8, 11) + extra;
    for (let j = 0; j < nl; j++) {
      const phi = (TAU * j) / nl + rng.uniform(-0.25, 0.25), r = rng.uniform(...this.LEAF.rad);
      const base = [r * Math.cos(phi), this.RIM_Y - 1.0 + rng.uniform(-0.5, 1.0), r * Math.sin(phi)];
      const d = unit([Math.cos(phi), rng.uniform(...this.LEAF.rise), Math.sin(phi)]);
      this.leaves.push({ base, d, L: rng.uniform(...this.LEAF.length), W: rng.uniform(1.2, 1.6),
        droop: rng.uniform(0.12, 0.25), roll: rng.uniform(-0.5, 0.5), tone: rng.random() });
    }
    this.paper = { ...this.PAPER, lobes: rng.choice([3, 4, 5]), lph: rng.uniform(0, TAU),
      pleats: rng.randint(8, 11), bow: rng.uniform(0, TAU) };
  }

  place(rng, kind, maxDeg, factor, crown = false) {
    const size = SIZES[kind] * headScale(kind) * this.HEAD_MUL;
    const range = this.mix >= 2 ? FACES_OUT[kind] : null, highest = range ? Math.cos(rad(range[0])) : 1, lowest = Math.cos(rad(range ? range[1] : maxDeg));
    for (let attempt = 0; attempt < 600; attempt++) {
      let th;
      if (crown) th = rad(rng.uniform(0, 12));
      else th = Math.acos(highest - rng.random() * (highest - lowest));
      const ph = rng.uniform(0, TAU);
      const d = [Math.sin(th) * Math.cos(ph), Math.cos(th), Math.sin(th) * Math.sin(ph)];
      const k = rng.uniform(0.96, 1.04);
      let pos = [this.DOME_C[0] + d[0] * this.DOME_R[0] * k, this.DOME_C[1] + d[1] * this.DOME_R[1] * k,
        this.DOME_C[2] + d[2] * this.DOME_R[2] * k];
      if (kind === 'lavender') pos = add(pos, d);
      if (this.flowers.some((f) => norm(sub(pos, f.pos)) < (size + f.size) * factor)) continue;
      const rel = sub(pos, this.DOME_C).map((x, a) => x / this.DOME_R[a] ** 2);
      let axis = unit(add(unit(rel), mul(UP, range ? 0.1 : 0.35)));
      axis = unit(add(axis, [rng.gauss(0, 0.08), 0, rng.gauss(0, 0.08)]));
      this.flowers.push({ kind, size, pos, axis, th, twist: rng.uniform(0, TAU), seed: rng.randrange(1 << 30), tone: rng.random() });
      return;
    }
  }

  makeColors(theme, rng) {
    const c = {};
    this.flowers.forEach((f, i) => {
      for (const [role, rgb] of Object.entries(flowerColors(f.kind, theme, rng)))
        c[`${i}:${role}`] = VIVID_ROLES.has(role) ? vivid(rgb) : rgb;
    });
    const stem = hexc(rng.choice(GREENS)), leaf = hexc(rng.choice(LEAVES));
    const paper = hexc(rng.choice(PAPERS)), ribbon = hexc(rng.choice(RIBBONS));
    Object.assign(c, { stem, stem2: shade(stem, 0.62), leaf, leaf2: mix(leaf, [215, 245, 170], 0.45),
      paper, paper2: mix(paper, [255, 250, 240], 0.55), ribbon, ribbon2: shade(ribbon, 0.7) });
    return c;
  }

  recolor(rng, theme) {
    this.theme = theme;
    this.colors = this.makeColors(theme, rng);
  }

  palette(keys) {
    const out = new Float32Array(keys.length * 3);
    keys.forEach((k, i) => out.set(this.colors[k], i * 3));
    return out;
  }

  // which part a material belongs to: a flower kind, or stem / leaf / paper / ribbon
  partOf(key) {
    const c = key.indexOf(':');
    return c >= 0 ? this.flowers[+key.slice(0, c)].kind : key.replace(/2$/, '');
  }

  // a material's value in a per-part table: its own 'kind.role' entry if there is one, or its part's
  partValue(table, key, fallback) {
    const part = this.partOf(key);
    return table[`${part}.${key.slice(key.indexOf(':') + 1)}`] ?? table[part] ?? fallback;
  }

  // ---------------------------------------------------------------- build

  build(s) {
    const cl = new Cloud(), G = this.G, GG = GROW_GROUP;
    const rimAnchor = cl.anchor([0, this.RIM_Y - 1, 0]);
    // each head's anchor and facing direction: the renderer orders them front-first when the
    // bloom starts (flower 0 is the crown, kept for last)
    const headAnchor = new Int32Array(this.flowers.length), headAxis = new Float32Array(this.flowers.length * 3);
    this.flowers.forEach((f, i) => {
      const { pos, axis } = f;
      // stem: straight up inside the paper, then out over the rim to the head
      const P1 = add(G, mul(UP, (this.RIM_Y - G[1]) * 0.75));
      const reach = norm(sub(pos, G));
      const P2 = sub(pos, mul(axis, reach * 0.4)), P3 = sub(pos, mul(axis, 0.3));
      const r = f.kind !== 'lavender' && f.kind !== 'babys' ? 0.2 : 0.13;
      cl.obj = 1;
      cl.tag = { g: GG.stem, alongU: true, a: rimAnchor };      // grows from the paper rim up to the head
      const curve = bezier(G, P1, P2, P3), st = tube(curve, r, s), s0 = cl.ma.n;
      cl.add(st, cl.mat('stem'), cl.mat('stem2'), 0.5 * f.tone, (i) => (0.45 + 0.55 * smoothstep(0, 0.75, st.U[i])) * FOLIAGE_DIM);
      // where the stem rises above the paper rim: the part below is inside the wrap (tagged < 0,
      // it fades in with the foliage), and 0..1 is the visible part above the rim
      let uRim = 0;
      for (let k = 0; k <= 200; k++) if (curve(k / 200)[1] < this.RIM_Y) uRim = k / 200; else break;
      for (let k = s0, T = cl.at.a; k < cl.ma.n; k++) T[k] = T[k] < uRim ? -1 : (T[k] - uRim) / Math.max(1e-6, 1 - uRim);
      const out = unit([pos[0] + 1e-6, 1e-6, pos[2] + 1e-6]);
      const E = add(sub(G, mul(out, Math.sin(f.th))), [0, -this.STEM_TAIL, 0]);
      cl.tag = { g: GG.stem, alongU: false, a: rimAnchor };     // the stub below the wrap is there from the start
      cl.add(tube(bezier(G, E), r, s), cl.mat('stem'), cl.mat('stem2'), 0.3 + 0.5 * f.tone, 0.55 * FOLIAGE_DIM);
      // the head: opens from its own centre (lavender and baby's breath grow along their length)
      cl.obj = 10 + i;
      const along = growsAlong(f.kind);
      headAnchor[i] = cl.anchor(pos);
      headAxis.set(axis, i * 3);
      cl.tag = { g: along ? GG.along : GG.head, alongU: false, a: headAnchor[i] };
      const start = cl.ma.n;
      const sc = headScale(f.kind) * this.HEAD_MUL;
      BUILDERS[f.kind](new Placer(cl, f.kind === 'orchid' ? uprightFrame(axis) : frame(axis, f.twist), pos, i, sc), new Rng(f.seed), s / sc);
      if (along) {   // how far out from the base each point is, 0..1
        const Pa = cl.P.a, T = cl.at.a;
        let far = 1e-6;
        for (let k = start; k < cl.ma.n; k++) far = Math.max(far, Math.hypot(Pa[k * 3] - pos[0], Pa[k * 3 + 1] - pos[1], Pa[k * 3 + 2] - pos[2]));
        for (let k = start; k < cl.ma.n; k++) T[k] = Math.hypot(Pa[k * 3] - pos[0], Pa[k * 3 + 1] - pos[1], Pa[k * 3 + 2] - pos[2]) / far;
      }
    });
    cl.obj = 2;
    cl.tag = { g: GG.dome, alongU: false, a: rimAnchor };
    this.buildFoliage(cl, s);
    this.leaves.forEach((lf, j) => {
      cl.obj = 100 + j;
      cl.tag = { g: GG.leaf, alongU: true, a: cl.anchor(lf.base) };   // unfolds from its base
      this.buildLeaf(cl, lf, s);
    });
    cl.tag = { g: GG.wrap, alongU: false, a: rimAnchor };
    cl.obj = 3;
    this.buildPaper(cl, s);
    cl.obj = 5;
    this.buildRibbon(cl, s);

    // gentle occlusion: things deep inside the dome are darker
    const a = cl.arrays();
    a.headAnchor = headAnchor; a.headAxis = headAxis;
    const { P, ao, obj } = a, C = this.DOME_C, R = this.DOME_R;
    for (let i = 0; i < a.n; i++) {
      if (obj[i] < 3 || obj[i] >= 10) {
        const rho = Math.hypot((P[i * 3] - C[0]) / R[0], (P[i * 3 + 1] - C[1]) / R[1], (P[i * 3 + 2] - C[2]) / R[2]);
        ao[i] *= 0.5 + 0.5 * smoothstep(0.45, 0.95, rho);
      }
    }
    return a;
  }

  // A lumpy green dome under the heads, so gaps between flowers read as greenery.
  buildFoliage(cl, s) {
    const C = this.DOME_C, R = this.DOME_R.map((x) => x * 0.8);
    const g = grid((u, v, out, o) => {
      const th = 1.7 * u, ph = TAU * v;
      const noise = Math.sin(5 * ph + 4 * th) * Math.sin(7 * th - 3 * ph) + 0.6 * Math.sin(13 * ph) * Math.sin(11 * th);
      const k = 1 + 0.06 * noise;
      out[o] = C[0] + Math.sin(th) * Math.cos(ph) * R[0] * k;
      out[o + 1] = C[1] + Math.cos(th) * R[1] * k;
      out[o + 2] = C[2] + Math.sin(th) * Math.sin(ph) * R[2] * k;
    }, s);
    const tone = (i) => {
      const th = 1.7 * g.U[i], ph = TAU * g.V[i];
      return 0.5 + 0.5 * Math.sin(9 * ph + 5 * th) * Math.sin(6 * th + 2 * ph);
    };
    cl.add(g, cl.mat('leaf'), cl.mat('stem2'), tone, 0.85 * FOLIAGE_DIM);
  }

  buildLeaf(cl, lf, s) {
    const d = lf.d;
    let side = unit(cross(d, UP)), nrm = cross(side, d);
    const c = Math.cos(lf.roll), sn = Math.sin(lf.roll);
    [side, nrm] = [add(mul(side, c), mul(nrm, sn)), add(mul(side, -sn), mul(nrm, c))];
    const { base, L, W, droop } = lf;
    const g = grid((u, v, out, o) => {
      const w = 2 * v - 1, width = W * Math.sin(Math.PI * clamp(u) ** 0.8) ** 0.9;
      for (let a = 0; a < 3; a++)
        out[o + a] = base[a] + d[a] * L * u + side[a] * w * width + nrm[a] * 0.3 * Math.abs(w) * width - UP[a] * droop * L * u * u;
    }, s);
    cl.add(g, cl.mat('leaf'), cl.mat('leaf2'), (i) => clamp(1 - Math.abs(2 * g.V[i] - 1) / 0.12) * 0.6,
      (0.8 + 0.2 * lf.tone) * FOLIAGE_DIM);
  }

  paperRadius(y, th, u, layer = 0) {
    const p = this.paper;
    const k = Math.max((y - p.yb) / (this.RIM_Y - p.yb), 0);
    const r = p.rb + (p.rt - p.rb) * (0.6 * k + 0.4 * k * k);   // steeper below, flaring at the top
    return r * (1 + (0.035 + 0.03 * layer) * u * Math.cos((p.pleats + 4 * layer) * th)) + 1.3 * u ** 5;
  }

  buildPaper(cl, s) {
    const p = this.paper;
    [[0, 1.0, 'paper'], [this.TISSUE_LIFT, 0.92, 'paper2']].forEach(([lift, shrink, key], layer) => {
      const g = grid((u, v, out, o) => {
        const th = TAU * v;
        const top = this.RIM_Y + lift + this.PAPER_LOBE * (0.5 + 0.5 * Math.cos((p.lobes + layer) * th + p.lph)) ** 2;
        const y = p.yb + (top - p.yb) * u, r = this.paperRadius(y, th, u, layer) * shrink;
        out[o] = r * Math.cos(th); out[o + 1] = y; out[o + 2] = r * Math.sin(th);
      }, s);
      // paper is pale and matte, so it gets a brighter albedo than its colour alone
      cl.add(g, cl.mat(key), cl.mat(layer === 0 ? 'paper2' : 'paper'), (i) => 0.15 * g.U[i],
        layer ? (i) => 0.95 + 0.3 * g.U[i] : 1.3, { obj: 3 + layer });
    });
  }

  buildRibbon(cl, s) {
    const p = this.paper, yr = this.RIBBON_Y;
    const rAt = (y, th) => this.paperRadius(y, th, (y - p.yb) / (this.RIM_Y + 1.3 - p.yb)) + 0.12;
    let g = grid((u, v, out, o) => {
      const th = TAU * v, y = yr + (u - 0.5) * 1.3, r = rAt(y, th);
      out[o] = r * Math.cos(th); out[o + 1] = y; out[o + 2] = r * Math.sin(th);
    }, s);
    const band = g;
    cl.add(band, cl.mat('ribbon'), cl.mat('ribbon2'), (i) => 0.25 * Math.abs(2 * band.U[i] - 1));

    // bow at the front: two loops, two notched tails and a knot
    const th = p.bow;
    const out = [Math.cos(th), 0, Math.sin(th)], tang = [-Math.sin(th), 0, Math.cos(th)];
    const knot = add(mul(out, rAt(yr, th) + 0.25), mul(UP, yr));
    for (const side of [-1, 1]) {
      const ax = unit(add(mul(tang, side), mul(UP, 0.45)));
      const ay = mul(unit(cross(out, ax)), side);
      const loop = grid((u, v, o3, o) => {
        const a = TAU * u, w = (v - 0.5) * 0.85, k = w * (1 + 0.3 * Math.sin(a / 2));
        for (let i = 0; i < 3; i++)
          o3[o + i] = knot[i] + out[i] * 0.3 + ax[i] * 1.5 * (1 - Math.cos(a)) + ay[i] * 0.75 * Math.sin(a) + out[i] * k;
      }, s);
      cl.add(loop, cl.mat('ribbon'), cl.mat('ribbon2'), (i) => 0.3 * (1 - Math.sin(Math.PI * loop.U[i])));

      const tail = unit(sub(mul(tang, side * 0.5), UP)), wdir = unit(cross(out, tail));
      const tl = grid((u, v, o3, o) => {
        const w = 2 * v - 1, uu = u * (1 - 0.18 * (1 - Math.abs(w)));   // V notch at the end
        for (let i = 0; i < 3; i++)
          o3[o + i] = knot[i] + out[i] * (0.15 + 0.35 * uu) + tail[i] * 3.4 * uu + wdir[i] * w * 0.36;
      }, s);
      cl.add(tl, cl.mat('ribbon'), cl.mat('ribbon2'), (i) => 0.35 * tl.U[i]);
    }
    g = ellipsoid(add(knot, mul(out, 0.25)), [0.5, 0.45, 0.35], s, fromColumns(tang, UP, out));
    cl.add(g, cl.mat('ribbon'), cl.mat('ribbon2'), 0.2);
  }
}

// --------------------------------------------------------------------------
// a bouquet made from a recipe (gift.js): exactly the flowers that were chosen
// --------------------------------------------------------------------------

const GIFT_ORDER = ['sunflower', 'lily', 'orchid', 'hibiscus', 'rose', 'daisy', 'tulip', 'babys', 'lavender'];
const GIFT_TRIES = 260;               // spots each flower tries before taking the roomiest
const GIFT_ROOM = [0.95, 0.8];        // room enough (share of sizes): main flowers, fillers

function hash(...xs) {
  let h = 0;
  for (const x of xs) {
    h = Math.imul(h ^ (x + 0x9e3779b9), 0x85ebca6b); h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
  }
  return h >>> 0;
}

// recipe.v is the gift link format it came from, which decides how the flowers are placed. Links
// depend on all of both versions: a different placement needs a new format version.
export const giftDesign = (recipe) => (recipe.v === 1 ? giftDesign1(recipe) : giftDesign2(recipe));

const isMain = (kind) => !FILLER_KINDS.some(([f]) => f === kind);
const chosenFlowers = (counts) => GIFT_ORDER.flatMap((kind, k) => Array.from({ length: counts[kind] || 0 }, (_, i) => ({ kind, id: [k, i] })));

// Format 1, for links already sent: each flower takes a roomy spot in turn. Nothing here may change.
// Random bouquets skip flowers that don't fit; here every one gets a place. Each flower draws from
// its own random numbers, so changing one count leaves many of the others where they were.
function giftDesign1(recipe) {
  const { seed, counts } = recipe, d = Object.create(Design.prototype);
  Object.assign(d, ROUND, { seed, mix: 2, theme: THEMES[recipe.theme], flowers: [] });
  const list = chosenFlowers(counts);
  const mains = list.filter((f) => isMain(f.kind)).length;
  // the top goes to a kind that suits it, or in a bouquet without any, to the least bad one
  const suits = CROWNS.filter((k) => counts[k]);
  const top = suits.length ? suits[hash(seed, 99) % suits.length] : mains > 2 ? ['hibiscus', 'lily'].find((k) => counts[k]) : null;
  if (top) list.unshift(...list.splice(list.findIndex((f) => f.kind === top), 1));
  // a few flowers are drawn larger, a full bouquet a little smaller
  d.HEAD_MUL = mains <= 3 ? 1.22 : mains <= 5 ? 1.1 : mains <= 7 ? 1 : 0.95;

  list.forEach(({ kind, id }, j) => {
    const crown = j === 0 && !!top, main = isMain(kind), rng = new Rng(hash(seed, ...id));
    const size = SIZES[kind] * headScale(kind) * d.HEAD_MUL, enough = GIFT_ROOM[main ? 0 : 1];
    const range = crown ? [0, 12] : FACES_OUT[kind] || [0, d.SPREAD[main ? 0 : 1]];
    const highest = Math.cos(rad(range[0])), lowest = Math.cos(rad(range[1]));
    let best = null, room = -1;
    for (let t = 0; t < GIFT_TRIES; t++) {
      const th = Math.acos(highest - rng.random() * (highest - lowest)), ph = rng.uniform(0, TAU), k = rng.uniform(0.96, 1.04);
      const u = [Math.sin(th) * Math.cos(ph), Math.cos(th), Math.sin(th) * Math.sin(ph)];
      let pos = u.map((x, a) => d.DOME_C[a] + x * d.DOME_R[a] * k);
      if (kind === 'lavender') pos = add(pos, u);
      let r = enough;
      for (const f of d.flowers) r = Math.min(r, norm(sub(pos, f.pos)) / (size + f.size));
      if (r > room) { room = r; best = { th, pos }; }
    }
    const rel = sub(best.pos, d.DOME_C).map((x, a) => x / d.DOME_R[a] ** 2);
    let axis = unit(add(unit(rel), mul(UP, FACES_OUT[kind] && !crown ? 0.1 : 0.35)));
    axis = unit(add(axis, [rng.gauss(0, 0.08), 0, rng.gauss(0, 0.08)]));
    d.flowers.push({ kind, size, ...best, axis, twist: rng.uniform(0, TAU), seed: rng.randrange(1 << 30), tone: rng.random() });
  });
  return finishGift(d, recipe, mains);
}

// leaves and colours, the same in both formats
function finishGift(d, recipe, mains) {
  const { seed } = recipe;
  d.growLeaves(new Rng(hash(seed, 50)), mains < 5 ? 3 : 0);

  d.colors = d.makeColors(d.theme, new Rng(hash(seed, 51)));
  const paper = hexc(PAPERS[recipe.paper]), ribbon = hexc(RIBBONS[recipe.ribbon]);
  Object.assign(d.colors, { paper, paper2: mix(paper, [255, 250, 240], 0.55), ribbon, ribbon2: shade(ribbon, 0.7) });
  return d;
}

// Format 2: the spots are planned over the whole dome first, then the flowers are dealt out to them.
const GOLDEN = (Math.sqrt(5) - 1) / 2;
const LEAN_OUT = { sunflower: 52, orchid: 48, lily: 46, hibiscus: 38 };   // the least these tilt from vertical, however high they sit
const SIDES = [47, 76];               // head angles of the spots around a flower on top
const OPEN_DOME = [20, 74];           // and with no flower on top
const FILLER_BAND = [34, 80];

// where a head sits: th from vertical, ph around the turn
function domeSpot(d, th, ph, k = 1) {
  const u = [Math.sin(th) * Math.cos(ph), Math.cos(th), Math.sin(th) * Math.sin(ph)];
  return { th, ph, k, u, pos: u.map((x, a) => d.DOME_C[a] + x * d.DOME_R[a] * k) };
}

// n spots on a Fibonacci lattice: evenly spaced around the turn, with golden-ratio steps
// between their heights, so neighbours alternate high and low. A little jitter hides the pattern.
function latticeSpots(d, rng, n, [from, to]) {
  const turn = rng.uniform(0, TAU), shift = rng.random(), hi = Math.cos(rad(from)), lo = Math.cos(rad(to));
  const step = Array.from({ length: n }, (_, i) => (shift + i * GOLDEN) % 1);
  const order = step.map((_, i) => i).sort((a, b) => step[a] - step[b]);
  return step.map((_, i) => {
    const th = Math.acos(hi - ((order.indexOf(i) + 0.5) / n) * (hi - lo)) + rad(rng.uniform(-2.5, 2.5));
    return domeSpot(d, th, turn + (TAU * (i + rng.uniform(-0.12, 0.12))) / n, rng.uniform(0.97, 1.03));
  });
}

// the roomiest of a few lattices: the one whose closest pair, or closest approach to what's there, is widest
function roomiest(d, rng, n, band, tries, taken) {
  let best = [], room = -1;
  for (let t = 0; t < tries; t++) {
    const spots = latticeSpots(d, rng, n, band);
    let r = Infinity;
    spots.forEach((a, i) => {
      for (let j = 0; j < i; j++) r = Math.min(r, norm(sub(a.pos, spots[j].pos)));
      for (const f of taken) r = Math.min(r, norm(sub(a.pos, f.pos)));
    });
    if (r > room) { room = r; best = spots; }
  }
  return best;
}

// Deal the flowers out to the spots: each at a height that suits it, big ones apart and the same
// kind apart. Starts shuffled, then swaps pairs for as long as that helps.
function dealSpots(rng, list, spots) {
  const at = spots.slice();
  for (let i = at.length - 1; i > 0; i--) { const j = rng.randrange(i + 1); [at[i], at[j]] = [at[j], at[i]]; }
  const cost = () => {
    let c = 0;
    list.forEach(({ kind }, i) => {
      const [lo, hi] = FACES_OUT[kind] || [0, 90], deg = (at[i].th * 180) / Math.PI;
      c += (Math.max(0, lo - deg, deg - hi) / 10) ** 2;
      for (let j = 0; j < i; j++) {
        const gap = norm(sub(at[i].pos, at[j].pos)), sizes = SIZES[kind] * headScale(kind) + SIZES[list[j].kind] * headScale(list[j].kind);
        c += (sizes / gap) ** 2 * (list[j].kind === kind ? 1.6 : 1);
      }
    });
    return c;
  };
  for (let now = cost(), better = true; better;) {
    better = false;
    for (let i = 0; i < at.length; i++) for (let j = 0; j < i; j++) {
      [at[i], at[j]] = [at[j], at[i]];
      const c = cost();
      if (c < now - 1e-9) { now = c; better = true; } else [at[i], at[j]] = [at[j], at[i]];
    }
  }
  return at;
}

// Nudge the dealt flowers off their neighbours, in ever smaller steps. Each keeps to its own part of
// the turn (drift: how far it may go, as a share of the step between spots), so the balance stays.
const ELBOW_ROOM = 0.9;               // as a share of two heads' sizes
function settle(d, heads, fixed, drift, [from, to]) {
  const reach = (drift * TAU) / heads.length, all = [...fixed, ...heads];
  const cost = (h, spot) => {
    const [lo, hi] = FACES_OUT[h.kind] || [from, to], deg = (spot.th * 180) / Math.PI;
    let c = (Math.max(0, lo - deg, deg - hi) / 30) ** 2;
    for (const o of all) if (o !== h) c += Math.max(0, ELBOW_ROOM - norm(sub(spot.pos, o.spot.pos)) / (h.size + o.size)) ** 2;
    return c;
  };
  for (const h of heads) h.home = h.spot.ph;
  for (let round = 0; round < 48; round++) {
    const step = rad(8 * 0.93 ** round);
    for (const h of heads) {
      let best = h.spot, least = cost(h, best);
      for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const th = clamp(h.spot.th + a * step, rad(from), rad(to)), ph = clamp(h.spot.ph + b * step, h.home - reach, h.home + reach);
        const spot = domeSpot(d, th, ph, h.spot.k), c = cost(h, spot);
        if (c < least - 1e-9) { least = c; best = spot; }
      }
      h.spot = best;
    }
  }
}

function giftDesign2(recipe) {
  const { seed, counts } = recipe, d = Object.create(Design.prototype), plan = new Rng(hash(seed, 60));
  Object.assign(d, ROUND, { seed, mix: 2, theme: THEMES[recipe.theme], flowers: [] });
  const list = chosenFlowers(counts), mains = list.filter((f) => isMain(f.kind)), fillers = list.filter((f) => !isMain(f.kind));
  // the top goes to a kind that suits it, or to an only flower; without one, the spots start a little way down instead
  const suits = CROWNS.filter((k) => counts[k]), crown = suits.length ? suits[hash(seed, 99) % suits.length] : mains.length === 1 ? mains[0].kind : null;
  if (crown) mains.unshift(...mains.splice(mains.findIndex((f) => f.kind === crown), 1));
  // a few flowers are drawn larger, a full bouquet a little smaller, and more so if they're all big ones
  const n = mains.length, big = mains.reduce((a, f) => a + SIZES[f.kind] ** 2, 0) / (9 * 3.8 ** 2);
  d.HEAD_MUL = (n <= 3 ? 1.22 : n <= 5 ? 1.1 : n <= 7 ? 1 : 0.95) * Math.min(1, big ** -0.2);

  const heads = (part, spots) => part.map((f, i) => ({ ...f, spot: spots[i], pos: spots[i].pos, size: SIZES[f.kind] * headScale(f.kind) * d.HEAD_MUL }));
  const top = crown ? heads([mains[0]], [domeSpot(d, rad(plan.uniform(0, 8)), plan.uniform(0, TAU))]) : [];
  const around = mains.slice(top.length), band = crown ? SIDES : OPEN_DOME;
  const sides = heads(around, dealSpots(plan, around, roomiest(d, plan, around.length, band, 12, top)));
  settle(d, sides, top, 0.3, crown ? [40, 78] : [14, 76]);
  // the fillers have an even ring of their own, turned to where it best fits between the others
  const placed = [...top, ...sides].map((h) => ({ ...h, pos: h.spot.pos }));
  const small = heads(fillers, roomiest(d, plan, fillers.length, FILLER_BAND, 80, placed));
  settle(d, small, placed, 0.45, [15, 82]);

  for (const { kind, id, size, spot: { th, ph, u, pos } } of [...placed, ...small]) {
    const rng = new Rng(hash(seed, ...id));
    const rel = sub(pos, d.DOME_C).map((x, a) => x / d.DOME_R[a] ** 2);
    let axis = unit(add(unit(rel), mul(UP, FACES_OUT[kind] ? 0.1 : 0.35)));
    axis = unit(add(axis, [rng.gauss(0, 0.08), 0, rng.gauss(0, 0.08)]));
    // a side flower high on the dome would only show its rim: turn its face outward
    const lean = rad(LEAN_OUT[kind] || 0);
    if (Math.acos(clamp(axis[1])) < lean) axis = [Math.sin(lean) * Math.cos(ph), Math.cos(lean), Math.sin(lean) * Math.sin(ph)];
    d.flowers.push({ kind, size, th, pos: kind === 'lavender' ? add(pos, u) : pos, axis, twist: rng.uniform(0, TAU), seed: rng.randrange(1 << 30), tone: rng.random() });
  }
  return finishGift(d, recipe, n);
}

// --------------------------------------------------------------------------
// baked ambient occlusion
// --------------------------------------------------------------------------

// Ambient occlusion per point, for both sides of each surface.
//
// The cloud is voxelised into an occupancy grid. From every point we step out along its
// normal and four directions in a cone around it, at a third, two thirds and all of
// AO_RADIUS, and count how many of those samples land in filled voxels. Petals are thin
// two-sided sheets, so this is done once looking along +N and once along -N; the renderer
// uses whichever side faces the camera. Returns two Float32Arrays of factors in [AO_MIN, 1].
// occ is the cloud that fills the occupancy grid (the fixed-spacing probe build).
export function bakeAO(P, N, n, strength, occ) {
  const cell = AO_CELL, pad = AO_RADIUS + 2 * cell;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const [Q, m] of [[P, n], [occ.P, occ.n]])
    for (let i = 0; i < m; i++)
      for (let a = 0; a < 3; a++) { const v = Q[i * 3 + a]; if (v < lo[a]) lo[a] = v; if (v > hi[a]) hi[a] = v; }
  for (let a = 0; a < 3; a++) lo[a] -= pad;
  const dims = [0, 1, 2].map((a) => Math.ceil((hi[a] + pad - lo[a]) / cell) + 1);
  const s0 = dims[1] * dims[2], s1 = dims[2], size = dims[0] * s0;
  const filled = new Uint8Array(size), lin = new Int32Array(n);
  const vox = (Q, i) => (((Q[i * 3] - lo[0]) / cell) | 0) * s0 + (((Q[i * 3 + 1] - lo[1]) / cell) | 0) * s1 + (((Q[i * 3 + 2] - lo[2]) / cell) | 0);
  for (let i = 0; i < occ.n; i++) filled[vox(occ.P, i)] = 1;
  // voxel coordinates of every drawn point; the grid is padded by more than AO_RADIUS so samples never leave it
  const Pv = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const x = (P[i * 3] - lo[0]) / cell, y = (P[i * 3 + 1] - lo[1]) / cell, z = (P[i * 3 + 2] - lo[2]) / cell;
    Pv[i * 3] = x; Pv[i * 3 + 1] = y; Pv[i * 3 + 2] = z;
    lin[i] = (x | 0) * s0 + (y | 0) * s1 + (z | 0);
    filled[lin[i]] = 1;
  }
  const cone = 0.6;                                         // about 31 degrees off the normal
  const dw = [1.0, 0.8, 0.8, 0.8, 0.8];
  const steps = [[1 / 3, 1.0], [2 / 3, 0.75], [1.0, 0.5]];  // nearer surfaces occlude more
  let total = 0;
  for (const w of dw) for (const [, ws] of steps) total += w * ws;
  const reach = AO_RADIUS / cell;
  const occF = new Float32Array(n), occB = new Float32Array(n);
  const dirs = new Float64Array(15);
  for (let i = 0; i < n; i++) {
    const nx = N[i * 3], ny = N[i * 3 + 1], nz = N[i * 3 + 2];
    const rx = Math.abs(nz) < 0.9 ? 0 : 1, rz = Math.abs(nz) < 0.9 ? 1 : 0;
    let t1x = ny * rz, t1y = nz * rx - nx * rz, t1z = -ny * rx;   // cross(n, ref)
    const l1 = Math.max(Math.hypot(t1x, t1y, t1z), 1e-9);
    t1x /= l1; t1y /= l1; t1z /= l1;
    const t2x = ny * t1z - nz * t1y, t2y = nz * t1x - nx * t1z, t2z = nx * t1y - ny * t1x;
    const raw = [[nx, ny, nz], [nx + cone * t1x, ny + cone * t1y, nz + cone * t1z], [nx - cone * t1x, ny - cone * t1y, nz - cone * t1z],
      [nx + cone * t2x, ny + cone * t2y, nz + cone * t2z], [nx - cone * t2x, ny - cone * t2y, nz - cone * t2z]];
    for (let d = 0; d < 5; d++) {
      const [x, y, z] = raw[d], l = Math.hypot(x, y, z) / reach;
      dirs[d * 3] = x / l; dirs[d * 3 + 1] = y / l; dirs[d * 3 + 2] = z / l;
    }
    const px = Pv[i * 3], py = Pv[i * 3 + 1], pz = Pv[i * 3 + 2];
    let f = 0, b = 0;
    for (let d = 0; d < 5; d++) {
      const dx = dirs[d * 3], dy = dirs[d * 3 + 1], dz = dirs[d * 3 + 2];
      for (let k = 0; k < 3; k++) {
        const fr = steps[k][0], w = dw[d] * steps[k][1];
        if (filled[((px + dx * fr) | 0) * s0 + ((py + dy * fr) | 0) * s1 + ((pz + dz * fr) | 0)]) f += w;
        if (filled[((px - dx * fr) | 0) * s0 + ((py - dy * fr) | 0) * s1 + ((pz - dz * fr) | 0)]) b += w;
      }
    }
    occF[i] = f / total; occB[i] = b / total;
  }

  // A point's own surface spills into the nearest voxels, so even an exposed petal tip
  // scores a little; measure that baseline on the most open points and remove it.
  const mins = new Float32Array(n);
  for (let i = 0; i < n; i++) mins[i] = Math.min(occF[i], occB[i]);
  mins.sort();
  const base = mins[Math.floor(0.05 * (n - 1))];
  const cnt = new Uint32Array(size);
  for (let i = 0; i < n; i++) cnt[lin[i]]++;
  const sum = new Float32Array(size);
  const out = [];
  for (const occ of [occF, occB]) {
    const o = new Float32Array(n);
    sum.fill(0);
    for (let i = 0; i < n; i++) {
      // a small dead zone keeps exposed surfaces (petal tips) at full brightness
      o[i] = clamp((occ[i] - base - 0.06) / Math.max(0.55 - base, 1e-3));
      sum[lin[i]] += o[i];
    }
    const res = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let v = 0.5 * o[i] + 0.5 * (sum[lin[i]] / cnt[lin[i]]);   // light blur: blend with the mean of its voxel
      v = v * v * (3 - 2 * v);                                  // ease in and out
      res[i] = 1 - AO_STRENGTH * strength[i] * (1 - AO_MIN) * v;
    }
    out.push(res);
  }
  return out;
}

// --------------------------------------------------------------------------
// everything the renderer needs for one bouquet at one screen size
// --------------------------------------------------------------------------

// How many points per covered cell. The same on every screen, so a phone gets the same
// density (and the same look) as a desktop. Slow devices drop to 24 fps instead of drawing
// fewer points.
export const DENSITY = { target: 80, max: 240000, min: 12000 };

// Cells the bouquet covers on screen, averaged over a turn, splatting each probe point over
// the footprint it stands for.
function coverage(c, s, view, L) {
  // a still picture has only one angle to cover
  const { cols, rows, aspect } = view, grid = new Uint8Array(cols * rows), D = CAMERA_DIST, A = view.angle === undefined ? 6 : 1;
  let total = 0;
  for (let a = 0; a < A; a++) {
    grid.fill(0);
    const R = viewMatrix(view.angle ?? (a * TAU) / A, view.tilt);
    let cnt = 0;
    for (let i = 0; i < c.n; i++) {
      const x = c.P[i * 3], y = c.P[i * 3 + 1], z = c.P[i * 3 + 2];
      const f = D / (D - (R[6] * x + R[7] * y + R[8] * z));
      const fx = L.cx + L.K * (R[0] * x + R[1] * y + R[2] * z) * f;
      const fy = L.cy - (L.K / aspect) * (R[3] * x + R[4] * y + R[5] * z) * f;
      const hx = 0.5 * s * L.K * f, hy = hx / aspect;
      const x0 = Math.max(0, Math.floor(fx - hx)), x1 = Math.min(cols - 1, Math.floor(fx + hx));
      const y0 = Math.max(0, Math.floor(fy - hy)), y1 = Math.min(rows - 1, Math.floor(fy + hy));
      for (let yy = y0; yy <= y1; yy++)
        for (let xx = x0; xx <= x1; xx++) if (!grid[yy * cols + xx]) { grid[yy * cols + xx] = 1; cnt++; }
    }
    total += cnt;
  }
  return Math.max(1, total / A);
}

// view: { cols, rows, aspect, region: {x0, y0, w, h, margin, trim} (cells), tilt (deg), zoom }
// for a wallpaper (wallpaper.js) also: angle, maxPoints and fit(P, n), its own way to fit
// recipe: a gift's (gift.js), in place of seed and mix
export function buildForView({ seed, view, mix = MIX, recipe = null }) {
  const t0 = performance.now();
  const design = recipe ? giftDesign(recipe) : new Design(seed, null, mix);
  // a probe build at a fixed spacing: it fills the AO grid, finds the scale on screen, and
  // tells us how many points a spacing gives
  const probe = design.build(AO_PROBE_SPACING);
  const geo = view.fit ? view.fit(probe.P, probe.n) : fitGeometry(probe.P, probe.n, view.tilt, view.aspect, 5);
  const L = view.fit ? geo : layoutFit(geo, view.region, view.zoom);
  const covered = coverage(probe, AO_PROBE_SPACING, view, L);
  const target = covered * DENSITY.target, max = view.maxPoints ?? DENSITY.max;
  const reason = target > max ? 'max' : target < DENSITY.min ? 'min' : 'cells';
  const budget = Math.round(Math.min(Math.max(target, DENSITY.min), max));
  // there's no point going finer than half a cell at the nearest point
  const want = SAMPLE_CELLS / (L.K * geo.fmax);
  // measured: the count goes about as s^-1.9
  let s = Math.max(want, AO_PROBE_SPACING * (probe.n / budget) ** (1 / 1.9));
  let data = design.build(s), builds = 2;
  if (data.n > budget * 1.08 || (data.n < budget * 0.85 && s > want * 1.05)) {
    s = Math.max(want, s * (data.n / budget) ** (1 / 1.9));
    data = design.build(s);
    builds++;
  }
  const t1 = performance.now();
  const parts = data.keys.map((k) => design.partOf(k));
  const strength = new Float32Array(data.n);
  const aoPart = data.keys.map((k) => design.partValue(AO_PART_STRENGTH, k, 1.0));
  for (let i = 0; i < data.n; i++) strength[i] = aoPart[data.ma[i]];
  const [aoF, aoB] = bakeAO(data.P, data.N, data.n, strength, probe);
  const t2 = performance.now();

  // fog reference: the bouquet's centre on the turning axis, and its radius around that axis
  let y0 = Infinity, y1 = -Infinity;
  const stride = Math.max(1, Math.floor(data.n / 20000)), radii = [];
  for (let i = 0; i < data.n; i++) {
    const y = data.P[i * 3 + 1];
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
    if (i % stride === 0) radii.push(Math.hypot(data.P[i * 3], data.P[i * 3 + 2]));
  }
  radii.sort((a, b) => a - b);
  return {
    ...data, aoF, aoB, parts,
    spec: Float32Array.from(data.keys, (k) => design.partValue(SPEC_PART, k, 0)),
    centreY: (y0 + y1) / 2, radius: radii[Math.floor(0.99 * (radii.length - 1))],
    spacing: s, wantSpacing: want,
    budget: { points: budget, reason, covered: Math.round(covered), target: Math.round(target) },
    stats: { buildMs: Math.round(t1 - t0), aoMs: Math.round(t2 - t1), builds, probeN: probe.n },
  };
}

export const transferables = (r) => [r.P, r.N, r.ma, r.mb, r.mt, r.ao, r.obj, r.aoF, r.aoB, r.spec, r.ag, r.at, r.aa, r.anchors, r.headAnchor, r.headAxis].map((a) => a.buffer);
