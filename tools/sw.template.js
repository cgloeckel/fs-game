// Service Worker für Rindsviecher (wird von tools/build.mjs erzeugt – nicht direkt bearbeiten).
// Strategie: zuerst Netz (damit Updates sofort ankommen), sonst Cache (spielbar ohne Internet).
const VERSION = '__VERSION__';
const CACHE = `rindsviecher-${VERSION}`;
const CORE = [
  './',
  './index.html',
  `./js/rindsviecher.js?v=${VERSION}`,
  `./css/style.css?v=${VERSION}`,
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('rindsviecher-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Zähldienst & Co. gehen direkt ins Netz
  if (url.origin !== self.location.origin) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: req.mode === 'navigate' })
        .then((hit) => hit || (req.mode === 'navigate' ? caches.match('./index.html') : undefined))
        .then((hit) => hit || new Response('Offline', { status: 503, statusText: 'Offline' }))),
  );
});
