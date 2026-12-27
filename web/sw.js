// sw.js - caches the app so it opens offline after the first visit.
//
// VERSION is filled in by the deploy workflow (.github/workflows/deploy.yml) with the
// commit's short SHA, so every deploy is a new sw.js: browsers notice it, cache the new set
// of files, switch to it and delete the old one.
//
// Running locally the placeholder is still there, and the worker runs in development mode:
// every request goes to the network first (so edits show up on a normal reload) and the
// cache is only a fallback for working offline.

const VERSION = '__BUILD__';
// Checked by shape, not by comparing with the placeholder, because the deploy step replaces
// every copy of the placeholder text in this file.
const DEV = /^__[A-Z]+__$/.test(VERSION);
const CACHE = `bouquet-${DEV ? 'dev' : VERSION}`;
const FILES = [
  './',
  'index.html',
  'style.css',
  'main.js',
  'builder.js',
  'renderer.js',
  'build-worker.js',
  'export.js',
  'stars.js',
  'gift.js',
  'maker.js',
  'wallpaper.js',
  'wall-worker.js',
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

// shared links carry ?seed=…&theme=…, which is still the same page
const lookup = (cache, req) => cache.match(req, { ignoreSearch: req.mode === 'navigate' });

// deployed: the versioned cache first, the network for anything not in it
async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const hit = await lookup(cache, req);
  if (hit) return hit;
  try {
    return await fetch(req);
  } catch (err) {
    if (req.mode === 'navigate') return (await cache.match('./')) || Response.error();
    throw err;
  }
}

// development: always the network (revalidating with the server), keeping a copy for offline
async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(req, { cache: 'no-cache' });
    if (res.ok && res.type === 'basic') cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = (await lookup(cache, req)) || (req.mode === 'navigate' && (await cache.match('./')));
    if (hit) return hit;
    throw err;
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(DEV ? networkFirst(req) : cacheFirst(req));
});
