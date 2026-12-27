/*
 * Service worker for Netwatch Skygrid: the app opens without a network, can be
 * installed (Chrome wants a worker with a fetch handler), and can show
 * notifications (#82's notificationclick at the bottom).
 *
 * It keeps the app's own static files and nothing else. Never an /api answer,
 * a sign-in page or a map tile: an old position shown as live would mislead.
 *
 * A deploy must never be held back, nor leave an old index.html without its
 * files, so:
 *
 *  - A page is always fetched from the network first. The kept copy is used
 *    only when the server can't be reached.
 *  - Each build's files are kept together, in a cache named after their
 *    content. The build writes the list and that name in here
 *    (scripts/offlineShell.ts), so every new build is a new worker. It takes
 *    over only once it has every file; if one is missing (a deploy under way,
 *    a lost connection), the previous, complete set stays in use.
 *  - Nothing is added to a cache later on.
 *
 * TO SWITCH IT OFF: set OFFLINE_SHELL to false and deploy. Browsers look for a
 * new sw.js on every page load, past their own cache; this one then deletes
 * everything it kept and lets every request through untouched. Don't delete
 * this file or its registration instead: that leaves the old worker running.
 */
const OFFLINE_SHELL = true;

// Filled in by the build. On the dev server it stays empty, and the worker keeps nothing.
const SHELL = { version: "dev", files: [] };

const CACHE_PREFIX = "skygrid-shell-";
const CACHE = CACHE_PREFIX + SHELL.version;
const PAGES = ["/", "/privacy"];
const enabled = OFFLINE_SHELL && SHELL.files.length > 0;

/** Fetches one shell file, refusing anything that isn't that file. */
async function fetchShellFile(url) {
  // Files under /assets/ are named by their content, so the browser's own copy will do.
  const response = await fetch(url, { cache: url.startsWith("/assets/") ? "default" : "no-cache" });
  const isPage = (response.headers.get("content-type") ?? "").includes("text/html");
  // The server answers an unknown path with index.html, hence the type check.
  if (!response.ok || response.redirected || isPage !== PAGES.includes(url)) throw new Error(`offline shell: no ${url}`);
  return response;
}

/** Keeps this build's files, all of them or none. */
async function keepShell() {
  await caches.delete(CACHE);
  try {
    const responses = await Promise.all(SHELL.files.map(fetchShellFile));
    // With a deploy under way, the page can already be (or still be) another build's.
    for (const page of PAGES) {
      const html = await responses[SHELL.files.indexOf(page)].clone().text();
      const strays = (html.match(/\/assets\/[^"']+/g) ?? []).filter((asset) => !SHELL.files.includes(asset));
      if (strays.length > 0) throw new Error(`offline shell: ${page} is from another build`);
    }
    const cache = await caches.open(CACHE);
    await Promise.all(SHELL.files.map((url, i) => cache.put(url, responses[i])));
  } catch (error) {
    await caches.delete(CACHE);
    throw error; // the install fails and the worker in charge stays
  }
}

/** Deletes old shells, or all when switched off. The one just before stays: a page still open from it may yet ask for its files. */
async function dropOldShells() {
  const shells = (await caches.keys()).filter((name) => name.startsWith(CACHE_PREFIX));
  // Switched off, this build's own shell goes too: it may have been kept by the same build switched on.
  const drop = enabled ? shells.filter((name) => name !== CACHE).slice(0, -1) : shells;
  await Promise.all(drop.map((name) => caches.delete(name)));
}

self.addEventListener("install", (event) => {
  self.skipWaiting();
  if (enabled) event.waitUntil(keepShell());
});

self.addEventListener("activate", (event) => {
  // Take over open pages at once, so the install prompt can come on this visit.
  event.waitUntil(dropOldShells().then(() => self.clients.claim()));
});

/** Cloudflare, or the proxy in front of the app, saying it can't reach it. */
const isGatewayError = (status) => [502, 503, 504].includes(status) || (status >= 520 && status <= 530);

/** The server's page; the kept one only when the server can't be reached. */
async function openPage(request, path) {
  const kept = async () => (await caches.open(CACHE)).match(path);
  try {
    const response = await fetch(request);
    return isGatewayError(response.status) ? ((await kept()) ?? response) : response;
  } catch (error) {
    const page = await kept();
    if (page) return page;
    throw error;
  }
}

/** A file named by its content is the same wherever it comes from. */
async function openAsset(request) {
  return (await caches.match(request, { ignoreVary: true })) ?? fetch(request);
}

/** An icon or the manifest: the server's, or the kept one without a network. */
async function openOther(request) {
  try {
    return await fetch(request);
  } catch (error) {
    const kept = await caches.match(request, { ignoreVary: true });
    if (kept) return kept;
    throw error;
  }
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (!enabled || request.method !== "GET" || url.origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    if (PAGES.includes(url.pathname)) event.respondWith(openPage(request, url.pathname));
  } else if (url.pathname.startsWith("/assets/")) {
    event.respondWith(openAsset(request));
  } else if (SHELL.files.includes(url.pathname) && !PAGES.includes(url.pathname)) {
    event.respondWith(openOther(request));
  }
});

// #82's notification click: focus an existing tab if there is one.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client) return client.focus();
      }
      return self.clients.openWindow("/");
    }),
  );
});
