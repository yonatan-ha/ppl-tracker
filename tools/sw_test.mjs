/* Regression tests for sw.js — run with:  node tools/sw_test.mjs

   The worker is the one piece of this app that can fail silently and
   permanently. It once shipped a version that, if it happened to install
   within GitHub Pages' ten-minute cache window, filled its fresh cache with
   the PREVIOUS build, deleted the old cache, and then served that stale copy
   forever — while the app cheerfully reported "Update ready". A phone could
   sit on a months-old build with no way to tell from inside the app.

   These run sw.js against stubbed service-worker globals and assert the
   behaviours that prevent that. No browser, no dependencies. */
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import vm from 'node:vm';

const ROOT = path.join(path.dirname(url.fileURLToPath(import.meta.url)), '..');
const SW_PATH = path.join(ROOT, 'sw.js');
const SW_SRC = fs.readFileSync(SW_PATH, 'utf8');
const CACHE_NAME = (SW_SRC.match(/const CACHE = '([^']+)'/) || [])[1];
if (!CACHE_NAME) { console.error('could not read CACHE from sw.js'); process.exit(1); }
console.log('testing ' + CACHE_NAME);

let fails = 0;
const ok = (c, label, extra) => {
  console.log((c ? '  ok   ' : '  FAIL ') + label + (c || extra === undefined ? '' : '  -> ' + JSON.stringify(extra)));
  if (!c) fails++;
};

/* --- stubs --------------------------------------------------------------- */
class Res {
  constructor(body, { ok: okFlag = true, status = 200 } = {}) {
    this.body = body; this.ok = okFlag; this.status = status;
  }
  clone() { return new Res(this.body, { ok: this.ok, status: this.status }); }
  text() { return Promise.resolve(this.body); }
}

