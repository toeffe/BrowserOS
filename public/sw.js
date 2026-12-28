// NovaOS service worker — registered by production builds only (the gate in
// src/main.ts keys on the build mode, so the e2e `--mode test` builds never
// install it). Three jobs, per docs/INTEGRATION_PLAN.md §2.1:
//
//  1. Offline resilience: same-origin app assets are served cache-first from
//     a versioned cache; HTML is network-first with the cached copy as the
//     offline fallback. Caches from older versions are deleted on activate.
//  2. Cross-origin isolation: GitHub Pages cannot send COOP/COEP headers, so
//     the worker adds them to every response it serves — including the
//     Tetris frame's document. The page reloads once after the first install
//     (guarded by sessionStorage in main.ts) so the document itself boots
//     under isolation.
//  3. Hands off everything else: model files under /models/ are never cached
//     (the engines stream and verify them themselves), and Range or non-GET
//     requests go straight to the network.

const CACHE_VERSION = 'v1';
const ASSET_CACHE = `novaos-assets-${CACHE_VERSION}`;
const HTML_CACHE = `novaos-html-${CACHE_VERSION}`;
const LIVE_CACHES = [ASSET_CACHE, HTML_CACHE];
const MODEL_PATH_PREFIX = '/models/';

const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

self.addEventListener('install', () => {
  // No precache list: models must never be cached here, and the shell is
  // small enough to fill the caches on first use.
  void self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      await self.clients.claim();
      // Drop caches from older versions of this worker.
      const names = await caches.keys();
      await Promise.all(
        names.filter((name) => !LIVE_CACHES.includes(name)).map((name) => caches.delete(name)),
      );
      // Tell every controlled page that isolation headers are now in play;
      // the page-side guard reloads at most once per tab, never in a loop.
      const pages = await self.clients.matchAll({ type: 'window' });
      for (const page of pages) {
        page.postMessage({ type: 'novaos-sw-ready' });
      }
    })(),
  );
});

/** Re-wrap a response with the isolation headers (GitHub Pages sends none). */
function withIsolation(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(ISOLATION_HEADERS)) headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return; // POSTs and friends go to the network
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // never touch cross-origin
  if (url.pathname.startsWith(MODEL_PATH_PREFIX)) return; // models: engines handle them
  if (request.headers.has('range')) return; // Range requests must hit the network

  const isHtml = request.mode === 'navigate';
  event.respondWith(
    (async () => {
      const cache = await caches.open(isHtml ? HTML_CACHE : ASSET_CACHE);
      if (isHtml) {
        // Network-first: a fresh document when online, the cached shell
        // when the network fails.
        try {
          const fresh = await fetch(request);
          if (fresh.ok) await cache.put(request, withIsolation(fresh.clone()));
          return withIsolation(fresh);
        } catch {
          const cached = await cache.match(request);
          if (cached === undefined) throw new Error('offline and no cached copy');
          return withIsolation(cached);
        }
      }
      // Cache-first for app assets.
      const cached = await cache.match(request);
      if (cached !== undefined) return withIsolation(cached);
      const fresh = await fetch(request);
      if (fresh.ok) await cache.put(request, withIsolation(fresh.clone()));
      return withIsolation(fresh);
    })(),
  );
});
