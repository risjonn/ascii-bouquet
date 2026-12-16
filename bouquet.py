#!/usr/bin/env python3
"""
bouquet.py - a 3D ASCII bouquet that slowly spins in your terminal.

The bouquet is a point cloud (daisies, lilies, roses, tulips, lavender and
baby's breath on curved stems, with leaves, a paper cone and a ribbon bow).
Every frame it is rotated, projected with perspective, z-buffered and shaded
with a fixed light, then drawn as coloured ASCII, like donut.c with flowers.

Controls
    space / enter / any key / left click    build a brand new bouquet
    c / right click                         new colours, same bouquet
    q / ctrl+c                              quit

Options
    --seed N --theme NAME       pick the bouquet and colours
    --tall / --no-tall          taller, narrower bouquet (default for --vertical)

Recording (needs Pillow; MP4 also needs ffmpeg, on PATH or installed with winget)
    python bouquet.py --record out.gif
    python bouquet.py --record out.mp4 --vertical
    options: --cols C --rows R --fps F --font-size PX

Needs numpy and a terminal with truecolor support (Windows Terminal, VS Code
terminal, iTerm2, most Linux terminals).
"""

import colorsys
import math
import os
import random
import re
import shutil
import sys
import time

import numpy as np

FPS = 30
ASPECT = 2.05          # terminal cells are about twice as tall as they are wide
TURN_SECONDS = 9.0     # time for one full turn
TILT_DEG = 20.0        # fixed tilt toward the viewer, so you see into the flowers
CAMERA_DIST = 95.0     # world units (the bouquet is about 36 tall)
SAMPLE_CELLS = 0.5     # point spacing, in terminal columns at the nearest point
MAX_POINTS = 260_000   # if the cloud would be bigger, it gets sparser instead
RAMP = " .:-=+*#%@"
AMBIENT = 0.12
WRAP = 0.35            # lets light wrap a little past the terminator, so shadows aren't black
BG_TINT = 0.0          # cells covered by the bouquet get a dim background of their colour (0 = off)
PETAL_SATURATION = 1.4  # flower colours are pushed more vivid than the theme swatches
PETAL_BRIGHTNESS = 1.2
FOLIAGE_DIM = 0.45     # stems, leaves and the green dome are darkened so the heads stand out
LIGHT = np.array([-0.45, 0.38, 0.81])
LIGHT /= np.linalg.norm(LIGHT)
FILL = np.array([0.4, -0.3, 0.87])     # weaker second light from near the viewer, a little low
FILL /= np.linalg.norm(FILL)
FILL_STRENGTH = 0.35
HEAD_SCALE = 1.65      # flower heads are modelled at 1.0 and scaled up into the bouquet
FILLER_SCALE = 1.25    # same for lavender and baby's breath
OUTLINE = 0.45         # brightness of cells just behind a nearer object's edge (1 = no outlines)
OUTLINE_DEPTH = 0.8    # how much nearer (world units) the other object must be
SMOOTH_DEPTH = 0.35    # points this close behind a cell's nearest point are averaged into it
FOG_STRENGTH = 1.0     # depth fog: points behind the bouquet's centre fade toward the background (0 = off)
FOG_MIN = 0.3          # brightness left at the very back, so the silhouette never disappears
AO_STRENGTH = 1.0      # baked ambient occlusion: surfaces facing filled space darken (0 = off)
AO_MIN = 0.35          # brightness of the most occluded points
AO_RADIUS = 1.4        # how far out (world units) each point looks for neighbouring surfaces
DARKEN_FLOOR = 0.2     # fog and AO multiply together, but never below this
AO_PART_STRENGTH = {   # AO scaled per part (missing parts count as 1.0)
    'daisy': 1.0, 'lily': 1.0, 'rose': 1.0, 'tulip': 1.0, 'babys': 1.0,
    'lavender': 0.3,    # packed buds would otherwise occlude each other and dull the spike
    'stem': 1.0, 'leaf': 1.0, 'ribbon': 1.0,
    'paper': 0.5,
}
SPEC_STRENGTH = 0.9    # Blinn-Phong highlights from the key light (0 = off)
SPEC_POWER = 56.0      # higher = smaller, sharper glints
SPEC_PART = {          # glossiness per part (missing parts count as 0)
    'rose': 1.0, 'tulip': 1.0, 'lily': 0.6, 'daisy': 0.25, 'lavender': 0.2, 'babys': 0.2,
    'stem': 0.2, 'leaf': 0.25, 'paper': 0.0, 'ribbon': 0.9,
}
SPEC_HIT = 0.2         # a cell counts as 'hit by a highlight' above this much specular
TAU = 2 * math.pi
UP = np.array([0.0, 1.0, 0.0])


# --------------------------------------------------------------------------
# colour helpers
# --------------------------------------------------------------------------

def clamp(v, lo=0.0, hi=1.0):
    return lo if v < lo else hi if v > hi else v


def ease(t):
    t = clamp(t)
    return 1 - (1 - t) ** 3


def hexc(h):
    h = h.lstrip('#')
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def mix(a, b, t):
    return tuple(int(clamp(a[i] + (b[i] - a[i]) * t, 0, 255)) for i in range(3))


def shade(c, f):
    return tuple(int(clamp(v * f, 0, 255)) for v in c)


def jitter(c, rng, amt=16):
    return tuple(int(clamp(v + rng.randint(-amt, amt), 0, 255)) for v in c)


BG_TOP = (8, 9, 22)
BG_BOTTOM = (22, 24, 44)

THEMES = [
    {'name': 'meadow',
     'petals': ['#e94f64', '#f6a5c0', '#ffd166', '#8ecae6', '#b392f0', '#ff8c42'],
     'lights': ['#ffffff', '#fff3c4', '#ffe0ec']},
    {'name': 'sunset',
     'petals': ['#ff6b35', '#ff3c38', '#ffb627', '#e86a92', '#f7c59f'],
     'lights': ['#fff1d6', '#ffe5b4', '#ffffff']},
    {'name': 'pastel',
     'petals': ['#ffc8dd', '#bde0fe', '#cdb4db', '#ffafcc', '#a2d2ff', '#fdffb6'],
     'lights': ['#ffffff', '#fdf0ff']},
    {'name': 'berry',
     'petals': ['#d00000', '#c9184a', '#9d4edd', '#e0aaff', '#ff4d6d', '#ff758f'],
     'lights': ['#ffe5ec', '#ffffff']},
    {'name': 'ocean',
     'petals': ['#4361ee', '#4cc9f0', '#7209b7', '#90e0ef', '#b8c0ff', '#48bfe3'],
     'lights': ['#e0fbfc', '#ffffff']},
    {'name': 'moonlight',
     'petals': ['#ffffff', '#f1f1f1', '#ffe8a3', '#e9d8a6', '#cfd8ff'],
     'lights': ['#ffffff', '#fffbea']},
]

PAPERS = ['#c9a27a', '#efb8c2', '#c3b6e8', '#f1e7d3', '#b5cfae', '#bcd0ee']
RIBBONS = ['#ffd166', '#ffffff', '#e63946', '#ff8fab', '#c77dff', '#80ffdb']
GREENS = ['#4caf50', '#5fae55', '#3e8e41', '#6aa84f', '#5a9e57']
LEAVES = ['#5fb760', '#4f9d4a', '#6cbf5a', '#3f8f4f']
CENTRES = ['#ffcf40', '#ffb703', '#f4c430', '#ffd23f']


VIVID_ROLES = {'petal', 'petal2', 'center', 'center2', 'throat', 'anther', 'lav', 'lav2', 'bloom'}


def vivid(rgb):
    """Boost saturation and brightness (whites stay white)."""
    h, s, v = colorsys.rgb_to_hsv(*(x / 255 for x in rgb))
    r, g, b = colorsys.hsv_to_rgb(h, min(1.0, s * PETAL_SATURATION), min(1.0, v * PETAL_BRIGHTNESS))
    return (int(r * 255), int(g * 255), int(b * 255))


def flower_colors(kind, theme, rng):
    """Colour roles for one flower head, drawn from the theme."""
    def pick(pool, amt=12):
        return jitter(hexc(rng.choice(pool)), rng, amt)

    if kind == 'daisy':
        petal = pick(theme['lights'], 6) if rng.random() < 0.7 else pick(theme['petals'])
        centre = hexc(rng.choice(CENTRES))
        return {'petal': petal, 'petal2': mix(petal, (255, 214, 120), 0.45),
                'center': centre, 'center2': mix(centre, (140, 70, 10), 0.6)}
    if kind == 'lily':
        petal = pick(theme['lights'] + theme['petals'][:3], 8)
        accent = hexc(rng.choice(['#d6336c', '#e8577a', '#c77dff', '#f08c00']))
        return {'petal': petal, 'petal2': mix(petal, accent, 0.6),
                'throat': mix(hexc('#e9f5a1'), petal, 0.25), 'filament': hexc('#dfe8b0'),
                'anther': hexc('#b5541c'), 'stigma': hexc('#9cc26b')}
    if kind == 'rose':
        petal = pick(theme['petals'])
        return {'petal': petal, 'petal2': mix(shade(petal, 0.5), (70, 0, 30), 0.15)}
    if kind == 'tulip':
        petal = pick(theme['petals'])
        return {'petal': petal, 'petal2': mix(petal, (255, 226, 110), 0.5)}
    if kind == 'lavender':
        tint = hexc(rng.choice(theme['petals']))
        return {'lav': mix(hexc('#a487dc'), tint, 0.18), 'lav2': mix(hexc('#56388a'), tint, 0.12)}
    # baby's breath
    return {'bloom': pick(theme['lights'], 6), 'twig': hexc('#93b47c')}


# --------------------------------------------------------------------------
# geometry helpers: everything returns grids of points plus normals
# --------------------------------------------------------------------------

def unit(v):
    v = np.asarray(v, float)
    return v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-12)


def stack3(x, y, z):
    return np.stack(np.broadcast_arrays(x, y, z), axis=-1)


def smoothstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0.0, 1.0)
    return t * t * (3 - 2 * t)


def frame(axis, twist=0.0):
    """3x3 matrix whose columns are the local x, y (= axis) and z axes in world space."""
    a = unit(axis)
    ref = np.array([0.0, 0.0, 1.0]) if abs(a[2]) < 0.9 else np.array([1.0, 0.0, 0.0])
    ex = unit(np.cross(a, ref))
    ez = np.cross(ex, a)
    c, s = math.cos(twist), math.sin(twist)
    return np.stack([c * ex + s * ez, a, -s * ex + c * ez], axis=1)


