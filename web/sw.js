// sw.js - caches the app so it opens offline after the first visit.
//
// The files are cached as one versioned set and served from the cache. To ship an update,
// change VERSION: browsers notice the new sw.js, cache the new set, switch to it and delete
// the old one, and the next load uses the new files.

const VERSION = 'v1';
const CACHE = `bouquet-${VERSION}`;
const FILES = [
  './',
  'index.html',
  'style.css',
  'main.js',
  'builder.js',
  'renderer.js',
  'build-worker.js',
  'export.js',
  'vendor/mp4-muxer.js',
  'manifest.json',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/maskable-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  // cache: 'reload' skips the HTTP cache, so a new version never caches stale files
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('bouquet-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    // shared links carry ?seed=…&theme=…, which is still the same page
    const hit = await cache.match(req, { ignoreSearch: req.mode === 'navigate' });
    if (hit) return hit;
    try {
      return await fetch(req);
    } catch (err) {
      if (req.mode === 'navigate') return (await cache.match('./')) || Response.error();
      throw err;
    }
  })());
});
