const cacheName = 'wallet-pwa-ea807fd722';
const shell = [
  './index.html', './advanced.html', './wallet-sync.js', './manifest.json',
  './icon-180.png', './icon-192.png', './icon-512.png',
];
const scope = self.registration.scope;
const pages = new Map([
  [scope, new URL('./index.html', scope).href],
  [new URL('./index.html', scope).href, new URL('./index.html', scope).href],
  [new URL('./advanced.html', scope).href, new URL('./advanced.html', scope).href],
]);
const assets = new Set(shell.map((file) => new URL(file, scope).href));

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(cacheName).then((cache) =>
    cache.addAll(shell.map((file) => new Request(new URL(file, scope), { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('wallet-pwa-') && name !== cacheName) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  const page = event.request.mode === 'navigate' && pages.get(url.origin + url.pathname);
  const cached = page || (assets.has(url.href) && url.href);
  if (!cached) return;
  event.respondWith(caches.open(cacheName).then(async (cache) =>
    (await cache.match(cached)) || fetch(event.request)));
});
