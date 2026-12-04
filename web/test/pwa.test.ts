import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { unreachableGatewayMessage } from "../src/lib/offlineShell";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, "../public");
const manifest = JSON.parse(fs.readFileSync(path.join(publicDir, "manifest.webmanifest"), "utf8"));

function pngSize(file: string): { width: number; height: number } {
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.subarray(1, 4).toString("ascii"), "PNG");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

test("manifest declares an installable standalone shell", () => {
  assert.equal(manifest.name, "Sovrel");
  assert.equal(manifest.short_name, "Sovrel");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.display, "standalone");
  assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
  assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i);
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0, "icons are required");
  const sizes = new Set(manifest.icons.map((icon: { sizes: string }) => icon.sizes));
  assert.ok(sizes.has("192x192"));
  assert.ok(sizes.has("256x256"));
  assert.ok(sizes.has("512x512"));
});

test("manifest icons are project PNGs with matching dimensions", () => {
  for (const icon of manifest.icons) {
    const file = path.join(publicDir, icon.src.replace(/^\//, ""));
    const { width, height } = pngSize(file);
    assert.equal(`${width}x${height}`, icon.sizes);
    assert.equal(icon.type, "image/png");
  }
});

test("offline boot copy names the unavailable Gateway instead of fake data", () => {
  assert.equal(
    unreachableGatewayMessage(new TypeError("Failed to fetch"), false),
    "You are offline. Reconnect to the Gateway, then retry.",
  );
  assert.equal(
    unreachableGatewayMessage(new TypeError("Failed to fetch"), true),
    "The Gateway is unreachable. Check the connection, then retry.",
  );
  assert.equal(unreachableGatewayMessage(new Error("boom"), true), null);
});

interface FetchEventLike {
  request: { method: string; url: string; mode: string; headers: Headers };
  responded: boolean;
  response?: Promise<Response>;
  respondWith(response: Promise<Response>): void;
}

function loadServiceWorker(fetchImpl: (input: string | { url: string }) => Promise<Response>) {
  const listeners: Record<string, (event: unknown) => void> = {};
  const stores = new Map<string, Map<string, Response>>();
  let skipWaitingCalls = 0;
  let claimCalls = 0;
  const store = (name: string) => {
    let entries = stores.get(name);
    if (!entries) {
      entries = new Map();
      stores.set(name, entries);
    }
    const keyOf = (request: string | { url: string }) =>
      typeof request === "string" ? request : request.url;
    return {
      match: async (request: string | { url: string }) => entries.get(keyOf(request)),
      put: async (request: string | { url: string }, response: Response) => {
        entries.set(keyOf(request), response);
      },
      addAll: async () => undefined,
    };
  };
  const caches = {
    open: async (name: string) => store(name),
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
  };
  const self = {
    location: { href: "https://hub.test/sw.js" },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners[type] = listener;
    },
    skipWaiting: async () => {
      skipWaitingCalls += 1;
    },
    clients: {
      claim: async () => {
        claimCalls += 1;
      },
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(publicDir, "sw.js"), "utf8"), {
    self,
    caches,
    fetch: fetchImpl,
    Response,
    URL,
    Promise,
  });
  return {
    listeners,
    stores,
    getSkipWaitingCalls: () => skipWaitingCalls,
    getClaimCalls: () => claimCalls,
  };
}

function request(url: string, mode = "same-origin") {
  return { method: "GET", url, mode, headers: new Headers() };
}

function fetchEvent(url: string, mode = "same-origin"): FetchEventLike {
  return {
    request: request(url, mode),
    responded: false,
    respondWith(response) {
      this.responded = true;
      this.response = response;
    },
  };
}

async function dispatchHandler(listener: (event: FetchEventLike) => void, event: FetchEventLike) {
  listener(event);
  if (!event.response) return event;
  await event.response;
  return event;
}

test("service worker never intercepts API, service, auth, or media requests", async () => {
  const calls: string[] = [];
  const { listeners, stores } = loadServiceWorker(async (input) => {
    calls.push(typeof input === "string" ? input : input.url);
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });
  const handle = listeners.fetch;
  assert.ok(handle, "fetch listener is registered");

  for (const url of [
    "https://hub.test/api/me",
    "https://hub.test/api/sessions/events",
    "https://hub.test/svc/abc/",
    "https://hub.test/auth/login",
    "https://hub.test/media/shot.png",
  ]) {
    const event = fetchEvent(url);
    handle(event);
    assert.equal(event.response, undefined);
  }
  assert.deepEqual(calls, []);
  assert.equal(stores.size, 0);
});

test("service worker caches static build assets but not responses outside the shell", async () => {
  const calls: string[] = [];
  const { listeners, stores } = loadServiceWorker(async (input) => {
    const url = typeof input === "string" ? input : input.url;
    calls.push(url);
    return new Response("body {}", {
      status: 200,
      headers: { "content-type": "text/javascript" },
    });
  });
  const event = fetchEvent("https://hub.test/assets/app.js");
  await dispatchHandler(listeners.fetch, event);
  assert.equal(event.responded, true);
  assert.equal(await (await event.response!).text(), "body {}");
  assert.deepEqual(calls, ["https://hub.test/assets/app.js"]);
  const entries = stores.get("codex-hub-shell-v2");
  assert.ok(entries?.has("https://hub.test/assets/app.js"));
});

test("service worker install precaches the shell without auto-skipping waiting", async () => {
  const html =
    '<!doctype html><script type="module" src="/assets/index-a.js"></script>' +
    '<link rel="stylesheet" href="/assets/index-a.css">';
  const { listeners, stores, getSkipWaitingCalls } = loadServiceWorker(async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === "/index.html") {
      return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    }
    if (url === "/manifest.webmanifest") {
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/manifest+json" },
      });
    }
    return new Response("asset", { status: 200, headers: { "content-type": "image/png" } });
  });
  let install: Promise<void> = Promise.resolve();
  listeners.install({
    request: request("https://hub.test/sw.js"),
    responded: false,
    respondWith() {
      throw new Error("install must not respond");
    },
    waitUntil(promise: Promise<void>) {
      install = promise;
    },
  });
  await install;
  const entries = stores.get("codex-hub-shell-v2");
  assert.ok(entries?.has("/index.html"));
  assert.ok(entries?.has("/"));
  assert.ok(entries?.has("/assets/index-a.js"));
  assert.ok(entries?.has("/assets/index-a.css"));
  assert.ok(entries?.has("/manifest.webmanifest"));
  assert.equal(
    getSkipWaitingCalls(),
    0,
    "install must wait for explicit SKIP_WAITING confirmation from the UI",
  );

  let activation: Promise<void> = Promise.resolve();
  listeners.message({
    data: { type: "SKIP_WAITING" },
    waitUntil(promise: Promise<void>) {
      activation = promise;
    },
  });
  await activation;
  assert.equal(getSkipWaitingCalls(), 1);
});

