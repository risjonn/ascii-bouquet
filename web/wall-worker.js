// wall-worker.js - the heavy half of a wallpaper (see wallpaper.js), off the main thread.
import { Still } from './wallpaper.js';

const still = new Still();
self.onmessage = (e) => {
  const { id, build, draw } = e.data;
  try {
    if (build) self.postMessage({ id, result: still.build(build) });
    else {
      const r = still.draw(draw.look, draw.reserve);
      self.postMessage({ id, result: r }, [r.glyph.buffer, r.rgb.buffer]);
    }
  } catch (err) {
    self.postMessage({ id, error: String((err && err.stack) || err) });
  }
};