def grid(fn, s, nmin=2, nmax=700):
    """Sample a parametric surface fn(u, v), u and v in [0, 1], about every s units."""
    c = np.linspace(0.0, 1.0, 13)
    C = fn(c[:, None], c[None, :])
    lu = np.linalg.norm(np.diff(C, axis=0), axis=-1).sum(axis=0).max()
    lv = np.linalg.norm(np.diff(C, axis=1), axis=-1).sum(axis=1).max()
    nu = int(np.clip(math.ceil(lu / s) + 1, nmin, nmax))
    nv = int(np.clip(math.ceil(lv / s) + 1, nmin, nmax))
    u = np.linspace(0.0, 1.0, nu)[:, None]
    v = np.linspace(0.0, 1.0, nv)[None, :]
    P = fn(u, v)
    N = np.cross(np.gradient(P, axis=0), np.gradient(P, axis=1))
    U, V = np.broadcast_arrays(u, v)
    return P, N, U, V


def _val(x, u):
    return x(u) if callable(x) else x


def petal_fn(phi, r_fn, h_fn, half_fn, cup=0.0, fold=0.0, bulge=0.0):
    """A petal around the local y axis.

    The centreline runs (radius r_fn(u), height h_fn(u)) at azimuth phi, and the
    petal is half_fn(u) radians wide either side of it. cup curls the edges toward
    the inner face, fold makes a V along the midrib, bulge pushes the middle out.
    """
    def fn(u, v):
        w = 2.0 * v - 1.0
        r, h = r_fn(u), h_fn(u)
        u0, u1 = np.clip(u - 1e-3, 0, 1), np.clip(u + 1e-3, 0, 1)
        dr, dh = r_fn(u1) - r_fn(u0), h_fn(u1) - h_fn(u0)
        ln = np.sqrt(dr * dr + dh * dh) + 1e-12
        nr, nh = -dh / ln, dr / ln          # inner face normal of the centreline
        half = half_fn(u)
        width = r * half
        off = (_val(cup, u) * w * w + _val(fold, u) * np.abs(w)) * width
        R = r + off * nr + _val(bulge, u) * width * (1 - w * w)
        ang = phi + half * w
        return stack3(R * np.cos(ang), h + off * nh, R * np.sin(ang))
    return fn


def centerline(theta_fn, length, r0=0.0, h0=0.0, n=257):
    """Integrate a curve whose angle from the axis is theta_fn(t); returns r(u), h(u)."""
    t = np.linspace(0.0, 1.0, n)
    th = theta_fn(t)
    ds = length / (n - 1)
    r = r0 + np.concatenate([[0.0], np.cumsum((np.sin(th[1:]) + np.sin(th[:-1])) * 0.5 * ds)])
    h = h0 + np.concatenate([[0.0], np.cumsum((np.cos(th[1:]) + np.cos(th[:-1])) * 0.5 * ds)])
    return (lambda u: np.interp(u, t, r)), (lambda u: np.interp(u, t, h))


def tube(curve, radius, s, around_min=4):
    """A round tube along curve(u) -> (n, 3)."""
    c = curve(np.linspace(0.0, 1.0, 48))
    length = np.linalg.norm(np.diff(c, axis=0), axis=-1).sum()
    nu = max(2, math.ceil(length / s) + 1)
    rmax = radius if not callable(radius) else 0.3
    nv = max(around_min, math.ceil(TAU * rmax / s))
    u = np.linspace(0.0, 1.0, nu)
    C = curve(u)
    T = unit(np.gradient(C, axis=0))
    ref = np.where(np.abs(T[:, 2:3]) < 0.9, np.array([0.0, 0.0, 1.0]), np.array([1.0, 0.0, 0.0]))
    B1 = unit(np.cross(T, ref))
    B2 = np.cross(T, B1)
    th = np.linspace(0.0, TAU, nv, endpoint=False)
    ring = np.cos(th)[None, :, None] * B1[:, None, :] + np.sin(th)[None, :, None] * B2[:, None, :]
    r = radius(u)[:, None, None] if callable(radius) else radius
    U = np.broadcast_to(u[:, None], ring.shape[:2])
    return C[:, None, :] + r * ring, ring, U


def ellipsoid(center, radii, s, M=None):
    rx, ry, rz = radii

    def fn(u, v):
        th, ph = math.pi * u, TAU * v
        return stack3(rx * np.sin(th) * np.cos(ph), ry * np.cos(th), rz * np.sin(th) * np.sin(ph))
    P, _, U, V = grid(fn, s, nmin=4)
    N = P / np.array(radii) ** 2
    if M is not None:
        P, N = P @ M.T, N @ M.T
    return P + np.asarray(center), N, U, V


def bezier(*pts):
    pts = [np.asarray(p, float) for p in pts]

    def curve(u):
        u = np.asarray(u, float)[..., None]
        if len(pts) == 2:
            return (1 - u) * pts[0] + u * pts[1]
        if len(pts) == 3:
            return (1 - u) ** 2 * pts[0] + 2 * (1 - u) * u * pts[1] + u * u * pts[2]
        return ((1 - u) ** 3 * pts[0] + 3 * (1 - u) ** 2 * u * pts[1]
                + 3 * (1 - u) * u * u * pts[2] + u ** 3 * pts[3])
    return curve


# --------------------------------------------------------------------------
# point cloud
# --------------------------------------------------------------------------

class Cloud:
    """Collects surface samples: position, normal, two materials + blend, occlusion."""

    def __init__(self):
        self.keys, self.kidx = [], {}
        self.parts = []
        self.obj = 0           # object id: outlines are drawn where objects overlap

    def mat(self, key):
        if key not in self.kidx:
            self.kidx[key] = len(self.keys)
            self.keys.append(key)
        return self.kidx[key]

    def add(self, P, N, ma, mb=None, mt=0.0, ao=1.0, M=None, T=None, up=(0.0, 1.0, 0.0), obj=None):
        P = np.asarray(P, float).reshape(-1, 3)
        N = np.asarray(N, float).reshape(-1, 3)
        n = len(P)
        ln = np.linalg.norm(N, axis=1, keepdims=True)
        N = np.where(ln > 1e-9, N / np.maximum(ln, 1e-12), np.asarray(up, float))
        if M is not None:
            P, N = P @ M.T, N @ M.T
        if T is not None:
            P = P + T
        if mb is None:
            mb = ma

        def flat(x, dt):
            a = np.asarray(x, dt)
            return np.broadcast_to(a.reshape(-1) if a.size == n else a, (n,)).astype(dt)
        self.parts.append((P, N, flat(ma, np.int32), flat(mb, np.int32),
                           flat(mt, np.float32), flat(ao, np.float32),
                           np.full(n, self.obj if obj is None else obj, np.int16)))

    def arrays(self):
        cols = list(zip(*self.parts))
        return tuple([np.concatenate(cols[0]).astype(np.float32), np.concatenate(cols[1]).astype(np.float32)]
                     + [np.concatenate(c) for c in cols[2:]])


class Placer:
    """Adds local flower geometry to the cloud at a head position and orientation."""

    def __init__(self, cloud, M, T, idx, scale=1.0):
        self.cloud, self.M, self.T, self.idx, self.scale = cloud, M, T, idx, scale

    def m(self, role):
        return self.cloud.mat(role if role in GLOBAL_ROLES else (self.idx, role))

    def add(self, P, N, ma, mb=None, mt=0.0, ao=1.0):
        self.cloud.add(np.asarray(P) * self.scale, N, ma, mb, mt, ao, M=self.M, T=self.T)


GLOBAL_ROLES = {'stem', 'stem2', 'leaf', 'leaf2', 'paper', 'paper2', 'ribbon', 'ribbon2'}


def part_of(key, design):
    """Which part a material belongs to: a flower kind, or stem / leaf / paper / ribbon."""
    if isinstance(key, tuple):
        return design.flowers[key[0]]['kind']
    return key.rstrip('2')


# --------------------------------------------------------------------------
# flower heads (local coordinates: the head faces up the +y axis)
# --------------------------------------------------------------------------

def receptacle(pl, s, top_r, depth):
    def fn(u, v):
        th = TAU * v
        r = 0.18 + (top_r - 0.18) * u ** 0.8
        return stack3(r * np.cos(th), -depth + (depth + 0.05) * u, r * np.sin(th))
    P, N, U, V = grid(fn, s)
    pl.add(P, N, pl.m('stem'), pl.m('stem2'), 0.5 * (1 - U))


def build_daisy(pl, rng, s):
    n = rng.randint(14, 20)
    rc = rng.uniform(0.8, 0.95)
    L = rng.uniform(2.4, 2.8)
    W = rng.uniform(0.26, 0.31)
    r0 = rc * 0.7
    for k in range(n):
        phi = TAU * k / n + rng.uniform(-0.07, 0.07)
        lift, droop = rng.uniform(0.2, 0.55), rng.uniform(0.55, 0.95)
        Lk = L * rng.uniform(0.92, 1.06)

        def r_fn(u, Lk=Lk):
            return r0 + Lk * u

        def h_fn(u, a=lift, b=droop):
            return 0.12 + a * u - b * u * u

        def half_fn(u, Lk=Lk):
            u = np.clip(u, 1e-4, 1.0)
            return W * u ** 0.3 * np.sqrt(np.clip(1 - u ** 6, 0, 1)) / (r0 + Lk * u)
        P, N, U, V = grid(petal_fn(phi, r_fn, h_fn, half_fn, cup=0.35), s)
        edge = 0.7 + 0.3 * (1 - np.abs(2 * V - 1) ** 4)
        pl.add(P, N, pl.m('petal'), pl.m('petal2'), 0.7 * (1 - U) ** 3, edge)

    dome = rng.uniform(0.45, 0.6)

    def centre(u, v):
        th, r = TAU * v, rc * u
        return stack3(r * np.cos(th), 0.12 + dome * (1 - u * u), r * np.sin(th))
    P, N, U, V = grid(centre, s)
    pl.add(P, N, pl.m('center'), pl.m('center2'), 0.85 * (1 - U) ** 2)
    receptacle(pl, s, rc * 0.95, 0.7)


