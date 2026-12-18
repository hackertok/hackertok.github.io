/*
 * HackerTok service worker — minimal, dependency-free offline app shell.
 *
 * Goal: an installed PWA cold-boots OFFLINE, serving the HTML shell + the current
 * build's hashed JS/CSS from cache. Third-party content (Algolia, Firebase RTDB
 * over wss://) is cross-origin and skipped entirely, so the feed/comments stay
 * live and Playwright's network mocks keep working.
 *
 * Hand-rolled rather than vite-plugin-pwa / Workbox: Vite already content-hashes
 * assets (new build = new URL = cache miss = fresh fetch), making Workbox's
 * revisioned precache manifest redundant, and nothing cross-origin is cached, so
 * its runtime strategies are non-goals. What remains is ~100 auditable,
 * zero-dependency lines. Registration is a bundled import (main.tsx), so the
 * hash-based CSP stays clean; `worker-src 'self'` (vite.config.js) authorizes it.
 *
 * Two caches: an install-time SHELL precache and a bounded RUNTIME cache for
 * hashed assets, FIFO-trimmed to MAX_RUNTIME_ENTRIES (never the offline shell's
 * own bundles) so stale chunks from prior deploys can't accumulate between
 * VERSION bumps.
 */

// Cache-schema version, NOT the app/GitHub release. Bump only when removing or
// renaming PRECACHE_URLS, changing the cache layout, or refreshing an unhashed
// precached file without other sw.js edits; additive PRECACHE_URLS changes and
// app-code releases update in place without discarding the existing offline
// shell. A bump renames the caches, so `activate` wipes the old ones.
const VERSION = 'v1';
const SHELL_CACHE = `hackertok-shell-${VERSION}`;
const RUNTIME_CACHE = `hackertok-runtime-${VERSION}`;
const CURRENT_CACHES = new Set([SHELL_CACHE, RUNTIME_CACHE]);
const OFFLINE_SHELL = '/index.html';

// Cap on cached same-origin assets. One build ships well under this, so the
// current shell always fits while stale entries from older deploys evict first.
const MAX_RUNTIME_ENTRIES = 64;

// How long a navigation waits on the network before falling back to the cached
// shell. Bounds "lie-fi" launches (connected but stalled) that would otherwise
// hang on the browser's own ~30–60s timeout. The request is not abandoned at the
// cutoff, so a late response can still refresh the shell for the next launch,
// but that's best-effort: Chromium cancels it once the cached shell is served.
const NETWORK_TIMEOUT_MS = 3000;

// Static shell precached up-front. The build's hashed JS/CSS can't be listed here
// (names are unknown at author time) — `install` parses them from the shell HTML
// instead, so the first visit alone is enough to boot offline.
const PRECACHE_URLS = [
  '/',
  OFFLINE_SHELL,
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/badge-96.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      // All-or-nothing, like Cache.addAll, but held in memory so the shell HTML
      // can wait for its bundles.
      const responses = await Promise.all(
        PRECACHE_URLS.map(async (url) => {
          const response = await fetch(url);
          if (!response.ok) throw new TypeError(`precache ${url}: ${response.status}`);
          return response;
        }),
      );
      const shell = await caches.open(SHELL_CACHE);

      // Precache this build's hashed bundles by parsing their /assets/* refs out of
      // the shell HTML. The SW doesn't control the first navigation, so those
      // requests never reach the fetch handler — without this they'd be cached only
      // on a later controlled load, defeating first-visit offline boot.
      // An update (a release that changes this file) installs into the same caches,
      // so it keeps a working offline shell over one whose bundles failed to
      // download. A first install has no shell to keep: it caches this one anyway
      // and leaves missing bundles to runtime caching.
      let adoptShell = true;
      try {
        await cacheShellAssets(await responses[PRECACHE_URLS.indexOf(OFFLINE_SHELL)].clone().text());
      } catch {
        adoptShell = !(await shell.match(OFFLINE_SHELL, { ignoreVary: true }));
      }
      await Promise.all(
        PRECACHE_URLS.map((url, i) =>
          adoptShell || (url !== '/' && url !== OFFLINE_SHELL) ? shell.put(url, responses[i]) : undefined,
        ),
      );

      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  // Drop caches from older versions, then take control of open clients.
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => !CURRENT_CACHES.has(key)).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

const assetsIn = (html) => new Set(Array.from(html.matchAll(/["'](\/assets\/[^"']+)["']/g), (m) => m[1]));

// The bundles the cached offline shell boots with.
async function offlineShellAssets() {
  const shell = await caches.match(OFFLINE_SHELL, { ignoreVary: true });
  return shell ? assetsIn(await shell.text()) : new Set();
}

