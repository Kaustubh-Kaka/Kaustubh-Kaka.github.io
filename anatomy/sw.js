// Offline cache for the anatomy viewer.
// Data blocks (.bin) and vendor code: cache first (the big, rarely changing part: repeat visits load from the device).
// Everything else (page, code, meta.json, descriptions): network first, so edits show at once; the cached copy is the
// offline fallback. When a dataset's meta.json changes (rebuild), that dataset's cached files are dropped.
const CACHE = 'anatomy-v1';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(/\.bin$/.test(url.pathname) || url.pathname.includes('/vendor/') ? cacheFirst(req) : networkFirst(req));
});
async function cacheFirst(req) {
  const c = await caches.open(CACHE), hit = await c.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) c.put(req, res.clone());
  return res;
}
async function networkFirst(req) {
  const c = await caches.open(CACHE);
  try {
    const res = await fetch(req);
    if (res.ok) {
      if (req.url.endsWith('/meta.json')) await dropStale(c, req, res.clone());
      await c.put(req, res.clone());
    }
    return res;
  } catch (err) {
    const hit = await c.match(req, { ignoreSearch: req.mode === 'navigate' });
    if (hit) return hit;
    throw err;
  }
}
async function dropStale(c, req, res) {
  const old = await c.match(req);
  if (!old || (await old.text()) === (await res.text())) return;
  const dir = req.url.slice(0, req.url.lastIndexOf('/') + 1);
  for (const k of await c.keys()) if (k.url.startsWith(dir)) await c.delete(k);
}