def build_lily(pl, rng, s):
    L = rng.uniform(5.2, 5.9)
    th0, th1 = math.radians(rng.uniform(8, 14)), math.radians(rng.uniform(100, 115))
    p = rng.uniform(1.9, 2.5)
    r_fn, h_fn = centerline(lambda t: th0 + (th1 - th0) * t ** p, L, r0=0.22)
    base = rng.uniform(0, TAU)
    for k in range(6):
        inner = k % 2
        W = (0.98 if inner else 0.78) * rng.uniform(0.95, 1.05)
        sc = 0.94 if inner else 1.0
        phi = base + k * math.pi / 3 + rng.uniform(-0.05, 0.05)

        def rk(u, sc=sc):
            return r_fn(u) * sc

        def hk(u, sc=sc, inner=inner):
            return h_fn(u) * sc - 0.05 * inner

        def half(u, W=W, sc=sc):
            u = np.clip(u, 0, 1)
            w = W * 2.6 * u ** 0.55 * (1 - u) ** 0.9
            return np.minimum(w / np.maximum(r_fn(u) * sc, 1e-3), 0.6)
        P, N, U, V = grid(petal_fn(phi, rk, hk, half, cup=0.12, fold=0.22), s)
        stripe = np.clip(1 - np.abs(2 * V - 1) / 0.3, 0, 1) * np.clip(U * 3, 0, 1)
        throat = np.clip(1 - U / 0.32, 0, 1)
        mb = np.where(throat > stripe, pl.m('throat'), pl.m('petal2'))
        pl.add(P, N, pl.m('petal'), mb, np.maximum(throat, 0.65 * stripe), 0.72 + 0.28 * np.clip(U * 2.5, 0, 1))

    # stamens with anthers, and the pistil
    Ls = L * rng.uniform(0.78, 0.86)
    for k in range(6):
        phi = base + k * math.pi / 3 + math.pi / 6
        spread = math.radians(rng.uniform(14, 22))
        d = np.array([math.sin(spread) * math.cos(phi), math.cos(spread), math.sin(spread) * math.sin(phi)])
        out = np.array([math.cos(phi), 0.0, math.sin(phi)])
        a = np.array([0.1 * math.cos(phi), 0.3, 0.1 * math.sin(phi)])
        tip = a + d * Ls + out * 0.5
        P, N, U = tube(bezier(a, a + d * Ls * 0.6, tip), 0.055, s, around_min=4)
        pl.add(P, N, pl.m('filament'))
        tang = np.array([-math.sin(phi), 0.0, math.cos(phi)])
        M = np.stack([tang, unit(d), np.cross(tang, unit(d))], axis=1)
        P, N, U, V = ellipsoid(tip + d * 0.08, (0.42, 0.13, 0.15), s, M)
        pl.add(P, N, pl.m('anther'))
    tip = np.array([0.0, 0.3 + Ls * 1.05, 0.0])
    P, N, U = tube(bezier((0, 0.2, 0), (0.15, Ls * 0.6, 0.0), tip), 0.07, s)
    pl.add(P, N, pl.m('filament'))
    P, N, U, V = ellipsoid(tip, (0.2, 0.17, 0.2), s)
    pl.add(P, N, pl.m('stigma'))
    receptacle(pl, s, 0.45, 0.9)


def build_rose(pl, rng, s):
    """Three layers: a tightly wrapped spiral bud, a ring of cupped petals curving in
    at the rim, and a ring of open outer petals curling back."""
    ph0 = rng.uniform(0, TAU)
    sz = rng.uniform(1.08, 1.22)
    petals = []
    for k in range(3):        # bud: each petal wraps most of the way round, spiralling out
        petals.append(dict(phi=ph0 + k * 2.2, rt=(0.38 + 0.17 * k) * sz, H=2.35 - 0.08 * k, A=2.3,
                           bow=0.6, open=0.0, curl=0.0, tone=1.0))
    for k in range(4):        # middle cup, still spiralling outward petal by petal
        petals.append(dict(phi=ph0 + 0.6 + k * 1.75 + rng.uniform(-0.1, 0.1), rt=(1.15 + 0.1 * k) * sz,
                           H=2.2 - 0.05 * k, A=1.1, bow=0.68, open=0.15, curl=0.0, tone=0.45))
    for k in range(5):        # open outer petals
        petals.append(dict(phi=ph0 + 0.3 + k * TAU / 5 + rng.uniform(-0.15, 0.15), rt=(1.95 + 0.07 * k) * sz,
                           H=1.6 - 0.04 * k, A=0.82, bow=0.0, open=1.1 * sz, curl=0.9, tone=0.0))
    for p in petals:
        def r_fn(u, p=p):
            u = np.clip(u, 0, 1)
            if p['bow']:     # bulges out then leans back in at the rim, like a cup
                prof = np.sin(np.pi * p['bow'] * u) / math.sin(math.pi * p['bow'])
            else:
                prof = u ** 0.8
            return p['rt'] * (0.15 + 0.85 * prof) + p['open'] * u * u

        def h_fn(u, p=p):
            return p['H'] * u - p['open'] * 0.35 * u ** 3

        def half(u, p=p):
            u = np.clip(u, 0, 1)
            return p['A'] * (0.6 + 0.4 * np.sin(np.pi / 2 * u)) * np.sqrt(np.clip(1 - u ** 8, 0, 1))

        def cup(u, p=p):
            return -p['curl'] * u ** 2.5
        P, N, U, V = grid(petal_fn(p['phi'], r_fn, h_fn, half, cup=cup), s)
        mt = np.clip(0.55 * p['tone'] + 0.5 * (1 - U) ** 1.5, 0, 1)
        pl.add(P, N, pl.m('petal'), pl.m('petal2'), mt, 0.15 + 0.85 * U ** 1.6)

    # sepals curling down, and the round hip
    for k in range(5):
        phi = ph0 + k * TAU / 5

        def r_fn(u):
            return 0.5 + 2.0 * u

        def h_fn(u):
            return 0.1 - 1.3 * u * u

        def half(u):
            u = np.clip(u, 0, 1)
            return 0.38 * (1 - u) ** 0.8 * u ** 0.2 / (0.5 + 2.0 * u)
        P, N, U, V = grid(petal_fn(phi, r_fn, h_fn, half), s)
        pl.add(P, N, pl.m('stem'), pl.m('leaf'), 0.4)
    P, N, U, V = ellipsoid((0, -0.35, 0), (0.75, 0.6, 0.75), s)
    pl.add(P, N, pl.m('stem'))


def build_tulip(pl, rng, s):
    n = rng.randint(3, 6)
    H = rng.uniform(4.9, 5.5)
    Rm = rng.uniform(1.75, 1.95)
    ph0 = rng.uniform(0, TAU)
    for k in range(n):
        inner = n == 6 and k % 2 == 1
        sc = 0.93 if inner else 1.0
        A = (math.pi / 3 * 1.05) if n == 6 else (math.pi / n * 1.22)
        phi = ph0 + k * TAU / n

        def r_fn(u, sc=sc):
            u = np.clip(u, 0, 1)
            rise = np.sin(np.pi / 2 * np.minimum(u / 0.35, 1)) ** 0.5
            return sc * (0.3 + (Rm - 0.3) * rise) * (1 - 0.12 * smoothstep(0.5, 1.0, u))

        def h_fn(u, sc=sc):
            return H * u * (1.04 if sc < 1 else 1.0)

        def half(u, A=A):
            u = np.clip(u, 0, 1)
            return A * (1 - smoothstep(0.55, 1.0, u) ** 1.4)
        P, N, U, V = grid(petal_fn(phi, r_fn, h_fn, half, bulge=0.25), s)
        seam = 0.55 + 0.45 * (1 - np.abs(2 * V - 1) ** 6)
        pl.add(P, N, pl.m('petal'), pl.m('petal2'), 0.75 * (1 - U) ** 3, seam * (0.8 + 0.2 * U))
    receptacle(pl, s, 0.5, 0.6)


def build_lavender(pl, rng, s):
    Hs = rng.uniform(5.5, 7.0)
    nw = int(Hs / 0.48)
    P, N, U = tube(bezier((0, -0.5, 0), (0, Hs + 0.3, 0)), 0.1, s)
    pl.add(P, N, pl.m('stem'))
    for j in range(nw):
        t = j / (nw - 1)
        y = 0.3 + t * Hs
        rr = 0.48 * (1 - 0.55 * t)
        rs = 0.36 * (1 - 0.4 * t)
        cnt = 6 if t < 0.6 else 5 if t < 0.85 else 3
        for q in range(cnt):
            a = TAU * q / cnt + j * 0.6
            P, N, U, V = ellipsoid((rr * math.cos(a), y, rr * math.sin(a)), (rs, rs * 1.15, rs), s)
            pl.add(P, N, pl.m('lav'), pl.m('lav2'), 0.25 + 0.5 * (1 - t) + 0.25 * U)


def build_babys(pl, rng, s):
    for b in range(rng.randint(4, 6)):
        th, ph = math.radians(rng.uniform(0, 55)), rng.uniform(0, TAU)
        d = np.array([math.sin(th) * math.cos(ph), math.cos(th), math.sin(th) * math.sin(ph)])
        end = d * rng.uniform(1.3, 2.3)
        P, N, U = tube(bezier((0, -0.3, 0), end * 0.5 + np.array([0, 0.2, 0]), end), 0.05, s, 3)
        pl.add(P, N, pl.m('twig'))
        for q in range(rng.randint(6, 9)):
            off = unit(np.array([rng.gauss(0, 1), abs(rng.gauss(0.6, 0.6)), rng.gauss(0, 1)]))
            p = end + off * rng.uniform(0.35, 0.95)
            P, N, U = tube(bezier(end, p), 0.035, s, 3)
            pl.add(P, N, pl.m('twig'))
            r = rng.uniform(0.24, 0.32)
            P, N, U, V = ellipsoid(p, (r, r, r), s)
            pl.add(P, N, pl.m('bloom'), pl.m('twig'), 0.25 * (U > 0.75), 0.75 + 0.25 * (1 - U))


BUILDERS = {'daisy': build_daisy, 'lily': build_lily, 'rose': build_rose,
            'tulip': build_tulip, 'lavender': build_lavender, 'babys': build_babys}
SIZES = {'daisy': 3.5, 'lily': 4.6, 'rose': 3.7, 'tulip': 2.7, 'lavender': 1.5, 'babys': 2.4}
MAIN_KINDS = [('daisy', 3.0), ('rose', 2.6), ('tulip', 2.4), ('lily', 2.0)]
FILLER_KINDS = [('lavender', 1.0), ('babys', 1.2)]


def head_scale(kind):
    return FILLER_SCALE if kind in ('lavender', 'babys') else HEAD_SCALE


# --------------------------------------------------------------------------
# the bouquet design: random layout, built into a point cloud at any density
# --------------------------------------------------------------------------

