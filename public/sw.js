// PTTube service worker: keeps the app shell available offline. It never touches /api/* (search, streams, media),
// so videos and data are always live. Bump V to force every device to drop the old cached shell.
const V = 'pttube-shell-v1';
const SHELL = ['/', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('pttube-shell') && k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const u = new URL(r.url);
  if (u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  if (r.mode === 'navigate') {            // page: network first (always the newest), cached copy when offline
    e.respondWith(fetch(r).then((res) => { if (res.status === 200) { const cp = res.clone(); caches.open(V).then((c) => c.put('/', cp)); } return res; })
      .catch(() => caches.match('/').then((m) => m || new Response('PTTube is offline and has no saved copy yet.', { status: 503, headers: { 'content-type': 'text/plain' } }))));
    return;
  }
  e.respondWith(caches.match(r).then((hit) => hit || fetch(r).then((res) => { if (res.status === 200) { const cp = res.clone(); caches.open(V).then((c) => c.put(r, cp)); } return res; })));
});
