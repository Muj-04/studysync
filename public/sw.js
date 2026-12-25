const CACHE = 'studysync-v3'; // v3: adds the offline page

// Shown when a page cannot be loaded (no connection). It has to be cached at
// install time: it is needed exactly when nothing can be fetched.
const OFFLINE_PAGE = '/offline.html';

const PRECACHE = ['/manifest.json', '/icon-192.png', '/icon-512.png', OFFLINE_PAGE];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(PRECACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Only handle same-origin requests; skip Next.js internals and API routes
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/_next/') || url.pathname.startsWith('/api/') || url.pathname.startsWith('/monitoring')) return;

  // Cache-first for static assets (images, fonts, icons)
  if (/\.(png|ico|svg|webp|woff2?|ttf|otf)$/.test(url.pathname)) {
    e.respondWith(
      caches.match(req).then((hit) => hit ?? fetch(req).then((res) => {
        if (res.ok) caches.open(CACHE).then((c) => c.put(req, res.clone()));
        return res;
      }))
    );
    return;
  }

  // Pages always come from the network. Without a connection, show the
  // offline page instead of the browser's error screen. (Before, this fell back
  // to a cached "/", which was never cached.)
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).catch(() =>
        caches.match(OFFLINE_PAGE).then((page) => page ?? Response.error())
      )
    );
  }
});