class Design:
    G = np.array([0.0, -4.5, 0.0])     # where the stems cross, behind the ribbon
    DOME_C = np.array([0.0, 3.0, 0.0])   # the flower heads sit on this half ellipsoid
    DOME_R = np.array([12.5, 10.0, 12.5])
    RIM_Y = 3.0
    PAPER = dict(yb=-7.0, rb=2.2, rt=9.4)
    RIBBON_Y = -3.6
    STEM_TAIL = 4.5                    # how far the stems run on below where they cross
    PAPER_LOBE = 2.6                   # height of the peaks around the paper's rim
    TISSUE_LIFT = 1.6                  # how far the inner tissue rises above the paper
    HEAD_MUL = 1.0                     # extra scale on every flower head
    COUNTS = ((7, 9), (4, 6))          # how many main flowers and fillers to try to place
    SPREAD = (76, 80)                  # widest head angle from vertical: main flowers, fillers
    SPACING = (0.8, 0.68)              # how close heads may sit, as a share of their sizes
    LEAF = dict(rad=(6.0, 8.0), rise=(0.35, 0.9), length=(5.0, 6.5))
    # --tall: heads stacked up a tall narrow column over a paper cone (about a quarter of the height)
    TALL = dict(G=np.array([0.0, -2.4, 0.0]), STEM_TAIL=1.2,         # short stub of stems below the cone
                PAPER=dict(yb=-3.5, rb=1.0, rt=5.2), RIM_Y=2.3, RIBBON_Y=-1.4,   # cone ~1/4 of the height
                PAPER_LOBE=0.9, TISSUE_LIFT=0.4,
                DOME_C=np.array([0.0, 4.0, 0.0]), DOME_R=np.array([4.5, 21.5, 4.5]),  # tall narrow column
                HEAD_MUL=0.85, SPREAD=(84, 88), SPACING=(0.66, 0.58), COUNTS=((11, 14), (5, 8)),
                LEAF=dict(rad=(3.8, 5.0), rise=(0.9, 1.6), length=(3.8, 4.8)))

    def __init__(self, seed, tall=False):
        rng = random.Random(seed)
        self.seed, self.tall = seed, tall
        if tall:
            for k, v in self.TALL.items():
                setattr(self, k, v)
        self.theme = rng.choice(THEMES)
        kinds, weights = zip(*MAIN_KINDS)
        while True:
            mains = rng.choices(kinds, weights, k=rng.randint(*self.COUNTS[0]))
            if len(set(mains)) >= 3:
                break
        mains.sort(key=lambda k: -SIZES[k])
        if tall:
            # the crown flower tops a narrow column: a round head reads better there than a
            # lily, whose long trumpet looks like a bare stalk sticking up
            crown = next((k for k in ('rose', 'daisy', 'tulip') if k in mains), None)
            if crown:
                mains.remove(crown)
                mains.insert(0, crown)
        fk, fw = zip(*FILLER_KINDS)
        fillers = rng.choices(fk, fw, k=rng.randint(*self.COUNTS[1]))

        self.flowers = []
        for j, kind in enumerate(mains):
            band = None
            if tall and j > 0:
                # spread the rest evenly up the tall column (top to bottom) so no stretch is bare
                n = len(mains) - 1
                band = ((n - j) / n * 0.9, (n - j + 1) / n * 0.9)
            self.place(rng, kind, self.SPREAD[0], self.SPACING[0], crown=(j == 0), band=band)
        for kind in fillers:
            self.place(rng, kind, self.SPREAD[1], self.SPACING[1])

        self.leaves = []
        n = rng.randint(8, 11)
        for j in range(n):
            phi = TAU * j / n + rng.uniform(-0.25, 0.25)
            rad = rng.uniform(*self.LEAF['rad'])
            base = np.array([rad * math.cos(phi), self.RIM_Y - 1.0 + rng.uniform(-0.5, 1.0), rad * math.sin(phi)])
            d = unit(np.array([math.cos(phi), rng.uniform(*self.LEAF['rise']), math.sin(phi)]))
            self.leaves.append(dict(base=base, d=d, L=rng.uniform(*self.LEAF['length']), W=rng.uniform(1.2, 1.6),
                                    droop=rng.uniform(0.12, 0.25), roll=rng.uniform(-0.5, 0.5),
                                    tone=rng.random()))
        self.paper = dict(self.PAPER, lobes=rng.choice([3, 4, 5]), lph=rng.uniform(0, TAU),
                          pleats=rng.randint(8, 11), bow=rng.uniform(0, TAU))
        self.colors = self.make_colors(self.theme, rng)

    def place(self, rng, kind, max_deg, factor, crown=False, band=None):
        size = SIZES[kind] * head_scale(kind) * self.HEAD_MUL
        lowest = math.cos(math.radians(max_deg))
        for attempt in range(600):
            if crown:
                th = math.radians(rng.uniform(0, 12))
            else:
                if band and attempt < 300:      # try this flower's own height band first
                    ct = lowest + (1 - lowest) * rng.uniform(*band)
                else:
                    ct = 1 - rng.random() * (1 - lowest)
                th = math.acos(ct)
            ph = rng.uniform(0, TAU)
            d = np.array([math.sin(th) * math.cos(ph), math.cos(th), math.sin(th) * math.sin(ph)])
            pos = self.DOME_C + d * self.DOME_R * rng.uniform(0.96, 1.04)
            if kind == 'lavender':
                pos = pos + d * 1.0
            if any(np.linalg.norm(pos - f['pos']) < (size + f['size']) * factor * f.get('room', 1.0)
                   for f in self.flowers):
                continue
            axis = unit(unit((pos - self.DOME_C) / self.DOME_R ** 2) + UP * 0.35)
            axis = unit(axis + np.array([rng.gauss(0, 0.08), 0, rng.gauss(0, 0.08)]))
            self.flowers.append(dict(kind=kind, size=size, pos=pos, axis=axis, th=th,
                                     twist=rng.uniform(0, TAU), seed=rng.randrange(1 << 30),
                                     tone=rng.random()))
            if crown and self.tall:
                self.flowers[-1]['room'] = 0.7   # let heads tuck in under a tall bouquet's crown
            return

    def make_colors(self, theme, rng):
        c = {}
        for i, f in enumerate(self.flowers):
            for role, rgb in flower_colors(f['kind'], theme, rng).items():
                c[(i, role)] = vivid(rgb) if role in VIVID_ROLES else rgb
        stem = hexc(rng.choice(GREENS))
        leaf = hexc(rng.choice(LEAVES))
        paper = hexc(rng.choice(PAPERS))
        ribbon = hexc(rng.choice(RIBBONS))
        c.update(stem=stem, stem2=shade(stem, 0.62), leaf=leaf, leaf2=mix(leaf, (215, 245, 170), 0.45),
                 paper=paper, paper2=mix(paper, (255, 250, 240), 0.55),
                 ribbon=ribbon, ribbon2=shade(ribbon, 0.7))
        return c

    def recolor(self, rng):
        self.theme = rng.choice([t for t in THEMES if t is not self.theme])
        self.colors = self.make_colors(self.theme, rng)

    def palette(self, keys):
        return np.array([self.colors[k] for k in keys], np.float32)

    # ---------------------------------------------------------------- build

    def build(self, s):
        cl = Cloud()
        G = self.G
        for i, f in enumerate(self.flowers):
            pos, axis = f['pos'], f['axis']
            # stem: straight up inside the paper, then out over the rim to the head
            P1 = G + UP * (self.RIM_Y - G[1]) * 0.75
            reach = np.linalg.norm(pos - G)
            P2 = pos - axis * reach * 0.4
            P3 = pos - axis * 0.3
            rad = 0.2 if f['kind'] not in ('lavender', 'babys') else 0.13
            cl.obj = 1
            P, N, U = tube(bezier(G, P1, P2, P3), rad, s)
            ao = 0.45 + 0.55 * smoothstep(0.0, 0.75, U)
            cl.add(P, N, cl.mat('stem'), cl.mat('stem2'), 0.5 * f['tone'], ao * FOLIAGE_DIM)
            out = unit(np.array([pos[0], 0.0, pos[2]]) + 1e-6)
            E = G - out * 1.0 * math.sin(f['th']) + np.array([0.0, -self.STEM_TAIL, 0.0])
            P, N, U = tube(bezier(G, E), rad, s)
            cl.add(P, N, cl.mat('stem'), cl.mat('stem2'), 0.3 + 0.5 * f['tone'], 0.55 * FOLIAGE_DIM)
            # the head
            cl.obj = 10 + i
            sc = head_scale(f['kind']) * self.HEAD_MUL
            pl = Placer(cl, frame(axis, f['twist']), pos, i, sc)
            BUILDERS[f['kind']](pl, random.Random(f['seed']), s / sc)

        cl.obj = 2
        self.build_foliage(cl, s)
        for j, lf in enumerate(self.leaves):
            cl.obj = 100 + j
            self.build_leaf(cl, lf, s)
        cl.obj = 3
        self.build_paper(cl, s)
        cl.obj = 5
        self.build_ribbon(cl, s)

        # gentle occlusion: things deep inside the dome are darker
        P, N, ma, mb, mt, ao, obj = cl.arrays()
        rho = np.linalg.norm((P - self.DOME_C) / self.DOME_R, axis=1)
        inside = obj < 3
        inside |= obj >= 10
        ao = np.where(inside, ao * (0.5 + 0.5 * smoothstep(0.45, 0.95, rho)), ao).astype(np.float32)
        return P, N, ma, mb, mt, ao, obj, cl.keys

    def build_foliage(self, cl, s):
        """A lumpy green dome under the heads, so gaps between flowers read as greenery."""
        C, R = self.DOME_C, self.DOME_R * 0.8

        def fn(u, v):
            th, ph = 1.7 * u, TAU * v
            noise = np.sin(5 * ph + 4 * th) * np.sin(7 * th - 3 * ph) + 0.6 * np.sin(13 * ph) * np.sin(11 * th)
            d = stack3(np.sin(th) * np.cos(ph), np.cos(th), np.sin(th) * np.sin(ph))
            return C + d * R * (1 + 0.06 * noise)[..., None]
        P, N, U, V = grid(fn, s)
        th, ph = 1.7 * U, TAU * V
        tone = 0.5 + 0.5 * np.sin(9 * ph + 5 * th) * np.sin(6 * th + 2 * ph)
        cl.add(P, N, cl.mat('leaf'), cl.mat('stem2'), tone, 0.85 * FOLIAGE_DIM)

    def build_leaf(self, cl, lf, s):
        d = lf['d']
        side = unit(np.cross(d, UP))
        nrm = np.cross(side, d)
        c, sn = math.cos(lf['roll']), math.sin(lf['roll'])
        side, nrm = c * side + sn * nrm, -sn * side + c * nrm
        base, L, W, droop = lf['base'], lf['L'], lf['W'], lf['droop']

        def fn(u, v):
            w = (2 * v - 1)[..., None]
            uu = np.asarray(u)[..., None]
            width = W * np.sin(np.pi * np.clip(uu, 0, 1) ** 0.8) ** 0.9
            return (base + d * L * uu + side * (w * width) + nrm * (0.3 * np.abs(w) * width)
                    - UP * droop * L * uu * uu + np.zeros_like(w))
        P, N, U, V = grid(fn, s)
        rib = np.clip(1 - np.abs(2 * V - 1) / 0.12, 0, 1) * 0.6
        cl.add(P, N, cl.mat('leaf'), cl.mat('leaf2'), rib, (0.8 + 0.2 * lf['tone']) * FOLIAGE_DIM)

    def paper_radius(self, y, th, u, layer=0):
        p = self.paper
        k = np.clip((y - p['yb']) / (self.RIM_Y - p['yb']), 0, None)
        r = p['rb'] + (p['rt'] - p['rb']) * (0.6 * k + 0.4 * k ** 2)   # steeper below, flaring at the top
        k = p['pleats'] + 4 * layer
        return r * (1 + (0.035 + 0.03 * layer) * u * np.cos(k * th)) + 1.3 * u ** 5

    def build_paper(self, cl, s):
        p = self.paper
        for layer, (lift, shrink, key) in enumerate([(0.0, 1.0, 'paper'), (self.TISSUE_LIFT, 0.92, 'paper2')]):
            def fn(u, v, layer=layer, lift=lift, shrink=shrink):
                th = TAU * v
                top = self.RIM_Y + lift + self.PAPER_LOBE * (0.5 + 0.5 * np.cos((p['lobes'] + layer) * th + p['lph'])) ** 2
                y = p['yb'] + (top - p['yb']) * u
                r = self.paper_radius(y, th, u, layer) * shrink
                return stack3(r * np.cos(th), y, r * np.sin(th))
            P, N, U, V = grid(fn, s)
            # paper is pale and matte, so it gets a brighter albedo than its colour alone
            cl.add(P, N, cl.mat(key), cl.mat('paper2' if layer == 0 else 'paper'), 0.15 * U,
                   (0.95 + 0.3 * U) if layer else 1.3, obj=3 + layer)

    def build_ribbon(self, cl, s):
        p = self.paper
        yr = self.RIBBON_Y

        def r_at(y, th):
            u = (y - p['yb']) / (self.RIM_Y + 1.3 - p['yb'])
            return self.paper_radius(y, th, u) + 0.12

        def band(u, v):
            th = TAU * v
            y = yr + (u - 0.5) * 1.3
            r = r_at(y, th)
            return stack3(r * np.cos(th), y, r * np.sin(th))
        P, N, U, V = grid(band, s)
        cl.add(P, N, cl.mat('ribbon'), cl.mat('ribbon2'), 0.25 * np.abs(2 * U - 1))

        # bow at the front: two loops, two notched tails and a knot
        th = p['bow']
        out = np.array([math.cos(th), 0.0, math.sin(th)])
        tang = np.array([-math.sin(th), 0.0, math.cos(th)])
        knot = out * (r_at(yr, th) + 0.25) + UP * yr
        for side in (-1, 1):
            ax = unit(tang * side + UP * 0.45)
            ay = unit(np.cross(out, ax)) * side

            def loop(u, v, ax=ax, ay=ay):
                a = TAU * np.asarray(u)[..., None]
                w = (np.asarray(v)[..., None] - 0.5) * 0.85
                c = knot + out * 0.3 + ax * 1.5 * (1 - np.cos(a)) + ay * 0.75 * np.sin(a)
                return c + out * w * (1 + 0.3 * np.sin(a / 2)) + np.zeros_like(w)
            P, N, U, V = grid(loop, s)
            cl.add(P, N, cl.mat('ribbon'), cl.mat('ribbon2'), 0.3 * (1 - np.sin(np.pi * U)))

            tail = unit(tang * side * 0.5 - UP)
            wdir = unit(np.cross(out, tail))

            def tailfn(u, v, tail=tail, wdir=wdir):
                w = 2 * np.asarray(v)[..., None] - 1
                uu = np.asarray(u)[..., None] * (1 - 0.18 * (1 - np.abs(w)))   # V notch at the end
                return knot + out * (0.15 + 0.35 * uu) + tail * 3.4 * uu + wdir * w * 0.36
            P, N, U, V = grid(tailfn, s)
            cl.add(P, N, cl.mat('ribbon'), cl.mat('ribbon2'), 0.35 * U)
        M = np.stack([tang, UP, out], axis=1)
        P, N, U, V = ellipsoid(knot + out * 0.25, (0.5, 0.45, 0.35), s, M)
        cl.add(P, N, cl.mat('ribbon'), cl.mat('ribbon2'), 0.2)


