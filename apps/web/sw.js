/* The build prepends CACHE_NAME and SHELL_FILES with exact public URLs and MIME types. */
const CACHE_PREFIX = "drop-app-shell-"; // Includes legacy versions so activation removes pre-CSP shells.
const INDEX = "/index.html";
const shellAssets = new Set(Object.keys(SHELL_FILES).filter((path) => path !== INDEX));
const shellRoute = /^\/(?:(?:favorites|quick-drop|settings|(?:folders|drops)\/[^/]+)\/?)?$/;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const entries = await Promise.all(Object.entries(SHELL_FILES).map(async ([path, type]) => {
      const url = new URL(path, self.location.origin);
      const response = await fetch(url, { cache: "no-store", redirect: "error" });
      const mime = response.headers.get("content-type")?.split(";")[0];
      if (response.status !== 200 || !type.test(mime ?? "")
        || response.headers.has("content-disposition")
        || /\bno-store\b/i.test(response.headers.get("cache-control") ?? "")) {
        throw new Error(`Could not install shell file: ${path}`);
      }
      return [url, response];
    }));
    const cache = await caches.open(CACHE_NAME);
    try {
      await Promise.all(entries.map(([url, response]) => cache.put(url.href, response)));
    } catch (error) {
      await caches.delete(CACHE_NAME);
      throw error;
    }
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
      .map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

async function cached(path) {
  const cache = await caches.open(CACHE_NAME);
  return cache.match(new URL(path, self.location.origin).href);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || request.headers.has("range")) return;

  // Only known document routes receive an offline fallback. No runtime responses enter this cache.
  if (request.mode === "navigate" && shellRoute.test(url.pathname)) {
    event.respondWith(fetch(request).catch(async (error) => {
      const offlineShell = await cached(INDEX);
      if (offlineShell) return offlineShell;
      throw error;
    }));
  } else if (!url.search && shellAssets.has(url.pathname)) {
    event.respondWith(cached(url.pathname).catch(() => undefined)
      .then((response) => response ?? fetch(request)));
  }
});
