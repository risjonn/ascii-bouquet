# ASCII Bouquet

**Open it in your browser:** [risjonn.github.io/ascii-bouquet](https://risjonn.github.io/ascii-bouquet/web/) (works on phones, and can be installed as an app)

![A 3D bouquet of flowers drawn in coloured ASCII, spinning](recordings/bouquet.gif)

A 3D bouquet of daisies, roses, tulips, lilies, lavender and baby's breath that spins forever in your terminal, drawn in shaded, coloured ASCII, like [donut.c](https://www.a1k0n.net/2011/07/20/donut-math.html) with flowers.

Inspired by [this TikTok](https://www.tiktok.com/@meatballsammichh/video/7709603148062543134) from [@meatballsammichh](https://www.tiktok.com/@meatballsammichh).

> I made this for her. She would have loved it so much, and I wish she was still here to see it.

## Install

You need Python 3.9 or newer and a terminal with 24-bit colour (Windows Terminal, the VS Code terminal, iTerm2 and most Linux terminals all work).

```sh
pip install -r requirements.txt
```

The live version only needs **numpy**. **Pillow** is only used to record videos, and MP4 export also needs [ffmpeg](https://ffmpeg.org/download.html) (`winget install Gyan.FFmpeg` on Windows).

## Run

```sh
python bouquet.py
```

Every bouquet is random. Make the window bigger for a sharper picture; the bouquet rebuilds to fit when you resize.

### Controls

| Key or mouse | Action |
|---|---|
| space, enter, any other key, left click | Grow a new bouquet |
| `c`, right click | New colour theme, same bouquet |
| `q`, ctrl+c | Quit |

### Options

| Flag | What it does |
|---|---|
| `--seed N` | Grow a specific bouquet (the same seed always gives the same bouquet) |
| `--theme NAME` | Colour theme: `meadow`, `sunset`, `pastel`, `berry`, `ocean` or `moonlight` |
| `--tall`, `--no-tall` | A taller, narrower bouquet (the default for `--vertical`) |

## Record a video

```sh
python bouquet.py --record bouquet.gif
python bouquet.py --record bouquet.mp4 --vertical --seed 2
```

A recording is exactly one full turn, so it loops with no jump. `--vertical` makes a 1080×1920 video for TikTok or Instagram, using the tall bouquet.

| Flag | What it does |
|---|---|
| `--record FILE` | Save one turn to a `.gif` or `.mp4` instead of running live |
| `--vertical` | 1080×1920 portrait frame |
| `--cols C`, `--rows R` | Size of the character grid to render (default 160×50, or 140×88 with `--vertical`) |
| `--fps F` | Frame rate (default 24; GIFs snap to a rate they can play exactly) |
| `--font-size PX` | Font size for the drawn characters (picked automatically for `--vertical`) |

GIFs are kept under about 15 MB; if one would be bigger, the font size or frame rate is lowered and the program tells you what it changed. There's also a vertical MP4 example in [`recordings/bouquet_tall_seed2.mp4`](recordings/bouquet_tall_seed2.mp4).

## How it works

1. **Build the flowers once.** Each flower is made of mathematical surfaces: petals are curved, cupped sheets, the daisy centre is a dome, lavender and baby's breath are clusters of tiny spheres, and stems are thin tubes. These surfaces are sampled into a cloud of a couple of hundred thousand points, each with a position, a direction it faces (its normal) and a colour. Leaves, a paper cone and a ribbon bow are built the same way. This only happens when a new bouquet is grown, never while it spins.

2. **Bake the shadows in crevices.** Still at build time, every point checks how much of the bouquet surrounds it. Points deep between petals, like the centre of a rose, are stored as darker. This is called ambient occlusion.

3. **Turn and project, every frame.** All the points are rotated around the vertical axis (one turn every 9 seconds), tilted slightly toward you, and projected onto the terminal grid with perspective. Terminal characters are about twice as tall as they are wide, so the picture is stretched to match.

4. **Keep only what's in front.** For each character cell, only the points nearest the viewer count, so front petals hide the ones behind (a z-buffer).

5. **Light it.** Each point's brightness comes from how directly it faces a fixed light (the light stays still while the bouquet turns), plus a softer fill light. Then:
   - parts toward the back fade into the background (depth fog);
   - the baked crevice shadows are applied;
   - glossy petals get small moving highlights;
   - a thin dark line is drawn where one flower overlaps another.

   All the points in a cell are averaged, which smooths the picture.

6. **Draw it as text.** Brightness picks a character from ` .:-=+*#%@` (dark to bright), and the colour of the part, scaled by the same brightness, becomes a 24-bit terminal colour. The frame is sent as one string, and only rows that changed are redrawn, so it doesn't flicker. Everything is done with numpy array operations, so it holds 30 frames a second.

Recording uses the exact same renderer, then draws the characters into images with Pillow and hands them to ffmpeg or the GIF writer.

## Web version

[`web/`](web/) is the same bouquet for the browser: plain HTML, CSS and JavaScript modules with no build step, made for phones first. It has the round bouquet only, plus three flowers of its own (bunga raya, sunflowers and moth orchids), drag to turn it, pinch or scroll to zoom (double-tap resets), and can save a screenshot, export one full turn as a looping MP4, share a link to the exact bouquet, make a bouquet for someone, save a wallpaper, and install as an app that works offline.

- Make a bouquet for someone: More → make. Pick the flowers, the colours and an optional message, then send the link. Whoever opens it sees the bouquet bloom, then the message. Everything is inside the link itself, after the `#`; nothing is stored anywhere. The message is encoded, not encrypted, so anyone with the link can read it.
- Save a wallpaper: More → wallpaper, or the small button next to send when making a bouquet. It starts from the current view: drag the preview to turn the bouquet, and use the sliders for tilt, zoom and height (reset goes back). The picture is the full size of the screen (or a phone, desktop or tablet size), with a little room at the bottom for the lock screen's buttons, and can include the message.
- Detail: More → detail sets how fine the characters are: standard (about 70 columns across a phone), high (about 120, the default if the device keeps up) or max (about 165). The choice is remembered. If frames are too slow it drops to 24 fps first, then one level of detail; `?debug` shows the level and why.
- Links that are already out there must keep working, so the flower mixes (`v` in [`builder.js`](web/builder.js)), the gift format ([`gift.js`](web/gift.js)) and its flower placement (`giftDesign`) are frozen: to change one, add a new version.
- Run it locally: `python -m http.server` in this folder, then open `http://localhost:8000/web/`.
- Deploying: every push to `main` deploys automatically to GitHub Pages through [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml). It publishes only `index.html` (which redirects to `web/`) and `web/`, and stamps the commit's short SHA into the service worker, so installed copies update on their own. In the repository's Settings → Pages, Source must be set to **GitHub Actions**.
- Running locally, the service worker fetches from the network first, so edits show up on a normal reload.
- Video export, link sharing and the app install need HTTPS (or `localhost`).

## Checking renders

`render_test.py` renders frames to PNG so you can look at them without a terminal:

```sh
python render_test.py                 # a bouquet with every flower type at 0, 45, 90 and 180 degrees
python render_test.py --specimens     # one close-up per flower type
python render_test.py --bench         # render speed
```

Images go to `renders/`.

## License

[MIT](LICENSE)