// FIFO-trim the runtime cache, skipping the bundles in `keep`. Cache.keys()
// returns entries in insertion order, so deleting from the front evicts the
// oldest (least-recently-written) assets. A cache hit doesn't rewrite an entry,
// so a chunk that rarely changes (the rolldown runtime) stays the oldest entry
// while every shell still needs it.
async function trimCache(cache, maxEntries, keep) {
  const keys = await cache.keys();
  let excess = keys.length - maxEntries;
  for (const key of keys) {
    if (excess <= 0) break;
    if (keep.has(new URL(key.url).pathname)) continue;
    await cache.delete(key);
    excess -= 1;
  }
}

// Cache every /assets/* bundle a shell references that isn't cached yet. Rejects if
// any can't be fetched (addAll is all-or-nothing), so a shell is never adopted
// unless it can boot offline. Checks this version's runtime cache only: during a
// VERSION bump's install, the old caches still hold the bundles, but `activate`
// is about to delete them.
async function cacheShellAssets(html) {
  const assets = assetsIn(html);
  const runtime = await caches.open(RUNTIME_CACHE);
  const missing = [];
  for (const url of assets) {
    if (!(await runtime.match(url, { ignoreVary: true }))) missing.push(url);
  }
  if (!missing.length) return;
  await runtime.addAll(missing);
  // The current offline shell stays the fallback until this one replaces it.
  await trimCache(runtime, MAX_RUNTIME_ENTRIES, new Set([...assets, ...(await offlineShellAssets())]));
}

// Network-first navigation, bounded by NETWORK_TIMEOUT_MS, falling back to the
// cached shell. Online users get the freshest index.html (and its newest hashed
// bundles); offline / lie-fi users get the cached shell promptly.
async function navigate(event) {
  const { request } = event;
  // Revalidate rather than trust the HTTP cache: GitHub Pages' max-age=600 would
  // otherwise hand an offline launch a just-deployed index.html whose bundles
  // never downloaded (a blank screen) instead of the cached shell.
  const network = fetch(request, { cache: 'no-cache' });
  // A 5xx (a Pages/CDN outage) counts as a network failure, so a working cached
  // shell wins over an error page. 4xx passes through: unknown paths get Pages'
  // 404.html, which redirects to the hash route.
  const usable = network.then((response) => {
    if (response.status >= 500) throw new Error(`nav-${response.status}`);
    return response;
  });

  // Refresh the offline shell only from a genuine root navigation. GitHub Pages
  // answers unknown paths (e.g. a shared /item/123 deep link) with 404.html, so
  // caching a non-root document here would poison the shell. Only `/` is
  // guaranteed to be the real index.html.
  const refreshShell = (response) => {
    if (new URL(request.url).pathname !== '/' || !response.ok) return undefined;
    // Clone synchronously. On the success path refreshShell runs before
    // `return response`, so the copy is taken before the body is handed to the page.
    // Deferring the clone into the caches.open().then() would instead read it after
    // the body is already disturbed — clone() throws, the .catch() swallows it, and
    // the shell silently never refreshes (it would then stay pinned to an old build
    // across app-only deploys until its hashed bundles get evicted).
    const copy = response.clone();
    const html = response.clone();
    // Swap the shell only after every bundle it references is cached: the new HTML
    // can land before (or, on the timeout path, without) the page fetching its new
    // hashed bundles, and an offline launch of a shell whose bundles aren't cached
    // is a blank screen.
    return html
      .text()
      .then(cacheShellAssets)
      .then(() => caches.open(SHELL_CACHE))
      .then((cache) => cache.put(OFFLINE_SHELL, copy));
  };

  try {
    const response = await Promise.race([
      usable,
      new Promise((_, reject) => setTimeout(() => reject(new Error('nav-timeout')), NETWORK_TIMEOUT_MS)),
    ]);
    event.waitUntil(Promise.resolve(refreshShell(response)).catch(() => {}));
    return response;
  } catch {
    // Timed out, the network failed, or the server returned a 5xx. Serve the cached
    // shell if we have one; on a brand-new install whose precache hasn't landed yet,
    // fall through to the still-running network request (a 5xx page included).
    const cached =
      (await caches.match(OFFLINE_SHELL, { ignoreVary: true })) || (await caches.match('/', { ignoreVary: true }));
    if (!cached) return network;
    // Keep the slow request alive: a late success can still refresh the shell for
    // the next launch. Swallow its rejection (offline) to avoid an unhandled rejection.
    event.waitUntil(
      network
        .then((response) => refreshShell(response))
        .catch(() => {}),
    );
    return cached;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Never touch non-GET or cross-origin (Algolia / Firebase / external links):
  // let them hit the network (and any Playwright route mocks) untouched.
  if (request.method !== 'GET') return;
  if (new URL(request.url).origin !== self.location.origin) return;

  // Navigations: see navigate() (network-first + cached-shell fallback).
  if (request.mode === 'navigate') {
    event.respondWith(navigate(event));
    return;
  }

  // Same-origin static assets (hashed JS/CSS, icons, manifest): cache-first.
  // Content-hashing keeps a cached copy permanently fresh (a changed file ships a
  // new URL), and it skips GitHub Pages' max-age=600 revalidation every 10 min.
  // The read checks every cache, so precached shell assets stay pinned in
  // SHELL_CACHE until a VERSION bump. `ignoreVary` bridges a real mismatch: the
  // install precache stores plain SW Requests, but the browser's module requests
  // are `crossorigin`, and the asset's `Vary` differs by host (`vite preview` sends
  // `Vary: Origin`, GitHub Pages `Vary: Accept-Encoding`) — a strict match could
  // miss the precached bundle and fail offline. Hashed URLs are single-variant, so
  // ignoring Vary is safe.
  event.respondWith(
    caches.match(request, { ignoreVary: true }).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response && response.status === 200 && response.type === 'basic') {
          const copy = response.clone();
          // Swallow write failures (e.g. QuotaExceededError under storage
          // pressure): the response is already returned, so the cache write must
          // not surface as an unhandled extend-lifetime rejection.
          event.waitUntil(
            caches
              .open(RUNTIME_CACHE)
              .then((cache) =>
                cache
                  .put(request, copy)
                  .then(offlineShellAssets)
                  .then((keep) => trimCache(cache, MAX_RUNTIME_ENTRIES, keep)),
              )
              .catch(() => {}),
          );
        }
        return response;
      });
    }),
  );
});

