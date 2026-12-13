// Remix Nexus service worker
// Pages and files are fetched live first, so website updates show in the app automatically.
// If there is no internet (or the server is slow to wake up), the last saved copy is shown instead.

const CACHE_NAME = "remix-nexus-v2";
const NETWORK_TIMEOUT = 4000; // milliseconds to wait before falling back to the saved copy

// Saved when the service worker installs. Add more page paths here if you want them ready offline.
const PRECACHE = ["/", "/offline.html", "/manifest.json"];


self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(PRECACHE.map((url) => cache.add(url).catch(() => {})))
    )
  );

  self.skipWaiting();
});


self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
    )
  );

  self.clients.claim();
});


self.addEventListener("fetch", (e) => {
  const request = e.request;
  const url = new URL(request.url);

  // Only handle normal page and file requests from your own website.
  // Chat, login, calls, uploads and other live data always go straight to the network.
  if (request.method !== "GET") return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;
  if (url.pathname.startsWith("/socket.io/")) return;

  // Videos and partial (range) downloads are never cached: leave them to the browser.
  if (request.headers.has("range") || /\.(mp4|webm)$/i.test(url.pathname)) return;

  // Scripts, styles, images and fonts: show the saved copy instantly, refresh it in the background.
  if (/\.(js|css|png|jpe?g|webp|gif|ico|woff2?)$/i.test(url.pathname)) {
    e.respondWith(staleWhileRevalidate(request));
    return;
  }

  // Pages: always try the live version first so updates show right away.
  e.respondWith(networkFirst(request));
});


async function networkFirst(request) {
  const cache = await caches.open(CACHE_NAME);

  // Start the live request. When it finishes, keep a fresh copy for offline use.
  const live = fetch(request).then((response) => {
    if (response && response.status === 200) cache.put(request, response.clone());
    return response;
  });

  try {
    // Wait for the live response, but not forever (Render can be slow to wake up).
    return await withTimeout(live, NETWORK_TIMEOUT);
  } catch (error) {
    const saved = await cache.match(request, { ignoreSearch: true });
    if (saved) return saved;

    // Nothing saved for this exact request: if it is a page, wait for the live request or show the offline page.
    if (request.mode === "navigate") {
      try {
        return await live;
      } catch (err) {
        return (await cache.match("/offline.html")) || Response.error();
      }
    }

    return Response.error();
  }
}


async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE_NAME);
  const saved = await cache.match(request);
  const live = fetch(request).then((response) => {
    if (response && response.status === 200) cache.put(request, response.clone());
    return response;
  }).catch(() => null);

  if (saved) return saved;
  return (await live) || Response.error();
}


function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);

    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
}
