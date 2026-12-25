import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { WebSocketServer } from "ws";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-automation-test-"));
process.env.CODEX_HUB_DATA = tmpRoot;

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const policyMod = await import("../src/automation/policy.js");
const { CdpBrowserBroker } = await import("../src/automation/cdpBrowserBroker.js");
const { DesktopBridge, createDefaultDesktopAdapter } = await import("../src/automation/desktopBridge.js");
const { resolveAutomationMentions } = await import("../src/automation/contextResolver.js");
const { createAutomationRouter } = await import("../src/automation/router.js");
const { AutomationError } = await import("../src/automation/types.js");

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const PRIVATE_10 = ["10", "0", "0", "5"].join(".");
const PRIVATE_172 = ["172", "16", "4", "9"].join(".");
const PRIVATE_192 = ["192", "168", "1", "20"].join(".");
const META_IP = ["169", "254", "169", "254"].join(".");
const FAKE_WIN_HOME = ["C:", "Users", "sample-user", "Documents", "notes.txt"].join("\\");
const FAKE_POSIX_HOME = ["", "home", "sample-user", "secrets", "config.json"].join("/");

function createTestUser(id: string, username: string): { id: string; cookie: string } {
  dbMod.createUser({
    id,
    username,
    passwordHash: authMod.hashPassword("test-pass-123"),
    role: "admin",
  });
  const token = authMod.createSessionToken(id);
  return { id, cookie: `ch_session=${token}` };
}

interface MockCdpServer {
  baseUrl: string;
  navigatedUrls: string[];
  close: () => Promise<void>;
  setSpoofedWsUrl: (url: string | null) => void;
}

