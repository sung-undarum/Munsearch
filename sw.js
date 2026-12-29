const V = 'capture-search-1.2.0';
const SHELL = ['./', 'index.html', 'styles.css', 'boot.js', 'app.js', 'config.js', 'drive.js', 'claude.js', 'store.js', 'search.js', 'when.js', 'ocr-core.js', 'preview.js', 'ocr-worker.js', 'manifest.webmanifest', 'icon.svg'];
const HEAVY = 'capture-search-models-1'; // 모델이나 vendor를 바꾸면 숫자를 올린다

self.addEventListener('install', (e) => e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(caches.keys()
  .then((ks) => Promise.all(ks.filter((k) => k.startsWith('capture-search-') && k !== V && k !== HEAVY).map((k) => caches.delete(k))))
  .then(() => self.clients.claim())));

self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return; // Drive 요청은 건드리지 않는다
  const heavy = /\/(models|vendor)\//.test(u.pathname);
  e.respondWith((async () => {
    const cache = await caches.open(heavy ? HEAVY : V);
    if (heavy) {
      const hit = await cache.match(e.request);
      if (hit) return hit;
    }
    try {
      const res = await (heavy ? fetch(e.request) : fetch(e.request, { cache: 'no-cache' })); // 앱 파일은 늘 새것인지 확인한다
      if (res.ok) e.waitUntil(cache.put(e.request, res.clone()));
      return res;
    } catch (err) {
      const hit = await cache.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
      throw err;
    }
  })());
});
