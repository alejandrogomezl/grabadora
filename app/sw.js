// Funciona sin conexión: la app se sirve desde caché y se actualiza en segundo plano
const CACHE = "grabadora-v11";
const SHELL = ["./", "index.html", "style.css", "app.js", "ble.js", "adpcm.js", "opus.js", "ai.js", "manifest.webmanifest", "icon-192.png", "icon-512.png"];

self.addEventListener("install", e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener("activate", e => e.waitUntil(
  caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));

self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (url.origin === location.origin && url.pathname.startsWith("/api/")) return;  // datos: siempre a la red
  const cacheable = e.request.method === "GET" &&
    (url.origin === location.origin || url.hostname === "cdn.jsdelivr.net" || url.hostname === "cdnjs.cloudflare.com");
  if (!cacheable) return;
  e.respondWith(caches.open(CACHE).then(async cache => {
    const cached = await cache.match(e.request, { ignoreSearch: url.origin === location.origin });
    const network = fetch(e.request).then(r => { if (r.ok) cache.put(e.request, r.clone()); return r; }).catch(() => cached);
    return cached || network;
  }));
});
