// Offline cache. Bump VERSION (and APP_VERSION in js/app.js) on every change
// so devices pick up the update, and list any new file in FILES.
// Cue Pad lives on the same origin, so only caches starting with PREFIX are
// ever touched here.
const PREFIX = 'cpwt-slides-';
const VERSION = PREFIX + '0.3.0';
const FILES = [
  './',
  './index.html',
  './projector.html',
  './css/app.css',
  './css/remote.css',
  './css/projector.css',
  './js/main.js',
  './js/app.js',
  './js/ask.js',
  './js/db.js',
  './js/media.js',
  './js/projector.js',
  './js/pptx.js',
  './js/sections.js',
  './js/util.js',
  './js/pairing.js',
  './js/remote-host.js',
  './js/remote-client.js',
  './vendor/qrcode.js',
  './vendor/jsQR.js',
  './vendor/pdf.min.mjs',
  './vendor/pdf.worker.min.mjs',
  './assets/logo.svg',
  './manifest.webmanifest',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await cache.addAll(FILES);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key.startsWith(PREFIX) && key !== VERSION) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    if (req.mode === 'navigate') {
      const page = url.pathname.endsWith('projector.html') ? './projector.html' : './index.html';
      const hit = await cache.match(page);
      if (hit) return hit;
    }
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    } catch {
      return new Response('', { status: 504, statusText: 'Offline' });
    }
  })());
});