# --------------------------------------------------------------------------
# renderer: rotate, project, z-buffer, shade
# --------------------------------------------------------------------------

RAMP_BYTES = np.frombuffer(RAMP.encode(), np.uint8)


def bake_ao(P, N, spacing, strength=1.0):
    """Ambient occlusion per point, for both sides of each surface.

    The cloud is voxelised into an occupancy grid. From every point we step out along its
    normal and four directions in a cone around it, at a third, two thirds and all of
    AO_RADIUS, and count how many of those samples land in filled voxels. Petals are thin
    two-sided sheets, so this is done once looking along +N and once along -N; the renderer
    uses whichever side is facing the camera. Returns two float32 arrays of factors in
    [AO_MIN, 1].
    """
    cell = max(2.5 * spacing, AO_RADIUS / 3.2)
    pad = AO_RADIUS + 2 * cell
    lo = P.min(axis=0) - pad
    dims = np.ceil((P.max(axis=0) + pad - lo) / cell).astype(np.int64) + 1
    vox = ((P - lo) / cell).astype(np.int64)
    lin = (vox[:, 0] * dims[1] + vox[:, 1]) * dims[2] + vox[:, 2]
    filled = np.zeros(int(dims.prod()), bool)
    filled[lin] = True

    n = N.astype(np.float32)
    ref = np.where(np.abs(n[:, 2:3]) < 0.9, np.float32([0, 0, 1]), np.float32([1, 0, 0]))
    t1 = np.cross(n, ref)
    t1 /= np.maximum(np.linalg.norm(t1, axis=1, keepdims=True), 1e-9)
    t2 = np.cross(n, t1)
    cone = 0.6                                   # about 31 degrees off the normal
    dirs = [(n, 1.0), (n + cone * t1, 0.8), (n - cone * t1, 0.8), (n + cone * t2, 0.8), (n - cone * t2, 0.8)]
    dirs = [(d / np.linalg.norm(d, axis=1, keepdims=True), wt) for d, wt in dirs]
    steps = [(1 / 3, 1.0), (2 / 3, 0.75), (1.0, 0.5)]   # nearer surfaces occlude more
    total = sum(wd * ws for _, wd in dirs for _, ws in steps)
    # work in voxel units; the grid is padded by more than AO_RADIUS so samples never leave it
    Pv = ((P - lo) / cell).astype(np.float32)
    reach = np.float32(AO_RADIUS / cell)
    s0, s1 = np.int32(dims[1] * dims[2]), np.int32(dims[2])

    sides = []
    for sign in (1.0, -1.0):
        occ = np.zeros(len(P), np.float32)
        for d, wd in dirs:
            dv = d.astype(np.float32) * (reach * np.float32(sign))
            for frac, ws in steps:
                q = (Pv + dv * np.float32(frac)).astype(np.int32)
                occ += np.float32(wd * ws) * filled[q[:, 0] * s0 + q[:, 1] * s1 + q[:, 2]]
        sides.append(occ / total)

    # A point's own surface spills into the nearest voxels, so even an exposed petal tip
    # scores a little; measure that baseline on the most open points and remove it.
    base = float(np.percentile(np.minimum(*sides), 5))
    out = []
    for occ in sides:
        # a small dead zone keeps exposed surfaces (petal tips) at full brightness
        o = np.clip((occ - base - 0.06) / max(0.55 - base, 1e-3), 0, 1)
        # light blur: blend each point with the mean of its voxel
        cnt = np.bincount(lin, minlength=filled.size)
        mean = np.bincount(lin, o, filled.size)[lin] / cnt[lin]
        o = 0.5 * o + 0.5 * mean
        o = o * o * (3 - 2 * o)                  # ease in and out
        out.append((1 - AO_STRENGTH * strength * (1 - AO_MIN) * o).astype(np.float32))
    return out[0], out[1]


def background(w, h):
    t = np.linspace(0, 1, h)[:, None]
    rows = np.array(BG_TOP) * (1 - t) + np.array(BG_BOTTOM) * t
    return np.repeat(rows[:, None, :], w, axis=1).astype(np.uint8)


