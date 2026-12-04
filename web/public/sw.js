/*
 * Sovrel installable shell.
 *
 * Only the application shell and static build assets belong in this cache.
 * API, service preview, auth, SSE, WebSocket and media requests are never
 * intercepted, so the page keeps the Gateway's real failure behavior.
 *
 * Updates stay in the waiting state until the UI sends an explicit
 * `{ type: "SKIP_WAITING" }` message after user confirmation.
 */
const CACHE_PREFIX = "codex-hub-shell-";
const SHELL_VERSION = "v2";
const CACHE_NAME = `${CACHE_PREFIX}${SHELL_VERSION}`;
const SHELL_URLS = [
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-256.png",
  "/icons/icon-512.png",
];
const PROTECTED_PREFIXES = ["/api/", "/svc/", "/auth/", "/media/", "/hmr", "/ws"];
const STATIC_PREFIXES = ["/assets/", "/icons/"];
const STATIC_EXTENSION = /\.(?:js|css|svg|png|webp|woff2?|json|webmanifest)$/i;

const OFFLINE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="theme-color" content="#0f1114" />
    <title>Sovrel is offline</title>
  </head>
  <body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1114;color:#eef1f4;font:14px/1.5 'Segoe UI',sans-serif">
    <main style="max-width:420px;padding:24px;text-align:center">
      <h1 style="margin:0 0 8px;font-size:16px">Sovrel is offline</h1>
      <p style="margin:0;color:#c8ced4">The Gateway is unreachable. Reconnect to the Gateway, then reload this page. No cached session or approval data is being shown.</p>
    </main>
  </body>
</html>`;

function isProtected(pathname) {
  return PROTECTED_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function isProtectedRequest(request) {
  if (request.headers.has("authorization") || request.headers.has("range")) return true;
  if (request.headers.has("upgrade")) return true;
  const accept = (request.headers.get("accept") || "").toLowerCase();
  return accept.includes("text/event-stream");
}

function isCacheableAsset(url) {
  if (url.search) return false;
  return STATIC_PREFIXES.some((prefix) => url.pathname.startsWith(prefix)) &&
    STATIC_EXTENSION.test(url.pathname);
}

function isCacheableResponse(response) {
  if (!response || response.status !== 200 || response.redirected) return false;
  if (response.type === "opaque" || response.type === "opaqueredirect" || response.type === "error") {
    return false;
  }
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (/text\/event-stream|audio\/|video\/|multipart\/|application\/octet-stream/.test(contentType)) {
    return false;
  }
  return /text\/html|text\/css|javascript|application\/(?:manifest\+)?json|image\/png|image\/svg/.test(contentType);
}

async function fetchAndCache(cache, request, cacheKey) {
  const response = await fetch(request);
  if (isCacheableResponse(response)) {
    await cache.put(cacheKey, response.clone());
  }
  return response;
}

async function serveAsset(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    return await fetchAndCache(cache, request, request);
  } catch {
    return Response.error();
  }
}

async function serveNavigation(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (isCacheableResponse(response) && /text\/html/i.test(response.headers.get("content-type") || "")) {
      await cache.put("/index.html", response.clone());
    }
    return response;
  } catch {
    const shell = (await cache.match("/index.html")) || (await cache.match("/"));
    if (shell) return shell;
    return new Response(OFFLINE_HTML, {
      status: 503,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }
}

async function cacheStatic(cache, url) {
  try {
    const response = await fetch(url, { cache: "reload" });
    if (isCacheableResponse(response)) {
      await cache.put(url, response.clone());
      return response;
    }
  } catch {
    // A partial shell is still installable; navigation falls back below.
  }
  return null;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const index = await cacheStatic(cache, "/index.html");
      if (index) {
        await cache.put("/", index.clone());
        const html = await index.text();
        const assets = new Set();
        for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
          const asset = match[1];
          if (asset.startsWith("/") && /\.(?:js|css)$/i.test(asset)) assets.add(asset);
        }
        await Promise.all([...assets].map((url) => cacheStatic(cache, url)));
      }
      await Promise.all(SHELL_URLS.map((url) => cacheStatic(cache, url)));
    })(),
  );
});

self.addEventListener("message", (event) => {
  const data = event && event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "SKIP_WAITING") {
    const activation = Promise.resolve(self.skipWaiting?.());
    if (typeof event.waitUntil === "function") {
      event.waitUntil(activation);
    }
    return;
  }
  if (data.type === "GET_SHELL_VERSION") {
    const replyPort = (event.ports && event.ports[0]) || event.source;
    replyPort?.postMessage?.({
      type: "SHELL_VERSION",
      version: SHELL_VERSION,
      cacheName: CACHE_NAME,
    });
  }
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
          .map((name) => caches.delete(name)),
      );
      await self.clients?.claim?.();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== new URL(self.location.href).origin) return;
  if (isProtected(url.pathname)) return;
  if (isProtectedRequest(request)) return;
  if (request.mode === "navigate") {
    event.respondWith(serveNavigation(request));
    return;
  }
  if (isCacheableAsset(url)) {
    event.respondWith(serveAsset(request));
  }
});
