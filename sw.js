// Lets the installed web app open without internet, or with gym wifi that barely works.
// - Pages: the newest version if it arrives within WAIT_MS, else the saved copy. The download goes
//   on in the background, so the next open has the new version.
// - A page is only saved (or shown instead of the saved copy) once every build file it needs is
//   saved too. Saving the page first left a new page without its code on slow wifi: nothing opened.
// - Build files (/_expo/static/, /assets/) have unique names per release, so a saved copy is always correct.
// - The app is saved during install, and older saved copies are only deleted once the new one
//   is complete, so there is always something to open offline.
// - If nothing at all is saved, a short offline page is shown instead of a browser error.
const CACHE_NAME = 'optiv-v4'; // app/+html.tsx uses the same name
// Was 3000; every open on bad wifi took that long. A release that needs longer shows on the next open.
const WAIT_MS = 1000;

const OFFLINE_HTML = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Optiv</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;
justify-content:center;background:#111;color:#eee;font:16px -apple-system,system-ui,sans-serif;
text-align:center;padding:24px;box-sizing:border-box}h1{color:#ae8625;font-size:20px;letter-spacing:2px}
button{margin-top:16px;padding:12px 20px;border:0;border-radius:10px;background:#ae8625;color:#111;
font-weight:700;font-size:15px}</style></head><body><div><h1>OPTIV</h1>
<p>Optiv needs an internet connection once to finish updating.<br>Connect and try again.</p>
<button onclick="location.reload()">Try again</button></div></body></html>`;

const BUILD_FILE = /\/(?:_expo\/static|assets)\/[^"'\s)]+/g;
const CODE_FILE = /\/_expo\/static\/js\/web\/entry-[^"'\s)]+/g;

/** Downloads in progress, so the page and the background save never fetch the same file twice. */
const downloads = new Map();

/** A build file: this release's saved copy, else an older cache's (copied over), else downloaded and saved. */
async function buildFile(cache, url) {
  const saved = await cache.match(url);
  if (saved) return saved;
  const older = await caches.match(url);
  if (older) {
    await cache.put(url, older.clone()).catch(() => undefined);
    return older;
  }
  if (!downloads.has(url)) {
    const download = fetch(url)
      .then(async (response) => {
        if (response.ok) await cache.put(url, response.clone()).catch(() => undefined); // e.g. storage full
        return response;
      })
      .finally(() => downloads.delete(url));
    downloads.set(url, download);
  }
  return (await downloads.get(url)).clone();
}

/** Saves a page after every build file it needs. Throws if one is missing, so the older copy stays. */
async function savePage(cache, path, response) {
  if (response.status >= 500) throw new Error('server error');
  const page = response.clone();
  const html = await response.clone().text();
  const files = [...new Set(html.match(BUILD_FILE) ?? [])];
  await Promise.all(
    files.map(async (file) => {
      await buildFile(cache, file);
      if (!(await cache.match(file))) throw new Error(`${file} could not be saved`);
    }),
  );
  if (response.ok && !response.redirected) {
    const before = path === '/' ? await cache.match('/') : undefined;
    await cache.put(path, page);
    if (path === '/') {
      await deleteOldCode(cache, html + (before ? await before.text() : ''));
      await deleteOldCachesIfReady();
    }
  }
  return response;
}

/**
 * Each release adds a code file of about 3 MB. Keeps the newest one and the one before (the open
 * page may still be loading it); deletes the rest, and saved pages that need them.
 */
async function deleteOldCode(cache, keepHtml) {
  const keep = new Set(keepHtml.match(CODE_FILE) ?? []);
  if (keep.size === 0) return;
  for (const request of await cache.keys()) {
    const path = new URL(request.url).pathname;
    if (path.match(CODE_FILE)) {
      if (!keep.has(path)) await cache.delete(request);
      continue;
    }
    const saved = await cache.match(request);
    if (!saved?.headers.get('Content-Type')?.includes('text/html')) continue;
    const needs = (await saved.text()).match(CODE_FILE) ?? [];
    if (needs.some((file) => !keep.has(file))) await cache.delete(request);
  }
}

async function saveApp() {
  const cache = await caches.open(CACHE_NAME);
  await savePage(cache, '/', await fetch('/', { cache: 'no-store' }));
}

self.addEventListener('install', (event) => {
  // If saving fails (e.g. offline), install still succeeds; the next page load saves it.
  event.waitUntil(saveApp().catch(() => undefined).then(() => self.skipWaiting()));
});

async function deleteOldCachesIfReady() {
  const cache = await caches.open(CACHE_NAME);
  if (!(await cache.match('/'))) return; // keep older copies until this one is usable
  const keys = await caches.keys();
  await Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)));
}

self.addEventListener('activate', (event) => {
  event.waitUntil(deleteOldCachesIfReady().then(() => self.clients.claim()));
});

function offlinePage() {
  return new Response(OFFLINE_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

// Built pages start the app by reusing the screen drawn into them ("hydrate"). The saved start
// page was drawn for "/", so when it stands in for another address (offline, e.g. a saved link to
// an exercise) that line is removed and the app draws the right screen from scratch. Reusing it
// gave React error #418. Same line as removed from the "not found" page in scripts/export-web.mjs.
const HYDRATE_FLAG = /<script[^>]*>globalThis\.__EXPO_ROUTER_HYDRATE__=true;<\/script>/g;

/** The saved copy of a page (this release's first), or the saved start page standing in for it. */
async function savedPage(cache, path) {
  const saved = (await cache.match(path)) || (await caches.match(path));
  if (saved) return saved;
  const start = (await cache.match('/')) || (await caches.match('/'));
  if (!start) return undefined;
  const html = (await start.text()).replace(HYDRATE_FLAG, '');
  return new Response(html, { headers: start.headers });
}

async function openPage(event) {
  const cache = await caches.open(CACHE_NAME);
  const path = new URL(event.request.url).pathname; // the built page is the same for every ?query
  const network = fetch(event.request);
  const complete = network.then((response) => savePage(cache, path, response));
  event.waitUntil(complete.catch(() => undefined));

  const saved = await savedPage(cache, path);
  if (!saved) return network.catch(offlinePage);
  const tooSlow = new Promise((resolve) => setTimeout(() => resolve(saved), WAIT_MS));
  return Promise.race([complete, tooSlow]).catch(() => saved);
}

/** Icons, manifest: newest first, saved copy when offline. */
async function networkFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response.ok && !response.redirected) await cache.put(request, response.clone()).catch(() => undefined);
    return response;
  } catch (error) {
    const saved = await caches.match(request);
    if (saved) return saved;
    throw error;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/sw.js') return;
  // A calendar file isn't a page: on slow wifi the saved start page would open instead.
  if (url.pathname.endsWith('.ics')) return;

  if (request.mode === 'navigate') event.respondWith(openPage(event));
  else if (url.pathname.startsWith('/_expo/static/') || url.pathname.startsWith('/assets/'))
    event.respondWith(caches.open(CACHE_NAME).then((cache) => buildFile(cache, url.pathname)));
  else event.respondWith(networkFirst(request));
});
