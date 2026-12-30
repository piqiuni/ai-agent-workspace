import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-local-owner-702-"));
process.env.HOST = "127.0.0.1";
process.env.CODEX_HUB_DATA = tmpRoot;
process.env.CODEX_HUB_SECRET = "local-owner-702-secret";
delete process.env.CODEX_HUB_MANAGED;
delete process.env.SOVREL_REQUIRE_LOCAL_AUTH;

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const localOwnerMod = await import("../src/localOwner.js");

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function rawLoopbackRequest(
  port: number,
  reqPath: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("#702 isLocalOwnerMode activation matrix enforces managed loopback & opt-out flag", () => {
  assert.equal(
    localOwnerMod.isLocalOwnerMode({
      managed: true,
      requireLocalAuth: false,
      host: "127.0.0.1",
      remoteSecurityMode: "loopback-dev",
    }),
    true,
  );
  assert.equal(
    localOwnerMod.isLocalOwnerMode({
      managed: false,
      requireLocalAuth: false,
      host: "127.0.0.1",
      remoteSecurityMode: "loopback-dev",
    }),
    false,
  );
  assert.equal(
    localOwnerMod.isLocalOwnerMode({
      managed: true,
      requireLocalAuth: true,
      host: "127.0.0.1",
      remoteSecurityMode: "loopback-dev",
    }),
    false,
  );
  assert.equal(
    localOwnerMod.isLocalOwnerMode({
      managed: true,
      requireLocalAuth: false,
      host: "0.0.0.0",
      remoteSecurityMode: "loopback-dev",
    }),
    false,
  );
  assert.equal(
    localOwnerMod.isLocalOwnerMode({
      managed: true,
      requireLocalAuth: false,
      host: "127.0.0.1",
      remoteSecurityMode: "remote-secure",
    }),
    false,
  );
});

test("#702 ensureLocalOwnerUser initializes unloginable local admin on empty DB and reuses existing admin", () => {
  assert.equal(dbMod.listUsers().length, 0);
  const created = dbMod.ensureLocalOwnerUser();
  assert.equal(created.username, "local");
  assert.equal(created.role, "admin");
  assert.equal(dbMod.listUsers().length, 1);
  // Placeholder password hash must never verify against any password input
  assert.equal(authMod.verifyPassword("local-unassigned", dbMod.passwordHashOf("local")!), false);
  assert.equal(authMod.verifyPassword("", dbMod.passwordHashOf("local")!), false);

  // Calling again returns the exact same record with zero duplicates
  const reused = dbMod.ensureLocalOwnerUser();
  assert.equal(reused.id, created.id);
  assert.equal(dbMod.listUsers().length, 1);

  // Simulate upgrade from an existing desktop DB containing a named admin user
  dbMod.deleteUser(created.id);
  const piqiuni = dbMod.createUser({
    id: "existing-admin-id",
    username: "piqiuni",
    passwordHash: authMod.hashPassword("strong-pass-123"),
    role: "admin",
  });
  const inherited = dbMod.ensureLocalOwnerUser();
  assert.equal(inherited.id, piqiuni.id);
  assert.equal(inherited.username, "piqiuni");
  assert.equal(dbMod.listUsers().length, 1);
});

test("#702 HTTP localBrowserBoundaryMiddleware blocks DNS rebinding and cross-site browser probes", async () => {
  const prevManaged = process.env.CODEX_HUB_MANAGED;
  process.env.CODEX_HUB_MANAGED = "1";
  const app = express();
  app.use((req, _res, next) => {
    (req as express.Request & { cookies: Record<string, string> }).cookies = {};
    next();
  });
  app.use("/api", localOwnerMod.localBrowserBoundaryMiddleware({ host: "127.0.0.1", remoteSecurityMode: "loopback-dev" }));
  app.get("/api/health", (_req, res) => res.json({ ok: true }));
  app.get("/api/me", (req, res) => {
    const user = authMod.currentUser(req);
    if (!user) return res.status(401).json({ error: "unauthenticated" });
    return res.json({
      user: { id: user.id, username: user.username, role: user.role },
      authMode: localOwnerMod.isLocalOwnerMode({ host: "127.0.0.1", remoteSecurityMode: "loopback-dev" }) ? "local-owner" : "session",
    });
  });
  app.get("/api/admin", authMod.requireAdmin, (_req, res) => res.json({ ok: true }));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    // 1. Same-origin loopback browser request succeeds with CORP header
    const sameOrigin = await rawLoopbackRequest(port, "/api/me", {
      Host: `127.0.0.1:${port}`,
      Origin: `http://127.0.0.1:${port}`,
      "Sec-Fetch-Site": "same-origin",
    });
    assert.equal(sameOrigin.status, 200);
    assert.equal(sameOrigin.headers["cross-origin-resource-policy"], "same-origin");
    const body = JSON.parse(sameOrigin.body) as { authMode: string; user: { username: string } };
    assert.equal(body.authMode, "local-owner");
    assert.equal(body.user.username, "piqiuni");

    // 2. Native loopback client (no Origin, no Sec-Fetch-Site) succeeds including requireAdmin
    const nativeReq = await rawLoopbackRequest(port, "/api/admin", { Host: `127.0.0.1:${port}` });
    assert.equal(nativeReq.status, 200);

    // 3. DNS rebinding Host rejected
    const rebind = await rawLoopbackRequest(port, "/api/me", { Host: "attacker.com:8060" });
    assert.equal(rebind.status, 403);
    assert.equal((JSON.parse(rebind.body) as { code: string }).code, "local_host_rejected");

    // 4. Cross-site Origin rejected
    const crossOrigin = await rawLoopbackRequest(port, "/api/me", {
      Host: `127.0.0.1:${port}`,
      Origin: "https://evil.com",
    });
    assert.equal(crossOrigin.status, 403);
    assert.equal((JSON.parse(crossOrigin.body) as { code: string }).code, "local_origin_rejected");

    // 5. null Origin rejected
    const nullOrigin = await rawLoopbackRequest(port, "/api/me", {
      Host: `127.0.0.1:${port}`,
      Origin: "null",
    });
    assert.equal(nullOrigin.status, 403);
    assert.equal((JSON.parse(nullOrigin.body) as { code: string }).code, "local_origin_rejected");

    // 6. Cross-port local app rejected by Origin and Sec-Fetch-Site: same-site
    const crossPort = await rawLoopbackRequest(port, "/api/me", {
      Host: `127.0.0.1:${port}`,
      Origin: "http://127.0.0.1:3000",
    });
    assert.equal(crossPort.status, 403);
    assert.equal((JSON.parse(crossPort.body) as { code: string }).code, "local_origin_rejected");

    const sameSite = await rawLoopbackRequest(port, "/api/me", {
      Host: `127.0.0.1:${port}`,
      "Sec-Fetch-Site": "same-site",
    });
    assert.equal(sameSite.status, 403);
    assert.equal((JSON.parse(sameSite.body) as { code: string }).code, "local_fetch_site_rejected");

    // 7. Sec-Fetch-Site: cross-site without Origin rejected
    const crossSite = await rawLoopbackRequest(port, "/api/me", {
      Host: `127.0.0.1:${port}`,
      "Sec-Fetch-Site": "cross-site",
    });
    assert.equal(crossSite.status, 403);
    assert.equal((JSON.parse(crossSite.body) as { code: string }).code, "local_fetch_site_rejected");

    // 8. Cross-site Referer rejected
    const badReferer = await rawLoopbackRequest(port, "/api/me", {
      Host: `127.0.0.1:${port}`,
      Referer: "https://evil.com/x",
    });
    assert.equal(badReferer.status, 403);
    assert.equal((JSON.parse(badReferer.body) as { code: string }).code, "local_referer_rejected");

    // 9. resolveRequestUser for WS upgrade-like IncomingMessage honors boundary
    const wsOk = authMod.resolveRequestUser({
      headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` },
    } as http.IncomingMessage);
    assert.equal(wsOk?.username, "piqiuni");
    const wsBad = authMod.resolveRequestUser({
      headers: { host: `127.0.0.1:${port}`, origin: "https://evil.com" },
    } as http.IncomingMessage);
    assert.equal(wsBad, null);

    // 10. Opt-out via SOVREL_REQUIRE_LOCAL_AUTH=1 falls back to 401
    process.env.SOVREL_REQUIRE_LOCAL_AUTH = "1";
    const optOut = await rawLoopbackRequest(port, "/api/me", { Host: `127.0.0.1:${port}` });
    assert.equal(optOut.status, 401);
  } finally {
    delete process.env.SOVREL_REQUIRE_LOCAL_AUTH;
    if (prevManaged === undefined) delete process.env.CODEX_HUB_MANAGED;
    else process.env.CODEX_HUB_MANAGED = prevManaged;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("#702 unmanaged mode still returns 401 and maybeRefreshSessionCookie renews aging cookies", async () => {
  delete process.env.CODEX_HUB_MANAGED;
  const user = dbMod.findPrimaryOwnerUser()!;
  const almostExpiredPayload = Buffer.from(
    JSON.stringify({ uid: user.id, exp: Date.now() + 60_000 }),
    "utf8",
  ).toString("base64url");
  // Obtain a valid signature by issuing a fresh token and comparing structure,
  // or test via createSessionToken with mocked Date.now so MAC stays authentic.
  const origNow = Date.now;
  const fakeIssueTime = origNow() - 20 * 24 * 3600_000;
  let agingToken = "";
  try {
    Date.now = () => fakeIssueTime;
    agingToken = authMod.createSessionToken(user.id);
  } finally {
    Date.now = origNow;
  }
  assert.ok(almostExpiredPayload.length > 0);
  const cookiesSet: string[] = [];
  const fakeRes = {
    cookie(name: string, val: string) {
      cookiesSet.push(`${name}=${val}`);
    },
  } as unknown as express.Response;
  authMod.maybeRefreshSessionCookie(
    { headers: { cookie: `ch_session=${agingToken}` }, cookies: { ch_session: agingToken } } as express.Request,
    fakeRes,
  );
  assert.equal(cookiesSet.length, 1);
  assert.ok(cookiesSet[0]?.startsWith("ch_session="));

  // Unauthenticated request in unmanaged mode returns null user
  assert.equal(
    authMod.resolveRequestUser({ headers: { host: "127.0.0.1:8060" } } as http.IncomingMessage),
    null,
  );
});