async function startMockCdpServer(): Promise<MockCdpServer> {
  const navigatedUrls: string[] = [];
  let spoofedWsUrl: string | null = null;
  let port = 0;

  const server = http.createServer((req, res) => {
    if (req.url === "/json/list") {
      const wsUrl = spoofedWsUrl ?? `ws://127.0.0.1:${port}/devtools/page/tab-1`;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify([
          {
            id: "tab-1",
            type: "page",
            title: `Docs Bearer ${"abc123token456"} ${FAKE_WIN_HOME}`,
            url: "https://example.com/docs?token=secret-query-val&page=2",
            webSocketDebuggerUrl: wsUrl,
            attached: false,
          },
          {
            id: "worker-1",
            type: "service_worker",
            title: "SW",
            url: "https://example.com/sw.js",
            webSocketDebuggerUrl: wsUrl,
          },
        ]),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ server, path: "/devtools/page/tab-1" });
  wss.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
      };
      if (msg.method === "Accessibility.getFullAXTree") {
        socket.send(
          JSON.stringify({
            id: msg.id,
            result: {
              nodes: [
                {
                  nodeId: "1",
                  role: { value: "RootWebArea" },
                  name: { value: "API Docs" },
                },
                {
                  nodeId: "2",
                  parentId: "1",
                  role: { value: "textbox" },
                  name: { value: "Password" },
                  value: { value: "super-secret-password" },
                  properties: [{ name: "inputType", value: { value: "password" } }],
                },
                {
                  nodeId: "3",
                  parentId: "1",
                  role: { value: "StaticText" },
                  name: { value: `Key sk-${"abcdefghijklmnop"} ip ${PRIVATE_192} ${FAKE_POSIX_HOME}` },
                },
              ],
            },
          }),
        );
        return;
      }
      if (msg.method === "Page.captureScreenshot") {
        socket.send(
          JSON.stringify({
            id: msg.id,
            result: { data: PNG_BYTES.toString("base64") },
          }),
        );
        return;
      }
      if (msg.method === "Page.navigate") {
        navigatedUrls.push(String(msg.params?.url ?? ""));
        socket.send(JSON.stringify({ id: msg.id, result: { frameId: "f1" } }));
        return;
      }
      socket.send(JSON.stringify({ id: msg.id, error: { message: "Unsupported method" } }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  port = typeof address === "object" && address ? address.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    navigatedUrls,
    setSpoofedWsUrl: (url) => {
      spoofedWsUrl = url;
    },
    close: async () => {
      for (const client of wss.clients) client.terminate();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore cleanup timing */
  }
});

test("#201 policy defaults fail closed and reject non-loopback CDP endpoints", () => {
  const user = createTestUser("u-auto-policy", "auto_policy_user");
  const defaults = policyMod.getAutomationPolicy(user.id);
  assert.equal(defaults.readOnlyEnabled, true);
  assert.equal(defaults.actionsEnabled, false);
  assert.equal(defaults.requireApproval, true);
  assert.deepEqual(defaults.allowedUrlHosts, []);
  assert.deepEqual(defaults.allowedActionKinds, []);

  for (const badEndpoint of [
    "https://example.com:9222",
    `http://${PRIVATE_10}:9222`,
    `http://${PRIVATE_172}:9222`,
    `http://${PRIVATE_192}:9222`,
    `http://${META_IP}:9222`,
    "http://user:pass@127.0.0.1:9222",
    "file:///tmp/chrome",
    "javascript:alert(1)",
  ]) {
    assert.throws(
      () => policyMod.assertLoopbackCdpEndpoint(badEndpoint),
      (err: unknown) => err instanceof AutomationError && err.status === 400,
      `Expected non-loopback/bad CDP endpoint to be rejected: ${badEndpoint}`,
    );
  }

  assert.throws(
    () => policyMod.setAutomationPolicy(user.id, { allowedUrlHosts: ["*"] }),
    (err: unknown) => err instanceof AutomationError && err.code === "wildcard_host_forbidden",
  );
  assert.throws(
    () => policyMod.setAutomationPolicy(user.id, { allowedUrlHosts: ["*example.com"] }),
    (err: unknown) => err instanceof AutomationError && err.code === "invalid_allowlist_host",
  );
});

test("#201 SSRF guard, scheme guard, host allowlist, and redaction work deterministically", () => {
  const allowlist = ["example.com", "*.docs.example.org"];

  assert.equal(policyMod.matchesHostAllowlist("example.com", allowlist), true);
  assert.equal(policyMod.matchesHostAllowlist("api.docs.example.org", allowlist), true);
  assert.equal(policyMod.matchesHostAllowlist("docs.example.org", allowlist), false);
  assert.equal(policyMod.matchesHostAllowlist("evil-example.com", allowlist), false);

  for (const badUrl of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    "chrome://settings",
    "https://user:pass@example.com/",
    `http://${META_IP}/latest/meta-data`,
    "http://metadata.google.internal/",
    `http://${PRIVATE_10}/admin`,
    `http://${PRIVATE_192}/router`,
    `http://${PRIVATE_172}/internal`,
    "https://evil.example.net/path",
  ]) {
    assert.throws(
      () => policyMod.assertSafeNavigationUrl(badUrl, allowlist),
      (err: unknown) => err instanceof AutomationError && err.status === 403,
      `Expected SSRF/allowlist rejection for ${badUrl}`,
    );
  }

  assert.equal(
    policyMod.assertSafeNavigationUrl("https://api.docs.example.org/guide", allowlist).hostname,
    "api.docs.example.org",
  );

  // Transition / IPv4-compatible IPv6 addresses must be blocked even when explicitly allowlisted.
  const nat64Meta = `64:ff9b::${META_IP}`;
  const sixToFourMeta = "2002:a9fe:a9fe::";
  const teredoAddr = "2001:0000::1";
  const ipv4CompatMeta = "::a9fe:a9fe";
  const hostPermissive = [nat64Meta, sixToFourMeta, teredoAddr, ipv4CompatMeta, "64:ff9b::a9fe:a9fe", "::ffff:" + META_IP];
  for (const host of hostPermissive) {
    assert.throws(
      () => policyMod.assertSafeNavigationUrl(`http://[${host}]/latest`, hostPermissive),
      (err: unknown) => err instanceof AutomationError && err.code === "navigation_ssrf_blocked",
      `Expected IPv6 transition/reserved SSRF rejection even when allowlisted: ${host}`,
    );
  }

  const redacted = policyMod.redactAutomationText(
    `Bearer abcdef12345 sk-${"abcdefghijklmnop"} ${FAKE_WIN_HOME} ${FAKE_POSIX_HOME} ${PRIVATE_192}`,
  );
  assert.doesNotMatch(redacted, /abcdef12345/);
  assert.doesNotMatch(redacted, /abcdefghijklmnop/);
  assert.doesNotMatch(redacted, /sample-user/);
  assert.doesNotMatch(redacted, new RegExp(PRIVATE_192.replace(/\./g, "\\.")));
  assert.match(redacted, /Bearer \[REDACTED\]/);
  assert.match(redacted, /<USER_HOME>/);
  assert.match(redacted, /\[PRIVATE_IP\]/);
});