function makeEnv({ server, httpCache = {}, seedCache = null, offline = false, slow = false }) {
  const stores = new Map();                 // cacheName -> Map(url -> Res)
  if (seedCache) stores.set(seedCache.name, new Map(Object.entries(seedCache.files).map(([k, v]) => [k, new Res(v)])));

  const fetchLog = [];
  const norm = (u) => String(u).replace(/^\.\//, '/').replace('http://x', '');

  const caches = {
    open: async (name) => {
      if (!stores.has(name)) stores.set(name, new Map());
      const m = stores.get(name);
      return {
        put: async (req, res) => { m.set(norm(req.url || req), res); },
        // Exactly what the browser does: a plain fetch, which means the
        // ordinary HTTP cache is consulted. This is the whole bug.
        add: async (url) => { const r = await fetchStub(url); if (r.ok) m.set(norm(url), r); },
        match: async (req) => m.get(norm(req.url || req)) || undefined
      };
    },
    keys: async () => [...stores.keys()],
    delete: async (k) => stores.delete(k),
    match: async (req) => {
      for (const m of stores.values()) { const h = m.get(norm(req.url || req)); if (h) return h; }
      return undefined;
    }
  };

  const fetchStub = async (url, init = {}) => {
    const u = norm(url);
    fetchLog.push({ url: u, cache: init.cache });
    if (offline) throw new Error('offline');
    if (slow) return new Promise(() => {});                       // never settles
    // The browser's HTTP cache is only bypassed by reload / no-cache.
    const bypass = init.cache === 'reload' || init.cache === 'no-cache';
    const body = (!bypass && httpCache[u] !== undefined) ? httpCache[u] : server[u];
    if (body === undefined) return new Res('', { ok: false, status: 404 });
    return new Res(body);
  };

  const listeners = {};
  const self = {
    addEventListener: (k, fn) => { (listeners[k] = listeners[k] || []).push(fn); },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
    registration: { unregister: async () => {} },
    location: { origin: 'http://x' }
  };

  const ctx = vm.createContext({
    self, caches, fetch: fetchStub, location: self.location,
    URL, Response: { error: () => new Res('', { ok: false, status: 0 }) },
    setTimeout, clearTimeout, console, Promise
  });
  vm.runInContext(SW_SRC, ctx);

  const fire = async (name, event) => {
    for (const fn of listeners[name] || []) await fn(event);
  };
  return { fire, caches, stores, fetchLog, Res, norm };
}

const OLD = { '/js/store.js': "BUILD = 'old'", '/index.html': 'old-html', '/': 'old-html',
              '/icons/icon-192.png': 'oldpng' };
const NEW = { '/js/store.js': "BUILD = 'new'", '/index.html': 'new-html', '/': 'new-html',
              '/icons/icon-192.png': 'oldpng' };

const install = async (env) => {
  let done;
  await env.fire('install', { waitUntil: (p) => { done = p; } });
  await done;
};
const doFetch = async (env, url) => {
  let answer;
  await env.fire('fetch', {
    request: { method: 'GET', url: 'http://x' + url },
    respondWith: (p) => { answer = p; }
  });
  return (await answer).text();
};

/* --- 1. the exact bug: install while the HTTP cache still holds the old files */
console.log('\n1. install during the max-age window (the bug that stranded the phone)');
{
  // Server has the NEW build; the browser's HTTP cache still holds the OLD one.
  const env = makeEnv({ server: NEW, httpCache: OLD });
  await install(env);
  const cached = await (await env.caches.open(CACHE_NAME)).match('/js/store.js');
  ok((await cached.text()).includes('new'),
     'install bypasses the HTTP cache and stores the NEW file',
     await cached.text());
  const reloads = env.fetchLog.filter((f) => f.cache === 'reload').length;
  ok(reloads === env.fetchLog.length && reloads > 0,
     'every install fetch used cache:"reload"', env.fetchLog.slice(0, 3));
}

/* --- 2. a cache already poisoned with old files must heal --------------- */
console.log('\n2. a cache already poisoned with the old build heals itself');
{
  const env = makeEnv({
    server: NEW, httpCache: {},
    seedCache: { name: CACHE_NAME, files: { '/js/store.js': "BUILD = 'old'" } }
  });
  const got = await doFetch(env, '/js/store.js');
  ok(got.includes('new'), 'the network wins over the stale cached copy', got);
  const after = await (await env.caches.open(CACHE_NAME)).match('/js/store.js');
  ok((await after.text()).includes('new'), 'and the cache is corrected for next time');
}

/* --- 3. offline still works -------------------------------------------- */
console.log('\n3. offline falls back to the cache');
{
  const env = makeEnv({
    server: NEW, offline: true,
    seedCache: { name: CACHE_NAME, files: { '/js/store.js': "BUILD = 'new'", '/index.html': 'new-html' } }
  });
  ok((await doFetch(env, '/js/store.js')).includes('new'), 'cached code is served offline');
  ok((await doFetch(env, '/')).includes('new-html'), 'and the shell still loads offline');
}

/* --- 4. a slow network must not hang the launch ------------------------- */
console.log('\n4. a slow network falls back rather than hanging');
{
  const env = makeEnv({
    server: NEW, slow: true,
    seedCache: { name: CACHE_NAME, files: { '/js/store.js': "BUILD = 'cached'" } }
  });
  const t0 = Date.now();
  const got = await doFetch(env, '/js/store.js');
  const ms = Date.now() - t0;
  ok(got.includes('cached'), 'serves the cached copy', got);
  ok(ms >= 2400 && ms < 4000, `after the ${2500}ms timeout, not forever`, ms + 'ms');
}

/* --- 5. a 404 must not destroy a working offline copy ------------------- */
console.log('\n5. a server error does not throw away the offline copy');
{
  const env = makeEnv({
    server: {},                       // everything 404s
    seedCache: { name: CACHE_NAME, files: { '/js/store.js': "BUILD = 'cached'" } }
  });
  ok((await doFetch(env, '/js/store.js')).includes('cached'), 'cached copy survives a 404');
}

/* --- 6. code revalidates, static assets do not ------------------------- */
console.log('\n6. code revalidates every launch; icons do not');
{
  const env = makeEnv({ server: NEW, seedCache: { name: CACHE_NAME, files: NEW } });
  env.fetchLog.length = 0;
  await doFetch(env, '/js/store.js');
  ok(env.fetchLog.some((f) => f.cache === 'no-cache'), 'js revalidates with cache:"no-cache"', env.fetchLog);
  env.fetchLog.length = 0;
  await doFetch(env, '/icons/icon-192.png');
  ok(!env.fetchLog.some((f) => f.cache === 'no-cache'), 'the icon does not', env.fetchLog);
}

console.log(fails ? `\n${fails} FAILED\n` : '\nall passed\n');
process.exit(fails ? 1 : 0);
