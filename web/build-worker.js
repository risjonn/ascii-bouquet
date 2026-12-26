// build-worker.js - builds bouquets off the main thread so the page never freezes.
import { buildForView, transferables } from './builder.js';

self.onmessage = (e) => {
  const { id, ...req } = e.data;
  try {
    const r = buildForView(req);
    self.postMessage({ id, ok: true, cloud: r }, transferables(r));
  } catch (err) {
    self.postMessage({ id, ok: false, error: String((err && err.stack) || err) });
  }
};