// Stateless Web Push fallback for browsers that do not yet handle W3C
// Declarative Web Push ("web_push": 8030) natively (e.g. Chromium). Safari
// 18.4+/18.5+ and Firefox 162+ display declarative payloads directly without
// invoking this listener.
self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      let payload = null;
      try {
        payload = event.data?.json() ?? null;
      } catch {
        const text = typeof event.data?.text === 'function' ? event.data.text().trim() : '';
        if (text) payload = { notification: { title: 'HackerTok', body: text } };
      }
      const notification = payload?.notification ?? payload;
      const trimmedTitle = typeof notification?.title === 'string' ? notification.title.trim() : '';
      const title = trimmedTitle || 'HackerTok';
      const targetUrl =
        tryResolveSameOriginTarget(notification?.data?.url) ??
        tryResolveSameOriginTarget(notification?.navigate) ??
        `${self.location.origin}/#/`;

      await self.registration.showNotification(title, {
        body: typeof notification?.body === 'string' ? notification.body : undefined,
        icon: resolveSameOriginAsset(notification?.icon, '/icons/icon-192.png'),
        badge: resolveSameOriginAsset(notification?.badge, '/icons/badge-96.png'),
        tag: typeof notification?.tag === 'string' ? notification.tag : undefined,
        data: { url: targetUrl },
      });
    })(),
  );
});

const SAFE_ICON_PATH_RE = /^\/icons\/[A-Za-z0-9._-]+$/;

function resolveSameOriginAsset(rawUrl, fallbackPath) {
  if (typeof rawUrl === 'string' && rawUrl) {
    try {
      const parsed = new URL(rawUrl, self.location.origin);
      if (
        parsed.protocol === self.location.protocol &&
        parsed.origin === self.location.origin &&
        parsed.username === '' &&
        parsed.password === '' &&
        SAFE_ICON_PATH_RE.test(parsed.pathname)
      ) {
        return parsed.pathname;
      }
    } catch { /* fall through to fallback */ }
  }
  return fallbackPath;
}

function tryResolveSameOriginTarget(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl, self.location.origin);
    if (
      parsed.protocol === self.location.protocol &&
      parsed.origin === self.location.origin &&
      parsed.username === '' &&
      parsed.password === '' &&
      !parsed.pathname.startsWith('//')
    ) {
      return `${self.location.origin}${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch { /* invalid URL */ }
  return null;
}

function resolveSameOriginTarget(rawUrl) {
  return tryResolveSameOriginTarget(rawUrl) ?? `${self.location.origin}/#/`;
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = resolveSameOriginTarget(event.notification.data?.url);

  event.waitUntil(
    (async () => {
      // Only query controlled clients: WindowClient.navigate() always rejects
      // on uncontrolled clients, and focusing one would consume Chromium's
      // single window-interaction token before falling back to openWindow().
      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: false,
      });
      for (const client of windowClients) {
        if (new URL(client.url).origin !== self.location.origin) continue;
        if (typeof client.navigate === 'function') {
          try {
            // Focus BEFORE navigate(): Firefox Desktop enforces a 1,000 ms focus
            // window while network-first navigation can wait up to 3,000 ms, and
            // navigate() itself requires no user activation.
            if (typeof client.focus === 'function') {
              await client.focus().catch(() => {});
            }
            const navigated = await client.navigate(targetUrl);
            if (navigated) return;
          } catch {
            // Unnavigable/closed client — try remaining clients or openWindow.
          }
        }
      }
      await self.clients.openWindow(targetUrl);
    })(),
  );
});
