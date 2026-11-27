const CACHE_NAME = "caderno-pwa-v3";
const CORE_ASSETS = ["/", "/manifest.webmanifest", "/icon-192.png", "/apple-touch-icon.png"];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const page = await fetch("/", { cache: "reload" });
    if (!page.ok) throw new Error("Caderno app shell unavailable");
    const html = await page.clone().text();
    const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
    await cache.addAll(assets);
    await cache.addAll(CORE_ASSETS.slice(1));
    await cache.put("/", page);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(
    keys.filter((key) => key.startsWith("caderno-pwa-") && key !== CACHE_NAME).map((key) => caches.delete(key)),
  )).then(() => self.clients.claim()));
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin ||
      /^\/(?:v1\/|healthz|\.well-known\/)/.test(url.pathname)) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    if (event.request.mode === "navigate") {
      try {
        const response = await fetch(event.request);
        if (response.ok && url.pathname === "/") await cache.put("/", response.clone());
        return response;
      } catch {
        return (await cache.match("/")) ?? Response.error();
      }
    }
    // Assets are same-origin and content-addressed. The module script sends an Origin
    // header that can differ from the precache request, even with identical content.
    const hit = await cache.match(event.request, { ignoreVary: true });
    if (hit) return hit;
    const response = await fetch(event.request);
    if (response.ok && url.pathname.startsWith("/assets/")) await cache.put(event.request, response.clone());
    return response;
  })());
});
