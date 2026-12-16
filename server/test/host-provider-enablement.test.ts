import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "issue-349-provider-enablement-"));
process.env.CODEX_HUB_DATA = tmpRoot;

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { hostsRouter } = await import("../src/routes/hosts.js");
const { providersRouter } = await import("../src/routes/providers.js");
const { sessionsRouter } = await import("../src/routes/sessions.js");
const { createQuickWindowRouter } = await import("../src/routes/quickWindow.js");
const { enabledHostProviders, hostProviderEnabled } = await import(
  "../src/hostProviderEnablement.js"
);
const { projectHostConnectivity } = await import("../src/hostReachability.js");

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore cleanup timing */
  }
});

test("Issue 349: one Host Provider allowlist covers omitted, explicit, and disabled values", () => {
  assert.deepEqual(
    enabledHostProviders({ name: "all", kind: "local" }),
    ["codex", "agy", "claude-code"],
  );
  assert.deepEqual(
    enabledHostProviders({ name: "claude", kind: "local", providers: ["claude-code"] }),
    ["claude-code"],
  );
  assert.deepEqual(
    enabledHostProviders({ name: "none", kind: "local", providers: [] }),
    [],
  );
  assert.equal(
    hostProviderEnabled(
      { name: "claude", kind: "local", providers: ["claude-code"] },
      "codex",
    ),
    false,
  );
});

test("Issue 349: Claude-only connectivity never inherits a Codex-missing verdict", () => {
  const connectivity = projectHostConnectivity({
    kind: "ssh",
    enabled: true,
    providers: ["claude-code"],
    connectionStatus: "offline",
    errorKind: "cli-missing",
    telemetry: null,
    providerProbes: [
      {
        provider: "claude-code",
        availability: "available",
        version: "1.0.0",
        loginStatus: null,
        errorKind: null,
        probedAt: 1,
        expiresAt: 2,
        error: null,
      },
    ],
  });
  assert.equal(connectivity.hostReachable, true);
  assert.equal(connectivity.cliStatus, "ready");
});

test("Issue 349: HTTP surfaces reject disabled Providers before probing or creating", async () => {
  const userId = "provider-switch-user";
  db.createUser({
    id: userId,
    username: "provider_switch",
    passwordHash: auth.hashPassword("pw-349"),
    role: "admin",
  });
  db.insertHost(userId, "host-codex-only", {
    name: "Codex only",
    kind: "local",
    enabled: true,
    providers: ["codex"],
  });

  const started: string[] = [];
  const app = express();
  app.use((req, _res, next) => {
    const cookies: Record<string, string> = {};
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const index = part.indexOf("=");
      if (index > 0) cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use(express.json());
  app.use("/api/hosts", hostsRouter);
  app.use("/api/hosts", sessionsRouter);
  app.use("/api/providers", providersRouter);
  app.use(
    "/api/quick-window",
    createQuickWindowRouter({
      startProviderSession: async ({ provider }) => {
        started.push(provider);
        return { sessionId: "session", session: {} };
      },
    }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;
  const cookie = `ch_session=${auth.createSessionToken(userId)}`;
  try {
    const descriptor = await fetch(`${baseUrl}/providers/agy?hostId=host-codex-only`, {
      headers: { cookie },
    });
    assert.equal(descriptor.status, 409);
    assert.equal(((await descriptor.json()) as { code: string }).code, "provider_disabled");

    const probe = await fetch(`${baseUrl}/hosts/host-codex-only/providers/agy/probe`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(probe.status, 409);
    assert.equal(((await probe.json()) as { code: string }).code, "provider_disabled");

    const create = await fetch(`${baseUrl}/hosts/host-codex-only/sessions`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ provider: "agy" }),
    });
    assert.equal(create.status, 409);
    assert.equal(((await create.json()) as { code: string }).code, "provider_disabled");

    const quick = await fetch(`${baseUrl}/quick-window/sessions`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ mode: "temporary", hostId: "host-codex-only", provider: "agy" }),
    });
    assert.equal(quick.status, 409);
    assert.equal(((await quick.json()) as { code: string }).code, "provider_disabled");

    const matrix = await fetch(`${baseUrl}/hosts/provider-auth`, { headers: { cookie } });
    assert.equal(matrix.status, 200);
    const matrixBody = (await matrix.json()) as {
      groups: Array<{ hostId: string; providers: Array<{ provider: string }> }>;
    };
    assert.deepEqual(
      matrixBody.groups.map((group) => ({
        hostId: group.hostId,
        providers: group.providers.map((provider) => provider.provider),
      })),
      [{ hostId: "host-codex-only", providers: ["codex"] }],
    );

    const capabilities = await fetch(`${baseUrl}/providers?hostId=host-codex-only`, {
      headers: { cookie },
    });
    assert.equal(capabilities.status, 200);
    const capabilityBody = (await capabilities.json()) as {
      providers: Array<{ provider: string }>;
    };
    assert.deepEqual(capabilityBody.providers.map((entry) => entry.provider), ["codex"]);
    assert.deepEqual(started, []);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
