/* SMC Auto Analyzer - service worker (r57)
   Naikkan VERSION setiap deploy supaya cache lama dibuang dan index.html baru langsung dipakai. */
const VERSION = 'smc-hybrid-2';
const SHELL = ['./', 'index.html', 'manifest.json', 'favicon.ico', 'icon-192.png', 'icon-512.png', 'icon-512-maskable.png'];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(VERSION)
      .then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Data feed (Worker, Binance, Kraken, Tiingo, dll) dan WebSocket: jangan pernah di-cache / dicegat.
  if (url.origin !== self.location.origin) return;

  const isPage = req.mode === 'navigate' || url.pathname.endsWith('/index.html') || url.pathname.endsWith('/');
  if (isPage) {
    // Tampil dulu dari cache (langsung muncul), versi baru diunduh di belakang untuk pembukaan berikutnya.
    e.respondWith(caches.open(VERSION).then(async c => {
      const lama = await c.match(req, { ignoreSearch: true });
      const baru = fetch(req).then(r => { if (r && r.ok) return c.put(url.pathname, r.clone()).then(() => r); return r; });
      if (lama) { e.waitUntil(baru.catch(() => {})); return lama; }
      return baru.catch(() => c.match('index.html'));
    }));
    return;
  }
  // Aset statis: cache-first.
  e.respondWith(
    caches.match(req).then(m => m || fetch(req).then(r => {
      if (r && r.ok) { const cp = r.clone(); caches.open(VERSION).then(c => c.put(req, cp)); }
      return r;
    }))
  );
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then(cs => {
    for (const c of cs) if ('focus' in c) return c.focus();
    return self.clients.openWindow('./');
  }));
});
