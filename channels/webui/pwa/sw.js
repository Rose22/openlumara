/* -- AI GENERATED CODE (Qwen3.8 Flash Next) :: (2026-11-10) harness:openlumara
   PWA service worker. The old one answered everything cache-first, so
   edited js/css and /ext-assets/ files could stay stale across reloads;
   this local app is inert without its server, so nothing is worth caching.
   Policy: same-origin GETs are force-revalidated ({ cache: 'no-cache' }
   - fresh bytes or a cheap 304), except ?v= builds and immutable font files,
   which are left to the browser's own HTTP cache. Cross-origin streams
   through untouched; non-GET (/api/) is never intercepted.
   pwa.py still substitutes {{VERSION}}/{{FILE_LIST}} but nothing uses them,
   so this worker never needs a version bump. */

var IMMUTABLE_PREFIXES = ['/assets/fonts/', '/assets/js/libs/katex/fonts/'];
// fonts.css lives beside the font files and is not immutable
var FONT_FILE = /\.(woff2?|ttf|otf)$/i;

self.addEventListener('install', function () {
    // take over immediately; no waiting for every tab to close
    self.skipWaiting();
});

self.addEventListener('activate', function (event) {
    event.waitUntil(
        // drop the old workers' caches, then claim open pages so the new
        // policy covers them right away (init.js reloads once on handover)
        caches.keys()
            .then(function (names) {
                return Promise.all(names.map(function (n) { return caches.delete(n); }));
            })
            .then(function () {
                return self.clients.claim();
            })
    );
});

self.addEventListener('fetch', function (event) {
    var req = event.request;
    if (req.method !== 'GET') return;
    var url;
    try {
        url = new URL(req.url);
    } catch (e) {
        return;
    }
    // cross-origin caching is its server's business; forcing modes here
    // breaks opaque responses
    if (url.origin !== self.location.origin) return;
    // no respondWith: the browser fetches these with its normal HTTP cache
    if (url.searchParams.has('v')) return;
    if (FONT_FILE.test(url.pathname) && IMMUTABLE_PREFIXES.some((p) => url.pathname.startsWith(p))) return;
    event.respondWith(fetch(req, { cache: 'no-cache' }));
});