class Renderer:
    def __init__(self, design, w, h, aspect=ASPECT, sample=SAMPLE_CELLS, max_points=MAX_POINTS):
        self.w, self.h, self.aspect, self.D = w, h, aspect, CAMERA_DIST
        coarse = design.build(1.2)
        self.fit(coarse[0])
        s = sample / (self.K * self.fmax)
        data = design.build(s)
        if len(data[0]) > max_points:
            s *= math.sqrt(len(data[0]) / max_points) * 1.03
            data = design.build(s)
        self.spacing = s
        self.P, self.N, self.ma, self.mb, self.mt, self.ao, self.obj, self.keys = data
        self.bg = background(w, h).reshape(-1, 3)
        # fog reference: the bouquet's centre on the turning axis, and its radius around that axis
        y = self.P[:, 1]
        self.centre = np.array([0.0, (y.min() + y.max()) / 2, 0.0])
        self.radius = float(np.percentile(np.hypot(self.P[:, 0], self.P[:, 2]), 99))
        self.fog_rgb = (np.array(BG_TOP, np.float32) + np.array(BG_BOTTOM, np.float32)) / 2
        # what each material belongs to, for per-part AO and gloss
        parts = [part_of(k, design) for k in self.keys]
        self.spec_mat = np.array([SPEC_PART.get(q, 0.0) for q in parts], np.float32)
        ao_mat = np.array([AO_PART_STRENGTH.get(q, 1.0) for q in parts], np.float32)
        self.spec_hit = 0.0
        t = time.perf_counter()
        if AO_STRENGTH > 0:
            self.ao_front, self.ao_back = bake_ao(self.P, self.N, s, ao_mat[self.ma])
        else:
            self.ao_front = self.ao_back = None
        self.ao_ms = (time.perf_counter() - t) * 1000

    def view_matrix(self, angle):
        c, s = math.cos(angle), math.sin(angle)
        ry = np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])
        t = math.radians(TILT_DEG)
        ct, st = math.cos(t), math.sin(t)
        rx = np.array([[1, 0, 0], [0, ct, -st], [0, st, ct]])
        return rx @ ry

    def fit(self, P):
        P = P[::3]
        max_x, y0, y1, fmax = 1e-6, np.inf, -np.inf, 1.0
        for a in np.linspace(0, TAU, 24, endpoint=False):
            V = P @ self.view_matrix(a).T
            f = self.D / (self.D - V[:, 2])
            X, Y = V[:, 0] * f, V[:, 1] * f / self.aspect
            max_x = max(max_x, np.abs(X).max())
            y0, y1, fmax = min(y0, Y.min()), max(y1, Y.max()), max(fmax, f.max())
        self.K = min((self.w / 2 - 1.5) / max_x, (self.h - 2.0) / (y1 - y0))
        self.cx = self.w / 2
        self.cy = self.h / 2 + self.K * (y1 + y0) / 2
        self.fmax = fmax

    def frame(self, angle, palette):
        """Returns chars (h, w) uint8, fg (h, w, 3) uint8, bg (h, w, 3) uint8."""
        w, h, D = self.w, self.h, self.D
        R = self.view_matrix(angle).astype(np.float32)
        V = self.P @ R.T
        z = V[:, 2]
        f = D / (D - z)
        sx = np.floor(self.cx + self.K * V[:, 0] * f).astype(np.int32)
        sy = np.floor(self.cy - (self.K / self.aspect) * V[:, 1] * f).astype(np.int32)
        ok = np.flatnonzero((sx >= 0) & (sx < w) & (sy >= 0) & (sy < h))
        idx = sy[ok] * w + sx[ok]
        zk = z[ok]
        zbuf = np.full(w * h, -np.inf, np.float32)
        np.maximum.at(zbuf, idx, zk)
        win = zk == zbuf[idx]
        og = np.full(w * h, -1, np.int16)
        og[idx[win]] = self.obj[ok[win]]
        # every point on the front surface of a cell (not just the nearest) is shaded and
        # averaged into the cell, which smooths out the shading like supersampling
        front = zk >= zbuf[idx] - SMOOTH_DEPTH
        pts, cells = ok[front], idx[front]

        n = self.N[pts] @ R.T
        p = V[pts]
        view = -p
        view[:, 2] += D
        flip = (n * view).sum(axis=1) < 0
        n[flip] *= -1
        diff = np.clip((n @ LIGHT.astype(np.float32) + WRAP) / (1 + WRAP)
                       + FILL_STRENGTH * np.clip(n @ FILL.astype(np.float32), 0, 1), 0, 1)
        ao = self.ao[pts]
        lum = (AMBIENT + (1 - AMBIENT) * diff) * ao

        t = self.mt[pts][:, None]
        base = palette[self.ma[pts]] * (1 - t) + palette[self.mb[pts]] * t
        col = base * ((0.28 + 0.82 * diff) * ao)[:, None]

        dark = fog = None
        if FOG_STRENGTH > 0:
            # depth relative to the rotated centre, in bouquet radii: +1 nearest the viewer, -1 at the back.
            # Full brightness from a little in front of the centre forward, easing down to FOG_MIN by
            # 0.65 radii behind it (the rearmost parts that can still be seen past the front flowers).
            zc = float((R @ self.centre.astype(np.float32))[2])
            depth = (p[:, 2] - zc) / self.radius
            k = smoothstep(-0.65, 0.25, depth)
            fog = dark = (1 - FOG_STRENGTH * (1 - FOG_MIN) * (1 - k)).astype(np.float32)
        if self.ao_front is not None:
            # baked AO for whichever side of the surface faces the camera
            occ = np.where(flip, self.ao_back[pts], self.ao_front[pts])
            dark = occ if dark is None else dark * occ
        if dark is not None:
            dark = np.maximum(dark, DARKEN_FLOOR)
            lum = lum * dark
            col = self.fog_rgb + (col - self.fog_rgb) * dark[:, None]

        spec = None
        if SPEC_STRENGTH > 0:
            # Blinn-Phong on the camera-facing side: half vector between the fixed key light and
            # the direction to the camera. Added after fog and AO darken the diffuse part; dimmed
            # by fog (no glints at the back) but not by AO, so exposed edges can still catch light.
            v = view * (1 / np.sqrt(np.einsum('ij,ij->i', view, view)))[:, None]
            hv = v + LIGHT.astype(np.float32)
            ndh = np.einsum('ij,ij->i', n, hv) / np.sqrt(np.einsum('ij,ij->i', hv, hv))
            # only points near the mirror direction can glint (0.9 ** SPEC_POWER is already ~0),
            # so the expensive power and colour tint run on that small subset
            hot = np.flatnonzero(ndh > 0.9)
            spec = np.zeros(len(pts), np.float32)
            s_hot = SPEC_STRENGTH * self.spec_mat[self.ma[pts[hot]]] * ndh[hot] ** SPEC_POWER
            if fog is not None:
                s_hot = s_hot * fog[hot]
            spec[hot] = s_hot
            lum = lum + spec
            c_hot = np.minimum(col[hot], 255)
            col[hot] = c_hot + (255 - c_hot) * np.minimum(s_hot, 1)[:, None]   # tint toward white

        # average per cell
        size = w * h
        cnt = np.bincount(cells, minlength=size)
        cov = np.flatnonzero(cnt)
        inv = 1.0 / cnt[cov]
        lum = np.bincount(cells, lum, size)[cov] * inv
        col = np.stack([np.bincount(cells, col[:, c], size)[cov] for c in range(3)], axis=1) * inv[:, None]
        if spec is not None:
            self.spec_cells = np.zeros(size, np.float32)
            self.spec_cells[cov] = np.bincount(cells, spec, size)[cov] * inv
            self.spec_hit = float((self.spec_cells[cov] >= SPEC_HIT).mean())
        self.obj_cells = og

        if OUTLINE < 1:
            # darken cells sitting just behind the edge of a different, nearer object
            og2, zg = og.reshape(h, w), zbuf.reshape(h, w)
            behind = np.zeros((h, w), bool)
            for dy, dx in ((0, 1), (0, -1), (1, 0), (-1, 0)):
                no, nz = shifted(og2, dy, dx, -1), shifted(zg, dy, dx, -np.inf)
                behind |= (no >= 0) & (no != og2) & (nz > zg + OUTLINE_DEPTH)
            k = np.where(behind.reshape(-1)[cov], OUTLINE, 1.0)
            lum = lum * k
            col = col * k[:, None]

        chars = np.full(size, 32, np.uint8)
        steps = len(RAMP) - 1
        chars[cov] = RAMP_BYTES[1 + np.clip((lum * steps).astype(np.int32), 0, steps - 1)]
        fg = np.zeros((size, 3), np.uint8)
        fg[cov] = np.clip(col, 0, 255).astype(np.uint8)
        bg = self.bg.copy()
        if BG_TINT > 0:
            bg[cov] = (np.clip(col * BG_TINT, 0, 255).astype(np.uint8) // 6) * 6
        return chars.reshape(h, w), fg.reshape(h, w, 3), bg.reshape(h, w, 3)


def shifted(a, dy, dx, fill):
    """out[y, x] = a[y + dy, x + dx], with fill past the edges."""
    h, w = a.shape
    out = np.full_like(a, fill)
    out[max(0, -dy):h - max(0, dy), max(0, -dx):w - max(0, dx)] = \
        a[max(0, dy):h - max(0, -dy), max(0, dx):w - max(0, -dx)]
    return out


def put_text(chars, fg, x, y, text, rgb):
    h, w = chars.shape
    if not 0 <= y < h:
        return
    for i, ch in enumerate(text):
        if 0 <= x + i < w and ch != ' ':
            chars[y, x + i] = ord(ch)
            fg[y, x + i] = rgb


# --------------------------------------------------------------------------
# turning arrays into escape codes, only rewriting rows that changed
# --------------------------------------------------------------------------

DIGITS = np.array([list(b'%03d' % i) for i in range(256)], np.uint8)
FG_SEQ = np.frombuffer(b'\x1b[38;2;000;000;000m', np.uint8)
BG_SEQ = np.frombuffer(b'\x1b[48;2;000;000;000m', np.uint8)


class Screen:
    def __init__(self, w, h):
        self.w, self.h = w, h
        self.prev = [None] * h

    def encode(self, chars, fg, bg):
        h, w = chars.shape
        # blank cells keep the previous foreground so they don't emit colour codes
        lit = chars != 32
        src = np.where(lit, np.arange(w), 0)
        np.maximum.accumulate(src, axis=1, out=src)
        fg = np.take_along_axis(fg, src[..., None], axis=1)

        A = np.empty((h, w, 39), np.uint8)
        A[..., :19] = FG_SEQ
        A[..., 19:38] = BG_SEQ
        A[..., 38] = chars
        for c in range(3):
            A[..., 7 + 4 * c:10 + 4 * c] = DIGITS[fg[..., c]]
            A[..., 26 + 4 * c:29 + 4 * c] = DIGITS[bg[..., c]]
        keep = np.ones((h, w, 39), bool)
        keep[:, 1:, :19] = (fg[:, 1:] != fg[:, :-1]).any(axis=2)[..., None]
        keep[:, 1:, 19:38] = (bg[:, 1:] != bg[:, :-1]).any(axis=2)[..., None]

        out = []
        for y in range(h):
            row = A[y][keep[y]].tobytes()
            if row != self.prev[y]:
                self.prev[y] = row
                out.append(b'\x1b[%d;1H' % (y + 1))
                out.append(row)
        return b''.join(out).decode('ascii')


# --------------------------------------------------------------------------
# terminal + input
# --------------------------------------------------------------------------

MOUSE_RE = re.compile(r'\x1b\[<(\d+);(\d+);(\d+)([Mm])')
KEYSEQ_RE = re.compile(r'\x1b\[[0-9;?]*[A-Za-z~]')


def parse_input(buf):
    actions = set()
    for m in MOUSE_RE.finditer(buf):
        button = int(m.group(1))
        if m.group(4) == 'M' and button == 0:
            actions.add('new')
        elif m.group(4) == 'M' and button == 2:
            actions.add('recolor')
    buf = KEYSEQ_RE.sub('n', MOUSE_RE.sub('', buf))
    for ch in buf:
        if ch in 'qQ\x03':
            return {'quit'}
        if ch in 'cC':
            actions.add('recolor')
        elif ch != '\x1b':
            actions.add('new')
    return actions


class Terminal:
    def __enter__(self):
        self.win = os.name == 'nt'
        if self.win:
            import ctypes
            import msvcrt
            self.msvcrt, k32 = msvcrt, ctypes.windll.kernel32
            self.k32 = k32
            self.hout, self.hin = k32.GetStdHandle(-11), k32.GetStdHandle(-10)
            self.old_out, self.old_in = ctypes.c_uint32(), ctypes.c_uint32()
            k32.GetConsoleMode(self.hout, ctypes.byref(self.old_out))
            k32.GetConsoleMode(self.hin, ctypes.byref(self.old_in))
            k32.SetConsoleMode(self.hout, self.old_out.value | 0x0001 | 0x0004)  # VT output
            # VT input + mouse, quick-edit off so clicks reach us instead of selecting text
            k32.SetConsoleMode(self.hin, (self.old_in.value | 0x0200 | 0x0080 | 0x0010) & ~0x0040)
        else:
            import termios
            import tty
            self.fd = sys.stdin.fileno()
            self.old = termios.tcgetattr(self.fd)
            tty.setcbreak(self.fd)
        # alt screen, hide cursor, mouse clicks on (SGR mode)
        sys.stdout.write('\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h')
        sys.stdout.flush()
        return self

    def __exit__(self, *exc):
        sys.stdout.write('\x1b[?1000l\x1b[?1006l\x1b[0m\x1b[2J\x1b[?25h\x1b[?1049l')
        sys.stdout.flush()
        if self.win:
            self.k32.SetConsoleMode(self.hout, self.old_out.value)
            self.k32.SetConsoleMode(self.hin, self.old_in.value)
        else:
            import termios
            termios.tcsetattr(self.fd, termios.TCSADRAIN, self.old)
        return False

    def poll(self):
        buf = ''
        if self.win:
            while self.msvcrt.kbhit():
                buf += self.msvcrt.getwch()
        else:
            import select
            while select.select([self.fd], [], [], 0)[0]:
                data = os.read(self.fd, 1024)
                if not data:
                    break
                buf += data.decode('utf-8', 'ignore')
        return parse_input(buf) if buf else set()

    @staticmethod
    def size():
        cols, rows = shutil.get_terminal_size((100, 32))
        return max(20, cols - 1), max(10, rows - 1)

    @staticmethod
    def wipe():
        sys.stdout.write('\x1b[0m\x1b[48;2;%d;%d;%dm\x1b[2J' % BG_BOTTOM)


# --------------------------------------------------------------------------
# main loop
# --------------------------------------------------------------------------

HINT = 'space / click: new bouquet    c / right-click: new colours    q: quit'


class Palette:
    """The current colours, blending smoothly when the theme changes."""

    def __init__(self, design, keys):
        self.design, self.keys = design, keys
        self.cur = self.prev = design.palette(keys)
        self.at = -99.0

    def recolor(self, rng, now):
        self.prev = self.get(now)
        self.design.recolor(rng)
        self.cur = self.design.palette(self.keys)
        self.at = now

    def get(self, now):
        k = (now - self.at) / 0.9
        if k >= 1:
            return self.cur
        return self.prev + (self.cur - self.prev) * ease(k)


# --------------------------------------------------------------------------
# recording one full turn to a GIF or MP4 (needs Pillow, and ffmpeg for MP4)
# --------------------------------------------------------------------------

GIF_LIMIT_MB = 15.0
VERTICAL_SIZE = (1080, 1920)
VERTICAL_FILL = 0.70                 # bouquet height as a share of the vertical frame's height...
VERTICAL_CELLS = (140, 88)           # render window for vertical recordings (shaped like the frame)
VERTICAL_KEEP_DOME = True            # ...but never so big that flower heads leave the frame
                                     # (False: always fill the height and crop the sides)
VERTICAL_SIDE = 20                   # minimum gap (px) between the flower dome and the frame edges
FONT_CANDIDATES = [
    ('Cascadia Mono', ['C:/Windows/Fonts/CascadiaMono.ttf']),
    ('Consolas', ['C:/Windows/Fonts/consola.ttf']),
    ('DejaVu Sans Mono', ['DejaVuSansMono.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
                          '/Library/Fonts/DejaVuSansMono.ttf']),
]


def find_ffmpeg():
    """ffmpeg on PATH, or where winget links it (PATH isn't refreshed until a new shell)."""
    found = shutil.which('ffmpeg')
    if not found and os.name == 'nt':
        import glob
        winget = os.path.join(os.environ.get('LOCALAPPDATA', ''), 'Microsoft', 'WinGet')
        # the Links alias if winget could make one, else the package's own bin folder
        candidates = [os.path.join(winget, 'Links', 'ffmpeg.exe')]
        candidates += sorted(glob.glob(os.path.join(winget, 'Packages', '*FFmpeg*', '*', 'bin', 'ffmpeg.exe')))
        found = next((c for c in candidates if os.path.isfile(c)), None)
    return found


def make_design(seed, theme=None, tall=False):
    design = Design(seed, tall)
    if theme:
        match = [t for t in THEMES if t['name'] == theme.lower()]
        if not match:
            raise SystemExit('unknown theme %r; choose from %s' % (theme, ', '.join(t['name'] for t in THEMES)))
        design.theme = match[0]
        design.colors = design.make_colors(design.theme, random.Random(seed))
    return design


class GlyphAtlas:
    """Every printable character rendered once as an alpha mask, so whole frames can be
    assembled with numpy instead of drawing thousands of characters one at a time."""

    def __init__(self, size):
        from PIL import Image, ImageDraw, ImageFont
        self.font, self.name = None, None
        for name, paths in FONT_CANDIDATES:
            for path in paths:
                try:
                    self.font, self.name = ImageFont.truetype(path, size), name
                    break
                except OSError:
                    pass
            if self.font:
                break
        if self.font is None:
            try:
                self.font = ImageFont.load_default(size)
            except TypeError:               # older Pillow: fixed-size bitmap font
                self.font = ImageFont.load_default()
            self.name = "Pillow's default font"
        self.cw = max(1, round(self.font.getlength('M')))
        self.ch = max(1, round(self.cw * ASPECT))     # same cell shape the renderer assumes
        try:
            asc, desc = self.font.getmetrics()
            baseline, anchor = (self.ch - (asc + desc)) / 2 + asc, 'ms'
        except AttributeError:
            baseline, anchor = 0, None
        self.alpha = np.zeros((128, self.ch, self.cw), np.float32)
        for code in range(33, 127):
            im = Image.new('L', (self.cw, self.ch), 0)
            if anchor:
                ImageDraw.Draw(im).text((self.cw / 2, baseline), chr(code), font=self.font, fill=255, anchor=anchor)
            else:
                ImageDraw.Draw(im).text((0, 0), chr(code), font=self.font, fill=255)
            self.alpha[code] = np.asarray(im, np.float32) / 255

    def layer(self, chars, fg, tint=None):
        """Premultiplied colour and alpha for a grid of cells; tint is an optional
        (mask, rgb) of cells that have a solid background colour of their own."""
        h, w = chars.shape
        a = self.alpha[chars].transpose(0, 2, 1, 3).reshape(h * self.ch, w * self.cw)
        f = np.repeat(np.repeat(fg.astype(np.float32), self.ch, 0), self.cw, 1)
        rgb = f * a[..., None]
        if tint is not None and tint[0].any():
            m = np.repeat(np.repeat(tint[0].astype(np.float32), self.ch, 0), self.cw, 1)
            t = np.repeat(np.repeat(tint[1].astype(np.float32), self.ch, 0), self.cw, 1)
            rgb = rgb + t * (m * (1 - a))[..., None]
            a = np.maximum(a, m)
        return rgb, a


def gradient(w, h):
    t = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None, None]
    col = np.array(BG_TOP, np.float32) * (1 - t) + np.array(BG_BOTTOM, np.float32) * t
    return np.broadcast_to(col, (h, w, 3))


