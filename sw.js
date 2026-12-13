/* MiniSpeed service worker
   - Saves the app's own files so the app opens without internet.
   - NEVER touches requests to speed.cloudflare.com: a cached or delayed
     speed-test request would give a false measurement.
   When you change any file, raise the version below (v1 → v2) so phones
   pick up the new files. */
const CACHE = 'minispeed-v1';
const APP_FILES = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './speedtest.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(APP_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // Only our own files. Cloudflare (and anything else) goes straight to the network.
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;

  // Network first (always fresh when online), cache when offline.
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() =>
        caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match('./index.html'))
      )
  );
});
