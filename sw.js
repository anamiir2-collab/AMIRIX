/* =========================================================================
   sw.js — Service Worker: offline-first app shell for GitHub Pages
   - precaches every static asset (works from any sub-path: relative URLs)
   - stale-while-revalidate for same-origin assets
   - network-first with cache fallback for navigations (SPA shell)
   ========================================================================= */
'use strict';

const CACHE = 'amirix-v83-unified-backup';

const PRECACHE = [
  './',
  './index.html',
  './manifest.json',
  './assets/icons/amirix-mark.svg',
  './css/style.css?v=v81-upgrade',
  './css/auth-ui.css?v=v82-login-compact',
  './css/monthly-loading.css?v=v81-upgrade',
  './css/monthly-production.css?v=v81-upgrade',
  './css/print.css?v=v81-upgrade',
  './assets/fonts/cairo-arabic.woff2',
  './assets/fonts/cairo-latin.woff2',
  './assets/fonts/cairo-latin-ext.woff2',
  './js/calculations.js?v=v81-upgrade',
  './js/cloud-config.js?v=v81-upgrade',
  './js/database.js?v=v81-upgrade',
  './js/permissions.js?v=v81-upgrade',
  './js/cloud.js?v=v82-login-compact',
  './js/ui.js?v=v81-upgrade',
  './js/table-filters.js?v=v81-upgrade',
  './js/transactions.js?v=v81-upgrade',
  './js/excel.js?v=v81-upgrade',
  './js/app.js?v=v81-upgrade',
  './js/users.js?v=v81-upgrade',
  './js/user-management.js?v=v81-upgrade',
  './js/datamigration.js?v=v81-upgrade',
  './js/rolls.js?v=v81-upgrade',
  './js/inventory.js?v=v81-upgrade',
  './js/quality-issues.js?v=v81-upgrade',
  './js/monthly-loading.js?v=v81-upgrade',
  './js/issuedocs.js?v=v81-upgrade',
  './js/reservations.js?v=v81-upgrade',
  './js/daily-production.js?v=v81-upgrade',
  './js/monthly-production.js?v=v81-upgrade',
  './js/daily-production-comparison.js?v=v81-upgrade',
  './js/monthly-outlog.js?v=v81-upgrade',
  './js/reservations-print.js?v=v81-upgrade',
  './js/customer-profiles.js?v=v81-upgrade',
  './js/reports.js?v=v81-upgrade',
  './js/backup.js?v=v83-unified-backup',
  './vendor/xlsx.full.min.js',
  './vendor/chart.umd.min.js',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './assets/icons/icon-maskable-192.png',
  './assets/icons/icon-maskable-512.png',
  './assets/icons/apple-touch-icon.png',
  './assets/icons/favicon-64.png',
];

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
  if (url.origin !== location.origin) return;

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('./index.html', copy));
          return res;
        })
        .catch(() => caches.match('./index.html').then((r) => r || caches.match('./')))
    );
    return;
  }

  e.respondWith(
    caches.match(req).then((cached) => {
      const refresh = fetch(req)
        .then((res) => {
          if (res && res.status === 200 && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => cached);
      return cached || refresh;
    })
  );
});

self.addEventListener('message', (e) => {
  if (e.data === 'SKIP_WAITING') self.skipWaiting();
});
