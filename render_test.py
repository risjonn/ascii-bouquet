#!/usr/bin/env python3
"""
render_test.py - render bouquet.py frames to PNG so they can be checked by eye.

    python render_test.py                 bouquet with every flower type at 0/45/90/180 degrees
    python render_test.py --seed 123      a particular bouquet
    python render_test.py --specimens     one close-up per flower type
    python render_test.py --bench         frames per second of render + encode

Needs Pillow (only for this test, bouquet.py itself does not).
"""

import argparse
import math
import os
import random
import time

import numpy as np
from PIL import Image, ImageDraw, ImageFont

import bouquet as bq

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'renders')
FONTS = ['C:/Windows/Fonts/CascadiaMono.ttf', 'C:/Windows/Fonts/consola.ttf',
         '/System/Library/Fonts/Menlo.ttc', '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf']


def load_font(size):
    for f in FONTS:
        if os.path.exists(f):
            return ImageFont.truetype(f, size)
    return ImageFont.load_default()


def to_png(chars, fg, bg, path, font_size=15):
    font = load_font(font_size)
    cw = font.getlength('M')
    chh = round(cw * bq.ASPECT)
    h, w = chars.shape
    img = Image.new('RGB', (round(w * cw), h * chh), tuple(int(v) for v in bq.BG_BOTTOM))
    d = ImageDraw.Draw(img)
    asc, desc = font.getmetrics()
    yoff = (chh - (asc + desc)) // 2
    for y in range(h):
        for x in range(w):
            x0 = round(x * cw)
            d.rectangle([x0, y * chh, round((x + 1) * cw) - 1, (y + 1) * chh - 1], fill=tuple(int(v) for v in bg[y, x]))
            c = chr(chars[y, x])
            if c != ' ':
                d.text((x0, y * chh + yoff), c, font=font, fill=tuple(int(v) for v in fg[y, x]))
    img.save(path)
    return img


def seed_with_everything(start=1):
    kinds = set(bq.BUILDERS)
    s = start
    while True:
        d = bq.Design(s)
        if {f['kind'] for f in d.flowers} >= kinds:
            return s
        s += 1


class Specimen(bq.Design):
    """A single flower head, big, for checking one flower type."""

    def __init__(self, kind, seed=7, tilt=0.0):
        super().__init__(seed)
        rng = random.Random(seed)
        axis = bq.unit(np.array([0.0, math.cos(tilt), math.sin(tilt)]))
        self.flowers = [dict(kind=kind, size=bq.SIZES[kind], pos=np.zeros(3), axis=axis, th=0.0,
                             twist=0.3, seed=rng.randrange(1 << 30), tone=0.5)]
        self.colors = self.make_colors(self.theme, rng)

    def build(self, s):
        cl = bq.Cloud()
        f = self.flowers[0]
        sc = bq.head_scale(f['kind'])          # same size as in a bouquet
        pl = bq.Placer(cl, bq.frame(f['axis'], f['twist']), f['pos'], 0, sc)
        bq.BUILDERS[f['kind']](pl, random.Random(f['seed']), s / sc)
        return cl.arrays() + (cl.keys,)


def render(design, w, h, angle_deg, path):
    r = bq.Renderer(design, w, h)
    pal = design.palette(r.keys)
    chars, fg, bg = r.frame(math.radians(angle_deg), pal)
    to_png(chars, fg, bg, path)
    return r


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--seed', type=int)
    ap.add_argument('--size', default='150x45')
    ap.add_argument('--angles', default='0,45,90,180')
    ap.add_argument('--specimens', action='store_true')
    ap.add_argument('--bench', action='store_true')
    ap.add_argument('--theme')
    ap.add_argument('--kinds', action='store_true', help='colour each flower type distinctly')
    ap.add_argument('--out', default='bouquet')
    ap.add_argument('--set', action='append', default=[], metavar='NAME=VALUE',
                    help='override a bouquet.py constant, e.g. --set AO_STRENGTH=0')
    a = ap.parse_args()
    for kv in a.set:
        name, value = kv.split('=', 1)
        setattr(bq, name, type(getattr(bq, name))(value))
    w, h = map(int, a.size.split('x'))
    os.makedirs(OUT, exist_ok=True)

    if a.specimens:
        for kind in bq.BUILDERS:
            for tilt in (0.0, 1.2):
                d = Specimen(kind, tilt=tilt)
                if a.theme:
                    d.theme = next(t for t in bq.THEMES if t['name'] == a.theme)
                    d.colors = d.make_colors(d.theme, random.Random(1))
                p = os.path.join(OUT, 'specimen_%s_%s.png' % (kind, 'side' if tilt == 0 else 'front'))
                r = render(d, 70, 30, 30, p)
                print(p, len(r.P), 'points')
        return

    seed = a.seed if a.seed is not None else seed_with_everything()
    d = bq.Design(seed)
    if a.theme:
        d.theme = next(t for t in bq.THEMES if t['name'] == a.theme)
        d.colors = d.make_colors(d.theme, random.Random(1))
    print('seed', seed, 'theme', d.theme['name'], 'flowers', sorted(f['kind'] for f in d.flowers))
    if a.kinds:   # debug: one loud colour per flower type
        loud = {'daisy': (255, 255, 255), 'rose': (255, 40, 40), 'tulip': (255, 150, 0),
                'lily': (255, 255, 0), 'lavender': (190, 90, 255), 'babys': (0, 255, 255)}
        for (key, _) in list(d.colors.items()):
            if isinstance(key, tuple):
                d.colors[key] = loud[d.flowers[key[0]]['kind']]

    t = time.perf_counter()
    r = bq.Renderer(d, w, h)
    print('build %.0f ms, %d points, spacing %.3f, K %.2f' % ((time.perf_counter() - t) * 1000,
                                                             len(r.P), r.spacing, r.K))
    pal = d.palette(r.keys)

    if a.bench:
        scr = bq.Screen(w, h)
        n, nbytes = 150, 0
        t = time.perf_counter()
        for i in range(n):
            chars, fg, bg = r.frame(bq.TAU * i / (bq.FPS * bq.TURN_SECONDS), pal)
            nbytes += len(scr.encode(chars, fg, bg))
        dt = (time.perf_counter() - t) / n
        print('render+encode %.1f ms/frame (%.0f fps max), %.0f KB/frame' % (dt * 1000, 1 / dt, nbytes / n / 1024))
        return

    for ang in [float(x) for x in a.angles.split(',')]:
        chars, fg, bg = r.frame(math.radians(ang), pal)
        p = os.path.join(OUT, '%s_%03d.png' % (a.out, round(ang)))
        to_png(chars, fg, bg, p)
        print(p, '%d cells covered, %d pinholes' % holes(chars))


def holes(chars):
    """Background cells whose four neighbours are all bouquet: a sign of too few points."""
    c = chars != 32
    inner = c[1:-1, 1:-1]
    pin = ~inner & c[:-2, 1:-1] & c[2:, 1:-1] & c[1:-1, :-2] & c[1:-1, 2:]
    return int(c.sum()), int(pin.sum())


if __name__ == '__main__':
    main()
