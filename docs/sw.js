const SHELL_CACHE_PREFIX = "hs-artifacts-shell-";
const SHELL_CACHE = `${SHELL_CACHE_PREFIX}v28`;
const SHARE_CACHE = "hs-artifacts-shared-v1";
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|bmp)$/i;

const QS_MANIFEST = "./qs_icons/manifest.json?v=8";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./scanner.js?v=37",
  "./dedupe.js?v=3",
  "./qs_icons/silhouettes.json?v=8",
  QS_MANIFEST,
  "./manifest.webmanifest",
  "./favicon.svg",
  "./icon-192.png",
  "./icon-512.png",
];

async function cacheShell() {
  const cache = await caches.open(SHELL_CACHE);
  await cache.addAll(SHELL_ASSETS);
  // The "Looking for" picker shows the icons of the QS-capable modules
  const { modules } = await (await cache.match(QS_MANIFEST)).json();
  await cache.addAll(modules.filter((m) => m.light_qs || m.dark_qs).map((m) => `./qs_icons/${m.icon}`));
}

self.addEventListener("install", (event) => {
  event.waitUntil(cacheShell().then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            // Only prune older versions of THIS app's caches (never touch other apps on the same origin)
            .filter((k) => (k.startsWith(SHELL_CACHE_PREFIX) && k !== SHELL_CACHE) || k === "hs-shared-files")
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

function inferImageMime(file) {
  if (file.type && file.type.startsWith("image/")) return file.type;
  const name = (file.name || "").toLowerCase();
  if (name.endsWith(".png")) return "image/png";
  if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg";
  if (name.endsWith(".webp")) return "image/webp";
  if (name.endsWith(".bmp")) return "image/bmp";
  return null;
}

async function handleShareTarget(request) {
  const scopeUrl = self.registration.scope;
  try {
    const formData = await request.formData();
    const candidates = formData.getAll("screenshots").filter((item) => item instanceof File && item.size > 0);
    const valid = [];
    for (const f of candidates) {
      const mime = inferImageMime(f);
      if (mime || IMAGE_EXT_RE.test(f.name || "")) {
        valid.push({ file: f, mime: mime || "image/png" });
      }
    }

    if (!valid.length) {
      return Response.redirect(new URL("./?share_error=no_images", scopeUrl).href, 303);
    }

    const batchId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const cache = await caches.open(SHARE_CACHE);

    // Prune abandoned shared batches older than 1 hour without touching concurrent active shares
    const cutoff = Date.now() - 60 * 60 * 1000;
    const existingKeys = await cache.keys();
    await Promise.all(
      existingKeys.map(async (req) => {
        const m = /\/shared-item\/(\d+)_/.exec(req.url);
        if (m && Number(m[1]) < cutoff) {
          await cache.delete(req);
        }
      })
    );

    for (let i = 0; i < valid.length; i++) {
      const { file, mime } = valid[i];
      const safeName = encodeURIComponent(file.name || `shared_${i + 1}.png`);
      const key = new URL(`./shared-item/${batchId}/${i}`, scopeUrl).href;
      await cache.put(
        key,
        new Response(file, {
          headers: {
            "Content-Type": mime,
            "X-Shared-Filename": safeName,
          },
        })
      );
    }

    return Response.redirect(new URL(`./?share_batch=${encodeURIComponent(batchId)}`, scopeUrl).href, 303);
  } catch (err) {
    console.warn("Share target handling failed:", err);
    return Response.redirect(new URL("./?share_error=failed", scopeUrl).href, 303);
  }
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  const scopePath = new URL(self.registration.scope).pathname;
  if (!url.pathname.startsWith(scopePath)) return;

  // Handle Android Web Share Target POSTs
  const sharePath = new URL("./share-target", self.registration.scope).pathname;
  if (event.request.method === "POST" && url.pathname === sharePath) {
    event.respondWith(handleShareTarget(event.request));
    return;
  }

  if (event.request.method !== "GET") return;

  // Never cache transient share-item URLs or query-string variants into SHELL_CACHE
  if (url.pathname.includes("/shared-item/")) return;

  // Network-first for in-scope GETs: always fresh when online, works offline via cache
  event.respondWith(
    fetch(event.request)
      .then((resp) => {
        if (resp && resp.ok && resp.type === "basic") {
          const clone = resp.clone();
          event.waitUntil(caches.open(SHELL_CACHE).then((cache) => cache.put(event.request, clone)));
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
