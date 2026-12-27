# ASCII Bouquet

### [Open it in your browser: risjonn.github.io/ascii-bouquet](https://risjonn.github.io/ascii-bouquet/web/)

<img src="docs/demo.gif" width="300" alt="The web version on a phone: a 3D bouquet drawn in coloured ASCII characters turns once, then blooms again">

A 3D bouquet of flowers that spins forever in your browser, drawn in shaded, coloured ASCII, like [donut.c](https://www.a1k0n.net/2011/07/20/donut-math.html) with flowers. There's also a [version for the terminal](#the-terminal-version).

Inspired by [this TikTok](https://www.tiktok.com/@meatballsammichh/video/7709603148062543134) from [@meatballsammichh](https://www.tiktok.com/@meatballsammichh).

> I made this for her. She would have loved it so much, and I wish she was still here to see it.

## Features

- **A spinning 3D bouquet**, different every time, made entirely of text characters.
- **Nine kinds of flower:** daisies, roses, tulips, lilies, bunga raya (hibiscus), sunflowers, moth orchids, lavender and baby's breath, wrapped in paper with a ribbon.
- **Six colour themes:** meadow, sunset, pastel, berry, ocean and moonlight.
- **Drag to spin, pinch or scroll to zoom.** Double-tap resets the zoom.
- **A bloom intro:** each new bouquet grows open, flower by flower.
- **A quiet starfield** behind it, with the odd twinkle.
- **Three detail levels:** standard, high and max, from about 70 to 165 characters across a phone. It picks one that suits your device, and remembers your choice if you change it.
- **Make a bouquet for someone:** choose the flowers, the colours and a short message, then send the link. They see the bouquet bloom, then your message.
- **Save a wallpaper** at your screen's full size. Turn, tilt, zoom and move the bouquet until it sits where you want it.
- **Save a video or a screenshot.** The video is one full turn, so it loops with no jump.
- **Share the exact bouquet** on your screen with a link.
- **Install it as an app.** It also works offline after the first visit.

Most of these are behind the **more** button. With a keyboard: space pauses, `n` grows a new bouquet, `c` changes the theme and `f` goes fullscreen.

A gift lives entirely inside its link, after the `#`, and isn't stored on a server. The message is encoded, not encrypted, so anyone with the link can read it.

## Screenshots

| Main view | Making a bouquet | Opening a gift | Saving a wallpaper |
|:---:|:---:|:---:|:---:|
| <img src="docs/screenshots/main.png" width="200" alt="The main view: a bouquet with a sunflower and a pink bunga raya against the stars"> | <img src="docs/screenshots/builder.png" width="200" alt="The bouquet maker: a preview above a list of flowers with plus and minus buttons"> | <img src="docs/screenshots/gift.png" width="200" alt="A gift someone opened: a bouquet with a birthday message under it"> | <img src="docs/screenshots/wallpaper.png" width="200" alt="The wallpaper preview, with sliders for tilt, zoom and height"> |

## How it works

These steps describe the terminal version. The web version draws its bouquets the same way, in JavaScript.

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

### The web version

[`web/`](web/) is plain HTML, CSS and JavaScript modules, with no framework and no build step.

- **Growing the bouquet** happens in a Web Worker ([`builder.js`](web/builder.js)), so the page stays smooth while a new one is made. It makes about 80 points for every character the bouquet covers, whatever the screen size.
- **The renderer** ([`renderer.js`](web/renderer.js)) keeps all its points in typed arrays (compact blocks of numbers) and reuses them, so there is very little to clean up between frames.
- **Drawing the characters** uses a glyph atlas: each character is drawn once at the right size, then copied into the picture wherever it's needed. That is much faster than asking the browser to draw thousands of letters every frame.
- **Keeping up on slower devices** is the job of a small governor. If frames take too long, it first goes from 30 to 24 frames a second, then lowers the detail one level at a time. It never thins out the points within a character. Add `?debug` to the address to see what it's doing.
- **Working offline** comes from a service worker ([`sw.js`](web/sw.js)) that keeps a copy of the app. Every deploy gets its own version automatically, so installed copies update themselves.
- **Deploying** is done by GitHub Actions on every push to `main` ([more below](#deploying)).

## The terminal version

![The terminal version: a bouquet drawn in coloured ASCII, spinning](recordings/bouquet.gif)

The original, in Python: [`bouquet.py`](bouquet.py). It grows daisies, roses, tulips, lilies, lavender and baby's breath.

### Install

You need Python 3.9 or newer and a terminal with 24-bit colour (Windows Terminal, the VS Code terminal, iTerm2 and most Linux terminals all work).

```sh
pip install -r requirements.txt
```

Running it only needs **numpy**. **Pillow** is only used to record videos, and MP4 export also needs [ffmpeg](https://ffmpeg.org/download.html) (`winget install Gyan.FFmpeg` on Windows).

### Run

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

### Record a video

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

Recording uses the exact same renderer, then draws the characters into images with Pillow and hands them to ffmpeg or the GIF writer.

## Development

### Running the web version locally

```sh
python -m http.server
```

Run that in this folder, then open `http://localhost:8000/web/`. There, the service worker always checks for newer files first, so your edits show up on a normal reload. If you open it from another device, use HTTPS: video export, link sharing and installing need it (`localhost` is the exception).

### Checking the terminal renders

`render_test.py` renders frames of the terminal version to PNG, so you can check them without a terminal. The images go to `renders/`.

```sh
python render_test.py                 # a bouquet with every flower type at 0, 45, 90 and 180 degrees
python render_test.py --specimens     # one close-up per flower type
python render_test.py --bench         # render speed
```

### Deploying

Every push to `main` goes live on GitHub Pages through [`deploy.yml`](.github/workflows/deploy.yml). It publishes only `web/` and the root `index.html`, which redirects there, and gives the service worker its version from the commit. For a fork, set Source to **GitHub Actions** under Settings → Pages.

### Don't break links people have already sent

Gift links and share links must keep opening the same bouquet, so their formats must not change. That covers:

- the gift link format, and the order of the lists it points into ([`gift.js`](web/gift.js));
- where a gift's flowers are placed (`giftDesign` in [`builder.js`](web/builder.js));
- the flower mixes behind share links (the `v` in the link, also in `builder.js`).

To change any of these, add a new version next to the old one. Gift links have two so far: `g1`, which keeps its own placement (`giftDesign1`), and `g2`, which new gifts use (`giftDesign2`).

## Credits and licence

- Made by Haris ([@risjonn](https://github.com/risjonn)).
- The idea came from [@meatballsammichh](https://www.tiktok.com/@meatballsammichh) on TikTok, and the spirit from [donut.c](https://www.a1k0n.net/2011/07/20/donut-math.html).
- Video export uses [mp4-muxer](https://github.com/Vanilagy/mp4-muxer) by Vanilagy, under the [MIT licence](web/vendor/LICENSE-mp4-muxer.txt).
- This project is under the [MIT licence](LICENSE) too.