test("service worker activate evicts stale shell cache versions and claims clients", async () => {
  const { listeners, stores, getClaimCalls } = loadServiceWorker(async () => new Response("ok"));
  stores.set("codex-hub-shell-v1", new Map([["/index.html", new Response("old")]]));
  stores.set("codex-hub-shell-v2", new Map([["/index.html", new Response("new")]]));
  stores.set("unrelated-cache", new Map([["/x", new Response("keep")]]));

  let activate: Promise<void> = Promise.resolve();
  listeners.activate({
    waitUntil(promise: Promise<void>) {
      activate = promise;
    },
  });
  await activate;

  assert.equal(stores.has("codex-hub-shell-v1"), false);
  assert.equal(stores.has("codex-hub-shell-v2"), true);
  assert.equal(stores.has("unrelated-cache"), true);
  assert.equal(getClaimCalls(), 1);
});

test("service worker never intercepts SSE, WebSocket upgrades, or write methods", () => {
  const calls: string[] = [];
  const { listeners } = loadServiceWorker(async (input) => {
    calls.push(typeof input === "string" ? input : input.url);
    return new Response("ok");
  });

  const sseEvent = fetchEvent("https://hub.test/assets/stream.js");
  sseEvent.request.headers.set("accept", "text/event-stream");
  listeners.fetch(sseEvent);
  assert.equal(sseEvent.responded, false);

  const wsEvent = fetchEvent("https://hub.test/assets/socket.js");
  wsEvent.request.headers.set("upgrade", "websocket");
  listeners.fetch(wsEvent);
  assert.equal(wsEvent.responded, false);

  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const writeEvent = fetchEvent("https://hub.test/assets/app.js");
    writeEvent.request.method = method;
    listeners.fetch(writeEvent);
    assert.equal(writeEvent.responded, false);
  }
  assert.deepEqual(calls, []);
});

test("offline navigation returns an explicit unavailable page, not cached data", async () => {
  const { listeners } = loadServiceWorker(async () => {
    throw new Error("offline");
  });
  const event = fetchEvent("https://hub.test/", "navigate");
  await dispatchHandler(listeners.fetch, event);
  const response = await event.response!;
  assert.equal(response.status, 503);
  const body = await response.text();
  assert.match(body, /Sovrel is offline/);
  assert.match(body, /No cached session or approval data is being shown/);
});

test("a non-HTML navigation response never replaces the cached app shell", async () => {
  const { listeners, stores } = loadServiceWorker(async () =>
    new Response("{}", {
      status: 200,
      headers: { "content-type": "application/manifest+json" },
    }),
  );
  const event = fetchEvent("https://hub.test/manifest.webmanifest", "navigate");
  await dispatchHandler(listeners.fetch, event);
  const response = await event.response!;
  assert.equal(response.status, 200);
  assert.equal(stores.get("codex-hub-shell-v2")?.has("/index.html"), false);
});