def render_turn(rend, pal, fps):
    """One full rotation; the last frame is one step short of 360 so the loop is seamless."""
    n = max(2, round(TURN_SECONDS * fps))
    states = []
    for i in range(n):
        chars, fg, bg = rend.frame(TAU * i / n, pal)
        states.append((chars, fg, bg, rend.obj_cells.reshape(chars.shape).copy()))
        sys.stdout.write('\r  rendering frame %d/%d' % (i + 1, n))
        sys.stdout.flush()
    print()
    return states


def record(path, seed=None, theme=None, cols=None, rows=None, fps=24, font_size=None, vertical=False, tall=None):
    import importlib.util
    if importlib.util.find_spec('PIL') is None:
        raise SystemExit('Recording needs Pillow:  pip install pillow')
    ext = os.path.splitext(path)[1].lower()
    if ext not in ('.gif', '.mp4'):
        raise SystemExit('--record needs a .gif or .mp4 file name')
    if ext == '.mp4' and not find_ffmpeg():
        raise SystemExit('ffmpeg was not found on PATH, so MP4 export is not available here.\n'
                         'Install it (for example:  winget install Gyan.FFmpeg ) or record a GIF instead:\n'
                         '  python bouquet.py --record out.gif' + (' --vertical' if vertical else ''))

    seed = random.randrange(1 << 30) if seed is None else seed
    tall = vertical if tall is None else tall          # tall bouquets are the default for vertical video
    cols = cols or (VERTICAL_CELLS[0] if vertical else 160)
    rows = rows or (VERTICAL_CELLS[1] if vertical else 50)
    design = make_design(seed, theme, tall)
    notes = []
    if ext == '.gif':
        # GIF frame delays are whole hundredths of a second: snap to a rate that plays exactly
        cs = max(2, round(100 / fps))
        if 100 / cs != fps:
            notes.append('GIF delays are whole hundredths of a second, so %g fps became %g fps' % (fps, 100 / cs))
        fps = 100 / cs
    print('seed %d, theme %s, %s bouquet, %dx%d cells, %.4g fps' % (
        seed, design.theme['name'], 'tall' if tall else 'round', cols, rows, fps))
    rend = Renderer(design, cols, rows)
    pal = design.palette(rend.keys)
    states = render_turn(rend, pal, fps)

    if font_size is None:
        font_size = fit_font_size(states, cols, rows) if vertical else 16
    rec = Recorder(states, cols, rows, font_size, vertical, even=(ext == '.mp4'))
    print('font: %s, %dpx (cells %dx%d px)' % (rec.atlas.name, font_size, rec.atlas.cw, rec.atlas.ch))

    changes = []
    if ext == '.gif':
        while True:
            size = write_gif(path, rec, round(1000 / fps))
            if size <= GIF_LIMIT_MB * 1e6:
                break
            ratio = size / (GIF_LIMIT_MB * 1e6)
            # shrink in the order that hurts least: smaller (still crisp) font, then fewer
            # frames per second, then resizing whole frames
            if not vertical and rec.font_size > 11:
                new = max(11, min(rec.font_size - 1, int(rec.font_size / math.sqrt(ratio))))
                changes.append('font size %d -> %d px' % (rec.font_size, new))
                rec = Recorder(states, cols, rows, new, vertical)
            elif fps > 12.5:
                cs = round(100 / fps) + 1
                changes.append('fps %.4g -> %.4g' % (fps, 100 / cs))
                fps = 100 / cs
                states = render_turn(rend, pal, fps)
                rec = Recorder(states, cols, rows, rec.font_size, vertical, scale=rec.scale)
            else:
                new = rec.scale / math.sqrt(ratio) * 0.95
                changes.append('frame size %d%% -> %d%%' % (round(rec.scale * 100), round(new * 100)))
                rec.scale = new
            print('  %.1f MB is over the %.0f MB limit; %s, trying again' % (size / 1e6, GIF_LIMIT_MB, changes[-1]))
    else:
        size = write_mp4(path, rec, fps)

    n = len(rec.states)
    dims = rec.size()
    print('wrote %s' % os.path.abspath(path))
    print('  %d frames, %dx%d px, %.2f s per loop at %.4g fps, %.1f MB' % (n, dims[0], dims[1], n / fps, fps, size / 1e6))
    for note in notes:
        print('  note: ' + note)
    for c in changes:
        print('  to stay under %.0f MB: %s' % (GIF_LIMIT_MB, c))
    return dict(path=path, frames=n, size=size, dims=dims, fps=fps, changes=changes, seed=seed)


