importScripts('./camera/queue.js');

const cachePrefix = 'shipment-camera-';
const cacheName = `${cachePrefix}1`;
const scoped = path => new URL(path, self.registration.scope).href;
const shell = scoped('index.html');
const assets = [shell, ...[
  'camera/camera.css', 'camera/camera.js', 'camera/queue.js', 'camera/vendor/zxing-browser.min.js'
].map(scoped)];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache =>
    cache.addAll(assets.map(url => new Request(url, { cache: 'reload' })))));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(cachePrefix) && key !== cacheName) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  url.search = '';
  const isShell = request.mode === 'navigate' && [self.registration.scope, shell].includes(url.href);
  if (isShell || assets.includes(url.href)) {
    event.respondWith(caches.open(cacheName).then(async cache =>
      (await cache.match(isShell ? shell : url.href)) || fetch(request)));
  }
});

self.addEventListener('sync', event => {
  if (event.tag !== ShipmentQueue.syncTag) return;
  event.waitUntil((async () => {
    const outcome = await ShipmentQueue.flush();
    for (const client of await self.clients.matchAll()) client.postMessage({ shipmentUpload: outcome });
    if (outcome === 'retry' || outcome === 'offline') throw new Error('Upload pending');
  })());
});