test("#201 loopback mock CDP broker snapshots, redacts, checks screenshots, and blocks spoofed WS URLs", async () => {
  const mock = await startMockCdpServer();
  try {
    const broker = new CdpBrowserBroker({ timeoutMs: 2_000 });
    const tabs = await broker.listTabs(mock.baseUrl);
    assert.equal(tabs.length, 1);
    assert.equal(tabs[0]?.id, "tab-1");
    assert.doesNotMatch(tabs[0]?.title ?? "", /abc123token456|sample-user/);
    assert.doesNotMatch(tabs[0]?.url ?? "", /secret-query-val/);
    assert.equal("webSocketDebuggerUrl" in (tabs[0] as object), false);

    const snap = await broker.captureTabSnapshot(mock.baseUrl, "tab-1", { includeScreenshot: true });
    assert.equal(snap.nodeCount, 3);
    assert.doesNotMatch(snap.axText, /super-secret-password|abcdefghijklmnop|sample-user/);
    assert.match(snap.axText, /textbox "Password" =\[REDACTED\]/);
    assert.equal(snap.screenshot?.mime, "image/png");
    assert.equal(snap.screenshot?.bytes, PNG_BYTES.byteLength);

    mock.setSpoofedWsUrl(`ws://${PRIVATE_192}:9222/devtools/page/tab-1`);
    await assert.rejects(
      () => broker.captureTabSnapshot(mock.baseUrl, "tab-1"),
      (err: unknown) => err instanceof AutomationError && err.code === "cdp_non_loopback_forbidden",
    );
    mock.setSpoofedWsUrl(null);
  } finally {
    await mock.close();
  }
});

test("#201 context resolver bounds output and desktop bridge falls back safely when unavailable", async () => {
  const mock = await startMockCdpServer();
  try {
    const broker = new CdpBrowserBroker({ timeoutMs: 2_000 });
    const desktop = new DesktopBridge(createDefaultDesktopAdapter());
    const policy = {
      ...policyMod.defaultAutomationPolicy(),
      cdpEndpoint: mock.baseUrl,
      desktopBridgeMode: "read-only" as const,
    };

    const items = await resolveAutomationMentions(
      [
        { kind: "browser", token: "@browser" },
        { kind: "tab", targetId: "tab-1", token: "@tab:tab-1", includeScreenshot: true },
        { kind: "window", token: "@window" },
        { kind: "screen", token: "@screen" },
      ],
      policy,
      { broker, desktop },
    );

    assert.equal(items.length, 4);
    assert.equal(items[0]?.ok, true);
    assert.equal(items[1]?.ok, true);
    assert.equal(items[1]?.screenshot?.mime, "image/png");
    assert.equal(items[2]?.source, "desktop-fallback");
    assert.equal(items[3]?.source, "desktop-fallback");
    assert.doesNotMatch(items[1]?.text ?? "", /super-secret-password|sample-user/);

    await assert.rejects(
      () => desktop.executeAction("read-only", { actionKind: "click", targetId: "win-1" }),
      (err: unknown) => err instanceof AutomationError && err.code === "desktop_actions_disabled",
    );
  } finally {
    await mock.close();
  }
});