def fit_font_size(states, cols, rows):
    """Font size for the vertical frame: the smallest one that is at least as big as the
    frame needs, so frames are only ever scaled down a little and glyphs stay crisp."""
    box, dome = crop_box(states, cols, rows), crop_box(states, cols, rows, 0, 1, heads=True)
    for size in range(8, 121):
        if vertical_fit(GlyphAtlas(size), box, dome) <= 1.0:
            return size
    return 120


def vertical_fit(atlas, box, dome):
    """Scale for the vertical frame: fill VERTICAL_FILL of its height, unless that would
    push the flower dome (widest point over the whole turn) past the frame's sides."""
    W, H = VERTICAL_SIZE
    k = VERTICAL_FILL * H / ((box[1] - box[0] - 4) * atlas.ch)     # bouquet height without the crop padding
    if VERTICAL_KEEP_DOME:
        k = min(k, (W - 2 * VERTICAL_SIDE) / ((dome[3] - dome[2]) * atlas.cw))
    return k


def crop_box(states, cols, rows, pad_y=2, pad_x=4, heads=False):
    """Rows and columns the bouquet (or with heads=True only its flower heads) covers at
    any point in the turn, plus padding."""
    covered = np.zeros((rows, cols), bool)
    for chars, _, _, obj in states:
        m = chars != 32
        covered |= m & (obj >= 10) & (obj < 100) if heads else m
    ys, xs = np.nonzero(covered)
    return (max(0, ys.min() - pad_y), min(rows, ys.max() + 1 + pad_y),
            max(0, xs.min() - pad_x), min(cols, xs.max() + 1 + pad_x))


class Recorder:
    """Turns renderer frames into cropped RGB images over the background gradient."""

    def __init__(self, states, cols, rows, font_size, vertical, even=False, scale=1.0):
        self.states, self.font_size, self.vertical, self.even, self.scale = states, font_size, vertical, even, scale
        self.box = crop_box(states, cols, rows)
        self.row_bg = background(cols, rows)
        self.atlas = GlyphAtlas(font_size)
        y0, y1, x0, x1 = self.box
        self.lw, self.lh = (x1 - x0) * self.atlas.cw, (y1 - y0) * self.atlas.ch
        if vertical:
            self.out_w, self.out_h = VERTICAL_SIZE
            dome = crop_box(states, cols, rows, 0, 1, heads=True)
            self.fit = vertical_fit(self.atlas, self.box, dome)
            self.centre_x = ((dome[2] + dome[3]) / 2 - x0) * self.atlas.cw   # keep the dome centred
        else:
            self.out_w, self.out_h, self.fit = self.lw, self.lh, 1.0
            self.centre_x = self.lw / 2

    def size(self):
        w, h = max(2, round(self.out_w * self.scale)), max(2, round(self.out_h * self.scale))
        return (w + w % 2, h + h % 2) if self.even else (w, h)   # yuv420p needs even sizes

    def frame(self, i):
        from PIL import Image
        y0, y1, x0, x1 = self.box
        chars, fg, bg = (a[y0:y1, x0:x1] for a in self.states[i][:3])
        tint = (np.any(bg != self.row_bg[y0:y1, x0:x1], axis=2), bg)
        rgb, a = self.atlas.layer(chars, fg, tint)
        W, H = self.size()
        k = self.fit * self.scale
        if abs(k - 1) > 1e-6:
            sw, sh = max(1, round(self.lw * k)), max(1, round(self.lh * k))
            rgb = np.asarray(Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8)).resize((sw, sh), Image.LANCZOS), np.float32)
            a = np.asarray(Image.fromarray((a * 255).astype(np.uint8)).resize((sw, sh), Image.LANCZOS), np.float32) / 255
        sh, sw = a.shape
        canvas = np.array(gradient(W, H))
        oy, ox = (H - sh) // 2, round(W / 2 - self.centre_x * sw / self.lw)
        # paste, cropping whatever falls outside the frame
        ya, yb, xa, xb = max(0, oy), min(H, oy + sh), max(0, ox), min(W, ox + sw)
        a, rgb = a[ya - oy:yb - oy, xa - ox:xb - ox], rgb[ya - oy:yb - oy, xa - ox:xb - ox]
        canvas[ya:yb, xa:xb] = canvas[ya:yb, xa:xb] * (1 - a[..., None]) + rgb
        return np.clip(canvas, 0, 255).astype(np.uint8)


def write_gif(path, rec, delay_ms):
    from PIL import Image
    n = len(rec.states)
    # one palette shared by every frame (built from a spread of frames), no dithering,
    # so colours stay put from frame to frame instead of shimmering
    sample = [rec.frame(i) for i in np.linspace(0, n - 1, min(n, 12)).astype(int)]
    pal = Image.fromarray(np.concatenate(sample, axis=0)).quantize(colors=256, method=Image.Quantize.MEDIANCUT)
    frames = []
    for i in range(n):
        frames.append(Image.fromarray(rec.frame(i)).quantize(palette=pal, dither=Image.Dither.NONE))
        sys.stdout.write('\r  encoding GIF frame %d/%d' % (i + 1, n))
        sys.stdout.flush()
    print()
    frames[0].save(path, save_all=True, append_images=frames[1:], loop=0, duration=delay_ms, disposal=1)
    return os.path.getsize(path)


def write_mp4(path, rec, fps):
    import subprocess
    n = len(rec.states)
    cmd = [find_ffmpeg(), '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24',
           '-s', '%dx%d' % rec.size(), '-r', '%g' % fps, '-i', '-',
           '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
           '-movflags', '+faststart', path]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    try:
        for i in range(n):
            proc.stdin.write(rec.frame(i).tobytes())
            sys.stdout.write('\r  encoding MP4 frame %d/%d' % (i + 1, n))
            sys.stdout.flush()
    finally:
        proc.stdin.close()
        proc.wait()
    print()
    if proc.returncode != 0:
        raise SystemExit('ffmpeg failed (exit code %d)' % proc.returncode)
    return os.path.getsize(path)


def main(seed=None, theme=None, tall=False):
    rng = random.Random()
    with Terminal() as term:
        app_start = last = time.perf_counter()
        w, h = term.size()
        design = make_design(rng.randrange(1 << 30) if seed is None else seed, theme, tall)
        rend, pal, screen = None, None, Screen(w, h)
        budget = MAX_POINTS     # shrinks if this machine can't keep up, so the frame rate holds
        slow = 0                # frames in a row that went over the frame budget
        angle, label_until, resized_at = 0.0, 0.0, None
        term.wipe()
        try:
            while True:
                now = time.perf_counter()
                # advance by elapsed time (capped), so a rebuild pause doesn't make the bouquet jump
                angle = (angle + TAU * min(now - last, 0.1) / TURN_SECONDS) % TAU
                last = now

                actions = term.poll()
                if 'quit' in actions:
                    break
                if 'new' in actions:
                    design = Design(rng.randrange(1 << 30), tall)
                    rend = None
                    label_until = now + 2.0
                elif 'recolor' in actions and pal is not None:
                    pal.recolor(rng, now)
                    label_until = now + 2.0
                if term.size() != (w, h):
                    w, h = term.size()
                    rend, screen, resized_at = None, Screen(w, h), now
                    term.wipe()

                small = w < 40 or h < 16
                settling = resized_at is not None and now - resized_at < 0.25   # mid window drag
                if rend is None and not small and not settling:
                    rend = Renderer(design, w, h, max_points=budget)
                    if pal is None or pal.design is not design:
                        pal = Palette(design, rend.keys)
                    last = time.perf_counter()

                if small:
                    chars = np.full((h, w), 32, np.uint8)
                    fg = np.zeros((h, w, 3), np.uint8)
                    bg = background(w, h)
                    msg = 'make the window a bit bigger :)'
                    put_text(chars, fg, max(0, (w - len(msg)) // 2), h // 2, msg, (220, 220, 240))
                elif rend is None:
                    time.sleep(1 / FPS)
                    continue
                else:
                    chars, fg, bg = rend.frame(angle, pal.get(now))
                    hint_alpha = clamp((app_start + 8 - now) / 2)
                    if hint_alpha > 0:
                        put_text(chars, fg, 2, h - 1, HINT[:max(0, w - 4)],
                                 shade((170, 170, 200), hint_alpha * 0.8 + 0.2))
                    if now < label_until:
                        label = '~ %s ~' % design.theme['name']
                        put_text(chars, fg, w - len(label) - 2, h - 1, label, (200, 200, 225))

                sys.stdout.write(screen.encode(chars, fg, bg))
                sys.stdout.flush()

                spent = time.perf_counter() - now
                slow = slow + 1 if spent > 0.9 / FPS else 0
                if slow >= 45 and budget > 60_000 and rend is not None:
                    budget = int(budget * 0.7)      # cut points, not frames
                    rend, slow = None, 0
                time.sleep(max(0.0, 1 / FPS - spent))
        except KeyboardInterrupt:
            pass


def cli(argv=None):
    import argparse
    ap = argparse.ArgumentParser(description='A spinning 3D ASCII bouquet.')
    ap.add_argument('--record', metavar='FILE', help='save one full turn to FILE (.gif or .mp4) instead of running live')
    ap.add_argument('--vertical', action='store_true', help='1080x1920 frame for phone video (with --record)')
    ap.add_argument('--seed', type=int, help='which bouquet to grow')
    ap.add_argument('--theme', choices=[t['name'] for t in THEMES], help='colour theme')
    ap.add_argument('--tall', action=argparse.BooleanOptionalAction, default=None,
                    help='taller, narrower bouquet (default with --vertical; --no-tall to turn it off)')
    ap.add_argument('--cols', type=int, help='recording width in cells (default 160, or 140 with --vertical)')
    ap.add_argument('--rows', type=int, help='recording height in cells (default 50, or 88 with --vertical)')
    ap.add_argument('--fps', type=int, default=24, help='recording frame rate (default 24)')
    ap.add_argument('--font-size', type=int, help='recording font size in px (default 16, or fit for --vertical)')
    args = ap.parse_args(argv)
    if args.record:
        record(args.record, args.seed, args.theme, args.cols, args.rows, args.fps, args.font_size,
               args.vertical, args.tall)
    else:
        main(args.seed, args.theme, bool(args.tall))


if __name__ == '__main__':
    cli()
