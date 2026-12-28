// Keeps a copy of the app's own files on the device so it works offline.
// Change VERSION whenever any file changes.
const VERSION = 'my-pixels-v10';
const FILES = [
  './', 'index.html', 'style.css', 'app.js', 'core.js', 'manifest.webmanifest',
  'icon-180.png', 'icon-192.png', 'icon-512.png',
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(VERSION)
      .then(cache => cache.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('my-pixels-') && k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Serves only this site's own files; it never contacts any other address.
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  event.respondWith(
    caches.open(VERSION)
      .then(cache => cache.match(event.request, { ignoreSearch: true }))
      .then(saved => saved || fetch(event.request))
  );
});
