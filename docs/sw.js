const SHELL_CACHE = "hs-artifacts-shell-v1";
const SHARE_CACHE = "hs-shared-files";

const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./scanner.js?v=13",
  "./qs_icons/silhouettes.json?v=7",
  "./manifest.webmanifest",
  "./favicon.svg",
  "./icon-192.png",
  "./icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== SHELL_CACHE && k !== SHARE_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    const files = formData.getAll("screenshots").filter((item) => item instanceof File && item.size > 0);
    const cache = await caches.open(SHARE_CACHE);
    // Clear any leftover shared items from an abandoned previous share
    const oldKeys = await cache.keys();
    await Promise.all(oldKeys.map((k) => cache.delete(k)));

    const stamp = Date.now();
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const safeName = encodeURIComponent(f.name || `shared_${i + 1}.png`);
      const key = new URL(`./shared-item/${stamp}_${i}`, self.registration.scope).href;
      await cache.put(
        key,
        new Response(f, {
          headers: {
            "Content-Type": f.type || "image/png",
            "X-Shared-Filename": safeName,
          },
        })
      );
    }
  } catch (err) {
    console.warn("Share target handling failed:", err);
  }
  const redirectUrl = new URL("./?shared=1", self.registration.scope).href;
  return Response.redirect(redirectUrl, 303);
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // Handle Android Web Share Target POSTs
  const sharePath = new URL("./share-target", self.registration.scope).pathname;
  if (event.request.method === "POST" && url.pathname === sharePath) {
    event.respondWith(handleShareTarget(event.request));
    return;
  }

  if (event.request.method !== "GET") return;

  // Network-first for same-origin GETs: always fresh when online, works offline via cache
  event.respondWith(
    fetch(event.request)
      .then((resp) => {
        if (resp && resp.ok && resp.type === "basic") {
          const clone = resp.clone();
          caches.open(SHELL_CACHE).then((cache) => cache.put(event.request, clone));
        }
        return resp;
      })
      .catch(async () => {
        const cached = await caches.match(event.request);
        if (cached) return cached;
        if (event.request.mode === "navigate") {
          return caches.match("./index.html");
        }
        return new Response("Offline", { status: 503, statusText: "Offline" });
      })
  );
});
