/* PPL Workout Tracker — offline shell cache.

   This file used to be cache-first, and it had a bug that could strand a phone
   on an old build permanently.

   `cache.add(url)` fetches through the browser's ordinary HTTP cache. GitHub
   Pages serves this app with `Cache-Control: max-age=600`, so a worker that
   installs within ten minutes of those files having been fetched gets the *old*
   bytes handed to it, stores them in its brand-new cache, deletes the previous
   cache on activate, and then — being cache-first — serves that stale copy
   forever. Meanwhile the page has already announced "Update ready", because an
   update genuinely was found. The app says it updated and never does.

   Two changes make that impossible:

     install   fetches with cache:'reload', which bypasses the HTTP cache, so a
               new cache can only ever be filled with genuinely fresh bytes.
     fetch     revalidates code against the server instead of trusting the
               cache, falling back to the cache only when the network is slow
               or gone. Even a poisoned cache now heals itself on next launch.

   Bump CACHE on every ship — tools/release.py does it for you. */

const CACHE = 'ppl-shell-v15';

/* How long to wait for the network before falling back to the cache. Being
   offline rejects immediately, so this only bites on a genuinely slow
   connection — a gym basement, not a plane. */
const NET_TIMEOUT = 2500;

const SHELL = [
  './',
  './index.html',
  './styles.css',
  './fonts.css',
  './manifest.webmanifest',
  './js/app.js',
  './js/storage.js',
  './js/store.js',
  './js/ui.js',
  './js/charts.js',
  './js/calendar.js',
  './js/session.js',
  './js/editor.js',
  './js/templates.js',
  './js/stats.js',
  './js/settings.js',
  './js/machines.js',
  './js/exercises.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    // Individually, so one missing file can't fail the whole install — and
    // always with cache:'reload', so none of them can come from the HTTP cache.
    await Promise.all(SHELL.map(async (u) => {
      try {
        const res = await fetch(u, { cache: 'reload' });
        if (res && res.ok) await c.put(u, res);
      } catch (err) { /* offline or 404: the fetch handler copes */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/* The app's own code, as opposed to things that don't change between builds. */
function isCode(url) {
  return url.pathname.endsWith('/') ||
         /\.(html|js|css|webmanifest)$/.test(url.pathname);
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch (err) { return; }
  if (url.origin !== location.origin) return;

  e.respondWith(isCode(url) ? codeFirst(req, url) : assetFirst(req));
});

/* Code: ask the server every time, but conditionally. An unchanged file is a
   304 and a few bytes, so this is nearly free — and it means a deploy is never
   more than one launch away, which is the promise cache-first couldn't keep.

   Fetched by URL rather than by passing the Request through: a navigation
   Request can't be reconstructed with different options, and this handler only
   ever sees same-origin GETs. */
async function codeFirst(req, url) {
  try {
    const res = await withTimeout(fetch(url.href, { cache: 'no-cache', credentials: 'same-origin' }));
    if (res && res.ok) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
      return res;
    }
    // A 404 or a 5xx is no reason to throw away a working offline copy.
    return (await caches.match(req)) || res;
  } catch (err) {
    return (await caches.match(req)) ||
           (await caches.match('./index.html')) ||
           Response.error();
  }
}

/* Icons and anything else static: straight from the cache, refreshed quietly
   in the background. These don't change when the app does. */
async function assetFirst(req) {
  const hit = await caches.match(req);
  const fresh = fetch(req).then((res) => {
    if (res && res.ok) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
    }
    return res;
  }).catch(() => hit);
  return hit || fresh;
}

function withTimeout(promise, ms = NET_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('slow network')), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

/* Let the page ask for a clean slate — see "Force update" in Settings. */
self.addEventListener('message', (e) => {
  if (!e.data || e.data.type !== 'reinstall') return;
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => caches.delete(k)));
    await self.registration.unregister();
  })());
});
