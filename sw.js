// Stokar & StokarS | Lightweight Service Worker for PWA Installability
const CACHE_NAME = 'stokar-shell-v22';
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/icon.svg',
  '/manifest.webmanifest',
  '/superadmin',
  '/icon-superadmin.svg',
  '/manifest-superadmin.webmanifest'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then((c) => c.addAll(SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Never intercept Supabase or third-party API calls
  if (url.origin !== self.location.origin) return;

  // Network-first with cache fallback so updates always appear immediately
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, clone));
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
