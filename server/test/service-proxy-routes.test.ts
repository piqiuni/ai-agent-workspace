import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request } from "express";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const dataDir = path.join(os.tmpdir(), `codex-hub-svc-routes-${crypto.randomUUID()}`);
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;

const { createUser, insertHost } = await import("../src/db.js");
const { createSessionToken, currentUser } = await import("../src/auth.js");
const { createService } = await import("../src/services.js");
const { securityHeaders } = await import("../src/securityHeaders.js");
const {
  serviceProxyRouter,
  serviceRefererProxy,
  serviceStatusRouter,
  servicesRouter,
} = await import("../src/routes/services.js");

const owner = createUser({
  id: crypto.randomUUID(),
  username: "svc-owner",
  passwordHash: "test-only",
  role: "admin",
});
const otherUser = createUser({
  id: crypto.randomUUID(),
  username: "svc-other",
  passwordHash: "test-only",
  role: "member",
});

const localHost = insertHost(owner.id, "local-svc-host", {
  name: "Local Dev Box",
  kind: "local",
  enabled: true,
});

const ownerCookie = `ch_session=${createSessionToken(owner.id)}`;
const otherCookie = `ch_session=${createSessionToken(otherUser.id)}`;

async function startProxyTestApp() {
  const app = express();
  app.use((req, _res, next) => {
    const parsed: Record<string, string> = {};
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      parsed[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
    (req as Request & { cookies?: Record<string, string> }).cookies = parsed;
    next();
  });
  app.use(securityHeaders);
  app.use((req, _res, next) => {
    (req as Request & { user?: unknown }).user = currentUser(req);
    next();
  });
  app.use(serviceRefererProxy);
  app.use("/api/hosts", servicesRouter);
  app.use("/api/services", serviceStatusRouter);
  app.use("/svc", serviceProxyRouter);

  const server = http.createServer(app);
  const { port } = await listenOnEphemeralPort(() => server);
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

async function allocateClosedPort(): Promise<number> {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address() as { port: number };
  await new Promise<void>((r) => server.close(() => r()));
  return addr.port;
}

test("service status probe and path-prefix/hostLabel HTTP proxy fallback work end-to-end", async () => {
  const seenUrls: string[] = [];
  const upstream = http.createServer((req, res) => {
    const reqUrl = String(req.url ?? "/");
    seenUrls.push(reqUrl);
    if (reqUrl === "/" || reqUrl === "/assets/app.js?v=1") {
      res.writeHead(200, {
        "content-type": reqUrl.endsWith(".js?v=1") ? "application/javascript" : "text/html",
        "x-frame-options": "DENY",
        "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
      });
      res.end(`root-served:${reqUrl}`);
      return;
    }
    if (reqUrl.endsWith("/vite-hmr/client")) {
      res.writeHead(200, { "content-type": "application/javascript" });
      res.end(`base-served:${reqUrl}`);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upAddr = upstream.address() as { port: number };

  const svc = createService(owner.id, localHost.id, upAddr.port, "Normal App");
  const closedPort = await allocateClosedPort();
  const closedSvc = createService(owner.id, localHost.id, closedPort, "Stopped App");

  const hub = await startProxyTestApp();
  try {
    // 1. /api/services/:sid/status probes listening and unreachable ports accurately
    const statusOpen = await fetch(`${hub.baseUrl}/api/services/${svc.id}/status`, {
      headers: { cookie: ownerCookie },
    });
    assert.equal(statusOpen.status, 200);
    const openBody = (await statusOpen.json()) as { status: { reachable: boolean; state: string } };
    assert.equal(openBody.status.reachable, true);
    assert.equal(openBody.status.state, "listening");

    const statusClosed = await fetch(`${hub.baseUrl}/api/services/${closedSvc.id}/status`, {
      headers: { cookie: ownerCookie },
    });
    assert.equal(statusClosed.status, 200);
    const closedBody = (await statusClosed.json()) as { status: { reachable: boolean; state: string } };
    assert.equal(closedBody.status.reachable, false);
    assert.equal(closedBody.status.state, "unreachable");

    // 2. Normal app serving "/" gets 404 on "/svc/:id/" first, then automatic stripped retry to "/"
    const proxiedRoot = await fetch(`${hub.baseUrl}/svc/${svc.id}/`, {
      headers: { cookie: ownerCookie },
    });
    assert.equal(proxiedRoot.status, 200);
    assert.equal(await proxiedRoot.text(), "root-served:/");
    // Upstream DENY was suppressed so Hub iframe SAMEORIGIN stands; CSP frame-ancestors rewritten
    assert.equal(proxiedRoot.headers.get("x-frame-options"), "SAMEORIGIN");
    assert.equal(
      proxiedRoot.headers.get("content-security-policy"),
      "default-src 'self'; frame-ancestors 'self'",
    );

    // 3. /svc/:hostLabel/ resolves identically for owner and strips hostLabel prefix on 404 fallback
    const byLabel = await fetch(`${hub.baseUrl}/svc/${svc.hostLabel}/`, {
      headers: { cookie: ownerCookie },
    });
    assert.equal(byLabel.status, 200);
    assert.equal(await byLabel.text(), "root-served:/");

    // Another tenant cannot access owner's service by hostLabel or ID
    const foreign = await fetch(`${hub.baseUrl}/svc/${svc.hostLabel}/`, {
      headers: { cookie: otherCookie },
    });
    assert.equal(foreign.status, 404);

    // 4. Referer proxy routes root-relative assets back to the service and retries stripped path
    const asset = await fetch(`${hub.baseUrl}/assets/app.js?v=1`, {
      headers: {
        cookie: ownerCookie,
        referer: `${hub.baseUrl}/svc/${svc.hostLabel}/`,
      },
    });
    assert.equal(asset.status, 200);
    assert.equal(await asset.text(), "root-served:/assets/app.js?v=1");

    // 5. Upstream configured with --base=/svc/:id/ succeeds directly without double-requesting
    const beforeCount = seenUrls.length;
    const baseApp = await fetch(`${hub.baseUrl}/svc/${svc.id}/vite-hmr/client`, {
      headers: { cookie: ownerCookie },
    });
    assert.equal(baseApp.status, 200);
    assert.equal(await baseApp.text(), `base-served:/svc/${svc.id}/vite-hmr/client`);
    assert.equal(seenUrls.length - beforeCount, 1);

    // 6. Unreachable port accessed directly via browser HTML returns friendly 502 page
    const closedHtml = await fetch(`${hub.baseUrl}/svc/${closedSvc.id}/`, {
      headers: { cookie: ownerCookie, accept: "text/html" },
    });
    assert.equal(closedHtml.status, 502);
    const htmlBody = await closedHtml.text();
    assert.match(htmlBody, /Local Dev Box/);
    assert.match(htmlBody, new RegExp(`:${closedPort}`));
  } finally {
    await new Promise<void>((r) => hub.server.close(() => r()));
    await new Promise<void>((r) => upstream.close(() => r()));
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* SQLite file handle remains open until process exit on Windows */
    }
  }
});