test("#201 router enforces auth, approval gating, single-use replay protection, and user isolation", async () => {
  const mock = await startMockCdpServer();
  const userA = createTestUser("u-auto-a", "auto_user_a");
  const userB = createTestUser("u-auto-b", "auto_user_b");
  const desktopActions: string[] = [];

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const rawCookie = String(req.headers.cookie ?? "");
    const cookies: Record<string, string> = {};
    for (const part of rawCookie.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) cookies[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use(
    "/api/automation",
    createAutomationRouter({
      broker: new CdpBrowserBroker({ timeoutMs: 2_000 }),
      desktop: new DesktopBridge({
        getStatus: async (mode) => ({
          available: mode !== "disabled",
          backend: mode === "disabled" ? "disabled" : "slipwing",
          platform: "win32",
          reason: null,
        }),
        listWindows: async () => [
          { id: "w1", title: "Editor", appName: "Code", bounds: { x: 0, y: 0, width: 1200, height: 800 }, isActive: true },
        ],
        listScreens: async () => [
          { id: "s1", label: "Display 1", width: 1920, height: 1080, scaleFactor: 1, isPrimary: true },
        ],
        captureWindowSnapshot: async (id) => ({
          id,
          title: "Editor",
          text: `Window ${FAKE_WIN_HOME}`,
          truncated: false,
          screenshot: null,
          source: "slipwing",
        }),
        captureScreenSnapshot: async (id) => ({
          id,
          title: "Display 1",
          text: "Screen ok",
          truncated: false,
          screenshot: null,
          source: "slipwing",
        }),
        executeAction: async (req) => {
          desktopActions.push(`${req.actionKind}:${req.targetId}`);
          return { detail: `Executed ${req.actionKind}` };
        },
      }),
    }),
  );

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}/api/automation`;

  const call = async (method: string, route: string, cookie?: string, body?: unknown) => {
    const res = await fetch(`${base}${route}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  try {
    // Unauthenticated rejected
    assert.equal((await call("GET", "/policy")).status, 401);

    // Default fail-closed rejects navigate
    const blockedDefault = await call("POST", "/actions/execute", userA.cookie, {
      actionKind: "navigate",
      targetId: "tab-1",
      url: "https://example.com/docs",
    });
    assert.equal(blockedDefault.status, 403);
    assert.equal(blockedDefault.json.code, "automation_actions_disabled");

    // Enable actions + allowlist navigate & click + loopback CDP
    const updated = await call("PUT", "/policy", userA.cookie, {
      actionsEnabled: true,
      requireApproval: true,
      cdpEndpoint: mock.baseUrl,
      desktopBridgeMode: "approval-gated",
      allowedUrlHosts: ["example.com"],
      allowedActionKinds: ["navigate", "click"],
    });
    assert.equal(updated.status, 200);

    // Missing approval rejected
    const noApproval = await call("POST", "/actions/execute", userA.cookie, {
      actionKind: "navigate",
      targetId: "tab-1",
      url: "https://example.com/docs",
    });
    assert.equal(noApproval.status, 403);
    assert.equal(noApproval.json.code, "approval_required");

    // Disallowed host rejected even when creating approval
    const badHostApproval = await call("POST", "/approvals", userA.cookie, {
      actionKind: "navigate",
      targetId: "tab-1",
      url: "https://blocked.example.net/x",
    });
    assert.equal(badHostApproval.status, 403);
    assert.equal(badHostApproval.json.code, "navigation_host_not_allowed");

    // Disallowed action kind rejected
    const badKind = await call("POST", "/approvals", userA.cookie, {
      actionKind: "type",
      targetId: "w1",
      text: "hello",
    });
    assert.equal(badKind.status, 403);
    assert.equal(badKind.json.code, "automation_action_not_allowed");

    // Create approval for navigate
    const created = await call("POST", "/approvals", userA.cookie, {
      actionKind: "navigate",
      targetId: "tab-1",
      url: "https://example.com/docs",
      reason: "Check docs",
    });
    assert.equal(created.status, 201);
    const approvalId = String((created.json.approval as { id: string }).id);

    // Another user cannot approve it
    const crossUserApprove = await call("POST", `/approvals/${approvalId}/approve`, userB.cookie, {});
    assert.equal(crossUserApprove.status, 404);

    // Pending approval cannot execute
    const pendingExec = await call("POST", "/actions/execute", userA.cookie, {
      actionKind: "navigate",
      targetId: "tab-1",
      url: "https://example.com/docs",
      approvalId,
    });
    assert.equal(pendingExec.status, 403);

    // Approve & mismatch digest rejected
    assert.equal((await call("POST", `/approvals/${approvalId}/approve`, userA.cookie, {})).status, 200);
    const mismatchExec = await call("POST", "/actions/execute", userA.cookie, {
      actionKind: "navigate",
      targetId: "tab-1",
      url: "https://example.com/other",
      approvalId,
    });
    assert.equal(mismatchExec.status, 403);
    assert.equal(mismatchExec.json.code, "approval_digest_mismatch");

    // Matching execute succeeds once
    const execOk = await call("POST", "/actions/execute", userA.cookie, {
      actionKind: "navigate",
      targetId: "tab-1",
      url: "https://example.com/docs",
      approvalId,
    });
    assert.equal(execOk.status, 200);
    assert.deepEqual(mock.navigatedUrls, ["https://example.com/docs"]);

    // Replay blocked (single-use atomic consumption)
    const replay = await call("POST", "/actions/execute", userA.cookie, {
      actionKind: "navigate",
      targetId: "tab-1",
      url: "https://example.com/docs",
      approvalId,
    });
    assert.equal(replay.status, 403);
    assert.equal(replay.json.code, "approval_not_approved");

    // Desktop click must NOT burn single-use approval when desktopBridgeMode is read-only
    await call("PUT", "/policy", userA.cookie, { desktopBridgeMode: "read-only" });
    const winAp = await call("POST", "/approvals", userA.cookie, {
      actionKind: "click",
      targetId: "w1",
    });
    const winApId = String((winAp.json.approval as { id: string }).id);
    await call("POST", `/approvals/${winApId}/approve`, userA.cookie, {});
    const blockedDesktop = await call("POST", "/actions/execute", userA.cookie, {
      actionKind: "click",
      targetId: "w1",
      approvalId: winApId,
    });
    assert.equal(blockedDesktop.status, 403);
    assert.equal(blockedDesktop.json.code, "desktop_actions_disabled");

    // Re-enabling approval-gated lets the unconsumed approval succeed once
    await call("PUT", "/policy", userA.cookie, { desktopBridgeMode: "approval-gated" });
    const winExec = await call("POST", "/actions/execute", userA.cookie, {
      actionKind: "click",
      targetId: "w1",
      approvalId: winApId,
    });
    assert.equal(winExec.status, 200);
    assert.deepEqual(desktopActions, ["click:w1"]);

    // Status & context resolve endpoints return redacted summaries
    const statusRes = await call("GET", "/status", userA.cookie);
    assert.equal(statusRes.status, 200);
    assert.equal((statusRes.json.cdp as { available: boolean }).available, true);

    const resolveRes = await call("POST", "/context/resolve", userA.cookie, {
      mentions: [{ kind: "window", targetId: "w1" }],
    });
    assert.equal(resolveRes.status, 200);
    const items = resolveRes.json.items as Array<{ text: string }>;
    assert.doesNotMatch(items[0]?.text ?? "", /sample-user/);

    // Unexpected non-AutomationError messages are redacted before leaving router
    const errApp = express();
    errApp.use(express.json());
    errApp.use((req, _res, next) => {
      (req as express.Request & { cookies: Record<string, string> }).cookies = {
        ch_session: userA.cookie.split("=")[1]!,
      };
      next();
    });
    errApp.use(
      "/api/automation",
      createAutomationRouter({
        broker: {
          listTabs: async () => {
            throw new Error(`upstream failed Bearer secretXYZ987 ${FAKE_WIN_HOME}`);
          },
        } as unknown as InstanceType<typeof CdpBrowserBroker>,
      }),
    );
    const errSrv = await new Promise<http.Server>((resolve) => {
      const s = errApp.listen(0, "127.0.0.1", () => resolve(s));
    });
    try {
      const errPort = (errSrv.address() as { port: number }).port;
      const r = await fetch(`http://127.0.0.1:${errPort}/api/automation/browser/tabs`);
      assert.equal(r.status, 502);
      const payload = (await r.json()) as { error: string; code: string };
      assert.equal(payload.code, "automation_error");
      assert.doesNotMatch(payload.error, /secretXYZ987|sample-user/);
      assert.match(payload.error, /Bearer \[REDACTED\]/);
      assert.match(payload.error, /<USER_HOME>/);
    } finally {
      errSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => errSrv.close(() => resolve()));
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await mock.close();
  }
});
