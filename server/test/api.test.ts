import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { prepareServerDist } from "./dist-fixture.ts";
import { gatewayCodexBinary } from "./codex-cli.ts";
import { listenOnEphemeralPort } from "./ephemeral-port.js";
import { fixtureRuntimeCapabilityEvidence } from "./provider-runtime-capability-fixture.ts";

const repo = path.resolve(import.meta.dirname, "..", "..");
async function pickFreePort(): Promise<number> {
  // Windows can reserve blocks of ephemeral ports (Hyper-V/WSL exclusions).
  // Bind a concrete high port before handing it to the child server.
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const port = 23_000 + Math.floor(Math.random() * 4_000);
    const probe = createServer();
    probe.listen(port, "127.0.0.1");
    const settled = await Promise.race([
      once(probe, "listening").then(() => true),
      once(probe, "error").then(() => false),
    ]);
    if (!settled) {
      probe.close();
      continue;
    }
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
  }
  throw new Error("could not allocate an API fixture port");
}

const PORT = await pickFreePort();
const BASE = `http://127.0.0.1:${PORT}`;

const distDir = prepareServerDist();

const dataDir = path.join(os.tmpdir(), `codex-hub-test-${crypto.randomUUID()}`);
fs.mkdirSync(dataDir, { recursive: true });

const child = spawn(
  process.execPath,
  [path.join(distDir, "index.js")],
  {
    cwd: repo,
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: "127.0.0.1",
      CODEX_HUB_DATA: dataDir,
      CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
      CODEX_HUB_CLAUDE_BIN: "",
      CODEX_HUB_AGY_BIN: "",
      ANTIGRAVITY_BRAIN_DIR: path.join(dataDir, "agy-brain"),
      PASEO_HOME: path.join(dataDir, "paseo"),
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  },
);

let serverDiagnostics = "";
child.stderr.on("data", (chunk: Buffer) => {
  serverDiagnostics = (serverDiagnostics + chunk.toString("utf8")).slice(-4_000);
});
child.stdout.on("data", (chunk: Buffer) => {
  serverDiagnostics = (serverDiagnostics + chunk.toString("utf8")).slice(-4_000);
});

let cookie = "";

async function call(pathname, init = {}) {
  const headers = { ...(init.headers ?? {}) };
  if (cookie) headers.cookie = cookie;
  if (init.body) headers["content-type"] = "application/json";
  const response = await fetch(`${BASE}${pathname}`, {
    ...init,
    headers,
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const setCookie = response.headers.getSetCookie?.() ?? [];
  const session = setCookie.find((entry) => entry.startsWith("ch_session="));
  if (session) cookie = session.split(";")[0];
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: response.status, body, headers: response.headers };
}

async function deleteWorkspaceThroughImpact(workspaceId, reparentToWorkspaceId) {
  const impactResponse = await call(`/api/workspaces/${workspaceId}/delete-impact`);
  if (impactResponse.status !== 200) return impactResponse;
  const impact = (
    impactResponse.body as {
      impact: { requiresResolution: boolean; fingerprint: string };
    }
  ).impact;
  if (!impact.requiresResolution) {
    return call(`/api/workspaces/${workspaceId}`, { method: "DELETE" });
  }
  if (!reparentToWorkspaceId) {
    return call(`/api/workspaces/${workspaceId}`, { method: "DELETE" });
  }
  return call(`/api/workspaces/${workspaceId}`, {
    method: "DELETE",
    body: {
      confirm: true,
      expectedFingerprint: impact.fingerprint,
      reparentToWorkspaceId,
    },
  });
}

async function waitForHealth() {
  // Windows may spend 10-20s loading the ESM tree and the native PTY module
  // before the Gateway binds. CI is much faster, but the bound stays generous.
  for (let attempt = 0; attempt < 300; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/api/health`);
      if (response.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `server did not start (port=${PORT}, exit=${child.exitCode ?? "running"}): ${serverDiagnostics}`,
  );
}

test("api", async (t) => {
  t.after(async () => {
    if (child.exitCode === null) {
      child.stdin.write("shutdown\n");
      let timer: ReturnType<typeof setTimeout>;
      await Promise.race([
        once(child, "exit"),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 3_000);
        }),
      ]);
      clearTimeout(timer!);
    }
    if (child.exitCode === null) {
      child.kill();
      await once(child, "exit");
    }
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* Windows can keep the sqlite handle briefly after shutdown */
    }
  });
  await waitForHealth();

  const setupStatus = await call("/api/auth/setup-status");
  assert.deepEqual(setupStatus.body, { required: true });

  const invalidSetup = await call("/api/auth/setup", {
    method: "POST",
    body: { username: "ad", password: "short" },
  });
  assert.equal(invalidSetup.status, 400);
  assert.equal((invalidSetup.body as { code?: string }).code, "validation_failed");

  const setupAttempts = await Promise.all([
    call("/api/auth/setup", {
      method: "POST",
      body: { username: "admin", password: "admin-password-123" },
    }),
    call("/api/auth/setup", {
      method: "POST",
      body: { username: "second-admin", password: "second-password-123" },
    }),
  ]);
  const setup = setupAttempts.find((result) => result.status === 200)!;
  assert.ok(setupAttempts.find((result) => result.status === 409));
  assert.equal(setup.status, 200);
  assert.equal((setup.body as { user: { role: string } }).user.role, "admin");
  const setupDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  assert.equal(
    Number(setupDb.prepare("SELECT COUNT(*) AS count FROM users").get()?.count),
    1,
  );
  setupDb.close();
  assert.deepEqual((await call("/api/auth/setup-status")).body, { required: false });
  const repeatedSetup = await call("/api/auth/setup", {
    method: "POST",
    body: { username: "other-admin", password: "another-password-123" },
  });
  assert.equal(repeatedSetup.status, 409);
  assert.equal((repeatedSetup.body as { code?: string }).code, "conflict");
  cookie = "";

  const anonymousRemoteEntry = await call("/api/auth/remote-entry");
  assert.equal(anonymousRemoteEntry.status, 401);
  assert.equal((anonymousRemoteEntry.body as { code?: string }).code, "unauthenticated");

  const anonymousPairing = await call("/api/auth/device-pairing");
  assert.equal(anonymousPairing.status, 401);
  assert.equal((anonymousPairing.body as { code?: string }).code, "unauthenticated");

  const anonymous = await call("/api/me");
  assert.equal(anonymous.status, 401);
  assert.equal((anonymous.body as { code?: string }).code, "unauthenticated");
  assert.equal((await call("/api/tasks")).status, 401);
  const anonymousRuntime = await call("/api/delegations/unknown/runtime", {
    method: "POST",
    body: { taskPrompt: "run" },
  });
  assert.equal(anonymousRuntime.status, 401);
  const anonymousInventory = await call("/api/hosts/unknown/config/inventory");
  assert.equal(anonymousInventory.status, 401);
  assert.equal((anonymousInventory.body as { code?: string }).code, "unauthenticated");

  const login = await call("/api/auth/login", {
    method: "POST",
    body: {
      username: (setup.body as { user: { username: string } }).user.username,
      password:
        (setup.body as { user: { username: string } }).user.username === "admin"
          ? "admin-password-123"
          : "second-password-123",
    },
  });
  assert.equal(login.status, 200);
  assert.equal((login.body as { user: { role: string } }).user.role, "admin");
  const userId = (login.body as { user: { id: string } }).user.id;

  // First-use recovery is an explicit, idempotent call. Login/setup must not
  // have created a Host, so this fixture starts from an empty Host list.
  const localDefault = await call("/api/hosts/local-default", { method: "POST" });
  assert.equal(localDefault.status, 200);
  const localDefaultBody = localDefault.body as {
    host: { id: string; name: string; kind: string; enabled?: boolean };
    created: boolean;
    restored: boolean;
  };
  assert.equal(localDefaultBody.created, true);
  assert.equal(localDefaultBody.restored, false);
  assert.equal(localDefaultBody.host.name, "Local");
  assert.equal(localDefaultBody.host.kind, "local");
  assert.equal(localDefaultBody.host.enabled, true);
  const localDefaultId = localDefaultBody.host.id;

  const localDefaultAgain = await call("/api/hosts/local-default", { method: "POST" });
  assert.equal(localDefaultAgain.status, 200);
  const localDefaultAgainBody = localDefaultAgain.body as {
    host: { id: string };
    created: boolean;
    restored: boolean;
  };
  assert.equal(localDefaultAgainBody.created, false);
  assert.equal(localDefaultAgainBody.restored, false);
  assert.equal(localDefaultAgainBody.host.id, localDefaultId);
  const localDefaultHosts = await call("/api/hosts");
  assert.equal(
    (localDefaultHosts.body as { hosts: Array<{ id: string; kind: string }> }).hosts.length,
    1,
  );
  const emptyTasks = await call("/api/tasks");
  assert.equal(emptyTasks.status, 200);
  assert.deepEqual((emptyTasks.body as { tasks: unknown[] }).tasks, []);
  assert.equal((emptyTasks.body as { nextCursor: unknown }).nextCursor, null);

  // WP11.4: read-only config inventory. The default read is passive; only an
  // explicit validate=1 asks for path metadata, and nothing may be written.
  type InventoryBody = {
    hostId: string;
    kind: string;
    configRevision: number;
    validate: boolean;
    generatedAt: number;
    fields: Array<{ field: string; class: string; kind: string; present: boolean }>;
    pathReferences: Array<{
      field: string;
      scope: string;
      state: string;
      kind: string | null;
    }>;
    unknownFields: Array<{ field: string; valueType: string }>;
    providerProbes: Array<{
      provider: string;
      cached: boolean;
      availability: string | null;
    }>;
  };
  const missingInventory = await call(`/api/hosts/${crypto.randomUUID()}/config/inventory`);
  assert.equal(missingInventory.status, 404);
  assert.equal((missingInventory.body as { code?: string }).code, "not_found");

  const inventoryDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-inventory-api-"));
  const inventoryBinary = path.join(inventoryDir, "codex");
  fs.writeFileSync(inventoryBinary, "fixture\n");
  const inventoryCreated = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "inventory fixture",
      kind: "local",
      codexBin: inventoryBinary,
      codexHome: path.join(inventoryDir, "missing-home"),
    },
  });
  assert.equal(inventoryCreated.status, 200);
  const inventoryHostId = (inventoryCreated.body as { host: { id: string } }).host.id;
  const inventoryRevision = (inventoryCreated.body as {
    host: { configRevision?: number };
  }).host.configRevision;
  assert.equal(typeof inventoryRevision, "number");

  const passiveInventory = await call(`/api/hosts/${inventoryHostId}/config/inventory`);
  assert.equal(passiveInventory.status, 200);
  const passiveBody = passiveInventory.body as InventoryBody;
  assert.equal(passiveBody.hostId, inventoryHostId);
  assert.equal(passiveBody.configRevision, inventoryRevision);
  assert.equal(passiveBody.validate, false);
  assert.deepEqual(passiveBody.unknownFields, []);
  assert.equal(
    passiveBody.fields.find((field) => field.field === "name")?.class,
    "local-only",
  );
  assert.equal(
    passiveBody.fields.find((field) => field.field === "providers")?.class,
    "syncable",
  );
  assert.equal(
    passiveBody.fields.find((field) => field.field === "codexBin")?.class,
    "reference",
  );
  assert.equal(
    passiveBody.fields.find((field) => field.field === "sshKeyPath")?.class,
    "authorization",
  );
  const passivePaths = new Map(
    passiveBody.pathReferences.map((entry) => [entry.field, entry]),
  );
  assert.equal(passivePaths.get("codexBin")?.state, "not_checked");
  assert.equal(passivePaths.get("codexHome")?.state, "not_checked");
  assert.equal(passivePaths.get("sshKeyPath")?.state, "unset");
  assert.equal(passiveBody.providerProbes.every((entry) => entry.cached === false), true);

  const validatedInventory = await call(
    `/api/hosts/${inventoryHostId}/config/inventory?validate=1`,
  );
  assert.equal(validatedInventory.status, 200);
  const validatedBody = validatedInventory.body as InventoryBody;
  assert.equal(validatedBody.validate, true);
  assert.equal(validatedBody.configRevision, inventoryRevision);
  const validatedPaths = new Map(
    validatedBody.pathReferences.map((entry) => [entry.field, entry]),
  );
  assert.equal(validatedPaths.get("codexBin")?.state, "resolves");
  assert.equal(validatedPaths.get("codexBin")?.kind, "file");
  assert.equal(validatedPaths.get("codexHome")?.state, "missing");

  // A stored config change bumps the monotonic revision exposed to clients.
  const inventoryRenamed = await call(`/api/hosts/${inventoryHostId}`, {
    method: "PATCH",
    body: { name: "inventory fixture renamed" },
  });
  assert.equal(inventoryRenamed.status, 200);
  const renamedRevision = (inventoryRenamed.body as {
    host: { configRevision: number };
  }).host.configRevision;
  assert.ok(renamedRevision > Number(inventoryRevision));
  const revisedInventory = await call(`/api/hosts/${inventoryHostId}/config/inventory`);
  assert.equal(revisedInventory.status, 200);
  assert.equal((revisedInventory.body as InventoryBody).configRevision, renamedRevision);

  // Legacy/foreign keys are diagnostics only; the route must not reject them.
  const unknownInventoryId = crypto.randomUUID();
  const unknownInventoryDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  const unknownInventoryNow = Date.now();
  unknownInventoryDb
    .prepare(
      "INSERT INTO hosts (id, user_id, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(
      unknownInventoryId,
      userId,
      JSON.stringify({
        name: "legacy inventory fixture",
        kind: "local",
        legacyToken: "redacted-fixture",
      }),
      unknownInventoryNow,
      unknownInventoryNow,
    );
  unknownInventoryDb.close();
  const unknownInventory = await call(
    `/api/hosts/${unknownInventoryId}/config/inventory`,
  );
  assert.equal(unknownInventory.status, 200);
  const unknownInventoryBody = unknownInventory.body as InventoryBody;
  assert.deepEqual(unknownInventoryBody.unknownFields, [
    { field: "legacyToken", valueType: "string" },
  ]);
  assert.equal(
    unknownInventoryBody.fields.every((field) => field.field !== "legacyToken"),
    true,
  );

  assert.equal((await call(`/api/hosts/${unknownInventoryId}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/hosts/${inventoryHostId}`, { method: "DELETE" })).status, 200);
  fs.rmSync(inventoryDir, { recursive: true, force: true });

  // A Local Host the user disabled is re-enabled by the explicit recovery
  // route instead of returning a hidden Host as a false success.
  const disabled = await call(`/api/hosts/${localDefaultId}`, {
    method: "PATCH",
    body: { enabled: false },
  });
  assert.equal(disabled.status, 200);
  const restored = await call("/api/hosts/local-default", { method: "POST" });
  assert.equal(restored.status, 200);
  const restoredBody = restored.body as {
    host: { id: string; enabled?: boolean };
    created: boolean;
    restored: boolean;
  };
  assert.equal(restoredBody.created, false);
  assert.equal(restoredBody.restored, true);
  assert.equal(restoredBody.host.id, localDefaultId);
  assert.equal(restoredBody.host.enabled, true);
  assert.equal((await call(`/api/hosts/${localDefaultId}`, { method: "DELETE" })).status, 200);

  const remoteEntry = await call("/api/auth/remote-entry");
  const remoteEntryBody = remoteEntry.body as {
    readOnly: boolean;
    gateway: { host: string; port: number; exposure: string };
    boundary: {
      deploymentMode: string;
      bindMode: string;
      scheme: string;
      forwardedProto: string | null;
      trustedProxies: boolean;
      csrfEnforced: boolean;
      cspSet: boolean;
      secureCookie: boolean;
    };
    session: { secure: boolean; cookieName: string };
    csrf: { status: string };
    csp: { status: string };
    relay: { status: string };
  };
  assert.equal(remoteEntry.status, 200);
  assert.equal(remoteEntry.headers.get("cache-control"), "no-store");
  assert.equal(remoteEntryBody.readOnly, true);
  assert.deepEqual(remoteEntryBody.gateway, {
    host: "127.0.0.1",
    port: PORT,
    exposure: "loopback",
  });
  assert.deepEqual(remoteEntryBody.boundary, {
    deploymentMode: "loopback",
    bindMode: "loopback",
    scheme: "http",
    forwardedProto: null,
    trustedProxies: false,
    csrfEnforced: false,
    cspSet: false,
    secureCookie: false,
  });
  assert.equal(remoteEntryBody.session.cookieName, "ch_session");
  assert.equal(remoteEntryBody.session.secure, false);
  assert.equal(remoteEntryBody.csrf.status, "not_enforced");
  assert.equal(remoteEntryBody.csp.status, "not_set");
  assert.equal(remoteEntryBody.relay.status, "not_configured");

  const csrfHttp = await call("/api/auth/csrf", {
    headers: { "x-forwarded-proto": "http" },
  });
  const httpCsrfCookie = csrfHttp.headers
    .getSetCookie()
    .find((entry) => entry.startsWith("ch_csrf="));
  assert.ok(httpCsrfCookie, "HTTP /auth/csrf must set ch_csrf");
  assert.doesNotMatch(httpCsrfCookie, /;\s*secure/i);

  const csrfHttps = await call("/api/auth/csrf", {
    headers: { "x-forwarded-proto": "https" },
  });
  const httpsCsrfCookie = csrfHttps.headers
    .getSetCookie()
    .find((entry) => entry.startsWith("ch_csrf="));
  assert.ok(httpsCsrfCookie, "HTTPS /auth/csrf must set ch_csrf");
  assert.match(httpsCsrfCookie, /;\s*secure/i);

  const pairingBlocked = await call("/api/auth/device-pairing");
  const blockedBody = pairingBlocked.body as {
    revision: string;
    state: string;
    autoAuthorize: boolean;
    authorization: { grantsSession: boolean };
    sessionBoundary: { createsSession: boolean };
    pending: unknown;
    blocked: { reason?: string } | null;
  };
  assert.equal(pairingBlocked.status, 200);
  assert.equal(pairingBlocked.headers.get("cache-control"), "no-store");
  assert.equal(blockedBody.revision, "device-pairing-v1");
  assert.equal(blockedBody.state, "blocked");
  assert.equal(blockedBody.autoAuthorize, false);
  assert.equal(blockedBody.authorization.grantsSession, false);
  assert.equal(blockedBody.sessionBoundary.createsSession, false);
  assert.equal(blockedBody.pending, null);
  assert.equal(blockedBody.blocked?.reason, "no_pending_pairing_intent");

  const pairingScope = [{ type: "host", id: "pairing-api-fixture" }];
  const pairingCreate = await call("/api/auth/device-pairing", {
    method: "POST",
    body: { requestedScope: pairingScope },
  });
  const pairingBody = pairingCreate.body as {
    state: string;
    autoAuthorize: boolean;
    authorization: { grantsSession: boolean };
    sessionBoundary: { createsSession: boolean; modifiesCookie: boolean };
    pending: { code: string; ttlSeconds: number; singleUse: boolean } | null;
  };
  assert.equal(pairingCreate.status, 201);
  assert.equal(pairingCreate.headers.get("cache-control"), "no-store");
  assert.equal(pairingCreate.headers.getSetCookie?.().length ?? 0, 0);
  assert.equal(pairingBody.state, "pending_confirmation");
  assert.equal(pairingBody.autoAuthorize, false);
  assert.equal(pairingBody.authorization.grantsSession, false);
  assert.equal(pairingBody.sessionBoundary.createsSession, false);
  assert.equal(pairingBody.sessionBoundary.modifiesCookie, false);
  assert.equal(pairingBody.pending?.singleUse, true);
  assert.equal(pairingBody.pending?.ttlSeconds, 600);
  assert.ok((pairingBody.pending?.code ?? "").length >= 20);

  const pairingPending = await call("/api/auth/device-pairing");
  const pendingBody = pairingPending.body as {
    state: string;
    pending: { code: string } | null;
  };
  assert.equal(pairingPending.status, 200);
  assert.equal(pendingBody.state, "pending_confirmation");
  assert.equal(pendingBody.pending?.code, "");

  const pairingConflict = await call("/api/auth/device-pairing", {
    method: "POST",
    body: { requestedScope: pairingScope },
  });
  assert.equal(pairingConflict.status, 409);
  assert.equal((pairingConflict.body as { code?: string }).code, "pairing_intent_active");

  const badLogin = await call("/api/auth/login", {
    method: "POST",
    body: {
      username: (setup.body as { user: { username: string } }).user.username,
      password: "nope",
    },
  });
  assert.equal(badLogin.status, 401);
  assert.equal((badLogin.body as { code?: string }).code, "unauthenticated");

  const malformedJson = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{",
  });
  assert.equal(malformedJson.status, 400);
  assert.equal(
    ((await malformedJson.json()) as { code?: string }).code,
    "validation_failed",
  );

  const unknownRoute = await call("/api/not-a-route");
  assert.equal(unknownRoute.status, 404);
  assert.equal((unknownRoute.body as { code?: string }).code, "not_found");

  const unknownService = await call("/svc/not-a-service/");
  assert.equal(unknownService.status, 404);
  assert.equal((unknownService.body as { code?: string }).code, undefined);

  const claudeHome = path.join(dataDir, "claude-home");
  const claudeProject = path.join(claudeHome, "projects", "fixture-project");
  fs.mkdirSync(claudeProject, { recursive: true });
  fs.writeFileSync(
    path.join(claudeProject, "claude-session-1.jsonl"),
    [
      JSON.stringify({
        type: "user",
        timestamp: "2026-11-27T10:00:00.000Z",
        cwd:
          process.platform === "win32"
            ? "C:\\Projects\\claude-fixture"
            : "/projects/claude-fixture",
        slug: "Claude fixture conversation",
        message: { role: "user", content: [{ type: "text", text: "fixture prompt" }] },
      }),
    ].join("\n"),
  );
  const created = await call("/api/hosts", {
    method: "POST",
    body: { name: "local test", kind: "local", claudeHome },
  });
  assert.equal(created.status, 200);
  const hostId = (created.body as { host: { id: string } }).host.id;
  assert.match(hostId, /^[0-9a-f-]{36}$/);

  const hosts = await call("/api/hosts");
  assert.equal((hosts.body as { hosts: unknown[] }).hosts.length, 1);
  const localTelemetry = await call(`/api/hosts/${hostId}/telemetry`);
  assert.equal(localTelemetry.status, 200);
  const telemetryBody = localTelemetry.body as {
    telemetry: {
      status: string;
      sampledAt: number | null;
      expiresAt: number | null;
      cpuPercent: number | null;
      load1: number | null;
      memory: { totalBytes: number } | null;
      disk: { totalBytes: number } | null;
    };
  };
  assert.equal(telemetryBody.telemetry.status, "fresh");
  assert.ok(Number.isFinite(telemetryBody.telemetry.sampledAt));
  assert.ok((telemetryBody.telemetry.expiresAt ?? 0) > (telemetryBody.telemetry.sampledAt ?? 0));
  assert.ok((telemetryBody.telemetry.memory?.totalBytes ?? 0) > 0);
  assert.ok((telemetryBody.telemetry.disk?.totalBytes ?? 0) > 0);
  if (process.platform === "win32") {
    assert.ok(
      typeof telemetryBody.telemetry.cpuPercent === "number"
      && Number.isFinite(telemetryBody.telemetry.cpuPercent)
      && telemetryBody.telemetry.cpuPercent >= 0
      && telemetryBody.telemetry.cpuPercent <= 100,
      "Windows local telemetry reports real os.cpus() tick-delta CPU%",
    );
    assert.equal(telemetryBody.telemetry.load1, null, "Windows has no load average");
  }
  const localTelemetryAgain = await call(`/api/hosts/${hostId}/telemetry`);
  assert.equal(localTelemetryAgain.status, 200);
  const cachedBody = localTelemetryAgain.body as typeof telemetryBody;
  assert.equal(cachedBody.telemetry.sampledAt, telemetryBody.telemetry.sampledAt);
  assert.equal(cachedBody.telemetry.expiresAt, telemetryBody.telemetry.expiresAt);

  const recommendation = await call("/api/hosts/recommendation");
  assert.equal(recommendation.status, 200);
  const recommendationBody = recommendation.body as {
    generatedAt: number;
    recommendations: Array<{
      hostId: string;
      kind: string;
      rank: number;
      score: number | null;
      reasons: string[];
      telemetry: { status: string; fresh: boolean; ageMs: number | null };
    }>;
    excluded: unknown[];
  };
  assert.equal(typeof recommendationBody.generatedAt, "number");
  assert.equal(recommendationBody.recommendations.length, 1);
  const topRecommendation = recommendationBody.recommendations[0];
  assert.equal(topRecommendation.hostId, hostId);
  assert.equal(topRecommendation.kind, "local");
  assert.equal(topRecommendation.rank, 1);
  assert.equal(topRecommendation.telemetry.status, "fresh");
  assert.equal(topRecommendation.telemetry.fresh, true);
  assert.equal(typeof topRecommendation.telemetry.ageMs, "number");
  assert.ok(topRecommendation.score === null || Number.isFinite(topRecommendation.score));
  assert.ok(topRecommendation.reasons.includes("fresh_telemetry"));
  assert.equal(recommendationBody.excluded.length, 0);

  // Host semantics are explicit configuration only; an unconfigured Host must
  // never inherit the Gateway OS or its home directory.
  const unconfiguredDescription = (hosts.body as {
    hosts: Array<{
      id: string;
      platform: string;
      caseSensitivity: string;
      homePath: string | null;
    }>;
  }).hosts.find((entry) => entry.id === hostId);
  assert.equal(unconfiguredDescription?.platform, "unknown");
  assert.equal(unconfiguredDescription?.caseSensitivity, "unknown");
  assert.equal(unconfiguredDescription?.homePath, null);

  // Host semantics are reported by the Host adapter, not writable HostInput.
  // A browser-supplied platform must not become trusted path state.
  const browserSemantics = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "browser semantics fixture",
      kind: "local",
      platform: "posix",
      caseSensitivity: "sensitive",
      homePath: "/home/browser",
    },
  });
  assert.equal(browserSemantics.status, 200);
  const browserSemanticsId = (browserSemantics.body as { host: { id: string } }).host.id;
  const semanticsList = await call("/api/hosts");
  const semanticsDescription = (semanticsList.body as {
    hosts: Array<{
      id: string;
      platform: string;
      caseSensitivity: string;
      homePath: string | null;
    }>;
  }).hosts.find((entry) => entry.id === browserSemanticsId);
  assert.equal(semanticsDescription?.platform, "unknown");
  assert.equal(semanticsDescription?.caseSensitivity, "unknown");
  assert.equal(semanticsDescription?.homePath, null);
  assert.equal((await call(`/api/hosts/${browserSemanticsId}`, { method: "DELETE" })).status, 200);

  const semanticsHostId = crypto.randomUUID();
  const semanticsHostDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  const semanticsHostNow = Date.now();
  semanticsHostDb.prepare(
    "INSERT INTO hosts (id, user_id, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(
    semanticsHostId,
    userId,
    JSON.stringify({
      name: "host path semantics fixture",
      kind: "local",
      platform: "posix",
      caseSensitivity: "sensitive",
    }),
    semanticsHostNow,
    semanticsHostNow,
  );
  semanticsHostDb.close();
  const semanticsConfiguredList = await call("/api/hosts");
  const semanticsConfigured = (semanticsConfiguredList.body as {
    hosts: Array<{
      id: string;
      platform: string;
      caseSensitivity: string;
      homePath: string | null;
    }>;
  }).hosts.find((entry) => entry.id === semanticsHostId);
  assert.equal(semanticsConfigured?.platform, "posix");
  assert.equal(semanticsConfigured?.caseSensitivity, "sensitive");
  assert.equal(semanticsConfigured?.homePath, null);
  const semanticsPatched = await call(`/api/hosts/${semanticsHostId}`, {
    method: "PATCH",
    body: { name: "host path semantics fixture renamed" },
  });
  assert.equal(semanticsPatched.status, 200);
  assert.equal(
    (semanticsPatched.body as { host: { platform: string } }).host.platform,
    "posix",
  );
  assert.equal(
    (semanticsPatched.body as { host: { caseSensitivity: string } }).host.caseSensitivity,
    "sensitive",
  );

  const wrongPlatformMedia = await call(
    `/api/hosts/${semanticsHostId}/media?path=${encodeURIComponent("C:\\temp\\pixel.png")}&legacy=1`,
  );
  assert.equal(wrongPlatformMedia.status, 400);
  assert.equal((wrongPlatformMedia.body as { code?: string }).code, "invalid_path");
  const escapingMedia = await call(
    `/api/hosts/${semanticsHostId}/media?path=${encodeURIComponent("/tmp/../etc/pixel.png")}&legacy=1`,
  );
  assert.equal(escapingMedia.status, 400);
  assert.equal((escapingMedia.body as { code?: string }).code, "path_outside_scope");
  const gatewayHomeRef = await call(
    `/api/hosts/${semanticsHostId}/media?path=${encodeURIComponent("~/pixel.png")}&legacy=1`,
  );
  assert.equal(gatewayHomeRef.status, 400);
  assert.equal((gatewayHomeRef.body as { code?: string }).code, "invalid_path");
  assert.match((gatewayHomeRef.body as { error: string }).error, /host home path is unknown/);

  // A gateway-local fixture file must only be readable when the Host itself can
  // serve it. A failed ws/agent transport may not turn into a Gateway read.
  const gatewayOnlyMediaPath = path.join(dataDir, "gateway-only-pixel.png");
  fs.writeFileSync(gatewayOnlyMediaPath, Buffer.from("gateway-only", "utf8"));
  const unreachableMediaHost = await call("/api/hosts", {
    method: "POST",
    body: { name: "media fallback ws fixture", kind: "ws", wsUrl: "ws://127.0.0.1:1" },
  });
  assert.equal(unreachableMediaHost.status, 200);
  const unreachableMediaHostId = (unreachableMediaHost.body as { host: { id: string } }).host.id;
  const wsMediaFallback = await call(
    `/api/hosts/${unreachableMediaHostId}/media?path=${encodeURIComponent(gatewayOnlyMediaPath)}&legacy=1`,
  );
  assert.equal(wsMediaFallback.status, 502);
  const wsFileFallback = await call(
    `/api/hosts/${unreachableMediaHostId}/file?path=${encodeURIComponent(gatewayOnlyMediaPath)}&legacy=1`,
  );
  assert.equal(wsFileFallback.status, 502);

  const fallbackAgentId = crypto.randomUUID();
  const fallbackAgentDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  const fallbackAgentNow = Date.now();
  fallbackAgentDb.prepare(
    "INSERT INTO hosts (id, user_id, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(
    fallbackAgentId,
    userId,
    JSON.stringify({ name: "media fallback agent fixture", kind: "agent", agentId: "missing" }),
    fallbackAgentNow,
    fallbackAgentNow,
  );
  fallbackAgentDb.close();
  const agentMediaFallback = await call(
    `/api/hosts/${fallbackAgentId}/media?path=${encodeURIComponent(gatewayOnlyMediaPath)}&legacy=1`,
  );
  assert.equal(agentMediaFallback.status, 502);
  const agentFileFallback = await call(
    `/api/hosts/${fallbackAgentId}/file?path=${encodeURIComponent(gatewayOnlyMediaPath)}&legacy=1`,
  );
  assert.equal(agentFileFallback.status, 502);

  // Explicit adapter/UI media can mint a scoped ref only inside a verified
  // Workspace. A Host identity PATCH must drop it because old paths may now
  // point at a different machine.
  const identityRoot = path.join(dataDir, "identity-workspace");
  fs.mkdirSync(identityRoot, { recursive: true });
  fs.writeFileSync(path.join(identityRoot, "pixel.png"), Buffer.from("identity-pixel"));
  const identityHostResult = await call("/api/hosts", {
    method: "POST",
    body: { name: "media identity fixture", kind: "local" },
  });
  assert.equal(identityHostResult.status, 200);
  const identityHostId = (identityHostResult.body as { host: { id: string } }).host.id;
  const identityWorkspaceResult = await call("/api/workspaces", {
    method: "POST",
    body: { hostId: identityHostId, cwd: identityRoot },
  });
  assert.equal(identityWorkspaceResult.status, 201);
  const identityWorkspaceId = (
    identityWorkspaceResult.body as { workspace: { id: string } }
  ).workspace.id;
  assert.equal(
    (await call(`/api/workspaces/${identityWorkspaceId}/verify`, { method: "POST" })).status,
    200,
  );
  const mintedRef = await call(`/api/hosts/${identityHostId}/media/ref`, {
    method: "POST",
    body: { workspaceId: identityWorkspaceId, path: "pixel.png" },
  });
  assert.equal(mintedRef.status, 200);
  const mintedToken = (mintedRef.body as { media: string }).media;
  assert.ok(mintedToken);
  assert.equal("path" in (mintedRef.body as Record<string, unknown>), false);
  const identityPatch = await call(`/api/hosts/${identityHostId}`, {
    method: "PATCH",
    body: { codexHome: path.join(dataDir, "identity-codex-home") },
  });
  assert.equal(identityPatch.status, 200);
  const identityMappingDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  assert.equal(
    Number(
      identityMappingDb
        .prepare("SELECT COUNT(*) AS count FROM path_mappings WHERE host_id = ?")
        .get(identityHostId)?.count,
    ),
    0,
  );
  identityMappingDb.close();
  const staleRef = await call(`/api/hosts/${identityHostId}/media?media=${mintedToken}`);
  assert.equal(staleRef.status, 404);
  assert.equal((staleRef.body as { code?: string }).code, "media_not_found");

  // A legacy SSH row predates `codexSshTransport`. The dialog shows the runtime
  // default `proxy`, and saving unchanged must not compare `undefined` against
  // `proxy` and revoke verified paths. Transport is not Host identity: path
  // reports always run over the SSH target, not through the Codex transport.
  const legacySshId = crypto.randomUUID();
  const legacySshDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  const legacySshNow = Date.now();
  legacySshDb
    .prepare("INSERT INTO hosts (id, user_id, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run(
      legacySshId,
      userId,
      JSON.stringify({
        name: "legacy ssh fixture",
        kind: "ssh",
        sshTarget: "fixture.invalid",
        platform: "posix",
        caseSensitivity: "sensitive",
        homePath: "/home/fixture",
      }),
      legacySshNow,
      legacySshNow,
    );
  legacySshDb.close();
  const legacyWorkspaceResult = await call("/api/workspaces", {
    method: "POST",
    body: { hostId: legacySshId, cwd: "/srv/fixture" },
  });
  assert.equal(legacyWorkspaceResult.status, 201);
  const legacyWorkspaceId = (
    legacyWorkspaceResult.body as { workspace: { id: string } }
  ).workspace.id;
  const legacySeedToken = crypto.randomBytes(18).toString("hex");
  const legacySeedDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  const legacySeededAt = Date.now();
  legacySeedDb
    .prepare(
      "INSERT INTO path_mappings (id, user_id, host_id, workspace_id, local_root, host_root, state, platform, case_sensitivity, home_path, verified_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      crypto.randomUUID(),
      userId,
      legacySshId,
      legacyWorkspaceId,
      "/srv/fixture",
      "/srv/fixture",
      "verified",
      "posix",
      "sensitive",
      "/home/fixture",
      legacySeededAt,
      legacySeededAt,
      legacySeededAt,
    );
  legacySeedDb
    .prepare(
      "INSERT INTO media_refs (token, user_id, host_id, scope, workspace_id, path, cwd, kind, mime, name, size, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      legacySeedToken,
      userId,
      legacySshId,
      "workspace",
      legacyWorkspaceId,
      "pixel.png",
      "/srv/fixture",
      "image",
      "image/png",
      "pixel.png",
      5,
      legacySeededAt,
      legacySeededAt + 3_600_000,
    );
  legacySeedDb.close();
  const legacyStoredState = () => {
    const snapshot = new DatabaseSync(path.join(dataDir, "hub.db"));
    const mappings = snapshot
      .prepare("SELECT id FROM path_mappings WHERE user_id = ? AND host_id = ?")
      .all(userId, legacySshId) as Array<{ id: string }>;
    const refs = snapshot
      .prepare("SELECT token FROM media_refs WHERE user_id = ? AND host_id = ?")
      .all(userId, legacySshId) as Array<{ token: string }>;
    snapshot.close();
    return { mappings: mappings.length, refs: refs.map((row) => row.token) };
  };

  const legacySave = await call(`/api/hosts/${legacySshId}`, {
    method: "PATCH",
    body: {
      name: "legacy ssh fixture",
      kind: "ssh",
      sshTarget: "fixture.invalid",
      codexSshTransport: "proxy",
    },
  });
  assert.equal(legacySave.status, 200);
  const legacyHosts = (await call("/api/hosts")).body as {
    hosts: Array<Record<string, unknown>>;
  };
  const legacyHost = legacyHosts.hosts.find((entry) => entry.id === legacySshId);
  assert.equal(legacyHost?.platform, "posix");
  assert.equal(legacyHost?.homePath, "/home/fixture");
  assert.deepEqual(legacyStoredState(), { mappings: 1, refs: [legacySeedToken] });
  const legacyWorkspaces = (await call("/api/workspaces")).body as {
    workspaces: Array<{ id: string; verification: { state: string } | null }>;
  };
  assert.equal(
    legacyWorkspaces.workspaces.find((entry) => entry.id === legacyWorkspaceId)?.verification
      ?.state,
    "verified",
  );

  const transportSwitch = await call(`/api/hosts/${legacySshId}`, {
    method: "PATCH",
    body: { codexSshTransport: "managed-websocket" },
  });
  assert.equal(transportSwitch.status, 200);
  assert.deepEqual(legacyStoredState(), { mappings: 1, refs: [legacySeedToken] });

  // The protective behavior still applies when the machine identity changes.
  const legacyIdentityChange = await call(`/api/hosts/${legacySshId}`, {
    method: "PATCH",
    body: { sshTarget: "fixture-two.invalid" },
  });
  assert.equal(legacyIdentityChange.status, 200);
  assert.deepEqual(legacyStoredState(), { mappings: 0, refs: [] });
  const legacyWorkspacesAfter = (await call("/api/workspaces")).body as {
    workspaces: Array<{ id: string; verification: Record<string, unknown> | null }>;
  };
  assert.equal(
    legacyWorkspacesAfter.workspaces.find((entry) => entry.id === legacyWorkspaceId)
      ?.verification,
    null,
  );
  assert.equal((await call(`/api/hosts/${legacySshId}`, { method: "DELETE" })).status, 200);

  // Optional SSH config accepts explicit nulls/blank strings to clear values,
  // and empty values are never stored as file paths.
  const optionalSsh = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "ssh optional fixture",
      kind: "ssh",
      sshTarget: "fixture.invalid",
      sshPort: 2222,
      sshKeyPath: "/fixture/id_ed25519",
      sshKnownHostsPath: "/fixture/known_hosts",
      codexSshTransport: "managed-websocket",
      enabled: false,
    },
  });
  assert.equal(optionalSsh.status, 200);
  const optionalSshId = (optionalSsh.body as { host: { id: string } }).host.id;
  const optionalSshHost = (optionalSsh.body as { host: Record<string, unknown> }).host;
  assert.equal(optionalSshHost.sshPort, 2222);
  assert.equal(optionalSshHost.sshKeyPath, "/fixture/id_ed25519");
  assert.equal(optionalSshHost.sshKnownHostsPath, "/fixture/known_hosts");
  assert.equal(optionalSshHost.codexSshTransport, "managed-websocket");

  const clearedPort = await call(`/api/hosts/${optionalSshId}`, {
    method: "PATCH",
    body: { sshPort: null },
  });
  assert.equal(clearedPort.status, 200);
  assert.equal(
    Object.hasOwn((clearedPort.body as { host: Record<string, unknown> }).host, "sshPort"),
    false,
  );

  const clearedPaths = await call(`/api/hosts/${optionalSshId}`, {
    method: "PATCH",
    body: { sshKeyPath: null, sshKnownHostsPath: "   " },
  });
  assert.equal(clearedPaths.status, 200);
  const clearedPathsHost = (clearedPaths.body as { host: Record<string, unknown> }).host;
  assert.equal(Object.hasOwn(clearedPathsHost, "sshKeyPath"), false);
  assert.equal(Object.hasOwn(clearedPathsHost, "sshKnownHostsPath"), false);

  const resetKnownHosts = await call(`/api/hosts/${optionalSshId}`, {
    method: "PATCH",
    body: { sshKnownHostsPath: "/fixture/known_hosts-v2" },
  });
  assert.equal(resetKnownHosts.status, 200);
  assert.equal(
    (resetKnownHosts.body as { host: Record<string, unknown> }).host.sshKnownHostsPath,
    "/fixture/known_hosts-v2",
  );

  const clearedTransport = await call(`/api/hosts/${optionalSshId}`, {
    method: "PATCH",
    body: { codexSshTransport: null },
  });
  assert.equal(clearedTransport.status, 200);
  assert.equal(
    Object.hasOwn(
      (clearedTransport.body as { host: Record<string, unknown> }).host,
      "codexSshTransport",
    ),
    false,
  );

  const badTransport = await call(`/api/hosts/${optionalSshId}`, {
    method: "PATCH",
    body: { codexSshTransport: "sidecar" },
  });
  assert.equal(badTransport.status, 400);
  assert.equal(
    (badTransport.body as { error: string }).error,
    "codexSshTransport must be proxy or managed-websocket",
  );

  const badPort = await call(`/api/hosts/${optionalSshId}`, {
    method: "PATCH",
    body: { sshPort: "2222x" },
  });
  assert.equal(badPort.status, 400);
  assert.equal(
    (badPort.body as { error: string }).error,
    "sshPort must be an integer between 1 and 65535",
  );

  const secretPath = `C:\\secrets\\${crypto.randomUUID()}\\id_ed25519`;
  const badKeyPath = await call(`/api/hosts/${optionalSshId}`, {
    method: "PATCH",
    body: { sshKeyPath: `${secretPath}\u0000root` },
  });
  assert.equal(badKeyPath.status, 400);
  assert.equal((badKeyPath.body as { error: string }).error, "sshKeyPath is invalid");
  assert.equal(JSON.stringify(badKeyPath.body).includes("secrets"), false);

  const badKnownHosts = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "bad known hosts fixture",
      kind: "ssh",
      sshTarget: "fixture.invalid",
      sshKnownHostsPath: `${secretPath}\u0001`,
    },
  });
  assert.equal(badKnownHosts.status, 400);
  assert.equal(
    (badKnownHosts.body as { error: string }).error,
    "sshKnownHostsPath is invalid",
  );
  assert.equal(JSON.stringify(badKnownHosts.body).includes("secrets"), false);

  // An explicit-null create payload (what the dialog sends for empty optional
  // fields) must not store blank paths.
  const sshNullCreate = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "ssh null fixture",
      kind: "ssh",
      sshTarget: "fixture.invalid",
      sshPort: null,
      sshKeyPath: "",
      sshKnownHostsPath: null,
      enabled: false,
    },
  });
  assert.equal(sshNullCreate.status, 200);
  const sshNullCreateHost = (sshNullCreate.body as { host: Record<string, unknown> }).host;
  const sshNullCreateId = (sshNullCreate.body as { host: { id: string } }).host.id;
  for (const field of ["sshPort", "sshKeyPath", "sshKnownHostsPath"]) {
    assert.equal(Object.hasOwn(sshNullCreateHost, field), false);
  }

  // SSH-only fields are ignored for other Host kinds and never echoed back.
  const sshOnlyFields = {
    sshPort: 2222,
    sshKeyPath: "/fixture/leak-key",
    sshKnownHostsPath: "/fixture/leak-known-hosts",
    codexSshTransport: "managed-websocket",
  };
  const wsWithSshFields = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "ws ssh field fixture",
      kind: "ws",
      wsUrl: "ws://127.0.0.1:1",
      enabled: false,
      ...sshOnlyFields,
    },
  });
  assert.equal(wsWithSshFields.status, 200);
  const wsWithSshFieldsHost = (wsWithSshFields.body as { host: Record<string, unknown> }).host;
  for (const field of Object.keys(sshOnlyFields)) {
    assert.equal(Object.hasOwn(wsWithSshFieldsHost, field), false);
  }
  const wsWithSshFieldsId = (wsWithSshFields.body as { host: { id: string } }).host.id;
  const wsSshFieldPatch = await call(`/api/hosts/${wsWithSshFieldsId}`, {
    method: "PATCH",
    body: sshOnlyFields,
  });
  assert.equal(wsSshFieldPatch.status, 200);
  for (const field of Object.keys(sshOnlyFields)) {
    assert.equal(
      Object.hasOwn((wsSshFieldPatch.body as { host: Record<string, unknown> }).host, field),
      false,
    );
  }

  assert.equal((await call(`/api/hosts/${semanticsHostId}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/hosts/${unreachableMediaHostId}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/hosts/${fallbackAgentId}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/hosts/${identityHostId}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/hosts/${optionalSshId}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/hosts/${sshNullCreateId}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/hosts/${wsWithSshFieldsId}`, { method: "DELETE" })).status, 200);

  const hostCapabilities = await call(`/api/providers?hostId=${hostId}`);
  assert.equal(hostCapabilities.status, 200);
  const capabilityBody = hostCapabilities.body as {
    hostId: string;
    providers: Array<{
      hostId: string;
      provider: string;
      availability: string;
      capabilities: Record<string, string>;
      nativeInput?: { slash: string; mention: string };
    }>;
  };
  assert.equal(capabilityBody.hostId, hostId);
  assert.equal(capabilityBody.providers.length, 3);
  assert.ok(capabilityBody.providers.every((entry) => entry.hostId === hostId));
  const allCapabilities = await call("/api/providers");
  assert.equal(allCapabilities.status, 200);
  assert.deepEqual(allCapabilities.body, { providers: capabilityBody.providers });
  const codexCapabilities = capabilityBody.providers.find((entry) => entry.provider === "codex");
  assert.equal(codexCapabilities?.availability, "available");
  assert.equal(codexCapabilities?.capabilities.send, "supported");
  assert.equal(codexCapabilities?.capabilities.slash, "unsupported");
  assert.equal(codexCapabilities?.capabilities.mention, "unsupported");
  // Structured app-server input has no slash/mention parser, but the native
  // Codex TUI terminal does. Keep those claims separate.
  assert.deepEqual(codexCapabilities?.nativeInput, {
    slash: "native-pty",
    mention: "native-pty",
  });
  const claudeCapabilities = capabilityBody.providers.find(
    (entry) => entry.provider === "claude-code",
  );
  assert.equal(claudeCapabilities?.capabilities.discover, "supported");
  assert.equal(claudeCapabilities?.capabilities.read, "supported");
  assert.equal(claudeCapabilities?.capabilities.terminal, "unsupported");
  assert.equal(claudeCapabilities?.capabilities.send, "supported");
  assert.deepEqual(claudeCapabilities?.nativeInput, {
    slash: "unsupported",
    mention: "unsupported",
  });
  const invalidProvider = await call(`/api/providers/not-a-provider?hostId=${hostId}`);
  assert.equal(invalidProvider.status, 404);

  // WP3.3a: `claudeBin` is the only Host-level Claude executable source. The
  // descriptor must flip `terminal` from that field alone, and malformed input
  // must fail closed before anything is stored.
  const invalidClaudeBin = await call("/api/hosts", {
    method: "POST",
    body: { name: "claude binary invalid", kind: "local", claudeBin: "bad\u0000bin" },
  });
  assert.equal(invalidClaudeBin.status, 400);
  assert.equal((invalidClaudeBin.body as { error?: string }).error, "claudeBin is invalid");
  assert.equal((invalidClaudeBin.body as { code?: string }).code, "validation_failed");

  const longClaudeBin = await call("/api/hosts", {
    method: "POST",
    body: { name: "claude binary long", kind: "local", claudeBin: `/${"a".repeat(1024)}` },
  });
  assert.equal(longClaudeBin.status, 400);
  assert.equal((longClaudeBin.body as { error?: string }).error, "claudeBin is invalid");

  const blankClaudeBinHost = await call("/api/hosts", {
    method: "POST",
    body: { name: "claude binary blank", kind: "local", claudeBin: "   " },
  });
  assert.equal(blankClaudeBinHost.status, 200);
  assert.equal(
    Object.hasOwn((blankClaudeBinHost.body as { host: Record<string, unknown> }).host, "claudeBin"),
    false,
  );

  const claudeBinHost = await call("/api/hosts", {
    method: "POST",
    body: { name: "claude binary fixture", kind: "local", claudeBin: "  /fixture/claude  " },
  });
  assert.equal(claudeBinHost.status, 200);
  const claudeBinHostBody = claudeBinHost.body as { host: { id: string; claudeBin?: string } };
  assert.equal(claudeBinHostBody.host.claudeBin, "/fixture/claude");
  const claudeBinHostId = claudeBinHostBody.host.id;

  const claudeBinDescriptor = await call(
    `/api/providers/claude-code?hostId=${claudeBinHostId}`,
  );
  assert.equal(claudeBinDescriptor.status, 200);
  assert.equal(
    (claudeBinDescriptor.body as { capabilities: Record<string, string> }).capabilities.terminal,
    "supported",
  );
  assert.equal(
    (claudeBinDescriptor.body as { capabilities: Record<string, string> }).capabilities.send,
    "supported",
  );
  assert.deepEqual((claudeBinDescriptor.body as { nativeInput: unknown }).nativeInput, {
    slash: "native-pty",
    mention: "native-pty",
  });

  const clearedClaudeBin = await call(`/api/hosts/${claudeBinHostId}`, {
    method: "PATCH",
    body: { claudeBin: null },
  });
  assert.equal(clearedClaudeBin.status, 200);
  assert.equal(
    Object.hasOwn((clearedClaudeBin.body as { host: Record<string, unknown> }).host, "claudeBin"),
    false,
  );
  const clearedClaudeDescriptor = await call(
    `/api/providers/claude-code?hostId=${claudeBinHostId}`,
  );
  assert.equal(
    (clearedClaudeDescriptor.body as { capabilities: Record<string, string> }).capabilities
      .terminal,
    "unsupported",
  );
  assert.deepEqual((clearedClaudeDescriptor.body as { nativeInput: unknown }).nativeInput, {
    slash: "unsupported",
    mention: "unsupported",
  });

  // SSH Hosts require their own explicit remote executable; the descriptor
  // mirrors that launch precondition instead of inheriting the Gateway env.
  const sshClaudeBinHost = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "ssh claude binary fixture",
      kind: "ssh",
      sshTarget: "fixture.invalid",
      claudeBin: "/fixture/claude",
    },
  });
  assert.equal(sshClaudeBinHost.status, 200);
  const sshClaudeBinHostId = (sshClaudeBinHost.body as { host: { id: string } }).host.id;
  const sshClaudeDescriptor = await call(
    `/api/providers/claude-code?hostId=${sshClaudeBinHostId}`,
  );
  assert.equal(sshClaudeDescriptor.status, 200);
  assert.equal(
    (sshClaudeDescriptor.body as { availability: string }).availability,
    "available",
  );
  assert.equal(
    (sshClaudeDescriptor.body as { capabilities: Record<string, string> }).capabilities.terminal,
    "supported",
  );
  assert.deepEqual((sshClaudeDescriptor.body as { nativeInput: unknown }).nativeInput, {
    slash: "native-pty",
    mention: "native-pty",
  });
  await call(`/api/hosts/${sshClaudeBinHostId}`, {
    method: "PATCH",
    body: { claudeBin: null },
  });
  const clearedSshClaudeDescriptor = await call(
    `/api/providers/claude-code?hostId=${sshClaudeBinHostId}`,
  );
  assert.equal(
    (clearedSshClaudeDescriptor.body as { capabilities: Record<string, string> }).capabilities
      .terminal,
    "unsupported",
  );
  assert.deepEqual((clearedSshClaudeDescriptor.body as { nativeInput: unknown }).nativeInput, {
    slash: "unsupported",
    mention: "unsupported",
  });

  for (const id of [
    (blankClaudeBinHost.body as { host: { id: string } }).host.id,
    claudeBinHostId,
    sshClaudeBinHostId,
  ]) {
    assert.equal((await call(`/api/hosts/${id}`, { method: "DELETE" })).status, 200);
  }

  const providerContractHost = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "provider contract fixture",
      kind: "local",
      providers: ["codex", "claude-code"],
    },
  });
  assert.equal(providerContractHost.status, 200);
  const providerContractHostId = (providerContractHost.body as { host: { id: string } }).host.id;

  const duplicateProviders = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "duplicate provider fixture",
      kind: "local",
      providers: ["codex", "codex"],
    },
  });
  assert.equal(duplicateProviders.status, 400);
  assert.equal((duplicateProviders.body as { code?: string }).code, "validation_failed");

  const emptyProviders = await call(`/api/hosts/${providerContractHostId}`, {
    method: "PATCH",
    body: { providers: [] },
  });
  assert.equal(emptyProviders.status, 200);
  assert.deepEqual(
    (emptyProviders.body as { host: { providers?: string[] } }).host.providers,
    [],
  );

  const preservedProviders = await call(`/api/hosts/${providerContractHostId}`, {
    method: "PATCH",
    body: { name: "provider contract fixture renamed" },
  });
  assert.equal(preservedProviders.status, 200);
  assert.deepEqual(
    (preservedProviders.body as { host: { providers?: string[] } }).host.providers,
    [],
  );

  const restoredProviders = await call(`/api/hosts/${providerContractHostId}`, {
    method: "PATCH",
    body: { providers: ["agy"] },
  });
  assert.equal(restoredProviders.status, 200);
  assert.deepEqual(
    (restoredProviders.body as { host: { providers?: string[] } }).host.providers,
    ["agy"],
  );
  const clearedProviders = await call(`/api/hosts/${providerContractHostId}`, {
    method: "PATCH",
    body: { providers: [] },
  });
  assert.equal(clearedProviders.status, 200);
  assert.deepEqual(
    (clearedProviders.body as { host: { providers?: string[] } }).host.providers,
    [],
  );

  cookie = "";
  const crossUserCapabilities = await call(`/api/providers?hostId=${providerContractHostId}`);
  assert.equal(crossUserCapabilities.status, 401);
  const crossUserList = await call("/api/providers");
  assert.equal(crossUserList.status, 401);

  cookie = "";
  const adminRelogin = await call("/api/auth/login", {
    method: "POST",
    body: { username: "admin", password: "admin-password-123" },
  });
  assert.equal(adminRelogin.status, 200);
  assert.equal((await call(`/api/hosts/${providerContractHostId}`, { method: "DELETE" })).status, 200);

  const missingCli = path.join(dataDir, "missing-provider-cli");
  const probeHostCreated = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "provider probe fixture",
      kind: "local",
      codexBin: missingCli,
      claudeBin: missingCli,
      agyBin: missingCli,
    },
  });
  assert.equal(probeHostCreated.status, 200);
  const probeHostId = (probeHostCreated.body as { host: { id: string } }).host.id;
  const probePath = (provider: string) =>
    `/api/hosts/${probeHostId}/providers/${provider}/probe`;
  for (const provider of ["codex", "agy", "claude-code"]) {
    const providerProbe = await call(probePath(provider), { method: "POST" });
    assert.equal(providerProbe.status, 200);
    const providerProbeBody = providerProbe.body as {
      hostId: string;
      provider: string;
      availability: string;
      version: string | null;
      loginStatus: string | null;
      error: string | null;
      probedAt: number;
      expiresAt: number;
    };
    assert.equal(providerProbeBody.hostId, probeHostId);
    assert.equal(providerProbeBody.provider, provider);
    assert.equal(providerProbeBody.availability, "missing");
    assert.equal(providerProbeBody.version, null);
    assert.equal(providerProbeBody.loginStatus, null);
    assert.equal(providerProbeBody.error, "provider CLI was not found on the host");
    assert.equal(providerProbeBody.expiresAt, providerProbeBody.probedAt + 10 * 60_000);
  }

  const probedDescriptors = await call(`/api/providers?hostId=${probeHostId}`);
  assert.equal(probedDescriptors.status, 200);
  assert.ok(
    (probedDescriptors.body as {
      providers: Array<{ probe: { availability: string } | null }>;
    }).providers.every((entry) => entry.probe?.availability === "missing"),
  );
  const cachedProbeDescriptor = await call(`/api/providers/codex?hostId=${probeHostId}`);
  assert.equal(cachedProbeDescriptor.status, 200);
  assert.equal(
    (cachedProbeDescriptor.body as { probe: { availability: string } | null }).probe?.availability,
    "missing",
  );

  // The same bounded probe must also report a binary that does exist. `node`
  // stands in for a CLI so the fixture stays deterministic on every machine.
  const foundProbeHost = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "provider probe found fixture",
      kind: "local",
      codexBin: process.execPath,
      claudeBin: missingCli,
      agyBin: missingCli,
    },
  });
  const foundProbeHostId = (foundProbeHost.body as { host: { id: string } }).host.id;
  const foundProbe = await call(
    `/api/hosts/${foundProbeHostId}/providers/codex/probe`,
    { method: "POST" },
  );
  const foundProbeBody = foundProbe.body as {
    provider: string;
    availability: string;
    version: string | null;
    loginStatus: string | null;
    probedAt: number;
    expiresAt: number;
  };
  assert.equal(foundProbeBody.provider, "codex");
  assert.equal(foundProbeBody.availability, "available");
  assert.match(foundProbeBody.version ?? "", /^\d+\.\d+\.\d+/);
  // `node login status` is not a Codex session, so only a truthful `unknown`
  // (or a skipped `null`) is acceptable here.
  assert.ok(foundProbeBody.loginStatus === null || foundProbeBody.loginStatus === "unknown");

  // An automatic readiness check may reuse the bounded cache. The existing
  // manual POST (no body) keeps forcing a fresh probe, and an explicit
  // `force: true` is equivalent to it.
  const automaticFoundProbe = await call(
    `/api/hosts/${foundProbeHostId}/providers/codex/probe`,
    { method: "POST", body: { force: false } },
  );
  assert.equal(automaticFoundProbe.status, 200);
  const automaticFoundProbeBody = automaticFoundProbe.body as {
    availability: string;
    probedAt: number;
    expiresAt: number;
  };
  assert.equal(automaticFoundProbeBody.availability, "available");
  assert.equal(automaticFoundProbeBody.probedAt, foundProbeBody.probedAt);
  assert.equal(automaticFoundProbeBody.expiresAt, foundProbeBody.expiresAt);

  const forcedFoundProbe = await call(
    `/api/hosts/${foundProbeHostId}/providers/codex/probe`,
    { method: "POST", body: { force: true } },
  );
  assert.equal(forcedFoundProbe.status, 200);
  const forcedFoundProbeBody = forcedFoundProbe.body as {
    probedAt: number;
    expiresAt: number;
  };
  assert.ok(forcedFoundProbeBody.probedAt > foundProbeBody.probedAt);
  assert.equal(forcedFoundProbeBody.expiresAt, forcedFoundProbeBody.probedAt + 10 * 60_000);
  const cachedAfterForce = await call(
    `/api/hosts/${foundProbeHostId}/providers/codex/probe`,
    { method: "POST", body: { force: false } },
  );
  assert.equal(
    (cachedAfterForce.body as { probedAt: number }).probedAt,
    forcedFoundProbeBody.probedAt,
  );

  // No verified Claude Code CLI contract: without an explicit binary the
  // probe must report unsupported instead of guessing an executable name.
  const unconfiguredHost = await call("/api/hosts", {
    method: "POST",
    body: { name: "provider probe unconfigured fixture", kind: "local" },
  });
  const unconfiguredHostId = (unconfiguredHost.body as { host: { id: string } }).host.id;
  const unconfiguredClaude = await call(
    `/api/hosts/${unconfiguredHostId}/providers/claude-code/probe`,
    { method: "POST" },
  );
  assert.equal(unconfiguredClaude.status, 200);
  assert.equal((unconfiguredClaude.body as { availability: string }).availability, "unsupported");
  assert.equal(
    (unconfiguredClaude.body as { error: string | null }).error,
    "provider CLI is not configured for this Host",
  );

  await call(`/api/hosts/${probeHostId}`, {
    method: "PATCH",
    body: { enabled: false },
  });
  const disabledProviderProbe = await call(probePath("codex"), { method: "POST" });
  assert.equal(disabledProviderProbe.status, 409);
  assert.equal((disabledProviderProbe.body as { code?: string }).code, "conflict");
  assert.equal((disabledProviderProbe.body as { kind?: string }).kind, "disabled");
  const disabledDescriptor = await call(`/api/providers/codex?hostId=${probeHostId}`);
  assert.equal(disabledDescriptor.status, 200);
  assert.equal((disabledDescriptor.body as { availability: string }).availability, "unsupported");
  assert.equal((disabledDescriptor.body as { probe?: unknown }).probe, null);

  const wsProbeHost = await call("/api/hosts", {
    method: "POST",
    body: { name: "provider probe ws fixture", kind: "ws", wsUrl: "ws://127.0.0.1:1" },
  });
  assert.equal(wsProbeHost.status, 200);
  const wsProbeHostId = (wsProbeHost.body as { host: { id: string } }).host.id;
  const wsProviderProbe = await call(
    `/api/hosts/${wsProbeHostId}/providers/codex/probe`,
    { method: "POST" },
  );
  assert.equal(wsProviderProbe.status, 409);
  assert.equal((wsProviderProbe.body as { code?: string }).code, "conflict");
  assert.equal((wsProviderProbe.body as { kind?: string }).kind, "unsupported");

  assert.equal((await call(`/api/hosts/${probeHostId}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/hosts/${foundProbeHostId}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/hosts/${unconfiguredHostId}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/hosts/${wsProbeHostId}`, { method: "DELETE" })).status, 200);

  const project = await call("/api/projects", {
    method: "POST",
    body: { name: "Workspace test" },
  });
  assert.equal(project.status, 201);
  const projectId = (project.body as { project: { id: string } }).project.id;
  assert.match(projectId, /^[0-9a-f-]{36}$/);

  const claudeIndex = await call(
    `/api/sessions?provider=claude-code&host=${hostId}`,
  );
  assert.equal(claudeIndex.status, 200);
  const claudeEntry = (claudeIndex.body as {
    sessions: Array<{
      id: string;
      identityKey: string;
      hostId: string;
      nativeId: string;
      provider: string;
      status: string;
      unread: boolean;
    }>;
  }).sessions[0];
  assert.equal(claudeEntry?.id, "claude:claude-session-1");
  assert.equal(claudeEntry?.provider, "claude-code");
  assert.equal(claudeEntry?.status, "unknown");
  assert.equal(claudeEntry?.unread, true);

  const claudeTranscript = await call(
    `/api/hosts/${hostId}/sessions/claude:claude-session-1?turns=5`,
  );
  assert.equal(claudeTranscript.status, 200);
  const claudeRead = claudeTranscript.body as {
    session: { id: string };
    turns: Array<{ items: Array<{ text: string | null }> }>;
  };
  assert.equal(claudeRead.session.id, "claude:claude-session-1");
  assert.equal(claudeRead.turns[0]?.items[0]?.text, "fixture prompt");

  // The terminal now checks the explicit binary before attempting path
  // authorization; configure the fixture executable so this assertion still
  // exercises the unverified transcript cwd instead of missing configuration.
  await call(`/api/hosts/${hostId}`, {
    method: "PATCH",
    body: { claudeBin: "/fixture/claude" },
  });
  const claudeTerminal = await call(
    `/api/hosts/${hostId}/sessions/claude:claude-session-1/terminal`,
    { method: "POST", body: {} },
  );
  assert.equal(claudeTerminal.status, 409);
  assert.equal((claudeTerminal.body as { code?: string }).code, "path_unverified");

  const claudeTerminalClose = await call(
    `/api/hosts/${hostId}/sessions/claude:claude-session-1/terminal`,
    { method: "DELETE" },
  );
  assert.equal(claudeTerminalClose.status, 404);
  assert.equal((claudeTerminalClose.body as { code?: string }).code, "not_found");
  await call(`/api/hosts/${hostId}`, {
    method: "PATCH",
    body: { claudeBin: null },
  });

  const claudeFiles = await call(
    `/api/hosts/${hostId}/sessions/claude:claude-session-1/files`,
  );
  assert.equal(claudeFiles.status, 409);

  const claudeMention = await call("/api/sessions/mentions/resolve", {
    method: "POST",
    body: {
      provider: "claude-code",
      hostId,
      nativeId: claudeEntry?.nativeId,
    },
  });
  assert.equal(claudeMention.status, 409);
  assert.equal((claudeMention.body as { code?: string }).code, "conflict");

  const claudeStateRead = await call("/api/sessions/state", {
    method: "PATCH",
    headers: { "Idempotency-Key": crypto.randomUUID() },
    body: {
      provider: "claude-code",
      hostId,
      nativeId: claudeEntry?.nativeId,
      identityKey: claudeEntry?.identityKey,
      readThroughAt: Date.now(),
    },
  });
  assert.equal(claudeStateRead.status, 200);
  const firstReadThroughAt = (claudeStateRead.body as { lastReadAt: number }).lastReadAt;
  const staleClaudeStateRead = await call("/api/sessions/state", {
    method: "PATCH",
    headers: { "Idempotency-Key": crypto.randomUUID() },
    body: {
      provider: "claude-code",
      hostId,
      nativeId: claudeEntry?.nativeId,
      identityKey: claudeEntry?.identityKey,
      readThroughAt: Math.max(0, firstReadThroughAt - 10_000),
    },
  });
  assert.equal(staleClaudeStateRead.status, 200);
  assert.equal(
    (staleClaudeStateRead.body as { lastReadAt: number }).lastReadAt,
    firstReadThroughAt,
  );
  const readClaudeIndex = await call(
    `/api/sessions?provider=claude-code&host=${hostId}`,
  );
  assert.equal(
    ((readClaudeIndex.body as { sessions: Array<{ unread: boolean }> }).sessions[0]?.unread),
    false,
  );
  const claudeArchived = await call("/api/sessions/state", {
    method: "PATCH",
    headers: { "Idempotency-Key": crypto.randomUUID() },
    body: {
      provider: "claude-code",
      hostId,
      nativeId: claudeEntry?.nativeId,
      identityKey: claudeEntry?.identityKey,
      archived: true,
    },
  });
  assert.equal(claudeArchived.status, 200);
  const activeClaudeIndex = await call(
    `/api/sessions?provider=claude-code&host=${hostId}`,
  );
  assert.equal((activeClaudeIndex.body as { sessions: unknown[] }).sessions.length, 0);
  const archivedClaudeIndex = await call(
    `/api/sessions?provider=claude-code&host=${hostId}&archived=1`,
  );
  assert.equal((archivedClaudeIndex.body as { sessions: unknown[] }).sessions.length, 1);
  const clearedClaudeHome = await call(`/api/hosts/${hostId}`, {
    method: "PATCH",
    body: { claudeHome: "" },
  });
  assert.equal(clearedClaudeHome.status, 200);
  assert.equal("claudeHome" in (clearedClaudeHome.body as { host: Record<string, unknown> }).host, false);

  const emptyProject = await call("/api/projects", {
    method: "POST",
    body: { name: "   " },
  });
  assert.equal(emptyProject.status, 400);

  const secondHost = await call("/api/hosts", {
    method: "POST",
    body: { name: "second test host", kind: "local" },
  });
  assert.equal(secondHost.status, 200);
  const secondHostId = (secondHost.body as { host: { id: string } }).host.id;

  const rootWorkspace = await call("/api/workspaces", {
    method: "POST",
    body: {
      projectId,
      hostId,
      cwd: "C:\\Projects\\workspace-test",
      branch: "main",
    },
  });
  assert.equal(rootWorkspace.status, 201);
  const root = (rootWorkspace.body as { workspace: Record<string, unknown> }).workspace;
  const rootWorkspaceId = String(root.id);
  assert.equal(root.kind, "checkout");
  assert.equal(root.parentWorkspaceId, null);
  assert.equal("userId" in root, false);

  const remoteWorkspace = await call("/api/workspaces", {
    method: "POST",
    body: {
      projectId,
      hostId: secondHostId,
      cwd: "/home/test/workspace-test",
      branch: "main",
    },
  });
  assert.equal(remoteWorkspace.status, 201);

  const worktree = await call("/api/workspaces", {
    method: "POST",
    body: {
      projectId,
      hostId,
      cwd: "C:\\Projects\\workspace-test-feature",
      branch: "feature/one",
      kind: "worktree",
      parentWorkspaceId: rootWorkspaceId,
    },
  });
  assert.equal(worktree.status, 201);
  const worktreeId = (worktree.body as { workspace: { id: string } }).workspace.id;

  const duplicateWorkspace = await call("/api/workspaces", {
    method: "POST",
    body: { projectId, hostId, cwd: "C:\\Projects\\workspace-test" },
  });
  assert.equal(duplicateWorkspace.status, 409);
  assert.equal((duplicateWorkspace.body as { code?: string }).code, "conflict");

  const caseInsensitiveDuplicate = await call("/api/workspaces", {
    method: "POST",
    body: { projectId, hostId, cwd: "c:/projects/WORKSPACE-TEST/" },
  });
  // This Host has not reported path semantics yet, so the Gateway must not
  // guess that the case/separator variant is the same root.
  assert.equal(caseInsensitiveDuplicate.status, 201);

  const relativeWorkspace = await call("/api/workspaces", {
    method: "POST",
    body: { projectId, hostId, cwd: "workspace-test" },
  });
  assert.equal(relativeWorkspace.status, 400);

  // A Workspace root becomes authorized only after the Host adapter reports a
  // real directory. Browser input never supplies platform or home semantics.
  const verifyHostResult = await call("/api/hosts", {
    method: "POST",
    body: { name: "workspace verify fixture", kind: "local" },
  });
  assert.equal(verifyHostResult.status, 200);
  const verifyHostId = (verifyHostResult.body as { host: { id: string } }).host.id;
  const verifyRoot = path.join(dataDir, "verify-workspace");
  fs.mkdirSync(verifyRoot, { recursive: true });
  const verifiableWorkspaceResult = await call("/api/workspaces", {
    method: "POST",
    body: { projectId, hostId: verifyHostId, cwd: verifyRoot },
  });
  assert.equal(verifiableWorkspaceResult.status, 201);
  const verifiableWorkspaceId = (
    verifiableWorkspaceResult.body as { workspace: { id: string } }
  ).workspace.id;

  const verifiedWorkspace = await call(`/api/workspaces/${verifiableWorkspaceId}/verify`, {
    method: "POST",
    // Browser fields are ignored; the adapter report owns both roots.
    body: { localRoot: "/browser/override", hostRoot: "/browser/override" },
  });
  assert.equal(verifiedWorkspace.status, 200);
  const verified = (
    verifiedWorkspace.body as {
      verification: {
        state: string;
        platform: string;
        caseSensitivity: string;
        localRoot: string | null;
        hostRoot: string | null;
        verifiedAt: number | null;
      };
    }
  ).verification;
  assert.equal(verified.state, "verified");
  assert.equal(verified.platform, process.platform === "win32" ? "win32" : "posix");
  assert.equal(verified.localRoot, fs.realpathSync(verifyRoot));
  assert.equal(verified.hostRoot, fs.realpathSync(verifyRoot));
  assert.ok(verified.verifiedAt);

  const verifiedWorkspaceList = await call("/api/workspaces");
  const listedVerification = (
    verifiedWorkspaceList.body as {
      workspaces: Array<{ id: string; verification: { state: string } | null }>;
    }
  ).workspaces.find((workspace) => workspace.id === verifiableWorkspaceId);
  assert.equal(listedVerification?.verification?.state, "verified");

  const verifiedAgain = await call(`/api/workspaces/${verifiableWorkspaceId}/verify`, {
    method: "POST",
    body: { localRoot: "/browser/override-again" },
  });
  assert.equal(verifiedAgain.status, 200);
  const again = (
    verifiedAgain.body as {
      verification: { state: string; localRoot: string | null; hostRoot: string | null };
    }
  ).verification;
  assert.equal(again.state, "verified");
  assert.equal(again.localRoot, fs.realpathSync(verifyRoot));
  assert.equal(again.hostRoot, fs.realpathSync(verifyRoot));

  // Markdown memory is bound to a current verified Workspace. Descriptors keep
  // rules, project facts/decisions and the user-level index distinct; reads
  // never leave the workspace root and writes only produce a blocked intent.
  const memoryRoot = verifyRoot;
  fs.writeFileSync(
    path.join(memoryRoot, "AGENTS.md"),
    "# Rules\n\nKeep the workspace root authoritative.\n",
  );
  fs.writeFileSync(
    path.join(memoryRoot, "PROJECT_MEMORY.md"),
    [
      "# PROJECT MEMORY",
      "",
      "## Verified workspace authority",
      "- source: docs/adr/0009-host-path-mapping.md",
      "- date: 2026-11-29",
      "- applies-to: memory scope",
      "",
      "## Incomplete entry",
      "- applies-to: elsewhere",
      "",
    ].join("\n"),
  );
  const memoryWorkspaceId = verifiableWorkspaceId;

  const memoryRead = await call(`/api/workspaces/${memoryWorkspaceId}/memory`);
  assert.equal(memoryRead.status, 200);
  assert.equal(memoryRead.headers.get("cache-control"), "no-store");
  const memoryBody = memoryRead.body as {
    revision: string;
    readOnly: boolean;
    writeAuthority: string;
    automaticWrite: boolean;
    scope: { workspaceId: string; projectId: string; root: string; pathAuthority: string };
    documents: Array<{
      kind: string;
      relativePath: string;
      authority: string;
      writable: boolean;
      automaticWrite: boolean;
      readable: boolean;
      unresolvedReason: string | null;
    }>;
    index: {
      revision: string;
      workspaceId: string;
      entries: Array<{
        title: string;
        source: string;
        date: string;
        appliesTo: string;
        status: string;
      }>;
      diagnostics: Array<{ reason: string; missing: string[] }>;
      documents: Array<{ relativePath: string; status: string; entryCount: number | null }>;
      userIndex: { status: string; descriptor: { readable: boolean } };
      boundaries: Record<string, boolean>;
    };
  };
  assert.equal(memoryBody.revision, "memory-scope-v1");
  assert.equal(memoryBody.readOnly, true);
  assert.equal(memoryBody.writeAuthority, "none");
  assert.equal(memoryBody.automaticWrite, false);
  assert.equal(memoryBody.scope.workspaceId, memoryWorkspaceId);
  assert.equal(memoryBody.scope.projectId, projectId);
  assert.equal(memoryBody.scope.pathAuthority, "verified_workspace");
  assert.deepEqual(
    memoryBody.documents.map((entry) => [entry.kind, entry.authority]),
    [
      ["rules", "instruction"],
      ["project_memory", "fact_and_decision"],
      ["user_memory_index", "index"],
    ],
  );
  assert.ok(memoryBody.documents.every((entry) => !entry.writable && !entry.automaticWrite));
  assert.equal(memoryBody.documents[2]?.readable, false);
  assert.match(memoryBody.documents[2]?.unresolvedReason ?? "", /verified Workspace/);
  assert.deepEqual(
    memoryBody.index.documents.map((entry) => [entry.relativePath, entry.status]),
    [
      ["AGENTS.md", "present"],
      ["PROJECT_MEMORY.md", "present"],
    ],
  );
  assert.equal(memoryBody.index.documents[1]?.entryCount, 1);
  assert.equal(memoryBody.index.entries.length, 1);
  assert.equal(memoryBody.index.entries[0]?.title, "Verified workspace authority");
  assert.equal(memoryBody.index.entries[0]?.source, "docs/adr/0009-host-path-mapping.md");
  assert.equal(memoryBody.index.entries[0]?.date, "2026-11-29");
  assert.equal(memoryBody.index.entries[0]?.appliesTo, "memory scope");
  assert.equal(memoryBody.index.entries[0]?.status, "active");
  assert.equal(memoryBody.index.diagnostics[0]?.reason, "missing_metadata");
  assert.deepEqual(memoryBody.index.diagnostics[0]?.missing, ["source", "date"]);
  assert.equal(memoryBody.index.userIndex.status, "unresolved");
  assert.equal(memoryBody.index.userIndex.descriptor.readable, false);
  assert.deepEqual(memoryBody.index.boundaries, {
    crossProjectReads: false,
    crossHostReads: false,
    userHomeReads: false,
    fileWrites: false,
    providerCalls: false,
  });

  const memoryDiffIntent = await call(
    `/api/workspaces/${memoryWorkspaceId}/memory/diff-intent`,
    {
      method: "POST",
      body: {
        document: "PROJECT_MEMORY.md",
        content: "# PROJECT MEMORY\n\nProposed replacement\n",
      },
    },
  );
  assert.equal(memoryDiffIntent.status, 409);
  assert.equal((memoryDiffIntent.body as { code?: string }).code, "memory_write_blocked");
  const diffBody = memoryDiffIntent.body as {
    intent: {
      apply: string;
      writeAuthority: string;
      automaticWrite: boolean;
      currentReadable: boolean;
      baseline: { state: string; hash: string | null };
      proposedHash: string;
      applyEndpoint: { method: string; path: string; requiresBaselineHash: boolean };
      diff: { changed: boolean; lines: Array<{ kind: string }> };
    };
  };
  assert.equal(diffBody.intent.apply, "blocked");
  assert.equal(diffBody.intent.writeAuthority, "none");
  assert.equal(diffBody.intent.automaticWrite, false);
  assert.equal(diffBody.intent.currentReadable, true);
  assert.equal(diffBody.intent.diff.changed, true);
  assert.ok(diffBody.intent.diff.lines.some((line) => line.kind === "removed"));
  assert.equal(diffBody.intent.baseline.state, "present");
  assert.equal(
    diffBody.intent.baseline.hash,
    crypto
      .createHash("sha256")
      .update(fs.readFileSync(path.join(memoryRoot, "PROJECT_MEMORY.md")))
      .digest("hex"),
  );
  assert.equal(
    diffBody.intent.proposedHash,
    crypto
      .createHash("sha256")
      .update("# PROJECT MEMORY\n\nProposed replacement\n")
      .digest("hex"),
  );
  assert.deepEqual(diffBody.intent.applyEndpoint, {
    method: "POST",
    path: `/api/workspaces/${memoryWorkspaceId}/memory/apply`,
    requiresBaselineHash: true,
  });
  assert.equal(
    fs.readFileSync(path.join(memoryRoot, "PROJECT_MEMORY.md"), "utf8").includes(
      "Verified workspace authority",
    ),
    true,
  );

  const invalidMemoryDocument = await call(
    `/api/workspaces/${memoryWorkspaceId}/memory/diff-intent`,
    { method: "POST", body: { document: "MEMORY.md", content: "x" } },
  );
  assert.equal(invalidMemoryDocument.status, 400);

  const confirmedContent = [
    "# PROJECT MEMORY",
    "",
    "## Confirmed memory apply",
    "- source: docs/development-plan.md",
    "- date: 2026-12-02",
    "- applies-to: memory apply",
    "",
  ].join("\n");
  const confirmedApply = await call(
    `/api/workspaces/${memoryWorkspaceId}/memory/apply`,
    {
      method: "POST",
      body: {
        document: "PROJECT_MEMORY.md",
        content: confirmedContent,
        baselineHash: diffBody.intent.baseline.hash,
      },
    },
  );
  assert.equal(confirmedApply.status, 200);
  assert.equal(confirmedApply.headers.get("cache-control"), "no-store");
  const applyReceipt = confirmedApply.body as {
    revision: string;
    applied: boolean;
    confirmation: string;
    writeAuthority: string;
    automaticWrite: boolean;
    audit: {
      previouslyPresent: boolean;
      oldHash: string | null;
      newHash: string;
      entryCount: number;
      diagnosticCount: number;
    };
  };
  assert.equal(applyReceipt.revision, "memory-apply-v1");
  assert.equal(applyReceipt.applied, true);
  assert.equal(applyReceipt.confirmation, "explicit_user_confirmation");
  assert.equal(applyReceipt.writeAuthority, "confirmed_user");
  assert.equal(applyReceipt.automaticWrite, false);
  assert.equal(applyReceipt.audit.oldHash, diffBody.intent.baseline.hash);
  assert.equal(
    applyReceipt.audit.newHash,
    crypto.createHash("sha256").update(confirmedContent).digest("hex"),
  );
  assert.equal(applyReceipt.audit.entryCount, 1);
  assert.equal(
    fs.readFileSync(path.join(memoryRoot, "PROJECT_MEMORY.md"), "utf8"),
    confirmedContent,
  );

  const repeatedApply = await call(
    `/api/workspaces/${memoryWorkspaceId}/memory/apply`,
    {
      method: "POST",
      body: {
        document: "PROJECT_MEMORY.md",
        content: "# second write\n",
        baselineHash: diffBody.intent.baseline.hash,
      },
    },
  );
  assert.equal(repeatedApply.status, 409);
  assert.equal((repeatedApply.body as { code?: string }).code, "baseline_mismatch");
  assert.equal(
    fs.readFileSync(path.join(memoryRoot, "PROJECT_MEMORY.md"), "utf8"),
    confirmedContent,
  );

  const rulesApply = await call(
    `/api/workspaces/${memoryWorkspaceId}/memory/apply`,
    {
      method: "POST",
      body: {
        document: "AGENTS.md",
        content: "# changed rules\n",
        baselineHash: crypto
          .createHash("sha256")
          .update(fs.readFileSync(path.join(memoryRoot, "AGENTS.md")))
          .digest("hex"),
      },
    },
  );
  assert.equal(rulesApply.status, 403);
  assert.equal((rulesApply.body as { code?: string }).code, "memory_rules_immutable");

  const currentHash = crypto
    .createHash("sha256")
    .update(confirmedContent)
    .digest("hex");
  const concurrentContent = "# one confirmed write\n";
  const concurrent = await Promise.all([
    call(`/api/workspaces/${memoryWorkspaceId}/memory/apply`, {
      method: "POST",
      body: {
        document: "PROJECT_MEMORY.md",
        content: concurrentContent,
        baselineHash: currentHash,
      },
    }),
    call(`/api/workspaces/${memoryWorkspaceId}/memory/apply`, {
      method: "POST",
      body: {
        document: "PROJECT_MEMORY.md",
        content: concurrentContent,
        baselineHash: currentHash,
      },
    }),
  ]);
  assert.deepEqual(
    concurrent.map((entry) => entry.status).sort(),
    [200, 409],
  );
  assert.equal(
    (
      concurrent.filter((entry) => entry.status === 409)[0]?.body as {
        code?: string;
      }
    )?.code,
    "baseline_mismatch",
  );
  assert.equal(
    fs.readFileSync(path.join(memoryRoot, "PROJECT_MEMORY.md"), "utf8"),
    concurrentContent,
  );

  const disabledVerifiedHost = await call(`/api/hosts/${verifyHostId}`, {
    method: "PATCH",
    body: { enabled: false },
  });
  assert.equal(disabledVerifiedHost.status, 200);
  const mappingsAfterDisable = new DatabaseSync(path.join(dataDir, "hub.db"));
  assert.equal(
    Number(
      mappingsAfterDisable
        .prepare("SELECT COUNT(*) AS count FROM path_mappings WHERE host_id = ?")
        .get(verifyHostId)?.count,
    ),
    0,
  );
  mappingsAfterDisable.close();
  const disabledApply = await call(
    `/api/workspaces/${memoryWorkspaceId}/memory/apply`,
    {
      method: "POST",
      body: {
        document: "PROJECT_MEMORY.md",
        content: "# disabled host write\n",
        baselineHash: crypto
          .createHash("sha256")
          .update(concurrentContent)
          .digest("hex"),
      },
    },
  );
  assert.equal(disabledApply.status, 409);
  assert.equal((disabledApply.body as { code?: string }).code, "conflict");
  assert.equal(
    fs.readFileSync(path.join(memoryRoot, "PROJECT_MEMORY.md"), "utf8"),
    concurrentContent,
  );
  const reenabledVerifiedHost = await call(`/api/hosts/${verifyHostId}`, {
    method: "PATCH",
    body: { enabled: true },
  });
  assert.equal(reenabledVerifiedHost.status, 200);

  const missingRoot = path.join(dataDir, "verify-workspace-missing");
  const missingWorkspaceResult = await call("/api/workspaces", {
    method: "POST",
    body: { projectId, hostId: verifyHostId, cwd: missingRoot },
  });
  assert.equal(missingWorkspaceResult.status, 201);
  const missingWorkspaceId = (
    missingWorkspaceResult.body as { workspace: { id: string } }
  ).workspace.id;
  const failedWorkspace = await call(`/api/workspaces/${missingWorkspaceId}/verify`, {
    method: "POST",
  });
  assert.equal(failedWorkspace.status, 409);
  assert.equal((failedWorkspace.body as { code?: string }).code, "path_unverified");
  const failedWorkspaceList = await call("/api/workspaces");
  const listedFailure = (
    failedWorkspaceList.body as {
      workspaces: Array<{ id: string; verification: { state: string } | null }>;
    }
  ).workspaces.find((workspace) => workspace.id === missingWorkspaceId);
  assert.equal(listedFailure?.verification?.state, "failed");

  // A temporary transport failure must not revoke an existing verified mapping
  // or delete its media tokens. The fixture seeds the mapping directly and uses
  // an unreachable local SSH target so the route can only answer host_offline.
  const preserveHostResult = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "verify preserve fixture",
      kind: "ssh",
      sshTarget: "127.0.0.1",
      sshPort: 1,
    },
  });
  assert.equal(preserveHostResult.status, 200);
  const preserveHostId = (preserveHostResult.body as { host: { id: string } }).host.id;
  const preserveWorkspaceResult = await call("/api/workspaces", {
    method: "POST",
    body: { hostId: preserveHostId, cwd: "/tmp/verify-preserve" },
  });
  assert.equal(preserveWorkspaceResult.status, 201);
  const preserveWorkspaceId = (
    preserveWorkspaceResult.body as { workspace: { id: string } }
  ).workspace.id;
  const seededAt = Date.now();
  const seededDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  seededDb
    .prepare(
      `INSERT INTO path_mappings
         (id, user_id, host_id, workspace_id, local_root, host_root, state,
          platform, case_sensitivity, home_path, verified_at, error_code, error,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, '/tmp/verify-preserve', 'verified', 'posix',
               'sensitive', NULL, ?, NULL, NULL, ?, ?)`,
    )
    .run(
      crypto.randomUUID(),
      userId,
      preserveHostId,
      preserveWorkspaceId,
      seededAt,
      seededAt,
      seededAt,
    );
  seededDb
    .prepare(
      `INSERT INTO media_refs
         (token, user_id, host_id, workspace_id, path, kind, mime, name, size,
          created_at, expires_at)
       VALUES (?, ?, ?, ?, '/tmp/verify-preserve/a.png', 'image', 'image/png',
               'a.png', 3, ?, ?)`,
    )
    .run(
      crypto.randomBytes(16).toString("base64url"),
      userId,
      preserveHostId,
      preserveWorkspaceId,
      seededAt,
      seededAt + 3_600_000,
    );
  seededDb.close();

  const offlineVerify = await call(`/api/workspaces/${preserveWorkspaceId}/verify`, {
    method: "POST",
  });
  assert.equal(offlineVerify.status, 502);
  assert.equal((offlineVerify.body as { code?: string }).code, "host_offline");
  const preservedDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  const preservedMapping = preservedDb
    .prepare(
      "SELECT state, host_root, error_code FROM path_mappings WHERE workspace_id = ?",
    )
    .get(preserveWorkspaceId) as
    | { state: string; host_root: string | null; error_code: string | null }
    | undefined;
  assert.equal(preservedMapping?.state, "verified");
  assert.equal(preservedMapping?.host_root, "/tmp/verify-preserve");
  assert.equal(preservedMapping?.error_code, null);
  assert.equal(
    Number(
      preservedDb
        .prepare("SELECT COUNT(*) AS count FROM media_refs WHERE workspace_id = ?")
        .get(preserveWorkspaceId)?.count,
    ),
    1,
  );
  preservedDb.close();
  assert.equal((await call(`/api/hosts/${preserveHostId}`, { method: "DELETE" })).status, 200);

  const unsupportedWsHost = await call("/api/hosts", {
    method: "POST",
    body: { name: "workspace verify ws fixture", kind: "ws", wsUrl: "ws://127.0.0.1:1" },
  });
  assert.equal(unsupportedWsHost.status, 200);
  const unsupportedWsHostId = (unsupportedWsHost.body as { host: { id: string } }).host.id;
  const unsupportedWorkspaceResult = await call("/api/workspaces", {
    method: "POST",
    body: { projectId, hostId: unsupportedWsHostId, cwd: "/tmp/verify-workspace" },
  });
  assert.equal(unsupportedWorkspaceResult.status, 201);
  const unsupportedWorkspaceId = (
    unsupportedWorkspaceResult.body as { workspace: { id: string } }
  ).workspace.id;
  const unsupportedWorkspace = await call(`/api/workspaces/${unsupportedWorkspaceId}/verify`, {
    method: "POST",
  });
  assert.equal(unsupportedWorkspace.status, 409);
  assert.equal(
    (unsupportedWorkspace.body as { code?: string }).code,
    "platform_unsupported",
  );
  const unsupportedMappingDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  assert.equal(
    unsupportedMappingDb
      .prepare("SELECT local_root FROM path_mappings WHERE workspace_id = ?")
      .get(unsupportedWorkspaceId)?.local_root,
    null,
  );
  unsupportedMappingDb.close();

  const disabledVerifyHost = await call("/api/hosts", {
    method: "POST",
    body: { name: "workspace verify disabled fixture", kind: "local", enabled: false },
  });
  assert.equal(disabledVerifyHost.status, 200);
  const disabledVerifyHostId = (
    disabledVerifyHost.body as { host: { id: string } }
  ).host.id;
  const disabledWorkspaceResult = await call("/api/workspaces", {
    method: "POST",
    body: { projectId, hostId: disabledVerifyHostId, cwd: verifyRoot },
  });
  assert.equal(disabledWorkspaceResult.status, 201);
  const disabledWorkspaceId = (
    disabledWorkspaceResult.body as { workspace: { id: string } }
  ).workspace.id;
  const disabledVerify = await call(`/api/workspaces/${disabledWorkspaceId}/verify`, {
    method: "POST",
  });
  assert.equal(disabledVerify.status, 409);
  assert.equal((disabledVerify.body as { code?: string }).code, "conflict");
  assert.equal((disabledVerify.body as { kind?: string }).kind, "disabled");
  const mappingDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  assert.equal(
    Number(
      mappingDb
        .prepare("SELECT COUNT(*) AS count FROM path_mappings WHERE host_id = ?")
        .get(disabledVerifyHostId)?.count,
    ),
    0,
  );
  mappingDb.close();

  const deleteTarget = await call("/api/workspaces", {
    method: "POST",
    body: {
      projectId,
      hostId: verifyHostId,
      cwd: path.join(dataDir, "verified-delete-target"),
    },
  });
  assert.equal(deleteTarget.status, 201);
  const deleteTargetId = (deleteTarget.body as { workspace: { id: string } }).workspace.id;
  assert.equal(
    (await deleteWorkspaceThroughImpact(verifiableWorkspaceId, deleteTargetId)).status,
    200,
  );
  const deletedMappingDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  assert.equal(
    Number(
      deletedMappingDb
        .prepare("SELECT COUNT(*) AS count FROM path_mappings WHERE workspace_id = ?")
        .get(verifiableWorkspaceId)?.count,
    ),
    0,
  );
  deletedMappingDb.close();
  assert.equal((await call(`/api/workspaces/${missingWorkspaceId}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/workspaces/${unsupportedWorkspaceId}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/workspaces/${disabledWorkspaceId}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/hosts/${verifyHostId}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/hosts/${unsupportedWsHostId}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(`/api/hosts/${disabledVerifyHostId}`, { method: "DELETE" })).status, 200);

  const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let newThreadNumber = 0;
  let forkContextRevision = "context version one";
  let appServerTurn: { id: string; status: string } | null = null;
  let managedThreadMaterialized = false;
  let returnStructuredThreadReadStatus = false;
  let forkSourceRunning = false;
  let failThreadResume = false;
  let managedWriteBehavior: "normal" | "hold" | "disconnect" = "normal";
  let releaseManagedWrite: (() => void) | null = null;
  let failIndexedThreadList = false;
  let nativeRunNumber = 0;
  const nativeRuns = new Map<string, { taskPrompt: string; state: "running" | "canceled" }>();
  const createdThreads: Record<string, unknown>[] = [];
  const appServerSockets = new Set<WebSocket>();
  const rpcResponses: Record<string, unknown>[] = [];
  let indexedThreadSocket: WebSocket | null = null;
  const appServerHttp = createServer((req, res) => {
    res.writeHead(req.url === "/readyz" ? 200 : 404).end();
  });
  const fakeAppServer = new WebSocketServer({ server: appServerHttp });
  let agentProviderSocket: WebSocket | null = null;
  fakeAppServer.on("connection", (socket, upgrade) => {
    appServerSockets.add(socket);
    socket.on("close", () => appServerSockets.delete(socket));
    socket.on("message", (raw) => {
      const request = JSON.parse(raw.toString()) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (
        request.method &&
        String(request.params?.threadId ?? "") === "indexed-codex-thread-1"
      ) {
        indexedThreadSocket = socket;
      }
      if (request.id === undefined) return;
      if (!request.method) {
        rpcResponses.push(request);
        return;
      }
      rpcCalls.push({ method: request.method, params: request.params ?? {} });
      if (request.method === "turn/start" && request.params?.threadId === "thread-created-1") {
        managedThreadMaterialized = true;
        if (managedWriteBehavior === "disconnect") {
          socket.terminate();
          return;
        }
        if (managedWriteBehavior === "hold") {
          releaseManagedWrite = () => socket.send(JSON.stringify({
            id: request.id, result: { turn: { id: "managed-turn" } },
          }));
          return;
        }
      }
      if (
        request.method === "thread/turns/list" &&
        request.params?.threadId === "thread-created-1" &&
        !managedThreadMaterialized
      ) {
        socket.send(JSON.stringify({
          id: request.id,
          error: {
            code: -32600,
            message: "thread thread-created-1 is not materialized yet; thread/turns/list is unavailable before first user message",
          },
        }));
        return;
      }
      if (
        request.method === "thread/resume" &&
        request.params?.threadId === "thread-created-1" &&
        !managedThreadMaterialized
      ) {
        socket.send(JSON.stringify({
          id: request.id,
          error: {
            code: -32600,
            message: "no rollout found for thread id thread-created-1",
          },
        }));
        return;
      }
      if (request.method === "initialize" && (request.params?.clientInfo as { name?: string })?.name === "codex_hub_agent") {
        agentProviderSocket = socket;
      }
      if (request.method === "thread/list" && failIndexedThreadList) {
        socket.send(JSON.stringify({
          id: request.id,
          error: {
            code: -32000,
            message: "fixture error containing /private/host/path and an internal detail",
          },
        }));
        return;
      }
      if (request.method === "initialize" && upgrade.url === "/requires-login") {
        socket.send(JSON.stringify({
          id: request.id,
          error: { code: -32000, message: "login required" },
        }));
        return;
      }
      if (request.method === "codex/native/start") {
        const nativeRunId = `api-native-${++nativeRunNumber}`;
        nativeRuns.set(nativeRunId, {
          taskPrompt: String(request.params?.taskPrompt ?? ""),
          state: "running",
        });
        socket.send(JSON.stringify({
          id: request.id,
          result: { accepted: true, nativeRunId },
        }));
        return;
      }
      if (request.method === "codex/native/events") {
        const nativeRunId = String(request.params?.nativeRunId ?? "");
        const run = nativeRuns.get(nativeRunId);
        socket.send(JSON.stringify({
          id: request.id,
          result: {
            cursor: null,
            events: run
              ? [{
                  kind: "terminal",
                  nativeRunId,
                  status: run.state === "canceled" ? "canceled" : "succeeded",
                }]
              : [],
          },
        }));
        return;
      }
      if (request.method === "codex/native/cancel") {
        const nativeRunId = String(request.params?.nativeRunId ?? "");
        const run = nativeRuns.get(nativeRunId);
        if (run) run.state = "canceled";
        socket.send(JSON.stringify({
          id: request.id,
          result: { outcome: run ? "acknowledged" : "unknown" },
        }));
        return;
      }
      if (request.method === "codex/native/collect") {
        const nativeRunId = String(request.params?.nativeRunId ?? "");
        const run = nativeRuns.get(nativeRunId);
        socket.send(JSON.stringify({
          id: request.id,
          result: run ? { summary: run.taskPrompt } : { errorCode: "native_run_missing" },
        }));
        return;
      }
      const result =
        request.method === "initialize"
          ? { userAgent: "Codex Desktop/0.172.0 (Windows; x86_64) dumb", codexHome: "/tmp/codex-test" }
          : request.method === "thread/list"
            ? {
                data: [
                  {
                    id: "indexed-codex-thread-1",
                    name: "Indexed Codex conversation",
                    cwd: "/workspace/new-session",
                    status: "idle",
                    updatedAt: Math.floor(Date.now() / 1000),
                    preview: "synthetic fixture",
                  },
                  ...createdThreads,
                ],
              }
          : request.method === "thread/read"
            ? {
                thread: {
                  id: request.params?.threadId,
                  name: "Indexed Codex conversation",
                  cwd: "/workspace/new-session",
                  status: forkSourceRunning
                    ? "running"
                    : returnStructuredThreadReadStatus
                      ? { type: "idle", activeFlags: [] }
                      : "idle",
                  updatedAt: Math.floor(Date.now() / 1000),
                },
              }
            : request.method === "thread/timeline/list"
              ? {
                  data: [
                    {
                      type: "turnStarted",
                      turnId: "source-turn-1",
                      startedAt: Math.floor(Date.now() / 1000) - 10,
                    },
                    {
                      type: "item",
                      turnId: "source-turn-1",
                      item: {
                        id: "source-user-message",
                        type: "userMessage",
                        content: [{ type: "text", text: forkContextRevision }],
                      },
                    },
                    {
                      type: "item",
                      turnId: "source-turn-1",
                      item: {
                        id: "source-assistant-message",
                        type: "agentMessage",
                        content: [{ type: "text", text: "synthetic assistant response" }],
                      },
                    },
                    {
                      type: "item",
                      turnId: "source-turn-1",
                      item: {
                        id: "source-tool-call",
                        type: "commandExecution",
                        command: ["git", "status"],
                      },
                    },
                    {
                      type: "turnCompleted",
                      turnId: "source-turn-1",
                      status: forkSourceRunning ? "running" : "completed",
                      completedAt: Math.floor(Date.now() / 1000),
                    },
                  ],
                }
            : request.method === "thread/fork"
              ? (() => {
                  const thread = {
                    id: "native-fork-thread-1",
                    name: "Native Codex fork",
                    cwd: request.params?.cwd ?? "/workspace/new-session",
                    status: "idle",
                  };
                  createdThreads.push(thread);
                  return { thread };
                })()
          : request.method === "thread/start"
            ? (() => {
                const thread = {
                  id: `thread-created-${++newThreadNumber}`,
                  name: `Created Codex conversation ${newThreadNumber}`,
                  cwd: request.params?.cwd ?? null,
                  model: request.params?.model ?? "provider-default",
                  status: "idle",
                  createdAt: Math.floor(Date.now() / 1000),
                };
                createdThreads.push(thread);
                return { thread };
              })()
          : request.method === "thread/turns/list"
            ? { data: appServerTurn ? [appServerTurn] : [] }
            : request.method === "thread/queue/list"
              ? { data: [], nextCursor: null }
            : request.method === "thread/resume" && failThreadResume
              ? null
            : request.method === "command/exec"
              ? { exitCode: 0, stdout: "fixture exec\n" }
          : request.method === "turn/start"
              ? { turn: { id: "fixture-turn-started", status: "inProgress" } }
            : {};
      if (request.method === "thread/resume" && failThreadResume) {
        failThreadResume = false;
        socket.send(JSON.stringify({
          id: request.id,
          error: { code: -32000, message: "active writer owns this thread" },
        }));
      } else {
        socket.send(JSON.stringify({ id: request.id, result }));
      }
    });
  });
  await listenOnEphemeralPort(() => appServerHttp);
  t.after(async () => {
    for (const socket of fakeAppServer.clients) socket.terminate();
    await new Promise<void>((resolve) => fakeAppServer.close(() => resolve()));
    await new Promise<void>((resolve) => appServerHttp.close(() => resolve()));
  });
  const fakeAddress = fakeAppServer.address();
  assert.ok(fakeAddress && typeof fakeAddress !== "string");

  const rpcHostResult = await call("/api/hosts", {
    method: "POST",
    body: { name: "fake app-server host", kind: "ws", wsUrl: `ws://127.0.0.1:${fakeAddress.port}` },
  });
  assert.equal(rpcHostResult.status, 200);
  const rpcHostId = (rpcHostResult.body as { host: { id: string } }).host.id;
  const beforeConnectList = await call("/api/hosts");
  const beforeConnectHost = (beforeConnectList.body as {
    hosts: Array<{
      id: string;
      status: string;
      lastAttemptAt: number | null;
      lastErrorAt: number | null;
      errorKind: string | null;
    }>;
  }).hosts.find((host) => host.id === rpcHostId);
  assert.equal(beforeConnectHost?.status, "unknown");
  assert.equal(beforeConnectHost?.lastAttemptAt, null);
  assert.equal(beforeConnectHost?.lastErrorAt, null);
  assert.equal(beforeConnectHost?.errorKind, null);
  const beforeHandshake = await call(`/api/providers/codex?hostId=${rpcHostId}`);
  assert.equal(beforeHandshake.status, 200);
  assert.equal((beforeHandshake.body as { runtimeStatus: string }).runtimeStatus, "unknown");
  assert.equal((beforeHandshake.body as { version: string | null }).version, null);
  assert.equal(fakeAppServer.clients.size, 0);
  const [probeOne, probeTwo] = await Promise.all([
    call(`/api/hosts/${rpcHostId}/probe`, { method: "POST" }),
    call(`/api/hosts/${rpcHostId}/probe`, { method: "POST" }),
  ]);
  assert.equal(probeOne.status, 200);
  assert.equal(probeTwo.status, 200);
  assert.equal(rpcCalls.filter((entry) => entry.method === "initialize").length, 1);
  const afterConnectList = await call("/api/hosts");
  const afterConnectHost = (afterConnectList.body as {
    hosts: Array<{
      id: string;
      status: string;
      lastSeenAt: number | null;
      lastAttemptAt: number | null;
      lastErrorAt: number | null;
      errorKind: string | null;
    }>;
  }).hosts.find((host) => host.id === rpcHostId);
  assert.equal(afterConnectHost?.status, "online");
  assert.equal(typeof afterConnectHost?.lastSeenAt, "number");
  assert.equal(typeof afterConnectHost?.lastAttemptAt, "number");
  assert.ok((afterConnectHost?.lastAttemptAt ?? 0) <= (afterConnectHost?.lastSeenAt ?? 0));
  assert.equal(afterConnectHost?.lastErrorAt, null);
  assert.equal(afterConnectHost?.errorKind, null);
  const onlineEvents = await call(`/api/hosts/events?hostId=${rpcHostId}`);
  assert.equal(onlineEvents.status, 200);
  const onlineHistory = (onlineEvents.body as {
    events: Array<{
      hostId: string;
      hostName: string;
      status: string;
      previousStatus: string | null;
      errorKind: string | null;
      at: number;
    }>;
  }).events;
  assert.equal(onlineHistory.length, 1);
  assert.equal(onlineHistory[0]?.hostId, rpcHostId);
  assert.equal(onlineHistory[0]?.hostName, "fake app-server host");
  assert.equal(onlineHistory[0]?.status, "online");
  assert.equal(onlineHistory[0]?.previousStatus, "unknown");
  assert.equal(onlineHistory[0]?.errorKind, null);
  assert.equal(typeof onlineHistory[0]?.at, "number");

  // Exercise the durable lifecycle across online -> offline -> online using a
  // dedicated WS fixture so the main app-server fixture stays untouched.
  const recoveryHttp = createServer();
  const recoveryServer = new WebSocketServer({ server: recoveryHttp });
  const recoverySockets = new Set<WebSocket>();
  recoveryServer.on("connection", (socket) => {
    recoverySockets.add(socket);
    socket.on("close", () => recoverySockets.delete(socket));
    socket.on("message", (raw) => {
      const request = JSON.parse(raw.toString()) as {
        id?: number;
        method?: string;
      };
      if (request.id === undefined || request.method !== "initialize") return;
      socket.send(
        JSON.stringify({
          id: request.id,
          result: { userAgent: "Codex Desktop/0.172.0 recovery", codexHome: "/tmp/recovery" },
        }),
      );
    });
  });
  const { port: recoveryPort } = await listenOnEphemeralPort(() => recoveryHttp);
  const recoveryHostResult = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "recovery fixture",
      kind: "ws",
      wsUrl: `ws://127.0.0.1:${recoveryPort}`,
    },
  });
  assert.equal(recoveryHostResult.status, 200);
  const recoveryHostId = (recoveryHostResult.body as { host: { id: string } }).host.id;
  assert.equal(
    (await call(`/api/hosts/${recoveryHostId}/probe`, { method: "POST" })).status,
    200,
  );
  const recoveryOnline = (await call(`/api/hosts`).then((result) => result.body as {
    hosts: Array<{ id: string; status: string }>;
  })).hosts.find((host) => host.id === recoveryHostId);
  assert.equal(recoveryOnline?.status, "online");
  for (const socket of recoverySockets) socket.terminate();
  let recoveryOffline = false;
  for (let attempt = 0; attempt < 30 && !recoveryOffline; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    const listed = (await call(`/api/hosts`).then((result) => result.body as {
      hosts: Array<{ id: string; status: string }>;
    })).hosts.find((host) => host.id === recoveryHostId);
    recoveryOffline = listed?.status === "offline";
  }
  assert.ok(recoveryOffline, "terminated fixture must settle offline");
  assert.equal(
    (await call(`/api/hosts/${recoveryHostId}/probe`, { method: "POST" })).status,
    200,
  );
  const recoveryHistory = (await call(`/api/hosts/events?hostId=${recoveryHostId}`).then(
    (result) => result.body as {
      events: Array<{ status: string; previousStatus: string | null }>;
    },
  )).events;
  assert.equal(recoveryHistory.length, 3);
  assert.deepEqual(
    recoveryHistory.map((event) => [event.status, event.previousStatus]),
    [
      ["online", "offline"],
      ["offline", "online"],
      ["online", "unknown"],
    ],
  );
  assert.equal((await call(`/api/hosts/${recoveryHostId}`, { method: "DELETE" })).status, 200);
  for (const socket of recoveryServer.clients) socket.terminate();
  await new Promise<void>((resolve) => recoveryServer.close(() => resolve()));
  await new Promise<void>((resolve) => recoveryHttp.close(() => resolve()));

  const afterHandshake = await call(`/api/providers/codex?hostId=${rpcHostId}`);
  assert.equal(afterHandshake.status, 200);
  assert.equal((afterHandshake.body as { runtimeStatus: string }).runtimeStatus, "online");
  assert.equal((afterHandshake.body as { version: string | null }).version, "0.172.0");
  const authHost = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "authentication fixture",
      kind: "ws",
      wsUrl: `ws://127.0.0.1:${fakeAddress.port}/requires-login`,
    },
  });
  assert.equal(authHost.status, 200);
  const authHostId = (authHost.body as { host: { id: string } }).host.id;
  const authProbe = await call(`/api/hosts/${authHostId}/probe`, { method: "POST" });
  assert.equal(authProbe.status, 200);
  assert.equal((authProbe.body as { ok: boolean }).ok, false);
  assert.equal((authProbe.body as { code: string }).code, "upstream_failed");
  assert.equal((authProbe.body as { kind: string }).kind, "auth-required");
  assert.equal(
    (authProbe.body as { detail: string }).detail,
    "provider or SSH authentication required",
  );
  assert.equal(
    typeof (authProbe.body as { lastErrorAt?: number | null }).lastErrorAt,
    "number",
  );
  const authHostList = await call("/api/hosts");
  const authDescription = (authHostList.body as {
    hosts: Array<{
      id: string;
      status: string;
      lastAttemptAt: number | null;
      lastErrorAt: number | null;
      errorKind: string | null;
    }>;
  }).hosts.find((host) => host.id === authHostId);
  assert.equal(authDescription?.status, "auth-required");
  assert.equal(typeof authDescription?.lastAttemptAt, "number");
  assert.equal(typeof authDescription?.lastErrorAt, "number");
  assert.equal(authDescription?.errorKind, "auth-required");
  const authEvents = await call(`/api/hosts/events?hostId=${authHostId}`);
  assert.equal(authEvents.status, 200);
  const authHistory = (authEvents.body as {
    events: Array<{
      status: string;
      previousStatus: string | null;
      errorKind: string | null;
      error: string | null;
    }>;
  }).events;
  assert.equal(authHistory.length, 1);
  assert.equal(authHistory[0]?.status, "auth-required");
  assert.equal(authHistory[0]?.previousStatus, "unknown");
  assert.equal(authHistory[0]?.errorKind, "auth-required");
  const authCapability = await call(`/api/providers/codex?hostId=${authHostId}`);
  assert.equal(authCapability.status, 200);
  assert.equal((authCapability.body as { runtimeStatus: string }).runtimeStatus, "auth-required");
  assert.equal((await call(`/api/hosts/${authHostId}`, { method: "DELETE" })).status, 200);

  // A WebSocket HTTP 401 is an authentication failure, not a generic network
  // error. The sanitized Host error must not leak the URL or raw upgrade text.
  const unauthorizedHttp = createServer((_request, response) => {
    response.writeHead(401, { "content-type": "text/plain" }).end("unauthorized");
  });
  const { port: unauthorizedPort } = await listenOnEphemeralPort(() => unauthorizedHttp);
  const unauthorizedHost = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "http unauthorized fixture",
      kind: "ws",
      wsUrl: `ws://127.0.0.1:${unauthorizedPort}`,
    },
  });
  assert.equal(unauthorizedHost.status, 200);
  const unauthorizedHostId = (unauthorizedHost.body as { host: { id: string } }).host.id;
  const unauthorizedProbe = await call(
    `/api/hosts/${unauthorizedHostId}/probe`,
    { method: "POST" },
  );
  assert.equal(unauthorizedProbe.status, 200);
  assert.equal((unauthorizedProbe.body as { kind: string }).kind, "auth-required");
  assert.equal(
    typeof (unauthorizedProbe.body as { lastErrorAt?: number | null }).lastErrorAt,
    "number",
  );
  assert.equal(
    (unauthorizedProbe.body as { detail: string }).detail,
    "provider or SSH authentication required",
  );
  const unauthorizedDescription = (await call("/api/hosts").then(
    (result) => result.body as {
      hosts: Array<{ id: string; status: string; errorKind: string | null; error: string | null }>;
    },
  )).hosts.find((host) => host.id === unauthorizedHostId);
  assert.equal(unauthorizedDescription?.status, "auth-required");
  assert.equal(unauthorizedDescription?.errorKind, "auth-required");
  assert.equal(unauthorizedDescription?.error, "websocket authentication failed");
  assert.equal(String(unauthorizedDescription?.error).includes("401"), false);
  assert.equal(String(unauthorizedDescription?.error).includes("127.0.0.1"), false);
  assert.equal((await call(`/api/hosts/${unauthorizedHostId}`, { method: "DELETE" })).status, 200);
  await new Promise<void>((resolve) => unauthorizedHttp.close(() => resolve()));

  // Probe is a diagnostic: an unreachable host is a successful answer, so the
  // Gateway returns 200 { ok: false } with a stable kind instead of a 502.
  const closedPortServer = createServer();
  const { port: closedPort } = await listenOnEphemeralPort(() => closedPortServer);
  await new Promise<void>((resolve) => closedPortServer.close(() => resolve()));
  const unreachableHost = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "unreachable fixture",
      kind: "ws",
      wsUrl: `ws://127.0.0.1:${closedPort}`,
    },
  });
  assert.equal(unreachableHost.status, 200);
  const unreachableHostId = (unreachableHost.body as { host: { id: string } }).host.id;
  const unreachableProbe = await call(`/api/hosts/${unreachableHostId}/probe`, { method: "POST" });
  assert.equal(unreachableProbe.status, 200);
  assert.equal((unreachableProbe.body as { ok: boolean }).ok, false);
  assert.equal((unreachableProbe.body as { code: string }).code, "upstream_failed");
  assert.equal((unreachableProbe.body as { kind: string }).kind, "unreachable");
  assert.equal((unreachableProbe.body as { detail: string }).detail, "host could not be reached");
  assert.equal(
    typeof (unreachableProbe.body as { lastErrorAt?: number | null }).lastErrorAt,
    "number",
  );
  const unreachableList = await call("/api/hosts");
  const unreachableDescription = (unreachableList.body as {
    hosts: Array<{
      id: string;
      status: string;
      lastAttemptAt: number | null;
      lastErrorAt: number | null;
      errorKind: string | null;
    }>;
  }).hosts.find((host) => host.id === unreachableHostId);
  assert.equal(unreachableDescription?.status, "offline");
  assert.equal(typeof unreachableDescription?.lastAttemptAt, "number");
  assert.equal(typeof unreachableDescription?.lastErrorAt, "number");
  assert.equal(unreachableDescription?.errorKind, "unreachable");
  const unreachableEvents = await call(`/api/hosts/events?hostId=${unreachableHostId}`);
  assert.equal(unreachableEvents.status, 200);
  const unreachableHistory = (unreachableEvents.body as {
    events: Array<{
      status: string;
      previousStatus: string | null;
      errorKind: string | null;
      error: string | null;
    }>;
  }).events;
  assert.equal(unreachableHistory.length, 1);
  assert.equal(unreachableHistory[0]?.status, "offline");
  assert.equal(unreachableHistory[0]?.previousStatus, "unknown");
  assert.equal(unreachableHistory[0]?.errorKind, "unreachable");
  // Observer SSE must fail closed when its upstream WebSocket is unreachable.
  // Assert only the stable API contract, not platform-specific ECONNREFUSED text.
  const unreachableObserver = await call(
    `/api/hosts/${unreachableHostId}/codex/observer`,
  );
  assert.equal(unreachableObserver.status, 502);
  assert.equal(
    (unreachableObserver.body as { code?: string }).code,
    "upstream_failed",
  );
  assert.equal(typeof (unreachableObserver.body as { error?: unknown }).error, "string");
  assert.equal((await call(`/api/hosts/events?hostId=missing`)).status, 404);
  assert.equal((await call(`/api/hosts/${unreachableHostId}`, { method: "DELETE" })).status, 200);

  const disabledHostResult = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "disabled lifecycle fixture",
      kind: "ws",
      wsUrl: `ws://127.0.0.1:${fakeAddress.port}`,
      enabled: false,
    },
  });
  assert.equal(disabledHostResult.status, 200);
  const disabledHostId = (disabledHostResult.body as { host: { id: string } }).host.id;
  const disabledList = await call("/api/hosts");
  const disabledDescription = (disabledList.body as {
    hosts: Array<{ id: string; status: string; lastSeenAt: number | null; error: string | null }>;
  }).hosts.find((host) => host.id === disabledHostId);
  assert.equal(disabledDescription?.status, "disabled");
  assert.equal(disabledDescription?.lastSeenAt, null);
  assert.equal(disabledDescription?.error, null);

  const initializeBeforeDisabledProbe = rpcCalls.filter(
    (entry) => entry.method === "initialize",
  ).length;
  const clientsBeforeDisabledProbe = fakeAppServer.clients.size;
  const disabledTelemetry = await call(`/api/hosts/${disabledHostId}/telemetry`);
  assert.equal(disabledTelemetry.status, 409);
  assert.equal((disabledTelemetry.body as { error: string }).error, "host is disabled");
  assert.equal((disabledTelemetry.body as { code: string }).code, "conflict");
  assert.equal((disabledTelemetry.body as { kind: string }).kind, "disabled");
  assert.equal(
    rpcCalls.filter((entry) => entry.method === "initialize").length,
    initializeBeforeDisabledProbe,
  );
  assert.equal(fakeAppServer.clients.size, clientsBeforeDisabledProbe);

  const disabledProbe = await call(`/api/hosts/${disabledHostId}/probe`, { method: "POST" });
  assert.equal(disabledProbe.status, 409);
  assert.equal((disabledProbe.body as { disabled: boolean }).disabled, true);
  assert.equal((disabledProbe.body as { detail: string }).detail, "host is disabled");
  assert.equal((disabledProbe.body as { code: string }).code, "conflict");
  assert.equal((disabledProbe.body as { kind: string }).kind, "disabled");
  assert.equal(
    rpcCalls.filter((entry) => entry.method === "initialize").length,
    initializeBeforeDisabledProbe,
  );
  assert.equal(fakeAppServer.clients.size, clientsBeforeDisabledProbe);

  const disabledSessions = await call(`/api/hosts/${disabledHostId}/sessions`);
  assert.equal(disabledSessions.status, 409);
  assert.deepEqual(disabledSessions.body, {
    error: "host is disabled",
    code: "conflict",
    kind: "disabled",
  });
  const disabledMedia = await call(
    `/api/hosts/${disabledHostId}/media?path=${encodeURIComponent("/tmp/disabled-fixture.png")}`,
  );
  assert.equal(disabledMedia.status, 409);
  assert.deepEqual(disabledMedia.body, {
    error: "host is disabled",
    code: "conflict",
    kind: "disabled",
  });
  const disabledServices = await call(`/api/hosts/${disabledHostId}/services`);
  assert.equal(disabledServices.status, 409);
  assert.deepEqual(disabledServices.body, {
    error: "host is disabled",
    code: "conflict",
    kind: "disabled",
  });

  // Recommendation is read-only advice: it must exclude disabled and WS Hosts
  // explicitly instead of scoring them as available capacity.
  const disabledRecommendation = await call("/api/hosts/recommendation");
  assert.equal(disabledRecommendation.status, 200);
  const disabledRecommendationBody = disabledRecommendation.body as {
    recommendations: Array<{ hostId: string; telemetry: { fresh: boolean } }>;
    excluded: Array<{
      hostId: string;
      code: string;
      detail: string;
      telemetry: unknown;
    }>;
  };
  assert.ok(disabledRecommendationBody.recommendations.some((entry) => entry.hostId === hostId));
  assert.equal(
    disabledRecommendationBody.excluded.find((entry) => entry.hostId === disabledHostId)?.code,
    "disabled",
  );
  assert.equal(
    disabledRecommendationBody.excluded.find((entry) => entry.hostId === disabledHostId)?.telemetry,
    null,
  );
  assert.equal(
    disabledRecommendationBody.excluded.find((entry) => entry.hostId === rpcHostId)?.code,
    "unsupported",
  );
  assert.equal(
    disabledRecommendationBody.excluded.find((entry) => entry.hostId === rpcHostId)?.telemetry,
    null,
  );

  const disabledLocalResult = await call("/api/hosts", {
    method: "POST",
    body: { name: "disabled local terminal fixture", kind: "local", enabled: false },
  });
  assert.equal(disabledLocalResult.status, 200);
  const disabledLocalId = (disabledLocalResult.body as { host: { id: string } }).host.id;
  const disabledTerminal = await call(
    `/api/hosts/${disabledLocalId}/sessions/disabled-thread/terminal`,
    { method: "POST" },
  );
  assert.equal(disabledTerminal.status, 409);
  assert.deepEqual(disabledTerminal.body, {
    error: "host is disabled",
    code: "conflict",
    kind: "disabled",
  });
  assert.equal((await call(`/api/hosts/${disabledLocalId}`, { method: "DELETE" })).status, 200);
  assert.equal(
    rpcCalls.filter((entry) => entry.method === "initialize").length,
    initializeBeforeDisabledProbe,
  );
  assert.equal(fakeAppServer.clients.size, clientsBeforeDisabledProbe);

  const enabledHostResult = await call(`/api/hosts/${disabledHostId}`, {
    method: "PATCH",
    body: { enabled: true },
  });
  assert.equal(enabledHostResult.status, 200);
  assert.equal((enabledHostResult.body as { host: { status: string } }).host.status, "unknown");
  const enabledProbe = await call(`/api/hosts/${disabledHostId}/probe`, { method: "POST" });
  assert.equal(enabledProbe.status, 200);
  assert.equal((enabledProbe.body as { ok: boolean }).ok, true);
  assert.equal(
    rpcCalls.filter((entry) => entry.method === "initialize").length,
    initializeBeforeDisabledProbe + 1,
  );
  assert.ok(fakeAppServer.clients.size > clientsBeforeDisabledProbe);

  const disabledAgain = await call(`/api/hosts/${disabledHostId}`, {
    method: "PATCH",
    body: { enabled: false },
  });
  assert.equal(disabledAgain.status, 200);
  assert.equal((disabledAgain.body as { host: { status: string } }).host.status, "disabled");
  const initializeBeforeSecondDisabledProbe = rpcCalls.filter(
    (entry) => entry.method === "initialize",
  ).length;
  const disabledProbeAgain = await call(`/api/hosts/${disabledHostId}/probe`, { method: "POST" });
  assert.equal(disabledProbeAgain.status, 409);
  assert.equal((disabledProbeAgain.body as { code: string }).code, "conflict");
  assert.equal((disabledProbeAgain.body as { kind: string }).kind, "disabled");
  assert.equal(
    rpcCalls.filter((entry) => entry.method === "initialize").length,
    initializeBeforeSecondDisabledProbe,
  );

  const rpcWorkspaceResult = await call("/api/workspaces", {
    method: "POST",
    body: {
      projectId,
      hostId: rpcHostId,
      cwd: "/workspace/new-session",
      branch: "main",
    },
  });
  assert.equal(rpcWorkspaceResult.status, 201);
  const rpcWorkspaceId = (rpcWorkspaceResult.body as { workspace: { id: string } }).workspace.id;

  const codexIndex = await call(
    `/api/sessions?provider=codex&host=${rpcHostId}&project=${projectId}`,
  );
  assert.equal(codexIndex.status, 200);
  const codexEntry = (codexIndex.body as {
    sessions: Array<{
      id: string;
      provider: string;
      hostId: string;
      logicalProjectId: string | null;
      workspaceId: string | null;
    }>;
  }).sessions[0];
  assert.equal(codexEntry?.id, "indexed-codex-thread-1");
  assert.equal(codexEntry?.provider, "codex");
  assert.equal(codexEntry?.hostId, rpcHostId);
  assert.equal(codexEntry?.workspaceId, rpcWorkspaceId);
  assert.equal(codexEntry?.logicalProjectId, projectId);

  failIndexedThreadList = true;
  const partialSessionIndex = await call(`/api/sessions?provider=codex&host=${rpcHostId}`);
  failIndexedThreadList = false;
  assert.equal(partialSessionIndex.status, 200);
  assert.deepEqual((partialSessionIndex.body as { sessions: unknown[] }).sessions, []);
  const indexWarnings = (partialSessionIndex.body as {
    warnings: Array<{ hostId: string; provider: string; message: string }>;
  }).warnings;
  assert.equal(indexWarnings.length, 1);
  assert.equal(indexWarnings[0]?.hostId, rpcHostId);
  assert.equal(indexWarnings[0]?.provider, "codex");
  assert.match(indexWarnings[0]?.message ?? "", /Session discovery failed/);
  assert.doesNotMatch(indexWarnings[0]?.message ?? "", /private\/host\/path|internal detail/);

  const mentionIndex = await call(
    `/api/sessions/mentions?provider=codex&host=${rpcHostId}&q=Indexed&limit=10`,
  );
  assert.equal(mentionIndex.status, 200);
  const mention = (mentionIndex.body as {
    mentions: Array<{
      identityKey: string;
      provider: string;
      hostId: string;
      nativeId: string;
      workspaceId: string | null;
      logicalProjectId: string | null;
    }>;
  }).mentions.find((entry) => entry.nativeId === "indexed-codex-thread-1");
  assert.equal(mention?.provider, "codex");
  assert.equal(mention?.hostId, rpcHostId);
  assert.equal(mention?.workspaceId, rpcWorkspaceId);
  assert.equal(mention?.logicalProjectId, projectId);
  assert.equal(
    mention?.identityKey,
    `conversation:v1:["codex","default","${rpcHostId}","indexed-codex-thread-1"]`,
  );

  const mentionRpcStart = rpcCalls.length;
  const mentionCitation = await call("/api/sessions/mentions/resolve", {
    method: "POST",
    body: {
      provider: "codex",
      hostId: rpcHostId,
      nativeId: "indexed-codex-thread-1",
      identityKey: mention?.identityKey,
      turns: 2,
    },
  });
  assert.equal(mentionCitation.status, 200);
  const citation = (mentionCitation.body as {
    citation: {
      snapshotId: string;
      readOnly: boolean;
      snapshotState: string;
      identityKey: string;
      source: { href: string };
      items: Array<{ itemId: string; type: string; text: string }>;
      text: string;
      omittedItemIds: string[];
    };
  }).citation;
  assert.match(citation.snapshotId, /^[0-9a-f-]{36}$/i);
  assert.equal(citation.readOnly, true);
  assert.equal(citation.snapshotState, "live");
  assert.equal(citation.identityKey, mention?.identityKey);
  assert.equal(
    citation.source.href,
    `/api/hosts/${rpcHostId}/sessions/indexed-codex-thread-1`,
  );
  assert.deepEqual(
    citation.items.map((entry) => entry.itemId),
    ["source-user-message", "source-assistant-message"],
  );
  assert.match(citation.text, /context version one/);
  assert.match(citation.text, /synthetic assistant response/);
  assert.doesNotMatch(citation.text, /git status|commandExecution/);
  assert.deepEqual(citation.omittedItemIds, []);
  const mentionCalls = rpcCalls.slice(mentionRpcStart);
  assert.ok(
    mentionCalls.every(
      (entry) => !/^(?:turn\/|thread\/start|thread\/fork|thread\/resume|thread\/queue\/)/.test(
        entry.method,
      ),
    ),
  );

  const selectedMention = await call("/api/sessions/mentions/resolve", {
    method: "POST",
    body: {
      provider: "codex",
      hostId: rpcHostId,
      nativeId: "indexed-codex-thread-1",
      itemIds: ["source-assistant-message"],
    },
  });
  assert.equal(selectedMention.status, 200);
  assert.deepEqual(
    (selectedMention.body as {
      citation: { items: Array<{ itemId: string }> };
    }).citation.items.map((entry) => entry.itemId),
    ["source-assistant-message"],
  );

  const nonTextMention = await call("/api/sessions/mentions/resolve", {
    method: "POST",
    body: {
      provider: "codex",
      hostId: rpcHostId,
      nativeId: "indexed-codex-thread-1",
      itemIds: ["source-tool-call"],
    },
  });
  assert.equal(nonTextMention.status, 409);
  assert.equal((nonTextMention.body as { code?: string }).code, "conflict");

  const mismatchedMention = await call("/api/sessions/mentions/resolve", {
    method: "POST",
    body: {
      provider: "codex",
      hostId: rpcHostId,
      nativeId: "indexed-codex-thread-1",
      identityKey: "conversation:v1:wrong",
    },
  });
  assert.equal(mismatchedMention.status, 400);
  assert.equal((mismatchedMention.body as { code?: string }).code, "validation_failed");

  const transcriptReadsBeforeUnknown = rpcCalls.filter(
    (entry) => entry.method === "thread/timeline/list" || entry.method === "thread/read",
  ).length;
  const unknownMention = await call("/api/sessions/mentions/resolve", {
    method: "POST",
    body: {
      provider: "codex",
      hostId: rpcHostId,
      nativeId: "not-a-discoverable-session",
    },
  });
  assert.equal(unknownMention.status, 404);
  assert.equal((unknownMention.body as { code?: string }).code, "not_found");
  assert.equal(
    rpcCalls.filter(
      (entry) => entry.method === "thread/timeline/list" || entry.method === "thread/read",
    ).length,
    transcriptReadsBeforeUnknown,
  );

  const readonlySession = await call(`/api/hosts/${rpcHostId}/sessions`, {
    method: "POST",
    headers: { "Idempotency-Key": crypto.randomUUID() },
    body: {
      provider: "codex",
      model: "gpt-test",
      permission: "readonly",
    },
  });
  assert.equal(readonlySession.status, 201);
  assert.equal(
    (readonlySession.body as { sessionId: string }).sessionId,
    "thread-created-1",
  );
  assert.equal((readonlySession.body as { session: { cwd: string | null } }).session.cwd, null);
  const managedPath = `/api/hosts/${rpcHostId}/sessions/thread-created-1`;
  const unmanagedPath = `/api/hosts/${rpcHostId}/sessions/indexed-codex-thread-1`;
  assert.deepEqual((await call(`${managedPath}/input-control`)).body, {
    managed: true, channel: "structured", state: "ready",
  });
  assert.deepEqual((await call(`${unmanagedPath}/input-control`)).body, {
    managed: false, channel: null, state: "unmanaged",
  });
  const firstManagedMessage = await call(`${managedPath}/messages`, {
    method: "POST",
    body: { text: "First message on an unmaterialized managed thread" },
  });
  assert.deepEqual(firstManagedMessage.body, {
    ok: true,
    mode: "start",
    turnId: "fixture-turn-started",
  });
  assert.equal(managedThreadMaterialized, true);
  const readonlyStart = rpcCalls.find((entry) => entry.method === "thread/start");
  assert.deepEqual(readonlyStart?.params, {
    model: "gpt-test",
    approvalPolicy: "on-request",
    sandbox: "read-only",
  });

  const fullAccessSession = await call(`/api/hosts/${rpcHostId}/sessions`, {
    method: "POST",
    body: { provider: "codex", permission: "full" },
  });
  assert.equal(fullAccessSession.status, 201);
  const startCalls = rpcCalls.filter((entry) => entry.method === "thread/start");
  assert.deepEqual(startCalls[1]?.params, {
    approvalPolicy: "never",
    sandbox: "danger-full-access",
  });

  const crossHostWorkspaceSession = await call(`/api/hosts/${rpcHostId}/sessions`, {
    method: "POST",
    body: { provider: "codex", workspaceId: rootWorkspaceId },
  });
  assert.equal(crossHostWorkspaceSession.status, 404);
  assert.equal(rpcCalls.filter((entry) => entry.method === "thread/start").length, 2);

  // A Workspace row alone is not path authority: the selected Host must have
  // produced a verified mapping before its canonical root becomes a session cwd.
  const unverifiedWorkspaceSession = await call(`/api/hosts/${rpcHostId}/sessions`, {
    method: "POST",
    body: { provider: "codex", workspaceId: rpcWorkspaceId },
  });
  assert.equal(unverifiedWorkspaceSession.status, 409);
  assert.equal((unverifiedWorkspaceSession.body as { code?: string }).code, "path_unverified");
  assert.equal(rpcCalls.filter((entry) => entry.method === "thread/start").length, 2);

  // A dedicated verified mapping fixture stands in for an adapter report. The
  // WS Host cannot run path verification itself, so only the persisted result
  // can authorize this positive route test.
  const verifiedScopeRoot = "/workspace/new-session";
  const scopeMappingDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  const scopeMappingNow = Date.now();
  scopeMappingDb.prepare(
    `INSERT INTO path_mappings
      (id, user_id, host_id, workspace_id, local_root, host_root, state, platform,
       case_sensitivity, home_path, verified_at, error_code, error, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, ?, 'verified', 'posix', 'sensitive', NULL, ?,
       NULL, NULL, ?, ?)`,
  ).run(
    crypto.randomUUID(),
    userId,
    rpcHostId,
    rpcWorkspaceId,
    verifiedScopeRoot,
    scopeMappingNow,
    scopeMappingNow,
    scopeMappingNow,
  );
  scopeMappingDb.close();

  const verifiedWorkspaceSession = await call(`/api/hosts/${rpcHostId}/sessions`, {
    method: "POST",
    body: { provider: "codex", workspaceId: rpcWorkspaceId },
  });
  assert.equal(verifiedWorkspaceSession.status, 201);
  const verifiedSessionId = (
    verifiedWorkspaceSession.body as { sessionId: string }
  ).sessionId;
  assert.equal(
    (verifiedWorkspaceSession.body as { session: { cwd: string } }).session.cwd,
    verifiedScopeRoot,
  );
  const verifiedStart = rpcCalls.filter((entry) => entry.method === "thread/start").at(-1);
  assert.deepEqual(verifiedStart?.params, { cwd: verifiedScopeRoot });

  const delegationAgentResponse = await call("/api/agents", {
    method: "POST",
    body: { name: "delegation source" },
  });
  assert.equal(delegationAgentResponse.status, 200);
  const delegationAgent = (delegationAgentResponse.body as {
    agent: { id: string; name: string };
  }).agent;

  const unverifiedDelegationWorkspace = await call("/api/workspaces", {
    method: "POST",
    body: {
      projectId,
      hostId: rpcHostId,
      cwd: "/workspace/unverified-delegation",
    },
  });
  assert.equal(unverifiedDelegationWorkspace.status, 201);
  const unverifiedDelegationWorkspaceId = (
    unverifiedDelegationWorkspace.body as { workspace: { id: string } }
  ).workspace.id;

  const delegationBody = {
    sourceAgentId: delegationAgent.id,
    sourceHostId: rpcHostId,
    sourceSessionId: verifiedSessionId,
    target: {
      providerId: "codex",
      hostId: rpcHostId,
      workspaceId: rpcWorkspaceId,
    },
    taskPrompt: "Review the workspace diff and report focused findings",
    permission: "workspace",
    acceptanceCommands: ["npm test", "npm run build"],
    acceptanceProfiles: ["lint", "unit"],
    timeoutSeconds: 60,
  };
  const delegationRpcStart = rpcCalls.length;
  const delegationOperationId = crypto.randomUUID();
  const plannedDelegation = await call("/api/delegations", {
    method: "POST",
    headers: { "Idempotency-Key": delegationOperationId },
    body: delegationBody,
  });
  assert.equal(plannedDelegation.status, 201);
  const plan = (plannedDelegation.body as {
    delegation: {
      id: string;
      sourceAgentId: string;
      sourceAgentName: string;
      sourceHostId: string | null;
      sourceSessionId: string | null;
      targetProviderId: string;
      targetHostId: string;
      targetWorkspaceId: string;
      targetWorkspaceRoot: string;
      taskPrompt: string;
      permission: string;
      acceptanceProfiles: Array<{ id: string; version: string | null; status: string }>;
      acceptanceCommands: string[];
      acceptanceExecution: string;
      dependsOn: string[];
      status: string;
      timeoutSeconds: number;
      expiresAt: number;
      canceledAt: number | null;
      executionMode: string;
      worktreeCreation: boolean;
    };
  }).delegation;
  assert.equal(plan.sourceAgentId, delegationAgent.id);
  assert.equal(plan.sourceAgentName, "delegation source");
  assert.equal(plan.sourceHostId, rpcHostId);
  assert.equal(plan.sourceSessionId, verifiedSessionId);
  assert.equal(plan.targetProviderId, "codex");
  assert.equal(plan.targetHostId, rpcHostId);
  assert.equal(plan.targetWorkspaceId, rpcWorkspaceId);
  assert.equal(plan.targetWorkspaceRoot, verifiedScopeRoot);
  assert.equal(plan.taskPrompt, delegationBody.taskPrompt);
  assert.equal(plan.permission, "workspace");
  assert.deepEqual(plan.acceptanceCommands, ["npm test", "npm run build"]);
  assert.deepEqual(plan.acceptanceProfiles, [
    { id: "lint", version: "1", status: "recorded" },
    { id: "unit", version: "1", status: "recorded" },
  ]);
  assert.equal(plan.acceptanceExecution, "blocked");
  assert.deepEqual(plan.dependsOn, []);
  assert.equal(plan.status, "planned");
  assert.equal(plan.timeoutSeconds, 60);
  assert.ok(plan.expiresAt > Date.now());
  assert.equal(plan.canceledAt, null);
  assert.equal(plan.executionMode, "preview_only");
  assert.equal(plan.worktreeCreation, false);
  assert.equal(rpcCalls.length, delegationRpcStart);

  const delegationReplay = await call("/api/delegations", {
    method: "POST",
    headers: { "Idempotency-Key": delegationOperationId },
    body: delegationBody,
  });
  assert.equal(delegationReplay.status, 201);
  assert.equal(delegationReplay.headers.get("idempotency-replayed"), "true");
  assert.equal(
    (delegationReplay.body as { delegation: { id: string } }).delegation.id,
    plan.id,
  );

  const nonStringPrompt = await call("/api/delegations", {
    method: "POST",
    body: { ...delegationBody, taskPrompt: 42 },
  });
  assert.equal(nonStringPrompt.status, 400);
  assert.equal(
    (nonStringPrompt.body as { code: string }).code,
    "validation_failed",
  );

  const oversizedPrompt = await call("/api/delegations", {
    method: "POST",
    body: { ...delegationBody, taskPrompt: "x".repeat(32_001) },
  });
  assert.equal(oversizedPrompt.status, 400);
  assert.equal(
    (oversizedPrompt.body as { code: string }).code,
    "validation_failed",
  );

  const dependencyPlanResponse = await call("/api/delegations", {
    method: "POST",
    body: delegationBody,
  });
  assert.equal(dependencyPlanResponse.status, 201);
  const dependencyPlanId = (
    dependencyPlanResponse.body as { delegation: { id: string } }
  ).delegation.id;
  const dependentPlanResponse = await call("/api/delegations", {
    method: "POST",
    body: { ...delegationBody, dependsOn: [dependencyPlanId] },
  });
  assert.equal(dependentPlanResponse.status, 201);
  const dependentPlan = (
    dependentPlanResponse.body as { delegation: { id: string; dependsOn: string[] } }
  ).delegation;
  assert.deepEqual(dependentPlan.dependsOn, [dependencyPlanId]);

  const unknownDependency = await call("/api/delegations", {
    method: "POST",
    body: { ...delegationBody, dependsOn: ["00000000-0000-4000-8000-000000000000"] },
  });
  assert.equal(unknownDependency.status, 404);
  assert.equal((unknownDependency.body as { code?: string }).code, "not_found");

  const duplicateDependency = await call("/api/delegations", {
    method: "POST",
    body: {
      ...delegationBody,
      dependsOn: [dependencyPlanId, dependencyPlanId],
    },
  });
  assert.equal(duplicateDependency.status, 400);
  assert.equal((duplicateDependency.body as { code?: string }).code, "validation_failed");

  const queueBefore = await call("/api/delegations/queue");
  assert.equal(queueBefore.status, 200);
  const queueBeforeBody = queueBefore.body as {
    queue: {
      entries: Array<{
        delegationId: string;
        blockedByDependencies: string[];
        queueState: string;
      }>;
      counts: Record<string, number>;
    };
  };
  assert.equal(
    queueBeforeBody.queue.entries.find((entry) => entry.delegationId === dependentPlan.id)
      ?.queueState,
    "blocked_by_dependencies",
  );
  assert.deepEqual(
    queueBeforeBody.queue.entries.find((entry) => entry.delegationId === dependentPlan.id)
      ?.blockedByDependencies,
    [dependencyPlanId],
  );
  assert.equal(rpcCalls.length, delegationRpcStart);

  const admission = await call("/api/delegations/admission?maxParallel=1&maxPerHost=1&maxPerWorkspace=1");
  assert.equal(admission.status, 200);
  const admissionBody = admission.body as {
    revision: string;
    admitted: string[];
    limits: { maxParallel: number };
    decisions: Array<{ delegationId: string; decision: string; reason: string }>;
  };
  assert.equal(admissionBody.revision, "delegation-admission-v1");
  assert.equal(admissionBody.limits.maxParallel, 1);
  assert.equal(admissionBody.admitted.length, 1);
  assert.equal(admissionBody.decisions.some((entry) => entry.reason === "not_ready"), true);
  assert.equal(rpcCalls.length, delegationRpcStart);

  const scheduleDbBefore = new DatabaseSync(path.join(dataDir, "hub.db"));
  const scheduleRowsBefore = Number(
    scheduleDbBefore.prepare("SELECT COUNT(*) AS count FROM delegations").get()?.count,
  );
  scheduleDbBefore.close();
  const schedule = await call(
    "/api/delegations/schedule?maxParallel=1&maxPerHost=1&maxPerWorkspace=1",
  );
  assert.equal(schedule.status, 200);
  const scheduleBody = schedule.body as {
    revision: string;
    policy: { model: string; reasoning: string; deepseek: string; execution: string };
    admission: { limits: { maxParallel: number }; decisions: Array<{ decision: string }> };
    tasks: Array<{ decision: string }>;
  };
  assert.equal(scheduleBody.revision, "subagent-scheduler-v1");
  assert.deepEqual(scheduleBody.policy, {
    model: "current",
    reasoning: "low",
    deepseek: "forbidden",
    execution: "projection_only",
  });
  assert.equal(scheduleBody.admission.limits.maxParallel, 1);
  assert.equal(scheduleBody.tasks.some((task) => task.decision === "deferred"), true);
  const scheduleDbAfter = new DatabaseSync(path.join(dataDir, "hub.db"));
  const scheduleRowsAfter = Number(
    scheduleDbAfter.prepare("SELECT COUNT(*) AS count FROM delegations").get()?.count,
  );
  scheduleDbAfter.close();
  assert.equal(scheduleRowsAfter, scheduleRowsBefore);
  const intentsDbBefore = new DatabaseSync(path.join(dataDir, "hub.db"));
  const intentsBeforeBatch = Number(
    intentsDbBefore.prepare("SELECT COUNT(*) AS count FROM delegation_dispatch_intents").get()?.count,
  );
  intentsDbBefore.close();
  const rejectedBatch = await call(
    "/api/delegations/schedule/dispatch-intents?maxParallel=1&maxPerHost=1&maxPerWorkspace=1",
    { method: "POST", body: { delegationIds: [plan.id, dependentPlan.id] } },
  );
  assert.equal(rejectedBatch.status, 409);
  assert.equal((rejectedBatch.body as { code?: string }).code, "schedule_not_admitted");
  const intentsDbAfter = new DatabaseSync(path.join(dataDir, "hub.db"));
  const intentsAfterBatch = Number(
    intentsDbAfter.prepare("SELECT COUNT(*) AS count FROM delegation_dispatch_intents").get()?.count,
  );
  intentsDbAfter.close();
  assert.equal(intentsAfterBatch, intentsBeforeBatch);
  const confirmMissing = await call("/api/delegations/schedule/dispatch-intents/confirm", {
    method: "POST",
    body: { delegationIds: [plan.id] },
  });
  assert.equal(confirmMissing.status, 409);
  assert.equal((confirmMissing.body as { dispatchAuthority?: string }).dispatchAuthority, "none");

  const dependencyCancel = await call(`/api/delegations/${dependencyPlanId}/cancel`, {
    method: "POST",
  });
  assert.equal(dependencyCancel.status, 200);
  const queueAfter = await call("/api/delegations/queue");
  assert.equal(queueAfter.status, 200);
  assert.equal(
    (
      queueAfter.body as {
        queue: { entries: Array<{ delegationId: string; queueState: string }> };
      }
    ).queue.entries.find((entry) => entry.delegationId === dependentPlan.id)?.queueState,
    "ready",
  );

  const dispatchHostDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  const dispatchHostConfig = JSON.parse(
    (
      dispatchHostDb
        .prepare("SELECT config FROM hosts WHERE id = ?")
        .get(rpcHostId) as { config: string }
    ).config,
  ) as Record<string, unknown>;
  dispatchHostDb
    .prepare("UPDATE hosts SET config = ? WHERE id = ?")
    .run(JSON.stringify({ ...dispatchHostConfig, providers: ["codex"] }), rpcHostId);
  dispatchHostDb.close();

  // Batch dispatch intents are projection-only until confirmation, and the
  // confirmation endpoint must commit the whole batch or none of it.
  const scheduledBatch = await call(
    "/api/delegations/schedule/dispatch-intents?maxParallel=100&maxPerHost=100&maxPerWorkspace=100",
    { method: "POST", body: { delegationIds: [plan.id, dependentPlan.id] } },
  );
  assert.equal(scheduledBatch.status, 201);
  assert.deepEqual(
    (scheduledBatch.body as { admitted: string[] }).admitted.sort(),
    [plan.id, dependentPlan.id].sort(),
  );
  assert.equal(
    (scheduledBatch.body as { created: Array<{ status: string }> }).created.every(
      (entry) => entry.status === "queued_for_confirmation",
    ),
    true,
  );
  assert.equal(rpcCalls.length, delegationRpcStart);

  const confirmedBatch = await call("/api/delegations/schedule/dispatch-intents/confirm", {
    method: "POST",
    body: { delegationIds: [plan.id, dependentPlan.id] },
  });
  assert.equal(confirmedBatch.status, 200, JSON.stringify(confirmedBatch.body));
  assert.deepEqual(
    (confirmedBatch.body as { intents: Array<{ delegationId: string; status: string }> }).intents
      .map((entry) => entry.status),
    ["confirmed", "confirmed"],
  );
  assert.equal(
    (confirmedBatch.body as { dispatchAuthority: string }).dispatchAuthority,
    "none",
  );
  const confirmedRunsDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  const confirmedRunCount = Number(
    confirmedRunsDb
      .prepare("SELECT COUNT(*) AS count FROM delegation_runs WHERE delegation_id IN (?, ?)")
      .get(plan.id, dependentPlan.id)?.count,
  );
  confirmedRunsDb.close();
  assert.equal(confirmedRunCount, 0);

  const repeatBatch = await call("/api/delegations/schedule/dispatch-intents/confirm", {
    method: "POST",
    body: { delegationIds: [plan.id, dependentPlan.id] },
  });
  assert.equal(repeatBatch.status, 409);
  assert.equal(
    (repeatBatch.body as { code?: string }).code,
    "dispatch_not_confirmable",
  );
  assert.equal(
    (repeatBatch.body as { dispatchAuthority?: string }).dispatchAuthority,
    "none",
  );

  const rollbackPlanResponse = await call("/api/delegations", {
    method: "POST",
    body: delegationBody,
  });
  assert.equal(rollbackPlanResponse.status, 201);
  const rollbackPlanId = (
    rollbackPlanResponse.body as { delegation: { id: string } }
  ).delegation.id;
  const rollbackDependentResponse = await call("/api/delegations", {
    method: "POST",
    body: delegationBody,
  });
  assert.equal(rollbackDependentResponse.status, 201);
  const rollbackDependentId = (
    rollbackDependentResponse.body as { delegation: { id: string } }
  ).delegation.id;
  assert.equal(
    (
      await call(
        "/api/delegations/schedule/dispatch-intents?maxParallel=100&maxPerHost=100&maxPerWorkspace=100",
        {
          method: "POST",
          body: { delegationIds: [rollbackPlanId, rollbackDependentId] },
        },
      )
    ).status,
    201,
  );
  const canceledBeforeConfirm = await call(`/api/delegations/${rollbackDependentId}/cancel`, {
    method: "POST",
  });
  assert.equal(canceledBeforeConfirm.status, 200);
  const mixedCanceledIntent = await call(
    `/api/delegations/${rollbackDependentId}/dispatch-intent/cancel`,
    { method: "POST" },
  );
  assert.equal(mixedCanceledIntent.status, 200);
  assert.equal(
    (mixedCanceledIntent.body as { intent: { status: string } }).intent.status,
    "canceled",
  );
  const mixedConfirm = await call("/api/delegations/schedule/dispatch-intents/confirm", {
    method: "POST",
    body: { delegationIds: [rollbackPlanId, rollbackDependentId] },
  });
  assert.equal(mixedConfirm.status, 409);
  assert.equal(
    (mixedConfirm.body as { code?: string }).code,
    "dispatch_not_confirmable",
  );
  assert.equal(
    (mixedConfirm.body as { dispatchAuthority?: string }).dispatchAuthority,
    "none",
  );
  const mixedItems = (mixedConfirm.body as {
    items: Array<{ delegationId: string; status: string; blockers: string[] }>;
  }).items;
  assert.equal(mixedItems[0]?.delegationId, rollbackPlanId);
  assert.equal(mixedItems[0]?.status, "queued_for_confirmation");
  assert.equal(mixedItems[1]?.delegationId, rollbackDependentId);
  assert.equal(mixedItems[1]?.status, "canceled");
  assert.ok(mixedItems[1]?.blockers.includes("plan_status"));
  const rollbackRows = new DatabaseSync(path.join(dataDir, "hub.db"));
  const rollbackStatuses = rollbackRows
    .prepare(
      "SELECT delegation_id AS delegationId, status FROM delegation_dispatch_intents WHERE delegation_id IN (?, ?)",
    )
    .all(rollbackPlanId, rollbackDependentId) as Array<{
    delegationId: string;
    status: string;
  }>;
  rollbackRows.close();
  assert.equal(
    rollbackStatuses.find((row) => row.delegationId === rollbackPlanId)?.status,
    "queued_for_confirmation",
  );
  assert.equal(
    rollbackStatuses.find((row) => row.delegationId === rollbackDependentId)?.status,
    "canceled",
  );

  const batchUnknownConfirm = await call("/api/delegations/schedule/dispatch-intents/confirm", {
    method: "POST",
    body: { delegationIds: ["00000000-0000-4000-8000-000000000000"] },
  });
  assert.equal(batchUnknownConfirm.status, 409);
  assert.equal((batchUnknownConfirm.body as { code?: string }).code, "dispatch_not_confirmable");
  const secondUser = await call("/api/users", {
    method: "POST",
    body: { username: "dispatch-other", password: "dispatch-other-password" },
  });
  assert.equal(secondUser.status, 200);
  const secondLogin = await call("/api/auth/login", {
    method: "POST",
    body: { username: "dispatch-other", password: "dispatch-other-password" },
  });
  assert.equal(secondLogin.status, 200);
  const crossUserConfirm = await call("/api/delegations/schedule/dispatch-intents/confirm", {
    method: "POST",
    body: { delegationIds: [rollbackPlanId] },
  });
  assert.equal(crossUserConfirm.status, 409);
  assert.equal((crossUserConfirm.body as { code?: string }).code, "dispatch_not_confirmable");
  const restoreAdmin = await call("/api/auth/login", {
    method: "POST",
    body: {
      username: (setup.body as { user: { username: string } }).user.username,
      password:
        (setup.body as { user: { username: string } }).user.username === "admin"
          ? "admin-password-123"
          : "second-password-123",
    },
  });
  assert.equal(restoreAdmin.status, 200);

  const concurrentPlanResponse = await call("/api/delegations", {
    method: "POST",
    body: delegationBody,
  });
  assert.equal(concurrentPlanResponse.status, 201);
  const concurrentPlanId = (
    concurrentPlanResponse.body as { delegation: { id: string } }
  ).delegation.id;
  assert.equal(
    (
      await call(
        "/api/delegations/schedule/dispatch-intents?maxParallel=100&maxPerHost=100&maxPerWorkspace=100",
        { method: "POST", body: { delegationIds: [concurrentPlanId] } },
      )
    ).status,
    201,
  );
  const concurrentConfirms = await Promise.all([
    call("/api/delegations/schedule/dispatch-intents/confirm", {
      method: "POST",
      body: { delegationIds: [concurrentPlanId] },
    }),
    call("/api/delegations/schedule/dispatch-intents/confirm", {
      method: "POST",
      body: { delegationIds: [concurrentPlanId] },
    }),
  ]);
  assert.deepEqual(
    concurrentConfirms.map((result) => result.status).sort(),
    [200, 409],
  );
  assert.equal(
    (concurrentConfirms.find((result) => result.status === 409)?.body as { dispatchAuthority?: string })
      .dispatchAuthority,
    "none",
  );
  const restoreDispatchHostDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  restoreDispatchHostDb
    .prepare("UPDATE hosts SET config = ? WHERE id = ?")
    .run(JSON.stringify(dispatchHostConfig), rpcHostId);
  restoreDispatchHostDb.close();

  // A legacy/corrupt row pair can form a cycle that a new plan must not join.
  const cycleDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  cycleDb
    .prepare("UPDATE delegations SET depends_on = ? WHERE id = ?")
    .run(JSON.stringify([dependentPlan.id]), dependencyPlanId);
  cycleDb
    .prepare("UPDATE delegations SET depends_on = ? WHERE id = ?")
    .run(JSON.stringify([dependencyPlanId]), dependentPlan.id);
  cycleDb.close();
  const cyclicDependency = await call("/api/delegations", {
    method: "POST",
    body: { ...delegationBody, dependsOn: [dependencyPlanId] },
  });
  assert.equal(cyclicDependency.status, 409);
  assert.equal((cyclicDependency.body as { code?: string }).code, "dependency_cycle");
  assert.equal(rpcCalls.length, delegationRpcStart);

  const unverifiedDelegation = await call("/api/delegations", {
    method: "POST",
    body: {
      ...delegationBody,
      target: { ...delegationBody.target, workspaceId: unverifiedDelegationWorkspaceId },
    },
  });
  assert.equal(unverifiedDelegation.status, 409);
  assert.equal((unverifiedDelegation.body as { code?: string }).code, "path_unverified");

  const crossHostDelegation = await call("/api/delegations", {
    method: "POST",
    body: {
      ...delegationBody,
      target: { ...delegationBody.target, workspaceId: rootWorkspaceId },
    },
  });
  assert.equal(crossHostDelegation.status, 403);
  assert.equal((crossHostDelegation.body as { code?: string }).code, "path_outside_scope");

  const unknownProviderDelegation = await call("/api/delegations", {
    method: "POST",
    body: {
      ...delegationBody,
      target: { ...delegationBody.target, providerId: "acp" },
    },
  });
  assert.equal(unknownProviderDelegation.status, 400);
  assert.equal(
    (unknownProviderDelegation.body as { code?: string }).code,
    "validation_failed",
  );

  const claudeOnlyHostResponse = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "claude-only fixture host",
      kind: "local",
      providers: ["claude-code"],
    },
  });
  assert.equal(claudeOnlyHostResponse.status, 200);
  const claudeOnlyHostId = (
    claudeOnlyHostResponse.body as { host: { id: string } }
  ).host.id;
  const unsupportedProviderDelegation = await call("/api/delegations", {
    method: "POST",
    body: {
      ...delegationBody,
      target: {
        providerId: "codex",
        hostId: claudeOnlyHostId,
        workspaceId: "unused-because-the-provider-check-comes-first",
      },
    },
  });
  assert.equal(unsupportedProviderDelegation.status, 409);
  assert.equal(
    (unsupportedProviderDelegation.body as { code?: string }).code,
    "provider_not_supported",
  );

  const missingAcceptanceDelegation = await call("/api/delegations", {
    method: "POST",
    body: { ...delegationBody, acceptanceCommands: [] },
  });
  assert.equal(missingAcceptanceDelegation.status, 400);

  const emptyProfilesDelegation = await call("/api/delegations", {
    method: "POST",
    body: { ...delegationBody, acceptanceProfiles: [] },
  });
  assert.equal(emptyProfilesDelegation.status, 201);
  assert.deepEqual(
    (emptyProfilesDelegation.body as { delegation: { acceptanceProfiles: unknown[] } }).delegation
      .acceptanceProfiles,
    [],
  );

  const unknownAcceptanceProfile = await call("/api/delegations", {
    method: "POST",
    body: { ...delegationBody, acceptanceProfiles: ["lint", "shell"] },
  });
  assert.equal(unknownAcceptanceProfile.status, 400);
  assert.equal((unknownAcceptanceProfile.body as { code?: string }).code, "validation_failed");

  const nonStringAcceptanceProfile = await call("/api/delegations", {
    method: "POST",
    body: { ...delegationBody, acceptanceProfiles: ["lint", 7] },
  });
  assert.equal(nonStringAcceptanceProfile.status, 400);
  assert.equal((nonStringAcceptanceProfile.body as { code?: string }).code, "validation_failed");

  const duplicateAcceptanceProfile = await call("/api/delegations", {
    method: "POST",
    body: { ...delegationBody, acceptanceProfiles: ["lint", "lint"] },
  });
  assert.equal(duplicateAcceptanceProfile.status, 400);
  assert.equal((duplicateAcceptanceProfile.body as { code?: string }).code, "validation_failed");

  const oversizedAcceptanceProfiles = await call("/api/delegations", {
    method: "POST",
    body: {
      ...delegationBody,
      acceptanceProfiles: ["lint", "unit", "lint", "unit", "lint"],
    },
  });
  assert.equal(oversizedAcceptanceProfiles.status, 400);
  assert.equal((oversizedAcceptanceProfiles.body as { code?: string }).code, "validation_failed");

  // A profile-only plan is valid now that acceptance metadata is optional. The
  // old command array remains display-only and cannot become execution rights.
  const profileOnlyDelegation = await call("/api/delegations", {
    method: "POST",
    body: {
      sourceAgentId: delegationBody.sourceAgentId,
      target: delegationBody.target,
      permission: delegationBody.permission,
      acceptanceProfiles: ["unit"],
      timeoutSeconds: delegationBody.timeoutSeconds,
    },
  });
  assert.equal(profileOnlyDelegation.status, 201);
  const profileOnlyPlan = (
    profileOnlyDelegation.body as {
      delegation: {
        acceptanceProfiles: Array<{ id: string; version: string | null; status: string }>;
        acceptanceCommands: string[];
        acceptanceExecution: string;
      };
    }
  ).delegation;
  assert.deepEqual(profileOnlyPlan.acceptanceProfiles, [
    { id: "unit", version: "1", status: "recorded" },
  ]);
  assert.deepEqual(profileOnlyPlan.acceptanceCommands, []);
  assert.equal(profileOnlyPlan.acceptanceExecution, "blocked");
  assert.equal(rpcCalls.length, delegationRpcStart);

  const delegationList = await call("/api/delegations");
  assert.equal(delegationList.status, 200);
  assert.ok(
    (delegationList.body as { delegations: Array<{ id: string }> }).delegations.some(
      (entry) => entry.id === plan.id,
    ),
  );
  const delegationRead = await call(`/api/delegations/${plan.id}`);
  assert.equal(delegationRead.status, 200);
  assert.equal(
    (delegationRead.body as { delegation: { targetWorkspaceRoot: string } }).delegation
      .targetWorkspaceRoot,
    verifiedScopeRoot,
  );
  const missingExecution = await call(`/api/delegations/${plan.id}/execution`);
  assert.equal(missingExecution.status, 404);
  assert.equal((missingExecution.body as { code?: string }).code, "not_found");
  const missingCleanup = await call(`/api/delegations/${plan.id}/execution/cleanup`, {
    method: "POST",
  });
  assert.equal(missingCleanup.status, 404);
  assert.equal((missingCleanup.body as { code?: string }).code, "not_found");
  const realExecutor = await call(`/api/delegations/${plan.id}/execute`, {
    method: "POST",
    body: { executor: "real-model" },
  });
  assert.equal(realExecutor.status, 409);
  assert.equal((realExecutor.body as { code?: string }).code, "acceptance_execution_blocked");
  const acceptanceParameterExecution = await call(`/api/delegations/${plan.id}/execute`, {
    method: "POST",
    body: { executor: "fixture", acceptanceProfiles: ["lint"], acceptanceCommands: ["npm test"] },
  });
  assert.equal(acceptanceParameterExecution.status, 409);
  assert.equal(
    (acceptanceParameterExecution.body as { code?: string }).code,
    "acceptance_execution_blocked",
  );
  assert.equal((await call(`/api/delegations/${plan.id}/execution`)).status, 404);
  const unsupportedExecution = await call(`/api/delegations/${plan.id}/execute`, {
    method: "POST",
    body: { executor: "fixture" },
  });
  assert.equal(unsupportedExecution.status, 409);
  assert.equal((unsupportedExecution.body as { code?: string }).code, "platform_unsupported");
  assert.equal(rpcCalls.length, delegationRpcStart);
  assert.equal(
    (await call(`/api/delegations/${plan.id}/execution`)).status,
    404,
  );

  const canceledDelegation = await call(`/api/delegations/${plan.id}/cancel`, {
    method: "POST",
  });
  assert.equal(canceledDelegation.status, 200);
  assert.equal(
    (canceledDelegation.body as { delegation: { status: string } }).delegation.status,
    "canceled",
  );
  assert.ok(
    (canceledDelegation.body as { delegation: { canceledAt: number | null } }).delegation
      .canceledAt,
  );
  const canceledAgain = await call(`/api/delegations/${plan.id}/cancel`, {
    method: "POST",
  });
  assert.equal(canceledAgain.status, 409);
  assert.equal((canceledAgain.body as { code?: string }).code, "conflict");

  const cleanupDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  cleanupDb.prepare(
    `INSERT INTO delegation_runs
      (delegation_id, user_id, executor, status, permission, operation_token_hash,
       operation_token_expires_at, created_at, updated_at)
     VALUES (?, ?, 'fixture', 'canceled', 'workspace', ?, ?, ?, ?)`,
  ).run(
    plan.id,
    userId,
    crypto.randomBytes(32).toString("hex"),
    Date.now() + 60_000,
    Date.now(),
    Date.now(),
  );
  cleanupDb.close();
  const cleanedExecution = await call(`/api/delegations/${plan.id}/execution/cleanup`, {
    method: "POST",
  });
  assert.equal(cleanedExecution.status, 200);
  const cleanedBody = cleanedExecution.body as {
    execution: {
      status: string;
      cleanup: {
        status: string;
        requestedAt: number | null;
        completedAt: number | null;
        worktreeRemoved: boolean;
        branchRemoved: boolean;
      };
    };
  };
  assert.equal(cleanedBody.execution.status, "canceled");
  assert.equal(cleanedBody.execution.cleanup.status, "cleaned");
  assert.ok(cleanedBody.execution.cleanup.requestedAt);
  assert.ok(cleanedBody.execution.cleanup.completedAt);
  assert.equal(cleanedBody.execution.cleanup.worktreeRemoved, false);
  assert.equal(cleanedBody.execution.cleanup.branchRemoved, false);
  const repeatedCleanup = await call(`/api/delegations/${plan.id}/execution/cleanup`, {
    method: "POST",
  });
  assert.equal(repeatedCleanup.status, 200);
  assert.deepEqual(
    (repeatedCleanup.body as typeof cleanedBody).execution.cleanup,
    cleanedBody.execution.cleanup,
  );

  const shortDelegation = await call("/api/delegations", {
    method: "POST",
    body: { ...delegationBody, timeoutSeconds: 1 },
  });
  assert.equal(shortDelegation.status, 201);
  const shortDelegationId = (
    shortDelegation.body as { delegation: { id: string } }
  ).delegation.id;
  const delegationDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  delegationDb.prepare("UPDATE delegations SET expires_at = ? WHERE id = ?").run(
    Date.now() - 1_000,
    shortDelegationId,
  );
  delegationDb.close();
  const expiredDelegation = await call(`/api/delegations/${shortDelegationId}`);
  assert.equal(expiredDelegation.status, 200);
  assert.equal(
    (expiredDelegation.body as { delegation: { status: string } }).delegation.status,
    "expired",
  );
  const expiredCancel = await call(`/api/delegations/${shortDelegationId}/cancel`, {
    method: "POST",
  });
  assert.equal(expiredCancel.status, 409);

  // WP8.6: bounded plan review contract. These routes persist declarations and
  // explicit user decisions only; no Provider call, turn, or acceptance run.
  const reviewPlanAResponse = await call("/api/delegations", {
    method: "POST",
    body: delegationBody,
  });
  assert.equal(reviewPlanAResponse.status, 201);
  const reviewPlanAId = (
    reviewPlanAResponse.body as { delegation: { id: string } }
  ).delegation.id;
  const reviewPlanBResponse = await call("/api/delegations", {
    method: "POST",
    body: delegationBody,
  });
  assert.equal(reviewPlanBResponse.status, 201);
  const reviewPlanBId = (
    reviewPlanBResponse.body as { delegation: { id: string } }
  ).delegation.id;

  const reviewRpcStart = rpcCalls.length;
  const createdReviewResponse = await call("/api/delegation-reviews", {
    method: "POST",
    body: {
      planIds: [reviewPlanAId, reviewPlanBId],
      maxRounds: 2,
      aggregationAgentId: delegationAgent.id,
    },
  });
  assert.equal(createdReviewResponse.status, 201);
  const createdReview = (createdReviewResponse.body as {
    review: {
      id: string;
      status: string;
      planIds: string[];
      rounds: { limit: number; completed: number; execution: string };
      aggregation: {
        mode: string;
        agentId: string | null;
        agentName: string | null;
        summaryStatus: string;
      };
      confirmation: {
        required: boolean;
        state: string;
        confirmedAt: number | null;
        canceledAt: number | null;
      };
      graph: {
        nodes: Array<{ delegationId: string; queueState: string }>;
        edges: Array<{ from: string; to: string }>;
        unresolvedPlanIds: string[];
        counts: Record<string, number>;
      };
      roundProjection: {
        state: string;
        rounds: Array<{
          index: number;
          status: string;
          planIds: string[];
          blockedBy: Array<{ planId: string; reason: string }>;
        }>;
        plans: Array<{ planId: string; status: string; summaryStatus: string }>;
      };
    };
  }).review;
  assert.equal(createdReview.status, "pending_confirmation");
  assert.deepEqual(createdReview.planIds, [reviewPlanAId, reviewPlanBId]);
  assert.deepEqual(createdReview.rounds, { limit: 2, completed: 0, execution: "blocked" });
  assert.deepEqual(createdReview.aggregation, {
    mode: "main-agent",
    agentId: delegationAgent.id,
    agentName: "delegation source",
    summaryStatus: "not_generated",
  });
  assert.equal(createdReview.confirmation.required, true);
  assert.equal(createdReview.confirmation.state, "pending");
  assert.equal(createdReview.confirmation.confirmedAt, null);
  assert.equal(createdReview.confirmation.canceledAt, null);
  assert.equal(createdReview.graph.nodes.length, 2);
  assert.deepEqual(createdReview.graph.edges, []);
  assert.deepEqual(createdReview.graph.unresolvedPlanIds, []);
  assert.equal(createdReview.graph.counts.ready, 2);
  assert.equal(createdReview.roundProjection.state, "pending_confirmation");
  assert.equal(createdReview.roundProjection.rounds.length, 1);
  assert.deepEqual(
    createdReview.roundProjection.rounds.map((round) => ({
      index: round.index,
      status: round.status,
      planIds: round.planIds,
    })),
    [{ index: 1, status: "ready", planIds: [reviewPlanAId, reviewPlanBId] }],
  );
  assert.ok(
    createdReview.roundProjection.plans.every(
      (plan) => plan.status === "ready" && plan.summaryStatus === "not_generated",
    ),
  );
  assert.equal(rpcCalls.length, reviewRpcStart);

  const reviewList = await call("/api/delegation-reviews");
  assert.equal(reviewList.status, 200);
  assert.ok(
    (reviewList.body as { reviews: Array<{ id: string }> }).reviews.some(
      (entry) => entry.id === createdReview.id,
    ),
  );
  const reviewDetail = await call(`/api/delegation-reviews/${createdReview.id}`);
  assert.equal(reviewDetail.status, 200);
  assert.equal(
    (reviewDetail.body as { review: { status: string } }).review.status,
    "pending_confirmation",
  );
  const projectionBefore = (
    reviewDetail.body as { review: { roundProjection: unknown; updatedAt: number } }
  ).review;
  const reviewDetailReread = await call(`/api/delegation-reviews/${createdReview.id}`);
  const projectionAfter = (
    reviewDetailReread.body as {
      review: { roundProjection: unknown; updatedAt: number };
    }
  ).review;
  assert.deepEqual(
    {
      state: (projectionAfter.roundProjection as { state: string }).state,
      rounds: (projectionAfter.roundProjection as { rounds: unknown[] }).rounds,
      plans: (projectionAfter.roundProjection as { plans: unknown[] }).plans,
    },
    {
      state: (projectionBefore.roundProjection as { state: string }).state,
      rounds: (projectionBefore.roundProjection as { rounds: unknown[] }).rounds,
      plans: (projectionBefore.roundProjection as { plans: unknown[] }).plans,
    },
  );
  assert.equal(projectionAfter.updatedAt, projectionBefore.updatedAt);

  const duplicateReviewPlan = await call("/api/delegation-reviews", {
    method: "POST",
    body: { planIds: [reviewPlanAId, reviewPlanAId] },
  });
  assert.equal(duplicateReviewPlan.status, 400);
  assert.equal((duplicateReviewPlan.body as { code?: string }).code, "validation_failed");
  const unknownReviewPlan = await call("/api/delegation-reviews", {
    method: "POST",
    body: { planIds: ["00000000-0000-4000-8000-000000000000"] },
  });
  assert.equal(unknownReviewPlan.status, 404);
  assert.equal((unknownReviewPlan.body as { code?: string }).code, "not_found");
  const emptyReview = await call("/api/delegation-reviews", {
    method: "POST",
    body: { planIds: [] },
  });
  assert.equal(emptyReview.status, 400);
  const zeroRoundsReview = await call("/api/delegation-reviews", {
    method: "POST",
    body: { planIds: [reviewPlanAId], maxRounds: 0 },
  });
  assert.equal(zeroRoundsReview.status, 400);
  const excessiveRoundsReview = await call("/api/delegation-reviews", {
    method: "POST",
    body: { planIds: [reviewPlanAId], maxRounds: 4 },
  });
  assert.equal(excessiveRoundsReview.status, 400);
  const fractionalRoundsReview = await call("/api/delegation-reviews", {
    method: "POST",
    body: { planIds: [reviewPlanAId], maxRounds: 1.5 },
  });
  assert.equal(fractionalRoundsReview.status, 400);
  const unknownAggregationAgent = await call("/api/delegation-reviews", {
    method: "POST",
    body: {
      planIds: [reviewPlanAId],
      aggregationAgentId: "00000000-0000-4000-8000-000000000000",
    },
  });
  assert.equal(unknownAggregationAgent.status, 404);
  assert.equal(rpcCalls.length, reviewRpcStart);

  const terminalReviewPlan = await call("/api/delegations", {
    method: "POST",
    body: delegationBody,
  });
  const terminalReviewPlanId = (
    terminalReviewPlan.body as { delegation: { id: string } }
  ).delegation.id;
  assert.equal(
    (await call(`/api/delegations/${terminalReviewPlanId}/cancel`, { method: "POST" })).status,
    200,
  );
  const terminalPlanReview = await call("/api/delegation-reviews", {
    method: "POST",
    body: { planIds: [terminalReviewPlanId] },
  });
  assert.equal(terminalPlanReview.status, 409);
  assert.equal((terminalPlanReview.body as { code?: string }).code, "review_plan_terminal");

  const confirmedReview = await call(`/api/delegation-reviews/${createdReview.id}/confirm`, {
    method: "POST",
  });
  assert.equal(confirmedReview.status, 200);
  const confirmedReviewBody = confirmedReview.body as {
    review: {
      status: string;
      confirmation: { state: string; confirmedAt: number | null };
      roundProjection: { state: string; rounds: Array<{ status: string }> };
    };
  };
  assert.equal(confirmedReviewBody.review.status, "confirmed");
  assert.equal(confirmedReviewBody.review.confirmation.state, "confirmed");
  assert.ok(confirmedReviewBody.review.confirmation.confirmedAt);
  assert.equal(confirmedReviewBody.review.roundProjection.state, "round_ready");
  assert.equal(confirmedReviewBody.review.roundProjection.rounds[0].status, "ready");
  const repeatedConfirmation = await call(
    `/api/delegation-reviews/${createdReview.id}/confirm`,
    { method: "POST" },
  );
  assert.equal(repeatedConfirmation.status, 409);
  assert.equal((repeatedConfirmation.body as { code?: string }).code, "conflict");
  const cancelConfirmedReview = await call(
    `/api/delegation-reviews/${createdReview.id}/cancel`,
    { method: "POST" },
  );
  assert.equal(cancelConfirmedReview.status, 409);

  const cancelableReviewResponse = await call("/api/delegation-reviews", {
    method: "POST",
    body: { planIds: [reviewPlanAId, reviewPlanBId] },
  });
  assert.equal(cancelableReviewResponse.status, 201);
  const cancelableReviewId = (
    cancelableReviewResponse.body as { review: { id: string } }
  ).review.id;
  const canceledReview = await call(`/api/delegation-reviews/${cancelableReviewId}/cancel`, {
    method: "POST",
  });
  assert.equal(canceledReview.status, 200);
  const canceledReviewBody = canceledReview.body as {
    review: { status: string; confirmation: { state: string; canceledAt: number | null } };
  };
  assert.equal(canceledReviewBody.review.status, "canceled");
  assert.equal(canceledReviewBody.review.confirmation.state, "canceled");
  assert.ok(canceledReviewBody.review.confirmation.canceledAt);
  assert.equal(
    (await call(`/api/delegation-reviews/${cancelableReviewId}/cancel`, { method: "POST" })).status,
    409,
  );
  assert.equal(rpcCalls.length, reviewRpcStart);

  // A plan that expires after declaration makes confirmation fail instead of
  // silently accepting a review of a request that is no longer live.
  const expiringReviewResponse = await call("/api/delegation-reviews", {
    method: "POST",
    body: { planIds: [reviewPlanAId] },
  });
  assert.equal(expiringReviewResponse.status, 201);
  const expiringReviewId = (
    expiringReviewResponse.body as { review: { id: string } }
  ).review.id;
  const reviewExpiryDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  reviewExpiryDb.prepare("UPDATE delegations SET expires_at = ? WHERE id = ?").run(
    Date.now() - 1_000,
    reviewPlanAId,
  );
  reviewExpiryDb.close();
  const expiredPlanConfirmation = await call(
    `/api/delegation-reviews/${expiringReviewId}/confirm`,
    { method: "POST" },
  );
  assert.equal(expiredPlanConfirmation.status, 409);
  assert.equal(
    (expiredPlanConfirmation.body as { code?: string }).code,
    "review_plan_terminal",
  );
  assert.equal(rpcCalls.length, reviewRpcStart);

  // WP8.7b/WP9.5b: dispatch intents are persisted user decisions. They never
  // create an execution row, connect to a Provider, open a PTY, or run Git.
  const dispatchPlanResponse = await call("/api/delegations", {
    method: "POST",
    body: delegationBody,
  });
  assert.equal(dispatchPlanResponse.status, 201);
  const dispatchPlanId = (
    dispatchPlanResponse.body as { delegation: { id: string } }
  ).delegation.id;
  const dispatchRpcStart = rpcCalls.length;
  const unconfirmedRuntime = await call(`/api/delegations/${dispatchPlanId}/runtime`, {
    method: "POST",
    body: { taskPrompt: "run before confirmation" },
  });
  assert.equal(unconfirmedRuntime.status, 409);
  assert.equal(
    (unconfirmedRuntime.body as { code?: string }).code,
    "dispatch_confirmation_required",
  );

  const queuedIntentResponse = await call(
    `/api/delegations/${dispatchPlanId}/dispatch-intent`,
    { method: "POST" },
  );
  assert.equal(queuedIntentResponse.status, 201);
  const queuedIntent = (queuedIntentResponse.body as {
    intent: {
      delegationId: string;
      status: string;
      currentState: string;
      dispatchAuthority: string;
      automaticDispatch: boolean;
      automaticReplay: boolean;
      blockers: string[];
      unknownChecks: string[];
      confirmedAt: number | null;
      canceledAt: number | null;
      updatedAt: number;
    };
  }).intent;
  assert.equal(queuedIntent.delegationId, dispatchPlanId);
  assert.equal(queuedIntent.status, "blocked");
  assert.equal(queuedIntent.currentState, "blocked");
  assert.equal(queuedIntent.dispatchAuthority, "none");
  assert.equal(queuedIntent.automaticDispatch, false);
  assert.equal(queuedIntent.automaticReplay, false);
  assert.ok(queuedIntent.blockers.includes("host_local"));
  assert.deepEqual(queuedIntent.unknownChecks, []);
  assert.equal(queuedIntent.confirmedAt, null);
  assert.equal(queuedIntent.canceledAt, null);
  assert.equal(rpcCalls.length, dispatchRpcStart);

  const readIntent = await call(`/api/delegations/${dispatchPlanId}/dispatch-intent`);
  assert.equal(readIntent.status, 200);
  const readIntentBody = readIntent.body as { intent: typeof queuedIntent };
  assert.equal(readIntentBody.intent.status, "blocked");
  assert.equal(readIntentBody.intent.updatedAt, queuedIntent.updatedAt);
  const rereadIntent = await call(`/api/delegations/${dispatchPlanId}/dispatch-intent`);
  assert.equal(
    (rereadIntent.body as { intent: { updatedAt: number } }).intent.updatedAt,
    queuedIntent.updatedAt,
  );

  const confirmedIntentResponse = await call(
    `/api/delegations/${dispatchPlanId}/dispatch-intent/confirm`,
    { method: "POST" },
  );
  assert.equal(confirmedIntentResponse.status, 409);
  assert.equal((confirmedIntentResponse.body as { code?: string }).code, "dispatch_blocked");
  const confirmedIntent = (confirmedIntentResponse.body as {
    intent: { status: string; currentState: string; confirmedAt: number | null };
  }).intent;
  assert.equal(confirmedIntent.status, "blocked");
  assert.equal(confirmedIntent.currentState, "blocked");
  assert.equal(confirmedIntent.confirmedAt, null);
  assert.equal(
    (
      await call(`/api/delegations/${dispatchPlanId}/dispatch-intent/confirm`, {
        method: "POST",
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await call(`/api/delegations/${dispatchPlanId}/dispatch-intent/cancel`, {
        method: "POST",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await call(`/api/delegations/${dispatchPlanId}/dispatch-intent/cancel`, {
        method: "POST",
      })
    ).status,
    409,
  );
  assert.equal((await call(`/api/delegations/${dispatchPlanId}/execution`)).status, 404);
  assert.equal(rpcCalls.length, dispatchRpcStart);

  const readonlyDispatchPlan = await call("/api/delegations", {
    method: "POST",
    body: { ...delegationBody, permission: "readonly" },
  });
  const readonlyDispatchPlanId = (
    readonlyDispatchPlan.body as { delegation: { id: string } }
  ).delegation.id;
  const blockedReadonlyIntent = await call(
    `/api/delegations/${readonlyDispatchPlanId}/dispatch-intent`,
    { method: "POST" },
  );
  assert.equal(blockedReadonlyIntent.status, 201);
  const blockedReadonlyBody = blockedReadonlyIntent.body as {
    intent: { status: string; currentState: string; blockers: string[]; unknownChecks: string[] };
  };
  assert.equal(blockedReadonlyBody.intent.status, "blocked");
  assert.equal(blockedReadonlyBody.intent.currentState, "blocked");
  assert.ok(blockedReadonlyBody.intent.blockers.includes("permission_writable"));
  const blockedReadonlyConfirm = await call(
    `/api/delegations/${readonlyDispatchPlanId}/dispatch-intent/confirm`,
    { method: "POST" },
  );
  assert.equal(blockedReadonlyConfirm.status, 409);
  assert.equal((blockedReadonlyConfirm.body as { code?: string }).code, "dispatch_blocked");
  assert.equal(
    (blockedReadonlyConfirm.body as { intent: { status: string } }).intent.status,
    "blocked",
  );
  assert.equal(rpcCalls.length, dispatchRpcStart);

  const dispatchDependencyPlan = await call("/api/delegations", {
    method: "POST",
    body: delegationBody,
  });
  const dispatchDependencyId = (
    dispatchDependencyPlan.body as { delegation: { id: string } }
  ).delegation.id;
  const dispatchDependentPlan = await call("/api/delegations", {
    method: "POST",
    body: { ...delegationBody, dependsOn: [dispatchDependencyId] },
  });
  const dispatchDependentId = (
    dispatchDependentPlan.body as { delegation: { id: string } }
  ).delegation.id;
  const blockedDependentIntent = await call(
    `/api/delegations/${dispatchDependentId}/dispatch-intent`,
    { method: "POST" },
  );
  assert.equal(blockedDependentIntent.status, 201);
  assert.equal(
    (blockedDependentIntent.body as { intent: { status: string } }).intent.status,
    "blocked",
  );
  assert.ok(
    (blockedDependentIntent.body as { intent: { blockers: string[] } }).intent.blockers.includes(
      "dependencies_terminal",
    ),
  );
  assert.equal(
    (
      await call(`/api/delegations/${dispatchDependencyId}/cancel`, { method: "POST" })
    ).status,
    200,
  );
  // Confirmation re-reads the dependency graph, but the ws Host remains
  // outside the fixture dispatch boundary even after the dependency clears.
  const reconfirmedDependent = await call(
    `/api/delegations/${dispatchDependentId}/dispatch-intent/confirm`,
    { method: "POST" },
  );
  assert.equal(reconfirmedDependent.status, 409);
  assert.equal(
    (reconfirmedDependent.body as { code?: string }).code,
    "dispatch_blocked",
  );
  assert.equal(
    (reconfirmedDependent.body as { intent: { status: string } }).intent.status,
    "blocked",
  );
  assert.equal((await call(`/api/delegations/${dispatchDependentId}/execution`)).status, 404);
  assert.equal(rpcCalls.length, dispatchRpcStart);

  const unknownDispatchPlan = await call("/api/delegations", {
    method: "POST",
    body: delegationBody,
  });
  const unknownDispatchPlanId = (
    unknownDispatchPlan.body as { delegation: { id: string } }
  ).delegation.id;
  const unknownRunDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  unknownRunDb.prepare(
    `INSERT INTO delegation_runs
      (delegation_id, user_id, executor, status, permission, operation_token_hash,
       operation_token_expires_at, error_code, error, created_at, updated_at)
     VALUES (?, ?, 'fixture', 'failed', 'workspace', ?, ?, 'operation_outcome_unknown',
             'gateway restarted', ?, ?)`,
  ).run(
    unknownDispatchPlanId,
    userId,
    crypto.randomBytes(32).toString("hex"),
    Date.now() + 60_000,
    Date.now(),
    Date.now(),
  );
  unknownRunDb.close();
  const unknownIntentResponse = await call(
    `/api/delegations/${unknownDispatchPlanId}/dispatch-intent`,
    { method: "POST" },
  );
  assert.equal(unknownIntentResponse.status, 201);
  const unknownIntent = (unknownIntentResponse.body as {
    intent: { status: string; blockers: string[]; unknownChecks: string[] };
  }).intent;
  assert.equal(unknownIntent.status, "blocked");
  assert.ok(unknownIntent.unknownChecks.includes("execution_absent"));
  const unknownConfirm = await call(
    `/api/delegations/${unknownDispatchPlanId}/dispatch-intent/confirm`,
    { method: "POST" },
  );
  assert.equal(unknownConfirm.status, 409);
  assert.equal((unknownConfirm.body as { code?: string }).code, "dispatch_blocked");
  assert.match((unknownConfirm.body as { error: string }).error, /not replayed/);
  const unknownExecution = await call(`/api/delegations/${unknownDispatchPlanId}/execution`);
  assert.equal(unknownExecution.status, 200);
  assert.equal(
    (unknownExecution.body as { execution: { status: string; errorCode: string | null } }).execution
      .status,
    "failed",
  );
  assert.equal(
    (unknownExecution.body as { execution: { errorCode: string | null } }).execution.errorCode,
    "operation_outcome_unknown",
  );
  assert.equal(rpcCalls.length, dispatchRpcStart);

  const canceledIntentPlan = await call("/api/delegations", {
    method: "POST",
    body: delegationBody,
  });
  const canceledIntentPlanId = (
    canceledIntentPlan.body as { delegation: { id: string } }
  ).delegation.id;
  assert.equal(
    (
      await call(`/api/delegations/${canceledIntentPlanId}/dispatch-intent`, {
        method: "POST",
      })
    ).status,
    201,
  );
  const canceledIntent = await call(
    `/api/delegations/${canceledIntentPlanId}/dispatch-intent/cancel`,
    { method: "POST" },
  );
  assert.equal(canceledIntent.status, 200);
  assert.equal(
    (canceledIntent.body as { intent: { status: string; canceledAt: number | null } }).intent
      .status,
    "canceled",
  );
  assert.ok(
    (canceledIntent.body as { intent: { canceledAt: number | null } }).intent.canceledAt,
  );
  assert.equal(
    (
      await call(`/api/delegations/${canceledIntentPlanId}/dispatch-intent/cancel`, {
        method: "POST",
      })
    ).status,
    409,
  );
  assert.equal(rpcCalls.length, dispatchRpcStart);

  assert.equal(
    (await call(`/api/workspaces/${unverifiedDelegationWorkspaceId}`, { method: "DELETE" })).status,
    200,
  );

  const unverifiedExecWorkspace = await call("/api/workspaces", {
    method: "POST",
    body: {
      projectId: null,
      hostId: rpcHostId,
      cwd: "/workspace/exec-unverified",
      branch: "main",
    },
  });
  assert.equal(unverifiedExecWorkspace.status, 201);
  const unverifiedExecWorkspaceId = (
    unverifiedExecWorkspace.body as { workspace: { id: string } }
  ).workspace.id;

  const rejectedExecRpcCount = rpcCalls.length;
  const bareExecCwd = await call(`/api/hosts/${rpcHostId}/sessions/${verifiedSessionId}/exec`, {
    method: "POST",
    body: { command: "whoami", cwd: "/workspace/exec-unverified" },
  });
  assert.equal(bareExecCwd.status, 409);
  assert.equal((bareExecCwd.body as { code?: string }).code, "path_unverified");
  assert.equal(rpcCalls.length, rejectedExecRpcCount);
  assert.equal(
    (await call(`/api/workspaces/${unverifiedExecWorkspaceId}`, { method: "DELETE" })).status,
    200,
  );

  const crossHostExecWorkspace = await call(
    `/api/hosts/${rpcHostId}/sessions/${verifiedSessionId}/exec`,
    {
      method: "POST",
      body: { command: "whoami", workspaceId: rootWorkspaceId, cwd: verifiedScopeRoot },
    },
  );
  assert.equal(crossHostExecWorkspace.status, 403);
  assert.equal(
    (crossHostExecWorkspace.body as { code?: string }).code,
    "path_outside_scope",
  );
  assert.equal(rpcCalls.length, rejectedExecRpcCount);

  // The fake app-server Host is a WS Host, so it can prove the mapping lookup
  // reached realpath containment but cannot claim a Host-side real path.
  const wsExecCwd = await call(`/api/hosts/${rpcHostId}/sessions/${verifiedSessionId}/exec`, {
    method: "POST",
    body: { command: "whoami", cwd: verifiedScopeRoot },
  });
  assert.equal(wsExecCwd.status, 409);
  assert.equal((wsExecCwd.body as { code?: string }).code, "platform_unsupported");
  assert.equal(rpcCalls.length, rejectedExecRpcCount);

  const sessionsForExecCache = await call(
    `/api/sessions?provider=codex&host=${rpcHostId}`,
  );
  assert.equal(sessionsForExecCache.status, 200);
  const cachedExecRpcCount = rpcCalls.length;
  const cachedExecCwd = await call(
    `/api/hosts/${rpcHostId}/sessions/${verifiedSessionId}/exec`,
    { method: "POST", body: { command: "whoami" } },
  );
  assert.equal(cachedExecCwd.status, 409);
  assert.equal((cachedExecCwd.body as { code?: string }).code, "platform_unsupported");
  assert.equal(rpcCalls.length, cachedExecRpcCount);

  const execWithoutCwd = await call(
    `/api/hosts/${rpcHostId}/sessions/thread-created-1/exec`,
    { method: "POST", body: { command: "printf fixture" } },
  );
  assert.equal(execWithoutCwd.status, 200);
  assert.equal((execWithoutCwd.body as { cwd: string }).cwd, "");
  const noCwdExecCall = rpcCalls.filter((entry) => entry.method === "command/exec").at(-1);
  assert.deepEqual(noCwdExecCall?.params, {
    command: ["/bin/sh", "-c", "printf fixture"],
  });

  const unsupportedClaudeSession = await call(`/api/hosts/${rpcHostId}/sessions`, {
    method: "POST",
    body: { provider: "claude-code" },
  });
  assert.equal(unsupportedClaudeSession.status, 409);
  const readonlyClaudeExec = await call(
    `/api/hosts/${rpcHostId}/sessions/claude:session-1/exec`,
    { method: "POST", body: { command: "whoami" } },
  );
  assert.equal(readonlyClaudeExec.status, 409);
  const readonlyClaudeMessage = await call(
    `/api/hosts/${rpcHostId}/sessions/claude:session-1/messages`,
    { method: "POST", body: { text: "must not be sent" } },
  );
  assert.equal(readonlyClaudeMessage.status, 409);
  const readonlyClaudeInterrupt = await call(
    `/api/hosts/${rpcHostId}/sessions/claude:session-1/interrupt`,
    { method: "POST", body: {} },
  );
  assert.equal(readonlyClaudeInterrupt.status, 409);

  const unsupportedAgySession = await call(`/api/hosts/${rpcHostId}/sessions`, {
    method: "POST",
    body: { provider: "agy" },
  });
  assert.equal(unsupportedAgySession.status, 409);

  const startedTurnResponse = await call(
    `/api/hosts/${rpcHostId}/sessions/indexed-codex-thread-1/messages`,
    {
      method: "POST",
      body: {
        text: "Start a Codex turn",
        model: "gpt-fixture",
        effort: "high",
        permission: "readonly",
      },
    },
  );
  assert.equal(startedTurnResponse.status, 200);
  assert.deepEqual(startedTurnResponse.body, {
    ok: true,
    mode: "start",
    turnId: "fixture-turn-started",
  });
  const startMessageCall = rpcCalls.filter((entry) => entry.method === "turn/start").at(-1);
  assert.deepEqual(startMessageCall?.params, {
    threadId: "indexed-codex-thread-1",
    clientUserMessageId: (startMessageCall?.params.clientUserMessageId as string),
    input: [{ type: "text", text: "Start a Codex turn" }],
    model: "gpt-fixture",
    effort: "high",
    approvalPolicy: "on-request",
    sandboxPolicy: { type: "readOnly" },
  });
  assert.match(String(startMessageCall?.params.clientUserMessageId), /^[0-9a-f-]{36}$/i);

  // Structured sends are not a command parser: the exact draft reaches the
  // Provider, including native `/` and `@` shaped text.
  const verbatimDraft = "  /review\n@src/file.ts\nkeep this line\n";
  const verbatimMessage = await call(
    `/api/hosts/${rpcHostId}/sessions/indexed-codex-thread-1/messages`,
    { method: "POST", body: { text: verbatimDraft } },
  );
  assert.equal(verbatimMessage.status, 200);
  const verbatimCall = rpcCalls.filter((entry) => entry.method === "turn/start").at(-1);
  assert.deepEqual(verbatimCall?.params.input, [{ type: "text", text: verbatimDraft }]);

  const citedMessageResponse = await call(
    `/api/hosts/${rpcHostId}/sessions/indexed-codex-thread-1/messages`,
    {
      method: "POST",
      body: {
        text: "Use the citation context",
        context: { citationSnapshotIds: [citation.snapshotId] },
      },
    },
  );
  assert.equal(citedMessageResponse.status, 200);
  assert.equal((citedMessageResponse.body as { mode: string }).mode, "start");
  const citedStartCall = rpcCalls.filter((entry) => entry.method === "turn/start").at(-1);
  const citedInput = citedStartCall?.params.input as Array<{ type: string; text: string }>;
  assert.equal(citedInput?.length, 2);
  assert.equal(citedInput?.[0]?.type, "text");
  assert.match(citedInput?.[0]?.text ?? "", /\[Workspace citation context\]/);
  assert.match(citedInput?.[0]?.text ?? "", /context version one/);
  assert.doesNotMatch(citedInput?.[0]?.text ?? "", /git status|commandExecution/);
  assert.equal(citedInput?.[1]?.text, "Use the citation context");

  const missingSnapshotCalls = rpcCalls.length;
  const missingSnapshotResponse = await call(
    `/api/hosts/${rpcHostId}/sessions/indexed-codex-thread-1/messages`,
    {
      method: "POST",
      body: {
        text: "Do not send this",
        context: { citationSnapshotIds: [crypto.randomUUID()] },
      },
    },
  );
  assert.equal(missingSnapshotResponse.status, 404);
  assert.equal((missingSnapshotResponse.body as { code?: string }).code, "not_found");
  assert.equal(
    (missingSnapshotResponse.body as { capability?: string }).capability,
    "citation_context",
  );
  assert.equal(rpcCalls.length, missingSnapshotCalls);

  appServerTurn = { id: "fixture-active-turn", status: "inProgress" };
  const steeredTurnResponse = await call(
    `/api/hosts/${rpcHostId}/sessions/indexed-codex-thread-1/messages`,
    {
      method: "POST",
      body: { text: "Steer the active turn", mode: "steer" },
    },
  );
  assert.equal(steeredTurnResponse.status, 200);
  assert.deepEqual(steeredTurnResponse.body, {
    ok: true,
    mode: "steer",
    turnId: "fixture-active-turn",
  });
  const steerCall = rpcCalls.filter((entry) => entry.method === "turn/steer").at(-1);
  assert.equal(steerCall?.params.threadId, "indexed-codex-thread-1");
  assert.equal(steerCall?.params.expectedTurnId, "fixture-active-turn");
  assert.deepEqual(steerCall?.params.input, [
    { type: "text", text: "Steer the active turn" },
  ]);
  assert.match(String(steerCall?.params.clientUserMessageId), /^[0-9a-f-]{36}$/i);

  const queuedTurnResponse = await call(
    `/api/hosts/${rpcHostId}/sessions/indexed-codex-thread-1/messages`,
    {
      method: "POST",
      body: { text: "Queue behind the active turn" },
    },
  );
  assert.equal(queuedTurnResponse.status, 200);
  assert.deepEqual(queuedTurnResponse.body, {
    ok: true,
    mode: "queue",
    queued: true,
    turnId: "fixture-active-turn",
  });
  const queueCall = rpcCalls.filter((entry) => entry.method === "thread/queue/add").at(-1);
  assert.equal(queueCall?.params.threadId, "indexed-codex-thread-1");
  assert.deepEqual(queueCall?.params.input, [
    { type: "text", text: "Queue behind the active turn" },
  ]);
  assert.match(String(queueCall?.params.clientUserMessageId), /^[0-9a-f-]{36}$/i);

  const interruptedTurnResponse = await call(
    `/api/hosts/${rpcHostId}/sessions/indexed-codex-thread-1/interrupt`,
    { method: "POST", body: {} },
  );
  assert.equal(interruptedTurnResponse.status, 200);
  assert.deepEqual(interruptedTurnResponse.body, { ok: true, turnId: "fixture-active-turn" });
  const interruptCall = rpcCalls.filter((entry) => entry.method === "turn/interrupt").at(-1);
  assert.deepEqual(interruptCall?.params, {
    threadId: "indexed-codex-thread-1",
    turnId: "fixture-active-turn",
  });

  appServerTurn = null;
  const noTurnInterrupt = await call(
    `/api/hosts/${rpcHostId}/sessions/indexed-codex-thread-1/interrupt`,
    { method: "POST", body: {} },
  );
  assert.equal(noTurnInterrupt.status, 409);
  assert.equal(rpcCalls.filter((entry) => entry.method === "turn/interrupt").length, 1);

  failThreadResume = true;
  const externalWriterQueue = await call(
    `/api/hosts/${rpcHostId}/sessions/indexed-codex-thread-1/messages`,
    {
      method: "POST",
      body: { text: "Queue behind an external writer" },
    },
  );
  assert.equal(externalWriterQueue.status, 200);
  assert.deepEqual(externalWriterQueue.body, {
    ok: true,
    mode: "queue",
    queued: true,
    detail: "session is open in another client",
  });

  managedWriteBehavior = "hold";
  const firstManagedWrite = call(`${managedPath}/messages`, { method: "POST", body: { text: "One writer" } });
  for (let attempts = 0; !releaseManagedWrite && attempts < 100; attempts++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const release = releaseManagedWrite as (() => void) | null;
  assert.ok(release, "Provider received managed write");
  let secondManagedWrite;
  try {
    assert.equal((await call(`${managedPath}/input-control`)).body.state, "busy");
    secondManagedWrite = await call(`${managedPath}/interrupt`, { method: "POST", body: { turnId: "managed-turn" } });
  } finally {
    release();
  }
  assert.equal(secondManagedWrite.status, 409);
  assert.equal((await firstManagedWrite).status, 200);

  managedWriteBehavior = "disconnect";
  const uncertainWrite = await call(`${managedPath}/messages`, { method: "POST", body: { text: "Do not replay" } });
  assert.equal(uncertainWrite.status, 409);
  assert.equal(uncertainWrite.body.code, "operation_outcome_unknown");
  const uncertainInputId = uncertainWrite.body.operationId;
  assert.match(uncertainInputId, /^[0-9a-f-]{36}$/);
  const attemptedWrites = rpcCalls.length;
  const retryManagedWrite = await call(`${managedPath}/messages`, { method: "POST", body: { text: "Do not replay" } });
  assert.equal(retryManagedWrite.status, 409);
  assert.equal(retryManagedWrite.body.operationId, uncertainInputId);
  assert.equal(rpcCalls.length, attemptedWrites);
  assert.deepEqual((await call(`${managedPath}/input-control`)).body, {
    managed: true, channel: "structured", state: "outcome_unknown", operationId: uncertainInputId,
  });
  const beforeReconcileRpcCalls = rpcCalls.length;
  const unconfirmedReconcile = await call(`${managedPath}/input-control/reconcile`, {
    method: "POST",
    body: { operationId: uncertainInputId },
  });
  assert.equal(unconfirmedReconcile.status, 400);
  const wrongOperationReconcile = await call(`${managedPath}/input-control/reconcile`, {
    method: "POST",
    body: { operationId: "another-operation", confirmPossibleDelivery: true },
  });
  assert.equal(wrongOperationReconcile.status, 409);
  assert.equal(rpcCalls.length, beforeReconcileRpcCalls);
  returnStructuredThreadReadStatus = true;
  const successfulReconcile = await call(`${managedPath}/input-control/reconcile`, {
    method: "POST",
    body: { operationId: uncertainInputId, confirmPossibleDelivery: true },
  });
  assert.deepEqual(successfulReconcile.body, { ok: true, state: "ready" });
  assert.deepEqual((await call(`${managedPath}/input-control`)).body, {
    managed: true, channel: "structured", state: "ready",
  });
  returnStructuredThreadReadStatus = false;
  managedWriteBehavior = "normal";

  // Simulate the trusted runtime assigning the second fixture thread to PTY.
  // No public endpoint can change this field before the runtime is wired up.
  const ownershipDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  ownershipDb.prepare(
    "UPDATE codex_input_ownership SET channel = 'pty' WHERE host_id = ? AND thread_id = 'thread-created-2'",
  ).run(rpcHostId);
  ownershipDb.close();
  const ptyPath = `/api/hosts/${rpcHostId}/sessions/thread-created-2`;
  const beforePtyAttempts = rpcCalls.length;
  assert.equal((await call(`${ptyPath}/messages`, {
    method: "POST", body: { text: "Must not reach Provider", mode: "steer" },
  })).status, 409);
  assert.equal((await call(`${ptyPath}/interrupt`, {
    method: "POST", body: { turnId: "fixture-turn" },
  })).status, 409);
  assert.equal(rpcCalls.length, beforePtyAttempts);
  assert.deepEqual((await call(`${ptyPath}/input-control`)).body, {
    managed: true, channel: "pty", state: "ready",
  });

  const nativeForkResponse = await call("/api/sessions/forks", {
    method: "POST",
    body: {
      source: {
        providerId: "codex",
        hostId: rpcHostId,
        nativeId: "indexed-codex-thread-1",
      },
      target: {
        providerId: "codex",
        hostId: rpcHostId,
        workspaceId: rpcWorkspaceId,
      },
    },
  });
  assert.equal(nativeForkResponse.status, 201);
  const nativeFork = (nativeForkResponse.body as {
    fork: { id: string; kind: string; state: string };
    session: { id: string; forkOrigin: { id: string; kind: string } };
  });
  assert.equal(nativeFork.fork.kind, "native");
  assert.equal(nativeFork.fork.state, "ready");
  assert.equal(nativeFork.session.id, "native-fork-thread-1");
  assert.deepEqual((await call(`/api/hosts/${rpcHostId}/sessions/${nativeFork.session.id}/input-control`)).body, {
    managed: true, channel: "structured", state: "ready",
  });
  assert.equal(nativeFork.session.forkOrigin.id, nativeFork.fork.id);
  assert.equal(nativeFork.session.forkOrigin.kind, "native");
  const nativeForkCall = rpcCalls.find((entry) => entry.method === "thread/fork");
  assert.deepEqual(nativeForkCall?.params, {
    threadId: "indexed-codex-thread-1",
    cwd: "/workspace/new-session",
    excludeTurns: true,
  });

  const nativeForkIndex = await call(`/api/sessions?provider=codex&host=${rpcHostId}`);
  const indexedNativeFork = (nativeForkIndex.body as {
    sessions: Array<{ id: string; forkOrigin?: { id: string; sourceNativeId: string } | null }>;
  }).sessions.find((entry) => entry.id === "native-fork-thread-1");
  assert.equal(indexedNativeFork?.forkOrigin?.id, nativeFork.fork.id);
  assert.equal(indexedNativeFork?.forkOrigin?.sourceNativeId, "indexed-codex-thread-1");
  const nativeForkDetail = await call(`/api/sessions/forks/${nativeFork.fork.id}`);
  assert.equal(nativeForkDetail.status, 200);
  assert.equal(
    (nativeForkDetail.body as { fork: { transferredContent: string | null } }).fork
      .transferredContent,
    null,
  );

  // A running source blocks a native fork but explicitly permits a bounded
  // context snapshot branch. The latter keeps the source conversation link.
  forkSourceRunning = true;
  const runningSource = {
    providerId: "codex",
    hostId: rpcHostId,
    nativeId: "indexed-codex-thread-1",
  };
  const runningTarget = {
    providerId: "codex",
    hostId: rpcHostId,
    workspaceId: rpcWorkspaceId,
  };
  const runningNativePreview = await call(
    `/api/sessions/forks/preview?sourceProviderId=codex&sourceHostId=${rpcHostId}` +
      `&sourceNativeId=indexed-codex-thread-1&targetProviderId=codex` +
      `&targetHostId=${rpcHostId}&targetWorkspaceId=${rpcWorkspaceId}&turns=6`,
  );
  assert.equal(runningNativePreview.status, 409);
  assert.equal(
    (runningNativePreview.body as { code?: string }).code,
    "conflict",
  );

  const runningContextPreview = await call(
    `/api/sessions/forks/preview?sourceProviderId=codex&sourceHostId=${rpcHostId}` +
      `&sourceNativeId=indexed-codex-thread-1&targetProviderId=codex` +
      `&targetHostId=${rpcHostId}&targetWorkspaceId=${rpcWorkspaceId}` +
      `&turns=6&kind=context`,
  );
  assert.equal(runningContextPreview.status, 200);
  const runningContextData = runningContextPreview.body as {
    preview: { kind: string; contextHash: string; sourceConversationId: string };
  };
  assert.equal(runningContextData.preview.kind, "context");

  const runningContextFork = await call("/api/sessions/forks", {
    method: "POST",
    body: {
      source: runningSource,
      target: runningTarget,
      turns: 6,
      kind: "context",
      previewHash: runningContextData.preview.contextHash,
    },
  });
  assert.equal(runningContextFork.status, 201);
  const runningContextResult = runningContextFork.body as {
    fork: {
      kind: string;
      sourceConversationId: string;
      sourceNativeId: string;
      transferredContent: string | null;
    };
    session: { forkOrigin: { sourceConversationId: string; sourceNativeId: string } };
  };
  assert.equal(runningContextResult.fork.kind, "context");
  assert.match(runningContextResult.fork.transferredContent ?? "", /context version one/);
  assert.match(
    runningContextResult.fork.transferredContent ?? "",
    /synthetic assistant response/,
  );
  assert.equal(
    runningContextResult.session.forkOrigin.sourceNativeId,
    "indexed-codex-thread-1",
  );
  assert.equal(
    runningContextResult.session.forkOrigin.sourceConversationId,
    runningContextData.preview.sourceConversationId,
  );
  forkSourceRunning = false;

  const forkTargetHostResponse = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "fake fork target host",
      kind: "ws",
      wsUrl: `ws://127.0.0.1:${fakeAddress.port}`,
    },
  });
  assert.equal(forkTargetHostResponse.status, 200);
  const forkTargetHostId = (forkTargetHostResponse.body as { host: { id: string } }).host.id;
  const forkTargetWorkspaceResponse = await call("/api/workspaces", {
    method: "POST",
    body: {
      hostId: forkTargetHostId,
      cwd: "/workspace/fork-target",
      branch: "main",
    },
  });
  assert.equal(forkTargetWorkspaceResponse.status, 201);
  const forkTargetWorkspaceId = (
    forkTargetWorkspaceResponse.body as { workspace: { id: string } }
  ).workspace.id;

  // Fork target cwd must come from a verified mapping, not the Workspace row.
  // The WS target cannot run a Host report itself, so persist the fixture.
  // Deliberately differs from the Workspace row so the test proves the
  // canonical mapping root wins over the stored request path.
  const forkTargetScopeRoot = "/workspace/fork-target-canonical";
  const forkTargetScopeDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  const forkTargetScopeNow = Date.now();
  forkTargetScopeDb.prepare(
    `INSERT INTO path_mappings
      (id, user_id, host_id, workspace_id, local_root, host_root, state, platform,
       case_sensitivity, home_path, verified_at, error_code, error, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, ?, 'verified', 'posix', 'sensitive', NULL, ?,
       NULL, NULL, ?, ?)`,
  ).run(
    crypto.randomUUID(),
    userId,
    forkTargetHostId,
    forkTargetWorkspaceId,
    forkTargetScopeRoot,
    forkTargetScopeNow,
    forkTargetScopeNow,
    forkTargetScopeNow,
  );
  forkTargetScopeDb.close();

  // A target Workspace without a verified mapping must be rejected before any
  // source read, fork record, or Provider call.
  const unverifiedForkWorkspace = await call("/api/workspaces", {
    method: "POST",
    body: { hostId: rpcHostId, cwd: "/workspace/fork-unverified", branch: "main" },
  });
  assert.equal(unverifiedForkWorkspace.status, 201);
  const unverifiedForkWorkspaceId = (
    unverifiedForkWorkspace.body as { workspace: { id: string } }
  ).workspace.id;
  const forkRejectionRpcCount = rpcCalls.length;
  const unverifiedForkPreview = await call(
    `/api/sessions/forks/preview?sourceProviderId=codex&sourceHostId=${rpcHostId}` +
      `&sourceNativeId=indexed-codex-thread-1&targetProviderId=codex` +
      `&targetHostId=${rpcHostId}&targetWorkspaceId=${unverifiedForkWorkspaceId}&turns=6`,
  );
  assert.equal(unverifiedForkPreview.status, 409);
  assert.equal((unverifiedForkPreview.body as { code?: string }).code, "path_unverified");
  assert.equal(rpcCalls.length, forkRejectionRpcCount);
  const unverifiedForkCreate = await call("/api/sessions/forks", {
    method: "POST",
    body: {
      source: {
        providerId: "codex",
        hostId: rpcHostId,
        nativeId: "indexed-codex-thread-1",
      },
      target: {
        providerId: "codex",
        hostId: rpcHostId,
        workspaceId: unverifiedForkWorkspaceId,
      },
      turns: 6,
    },
  });
  assert.equal(unverifiedForkCreate.status, 409);
  assert.equal((unverifiedForkCreate.body as { code?: string }).code, "path_unverified");
  assert.equal(rpcCalls.length, forkRejectionRpcCount);
  assert.equal(
    (await call(`/api/workspaces/${unverifiedForkWorkspaceId}`, { method: "DELETE" })).status,
    200,
  );

  // Cross-Host Workspace keeps the existing not-found contract.
  const crossHostForkPreview = await call(
    `/api/sessions/forks/preview?sourceProviderId=codex&sourceHostId=${rpcHostId}` +
      `&sourceNativeId=indexed-codex-thread-1&targetProviderId=codex` +
      `&targetHostId=${forkTargetHostId}&targetWorkspaceId=${rpcWorkspaceId}&turns=6`,
  );
  assert.equal(crossHostForkPreview.status, 404);
  assert.equal((crossHostForkPreview.body as { code?: string }).code, "not_found");
  assert.equal(rpcCalls.length, forkRejectionRpcCount);

  const contextForkInput = {
    source: {
      providerId: "codex",
      hostId: rpcHostId,
      nativeId: "indexed-codex-thread-1",
    },
    target: {
      providerId: "codex",
      hostId: forkTargetHostId,
      workspaceId: forkTargetWorkspaceId,
    },
    turns: 6,
  };
  const staleContextPreview = await call(
    `/api/sessions/forks/preview?sourceProviderId=codex&sourceHostId=${rpcHostId}` +
      `&sourceNativeId=indexed-codex-thread-1&targetProviderId=codex` +
      `&targetHostId=${forkTargetHostId}&targetWorkspaceId=${forkTargetWorkspaceId}&turns=6`,
  );
  assert.equal(staleContextPreview.status, 200);
  const stalePreview = (staleContextPreview.body as {
    preview: { kind: string; content: string; contextHash: string; omittedItems: number };
  }).preview;
  assert.equal(stalePreview.kind, "context");
  assert.match(stalePreview.content, /context version one/);
  assert.doesNotMatch(stalePreview.content, /git.*status|commandExecution/);
  assert.equal(stalePreview.omittedItems, 1);

  forkContextRevision = "context version two";
  const rejectedStaleFork = await call("/api/sessions/forks", {
    method: "POST",
    body: { ...contextForkInput, previewHash: stalePreview.contextHash },
  });
  assert.equal(rejectedStaleFork.status, 409);
  assert.equal((rejectedStaleFork.body as { code?: string }).code, "conflict");

  const freshContextPreview = await call(
    `/api/sessions/forks/preview?sourceProviderId=codex&sourceHostId=${rpcHostId}` +
      `&sourceNativeId=indexed-codex-thread-1&targetProviderId=codex` +
      `&targetHostId=${forkTargetHostId}&targetWorkspaceId=${forkTargetWorkspaceId}&turns=6`,
  );
  const freshPreview = (freshContextPreview.body as {
    preview: { content: string; contextHash: string };
  }).preview;
  const contextForkResponse = await call("/api/sessions/forks", {
    method: "POST",
    body: { ...contextForkInput, previewHash: freshPreview.contextHash },
  });
  assert.equal(contextForkResponse.status, 201);
  const contextFork = (contextForkResponse.body as {
    fork: { id: string; kind: string; state: string; transferredContent: string };
    session: { id: string; cwd: string; forkOrigin: { id: string; kind: string } };
  });
  assert.equal(contextFork.fork.kind, "context");
  assert.equal(contextFork.fork.state, "ready");
  assert.match(contextFork.fork.transferredContent, /context version two/);
  assert.doesNotMatch(contextFork.fork.transferredContent, /git.*status|commandExecution/);
  assert.equal(contextFork.session.cwd, forkTargetScopeRoot);
  const contextForkStart = rpcCalls.find(
    (entry) => entry.method === "thread/start" && entry.params.cwd === forkTargetScopeRoot,
  );
  assert.equal(contextForkStart?.params.cwd, forkTargetScopeRoot);
  assert.equal(contextFork.session.forkOrigin.id, contextFork.fork.id);
  const injectedContext = rpcCalls.find(
    (entry) =>
      entry.method === "turn/start" &&
      entry.params.threadId === contextFork.session.id,
  );
  assert.equal(injectedContext?.params.threadId, contextFork.session.id);
  assert.match(String((injectedContext?.params.input as Array<{ text: string }>)[0]?.text), /context version two/);

  const indexedContextFork = await call(
    `/api/sessions?provider=codex&host=${forkTargetHostId}`,
  );
  const indexedTarget = (indexedContextFork.body as {
    sessions: Array<{ id: string; cwd: string; forkOrigin?: { id: string; kind: string } | null }>;
  }).sessions.find((entry) => entry.id === contextFork.session.id);
  assert.equal(indexedTarget?.cwd, forkTargetScopeRoot);
  assert.equal(indexedTarget?.forkOrigin?.id, contextFork.fork.id);
  assert.equal(indexedTarget?.forkOrigin?.kind, "context");

  const archiveSource = await call("/api/sessions/state", {
    method: "PATCH",
    body: {
      provider: "codex",
      hostId: rpcHostId,
      nativeId: "indexed-codex-thread-1",
      archived: true,
    },
  });
  assert.equal(archiveSource.status, 200);
  const archivedChildIndex = await call(
    `/api/sessions?provider=codex&host=${forkTargetHostId}&archived=1`,
  );
  const archivedChild = (archivedChildIndex.body as {
    sessions: Array<{
      id: string;
      archived: boolean;
      archivedBy: Array<{ identityKey: string; providerId: string; hostId: string; nativeId: string }>;
    }>;
  }).sessions.find((entry) => entry.id === contextFork.session.id);
  assert.equal(archivedChild?.archived, true);
  assert.equal(archivedChild?.archivedBy.length, 1);
  assert.equal(archivedChild?.archivedBy[0]?.providerId, "codex");
  assert.equal(archivedChild?.archivedBy[0]?.hostId, rpcHostId);
  assert.equal(archivedChild?.archivedBy[0]?.nativeId, "indexed-codex-thread-1");

  // Unarchiving the child alone is a no-op: the parent still cascades. The
  // response must stay honest instead of implying the child was restored.
  const unarchiveArchivedChild = await call("/api/sessions/state", {
    method: "PATCH",
    body: {
      provider: "codex",
      hostId: forkTargetHostId,
      nativeId: contextFork.session.id,
      archived: false,
    },
  });
  assert.equal(unarchiveArchivedChild.status, 200);
  assert.equal(
    (unarchiveArchivedChild.body as { archived: boolean }).archived,
    true,
  );
  assert.equal(
    (unarchiveArchivedChild.body as {
      archivedBy: Array<{ nativeId: string }>;
    }).archivedBy[0]?.nativeId,
    "indexed-codex-thread-1",
  );
  const stillArchivedChildIndex = await call(
    `/api/sessions?provider=codex&host=${forkTargetHostId}&archived=0`,
  );
  assert.ok(
    !(stillArchivedChildIndex.body as { sessions: Array<{ id: string }> }).sessions.some(
      (entry) => entry.id === contextFork.session.id,
    ),
  );

  const archivedParentIndex = await call(
    `/api/sessions?provider=codex&host=${rpcHostId}&archived=1`,
  );
  const archivedParent = (archivedParentIndex.body as {
    sessions: Array<{ id: string; archived: boolean; archivedBy: unknown[] }>;
  }).sessions.find((entry) => entry.id === "indexed-codex-thread-1");
  assert.equal(archivedParent?.archived, true);
  assert.equal(archivedParent?.archivedBy.length, 0);
  const activeChildIndex = await call(
    `/api/sessions?provider=codex&host=${forkTargetHostId}&archived=0`,
  );
  assert.ok(
    !(activeChildIndex.body as { sessions: Array<{ id: string }> }).sessions.some(
      (entry) => entry.id === contextFork.session.id,
    ),
  );
  const nestedSourcePreview = await call(
    `/api/sessions/forks/preview?sourceProviderId=codex&sourceHostId=${forkTargetHostId}` +
      `&sourceNativeId=${contextFork.session.id}&targetProviderId=codex` +
      `&targetHostId=${rpcHostId}&targetWorkspaceId=${rpcWorkspaceId}&turns=6`,
  );
  const nestedPreview = (nestedSourcePreview.body as {
    preview: { contextHash: string };
  }).preview;
  const nestedForkResponse = await call("/api/sessions/forks", {
    method: "POST",
    body: {
      source: {
        providerId: "codex",
        hostId: forkTargetHostId,
        nativeId: contextFork.session.id,
      },
      target: {
        providerId: "codex",
        hostId: rpcHostId,
        workspaceId: rpcWorkspaceId,
      },
      previewHash: nestedPreview.contextHash,
    },
  });
  assert.equal(nestedForkResponse.status, 201);
  const nestedFork = (nestedForkResponse.body as {
    session: { id: string };
  }).session;
  const inheritedArchiveIndex = await call(
    `/api/sessions?provider=codex&host=${rpcHostId}&archived=1`,
  );
  const inheritedArchive = (inheritedArchiveIndex.body as {
    sessions: Array<{
      id: string;
      archivedBy: Array<{ nativeId: string; hostId: string }>;
      archivedByUnresolved: boolean;
    }>;
  }).sessions.find((entry) => entry.id === nestedFork.id);
  // Only the directly archived root may originate a cascade link. The
  // transitively archived parent must not become C's archive source.
  assert.equal(inheritedArchive?.archivedBy.length, 1);
  assert.equal(inheritedArchive?.archivedBy[0]?.nativeId, "indexed-codex-thread-1");
  assert.equal(inheritedArchive?.archivedBy[0]?.hostId, rpcHostId);
  assert.equal(inheritedArchive?.archivedByUnresolved, false);

  const unarchiveSource = await call("/api/sessions/state", {
    method: "PATCH",
    body: {
      provider: "codex",
      hostId: rpcHostId,
      nativeId: "indexed-codex-thread-1",
      archived: false,
    },
  });
  assert.equal(unarchiveSource.status, 200);
  const restoredChildIndex = await call(
    `/api/sessions?provider=codex&host=${forkTargetHostId}&archived=0`,
  );
  assert.ok(
    (restoredChildIndex.body as { sessions: Array<{ id: string }> }).sessions.some(
      (entry) => entry.id === contextFork.session.id,
    ),
  );
  const restoredGrandchildIndex = await call(
    `/api/sessions?provider=codex&host=${rpcHostId}&archived=0`,
  );
  const restoredGrandchild = (restoredGrandchildIndex.body as {
    sessions: Array<{ id: string; archived: boolean; archivedBy: unknown[] }>;
  }).sessions.find((entry) => entry.id === nestedFork.id);
  // Regression: the inherited fork used to keep a link from the transitively
  // archived parent, so restoring the root left the grandchild archived.
  assert.equal(restoredGrandchild?.archived, false);
  assert.equal(restoredGrandchild?.archivedBy.length, 0);

  await call("/api/sessions/state", {
    method: "PATCH",
    body: {
      provider: "codex",
      hostId: forkTargetHostId,
      nativeId: contextFork.session.id,
      archived: true,
    },
  });
  await call("/api/sessions/state", {
    method: "PATCH",
    body: {
      provider: "codex",
      hostId: rpcHostId,
      nativeId: "indexed-codex-thread-1",
      archived: true,
    },
  });
  await call("/api/sessions/state", {
    method: "PATCH",
    body: {
      provider: "codex",
      hostId: rpcHostId,
      nativeId: "indexed-codex-thread-1",
      archived: false,
    },
  });
  const preservedChildIndex = await call(
    `/api/sessions?provider=codex&host=${forkTargetHostId}&archived=1`,
  );
  assert.ok(
    (preservedChildIndex.body as { sessions: Array<{ id: string }> }).sessions.some(
      (entry) => entry.id === contextFork.session.id,
    ),
  );

  const relatedForks = await call(
    `/api/sessions/forks?conversationId=${encodeURIComponent(
      `conversation:v1:["codex","default","${rpcHostId}","indexed-codex-thread-1"]`,
    )}`,
  );
  assert.equal((relatedForks.body as { forks: unknown[] }).forks.length, 3);
  const storedContextFork = await call(`/api/sessions/forks/${contextFork.fork.id}`);
  assert.equal(storedContextFork.status, 200);
  assert.match(
    (storedContextFork.body as { fork: { transferredContent: string } }).fork.transferredContent,
    /context version two/,
  );

  const agyAgentResponse = await call("/api/agents", {
    method: "POST",
    body: { name: "synthetic AGY fork test agent" },
  });
  assert.equal(agyAgentResponse.status, 200);
  const agyAgentToken = (agyAgentResponse.body as { token: string }).token;
  const agentHeaders = {
    authorization: `Bearer ${agyAgentToken}`,
    "content-type": "application/json",
  };
  const initialAgentPoll = await fetch(`${BASE}/api/agent/poll`, {
    method: "POST",
    headers: agentHeaders,
    body: "{}",
  });
  assert.equal(initialAgentPoll.status, 200);
  const agySourceId = "550e8400-e29b-41d4-a716-446655440010";
  const agentTelemetryStdout = [
    "platform=Linux",
    "load1=0.50",
    "cpu_count=4",
    "memory_total_kb=8388608",
    "memory_available_kb=4194304",
    "disk_mount=/fixture",
    "disk_total_kb=1048576",
    "disk_available_kb=524288",
  ].join("\n");
  const agentHello = await fetch(`${BASE}/api/agent/events`, {
    method: "POST",
    headers: agentHeaders,
    body: JSON.stringify({
      frames: [{
        t: "hello",
        hosts: [{
          alias: "local",
          label: "AGY fork fixture",
          providers: ["agy"],
          platform: "posix",
          state: "online",
        }],
      }],
    }),
  });
  assert.equal(agentHello.status, 200);
  const agyHostList = await call("/api/hosts");
  const agyHost = (agyHostList.body as {
    hosts: Array<{ id: string; kind: string; platform?: string; providers?: string[] }>;
  }).hosts.find((entry) => entry.kind === "agent" && entry.providers?.includes("agy"));
  assert.ok(agyHost);
  assert.equal(agyHost.platform, "posix", "Agent hello must report its runtime platform");
  const unsupportedAgyCitation = await call(
    `/api/hosts/${agyHost.id}/agy/conversations/agy-source/messages`,
    {
      method: "POST",
      body: {
        text: "must not reach AGY",
        context: { citationSnapshotIds: ["not-used"] },
      },
    },
  );
  assert.equal(unsupportedAgyCitation.status, 409);
  assert.equal((unsupportedAgyCitation.body as { code?: string }).code, "conflict");
  assert.equal(
    (unsupportedAgyCitation.body as { capability?: string }).capability,
    "citation_context",
  );
  assert.equal((unsupportedAgyCitation.body as { support?: string }).support, "unsupported");

  const agyCapability = await call(`/api/providers/agy?hostId=${agyHost.id}`);
  assert.equal(agyCapability.status, 200);
  assert.equal((agyCapability.body as { runtimeStatus: string }).runtimeStatus, "unknown");
  assert.equal((agyCapability.body as { version: string | null }).version, null);
  assert.deepEqual((agyCapability.body as { nativeInput: unknown }).nativeInput, {
    slash: "unknown",
    mention: "unknown",
  });

  const withAgyAgent = async <T>(task: Promise<T>): Promise<T> => {
    let settled = false;
    let value: T | undefined;
    let failure: unknown;
    const observed = task.then(
      (result) => {
        value = result;
        settled = true;
      },
      (error: unknown) => {
        failure = error;
        settled = true;
      },
    );
    while (!settled) {
      const poll = await fetch(`${BASE}/api/agent/poll`, {
        method: "POST",
        headers: agentHeaders,
        body: "{}",
      });
      assert.equal(poll.status, 200);
      const payload = (await poll.json()) as {
        frames: Array<Record<string, unknown>>;
      };
      const responses = payload.frames
        .filter((frame) => frame.t === "agy" || frame.t === "exec")
        .map((frame) => {
          if (frame.t === "exec") {
            return {
              t: "execResult",
              hostId: frame.hostId,
              id: frame.id,
              result: {
                exitCode: 0,
                stdout: agentTelemetryStdout,
                stderr: "",
                durationMs: 5,
              },
            };
          }
          const conversationId = String(frame.conversationId ?? "");
          const result =
            frame.op === "list"
              ? {
                  conversations: [{
                    id: agySourceId,
                    title: "AGY fixture conversation",
                    workspace: "/home/agy/fixture",
                    updatedAt: Date.now(),
                    numSteps: 2,
                    running: false,
                  }],
                }
              : frame.op === "history"
                ? {
                    turns: conversationId === agySourceId
                      ? [{
                          id: "agy-source-turn",
                          status: "completed",
                          items: [
                            {
                              id: "agy-source-user",
                              type: "userMessage",
                              text: "AGY source prompt",
                              media: [],
                            },
                            {
                              id: "agy-source-assistant",
                              type: "agentMessage",
                              text: "AGY source answer",
                              media: [],
                            },
                          ],
                        }]
                      : [],
                  }
                : {};
          return {
            t: "agyResult",
            hostId: frame.hostId,
            id: frame.id,
            result,
          };
        });
      if (responses.length > 0) {
        const response = await fetch(`${BASE}/api/agent/events`, {
          method: "POST",
          headers: agentHeaders,
          body: JSON.stringify({ frames: responses }),
        });
        assert.equal(response.status, 200);
      } else {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
    await observed;
    if (failure) throw failure;
    return value as T;
  };

  const agentTelemetry = await withAgyAgent(
    call(`/api/hosts/${agyHost.id}/telemetry`),
  );
  assert.equal(agentTelemetry.status, 200);
  const agentResources = (agentTelemetry.body as {
    telemetry: {
      status: string;
      cpuPercent: number | null;
      cpuCount: number | null;
      memory: { percent: number } | null;
      disk: { percent: number } | null;
      sampledAt: number | null;
      error: string | null;
    };
  }).telemetry;
  assert.equal(agentResources.status, "fresh");
  assert.equal(agentResources.cpuPercent, 12.5);
  assert.equal(agentResources.cpuCount, 4);
  assert.equal(agentResources.memory?.percent, 50);
  assert.equal(agentResources.disk?.percent, 50);
  assert.equal(typeof agentResources.sampledAt, "number");
  assert.equal(agentResources.error, null);

  const agentRecommendation = await withAgyAgent(call("/api/hosts/recommendation"));
  assert.equal(agentRecommendation.status, 200);
  const agentRecommendationBody = agentRecommendation.body as {
    recommendations: Array<{
      hostId: string;
      kind: string;
      score: number | null;
      telemetry: { status: string; fresh: boolean };
    }>;
    excluded: Array<{ hostId: string; kind: string; code: string }>;
  };
  const rankedAgent = agentRecommendationBody.recommendations.find(
    (entry) => entry.hostId === agyHost.id,
  );
  assert.equal(rankedAgent?.kind, "agent");
  assert.equal(rankedAgent?.telemetry.status, "fresh");
  assert.equal(rankedAgent?.telemetry.fresh, true);
  assert.ok(rankedAgent?.score === null || Number.isFinite(rankedAgent.score));
  assert.equal(
    agentRecommendationBody.excluded.some(
      (entry) => entry.hostId === agyHost.id && entry.code === "unsupported",
    ),
    false,
  );

  const agySourcePreview = await withAgyAgent(
    call(
      `/api/sessions/forks/preview?sourceProviderId=agy&sourceHostId=${agyHost.id}` +
        `&sourceNativeId=${agySourceId}&targetProviderId=codex` +
        `&targetHostId=${rpcHostId}&targetWorkspaceId=${rpcWorkspaceId}&turns=6`,
    ),
  );
  assert.equal(agySourcePreview.status, 200);
  const agyPreview = (agySourcePreview.body as {
    preview: { kind: string; content: string; contextHash: string };
  }).preview;
  assert.equal(agyPreview.kind, "context");
  assert.match(agyPreview.content, /AGY source prompt/);
  assert.match(agyPreview.content, /AGY source answer/);

  const agyMentionIndex = await withAgyAgent(
    call(`/api/sessions/mentions?provider=agy&host=${agyHost.id}&q=AGY`),
  );
  assert.equal(agyMentionIndex.status, 200);
  assert.ok(
    (agyMentionIndex.body as { mentions: Array<{ nativeId: string }> }).mentions.some(
      (entry) => entry.nativeId === agySourceId,
    ),
  );
  const agyMentionCitation = await withAgyAgent(
    call("/api/sessions/mentions/resolve", {
      method: "POST",
      body: {
        provider: "agy",
        hostId: agyHost.id,
        nativeId: agySourceId,
        turns: 2,
      },
    }),
  );
  assert.equal(agyMentionCitation.status, 200);
  const agyCitation = (agyMentionCitation.body as {
    citation: { source: { href: string }; items: Array<{ itemId: string; text: string }> };
  }).citation;
  assert.equal(
    agyCitation.source.href,
    `/api/hosts/${agyHost.id}/agy/conversations/${agySourceId}`,
  );
  assert.deepEqual(
    agyCitation.items.map((entry) => entry.itemId),
    ["agy-source-user", "agy-source-assistant"],
  );
  assert.match(agyCitation.items.map((entry) => entry.text).join("\n"), /AGY source answer/);

  const agyContextForkResponse = await withAgyAgent(
    call("/api/sessions/forks", {
      method: "POST",
      body: {
        source: { providerId: "agy", hostId: agyHost.id, nativeId: agySourceId },
        target: {
          providerId: "codex",
          hostId: rpcHostId,
          workspaceId: rpcWorkspaceId,
        },
        turns: 6,
        previewHash: agyPreview.contextHash,
      },
    }),
  );
  assert.equal(agyContextForkResponse.status, 201);
  const agyContextFork = (agyContextForkResponse.body as {
    fork: { kind: string; state: string; transferredContent: string };
    session: { id: string; forkOrigin: { sourceProviderId: string; sourceHostId: string } };
  });
  assert.equal(agyContextFork.fork.kind, "context");
  assert.equal(agyContextFork.fork.state, "ready");
  assert.match(agyContextFork.fork.transferredContent, /AGY source answer/);
  assert.equal(agyContextFork.session.forkOrigin.sourceProviderId, "agy");
  assert.equal(agyContextFork.session.forkOrigin.sourceHostId, agyHost.id);

  const rpcDeleteTarget = await call("/api/workspaces", {
    method: "POST",
    body: {
      projectId,
      hostId: rpcHostId,
      cwd: "/workspace/rpc-delete-target",
    },
  });
  assert.equal(rpcDeleteTarget.status, 201);
  const rpcDeleteTargetId = (
    rpcDeleteTarget.body as { workspace: { id: string } }
  ).workspace.id;
  assert.equal(
    (
      await deleteWorkspaceThroughImpact(
        rpcWorkspaceId,
        rpcDeleteTargetId,
      )
    ).status,
    200,
  );

  const crossHostParent = await call("/api/workspaces", {
    method: "POST",
    body: {
      projectId,
      hostId,
      cwd: "C:\\Projects\\invalid-child",
      kind: "worktree",
      parentWorkspaceId: (remoteWorkspace.body as { workspace: { id: string } }).workspace.id,
    },
  });
  assert.equal(crossHostParent.status, 400);

  const cycle = await call(`/api/workspaces/${rootWorkspaceId}`, {
    method: "PATCH",
    body: { kind: "worktree", parentWorkspaceId: worktreeId },
  });
  assert.equal(cycle.status, 400);
  assert.match(String((cycle.body as { error?: string }).error), /cycle/);

  const projectRename = await call(`/api/projects/${projectId}`, {
    method: "PATCH",
    body: { name: "Workspace test renamed" },
  });
  assert.equal(projectRename.status, 200);
  const listedProjects = await call("/api/projects");
  const listedProject = (listedProjects.body as {
    projects: Array<{ id: string; name: string; workspaces: Array<{ hostId: string }> }>;
  }).projects.find((entry) => entry.id === projectId);
  assert.equal(listedProject?.name, "Workspace test renamed");
  assert.equal(listedProject?.workspaces.length, 4);
  assert.equal(new Set(listedProject?.workspaces.map((entry) => entry.hostId)).size, 2);

  const detachedWorkspace = await call(`/api/workspaces/${worktreeId}`, {
    method: "PATCH",
    body: { projectId: null, branch: "feature/detached" },
  });
  assert.equal(detachedWorkspace.status, 200);
  assert.equal(
    (detachedWorkspace.body as { workspace: { projectId: string | null; branch: string } })
      .workspace.projectId,
    null,
  );
  assert.equal(
    (detachedWorkspace.body as { workspace: { branch: string } }).workspace.branch,
    "feature/detached",
  );

  const allWorkspaces = await call("/api/workspaces");
  assert.equal((allWorkspaces.body as { workspaces: unknown[] }).workspaces.length, 5);
  const deletedProject = await call(`/api/projects/${projectId}`, { method: "DELETE" });
  assert.equal(deletedProject.status, 200);
  const retainedWorkspaces = await call("/api/workspaces");
  assert.equal((retainedWorkspaces.body as {
    workspaces: Array<{ projectId: string | null }>;
  }).workspaces.length, 5);
  assert.ok(
    (retainedWorkspaces.body as {
      workspaces: Array<{ projectId: string | null }>;
    }).workspaces.every((workspace) => workspace.projectId === null),
  );
  const rejectedParentRemoval = await call(`/api/workspaces/${rootWorkspaceId}`, {
    method: "DELETE",
  });
  assert.equal(rejectedParentRemoval.status, 409);
  assert.equal(
    (rejectedParentRemoval.body as { code?: string }).code,
    "workspace_references_require_resolution",
  );
  const parentDeleteTarget = await call("/api/workspaces", {
    method: "POST",
    body: {
      hostId,
      cwd: "C:\\Projects\\workspace-delete-reparent-target",
    },
  });
  assert.equal(parentDeleteTarget.status, 201);
  const parentDeleteTargetId = (
    parentDeleteTarget.body as { workspace: { id: string } }
  ).workspace.id;
  const removedParent = await deleteWorkspaceThroughImpact(
    rootWorkspaceId,
    parentDeleteTargetId,
  );
  assert.equal(removedParent.status, 200);
  const afterParentRemoval = await call("/api/workspaces");
  const retainedWorktree = (afterParentRemoval.body as {
    workspaces: Array<{ id: string; parentWorkspaceId: string | null }>;
  }).workspaces.find((workspace) => workspace.id === worktreeId);
  assert.equal(retainedWorktree?.parentWorkspaceId, parentDeleteTargetId);

  const invalidOperation = await call("/api/hosts", {
    method: "POST",
    headers: { "Idempotency-Key": "not-a-uuid" },
    body: { name: "invalid operation", kind: "local" },
  });
  assert.equal(invalidOperation.status, 400);
  assert.equal((invalidOperation.body as { code?: string }).code, "invalid_operation_id");

  const operationId = "550e8400-e29b-41d4-a716-446655440000";
  const operationInput = { name: "idempotent host", kind: "local" };
  const firstOperation = await call("/api/hosts", {
    method: "POST",
    headers: { "Idempotency-Key": operationId },
    body: operationInput,
  });
  assert.equal(firstOperation.status, 200);
  const operationHostId = (firstOperation.body as { host: { id: string } }).host.id;
  const replayedOperation = await call("/api/hosts", {
    method: "POST",
    headers: { "Idempotency-Key": operationId },
    body: operationInput,
  });
  assert.equal(replayedOperation.status, 200);
  assert.equal((replayedOperation.body as { host: { id: string } }).host.id, operationHostId);
  assert.equal(replayedOperation.headers.get("idempotency-replayed"), "true");

  const reusedOperationId = await call("/api/hosts", {
    method: "POST",
    headers: { "Idempotency-Key": operationId },
    body: { ...operationInput, name: "different request" },
  });
  assert.equal(reusedOperationId.status, 409);
  assert.equal((reusedOperationId.body as { code?: string }).code, "idempotency_key_reused");

  const operationDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  operationDb.prepare(
    `UPDATE operations
     SET state = 'pending', response_status = NULL, response_json = NULL
     WHERE user_id = ? AND operation_id = ?`,
  ).run((login.body as { user: { id: string } }).user.id, operationId);
  operationDb.close();
  const unknownOperation = await call("/api/hosts", {
    method: "POST",
    headers: { "Idempotency-Key": operationId },
    body: operationInput,
  });
  assert.equal(unknownOperation.status, 409);
  assert.equal((unknownOperation.body as { code?: string }).code, "operation_outcome_unknown");
  assert.equal((unknownOperation.body as { operationId?: string }).operationId, operationId);
  assert.equal((unknownOperation.body as { state?: string }).state, "outcome_unknown");

  const agentOperationId = "550e8400-e29b-41d4-a716-446655440001";
  const registeredAgent = await call("/api/agents", {
    method: "POST",
    headers: { "Idempotency-Key": agentOperationId },
    body: { name: "test agent" },
  });
  assert.equal(registeredAgent.status, 200);
  assert.ok((registeredAgent.body as { token: string }).token.length > 20);
  const agentDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  const storedAgentOperation = agentDb.prepare(
    "SELECT operation_id FROM operations WHERE operation_id = ?",
  ).get(agentOperationId);
  agentDb.close();
  assert.equal(storedAgentOperation, undefined);

  const probe = await call(`/api/hosts/${hostId}/probe`, { method: "POST" });
  assert.equal(probe.status, 200);
  const probeBody = probe.body as { ok: boolean; kind?: string };
  if (gatewayCodexBinary()) {
    assert.equal(probeBody.ok, true);
  } else {
    // A runner without the Codex CLI still answers the probe; the local host
    // simply reports the missing executable instead of connected.
    assert.equal(probeBody.ok, false);
    assert.equal(probeBody.kind, "cli-missing");
  }

  // Service registry is scoped to the authenticated user; creating a mapping
  // must not require an SSH probe and deleting it must remove the proxy entry.
  const service = await call(`/api/hosts/${hostId}/services`, {
    method: "POST",
    headers: { "Idempotency-Key": "550e8400-e29b-41d4-a716-446655440003" },
    body: { port: 6553, label: "test service" },
  });
  assert.equal(service.status, 200);
  const createdService = (service.body as {
    service: { id: string; hostLabel: string; token: string };
  }).service;
  const serviceId = createdService.id;
  assert.match(createdService.hostLabel, /^[0-9a-f]{12}$/);
  assert.ok(createdService.token.length >= 20);
  const serviceDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  const storedServiceOperation = serviceDb.prepare(
    "SELECT operation_id FROM operations WHERE operation_id = ?",
  ).get("550e8400-e29b-41d4-a716-446655440003");
  serviceDb.close();
  assert.equal(storedServiceOperation, undefined);
  const serviceList = await call(`/api/hosts/${hostId}/services`);
  assert.equal(serviceList.status, 200);
  assert.ok(
    (serviceList.body as { services: Array<{ id: string }> }).services.some(
      (entry) => entry.id === serviceId,
    ),
  );
  const removedService = await call(`/api/hosts/${hostId}/services/${serviceId}`, {
    method: "DELETE",
  });
  assert.equal(removedService.status, 200);
  assert.equal((removedService.body as { ok: boolean }).ok, true);

  const sessions = await call(`/api/hosts/${hostId}/sessions?limit=3`);
  const hasCodex = gatewayCodexBinary();
  // Session listing needs a live local app-server; a runner without the Codex
  // CLI reports the missing upstream instead of an empty list.
  assert.equal(sessions.status, hasCodex ? 200 : 502);
  const list = hasCodex
    ? (sessions.body as { sessions: Array<{ id: string }> }).sessions
    : [];
  assert.ok(Array.isArray(list));

  // A local Host now exposes the ACP AGY adapter surface, but no session is
  // invented until the user configures a CLI and creates one. The route is
  // still never available anonymously.
  const agy = await call(`/api/hosts/${hostId}/agy/conversations`);
  assert.equal(agy.status, 200);
  assert.deepEqual((agy.body as { conversations: unknown[] }).conversations, []);
  const savedCookie = cookie;
  cookie = "";
  const agyAnonymous = await call(`/api/hosts/${hostId}/agy/conversations`);
  assert.equal(agyAnonymous.status, 401);
  cookie = savedCookie;

  if (list.length > 0) {
    const detail = await call(`/api/hosts/${hostId}/sessions/${list[0].id}?turns=1`);
    assert.equal(detail.status, 200);
    const body = detail.body as { turns: Array<{ items: unknown[] }> };
    assert.ok(Array.isArray(body.turns));
  }

  // Uploaded media must come back through the authenticated proxy byte for byte.
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const form = new FormData();
  form.set("file", new Blob([png], { type: "image/png" }), "pixel.png");
  const mediaOperationId = "550e8400-e29b-41d4-a716-446655440002";
  const uploadResponse = await fetch(`${BASE}/api/hosts/${hostId}/media`, {
    method: "POST",
    body: form,
    headers: { cookie, "Idempotency-Key": mediaOperationId },
  });
  assert.equal(uploadResponse.status, 200);
  const uploaded = (await uploadResponse.json()) as {
    url: string;
    media: string;
    kind: string;
    mime: string;
    name: string;
  };
  assert.equal(uploaded.kind, "image");
  assert.equal("path" in uploaded, false);
  assert.match(uploaded.media, /^[A-Za-z0-9_-]{20,}$/);
  assert.match(uploaded.url, /[?&]media=/);
  assert.doesNotMatch(uploaded.url, /[?&]path=/);
  const mediaDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  const storedMediaOperation = mediaDb.prepare(
    "SELECT operation_id FROM operations WHERE operation_id = ?",
  ).get(mediaOperationId);
  mediaDb.close();
  assert.equal(storedMediaOperation, undefined);
  const download = await fetch(`${BASE}${uploaded.url}`, { headers: { cookie } });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "image/png");
  const received = Buffer.from(await download.arrayBuffer());
  assert.equal(received.byteLength, png.byteLength);
  assert.ok(received.equals(png));

  // Range reads and the text variant both go through the opaque token.
  const ranged = await fetch(`${BASE}${uploaded.url}`, {
    headers: { cookie, range: "bytes=0-3" },
  });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get("content-range"), `bytes 0-3/${png.byteLength}`);
  assert.deepEqual(
    Buffer.from(await ranged.arrayBuffer()),
    png.subarray(0, 4),
  );

  const textForm = new FormData();
  textForm.set("file", new Blob(["opaque media text\n"], { type: "text/plain" }), "notes.txt");
  const textUploadResponse = await fetch(`${BASE}/api/hosts/${hostId}/media`, {
    method: "POST",
    body: textForm,
    headers: { cookie },
  });
  assert.equal(textUploadResponse.status, 200);
  const textUpload = (await textUploadResponse.json()) as {
    media: string;
    kind: string;
    name: string;
  };
  assert.equal(textUpload.kind, "file");
  assert.equal(textUpload.name, "notes.txt");
  assert.equal("path" in textUpload, false);
  const textRead = await call(`/api/hosts/${hostId}/file?media=${textUpload.media}`);
  assert.equal(textRead.status, 200);
  assert.equal((textRead.body as { text: string }).text, "opaque media text\n");
  assert.equal((textRead.body as { bytes: number }).bytes, "opaque media text\n".length);
  assert.equal("path" in (textRead.body as Record<string, unknown>), false);

  // Default reads reject bare paths; legacy only works with the explicit switch.
  const barePathMedia = await call(
    `/api/hosts/${hostId}/media?path=${encodeURIComponent("/tmp/bare-path.png")}`,
  );
  assert.equal(barePathMedia.status, 400);
  assert.equal((barePathMedia.body as { code?: string }).code, "media_token_required");
  const combined = await call(
    `/api/hosts/${hostId}/media?media=${uploaded.media}&path=${encodeURIComponent("/tmp/bare-path.png")}`,
  );
  assert.equal(combined.status, 400);
  assert.equal((combined.body as { code?: string }).code, "media_path_ambiguous");

  // Workspace-scoped refs: a verified mapping is required, paths cannot escape
  // it, and the token stops working when the Workspace is deleted.
  const scopeHostResult = await call("/api/hosts", {
    method: "POST",
    body: { name: "media scope fixture", kind: "local" },
  });
  assert.equal(scopeHostResult.status, 200);
  const scopeHostId = (scopeHostResult.body as { host: { id: string } }).host.id;
  const scopeRoot = path.join(dataDir, "media-scope-workspace");
  fs.mkdirSync(scopeRoot, { recursive: true });
  fs.writeFileSync(path.join(scopeRoot, "inside.png"), png);
  const scopeWorkspaceResult = await call("/api/workspaces", {
    method: "POST",
    body: { hostId: scopeHostId, cwd: scopeRoot },
  });
  assert.equal(scopeWorkspaceResult.status, 201);
  const scopeWorkspaceId = (
    scopeWorkspaceResult.body as { workspace: { id: string } }
  ).workspace.id;
  assert.equal(
    (await call(`/api/workspaces/${scopeWorkspaceId}/verify`, { method: "POST" })).status,
    200,
  );

  const unscopedMount = await call(`/api/hosts/${scopeHostId}/media/ref`, {
    method: "POST",
    body: { path: "inside.png" },
  });
  assert.equal(unscopedMount.status, 400);
  assert.equal((unscopedMount.body as { code?: string }).code, "path_mapping_missing");

  const scopedMount = await call(`/api/hosts/${scopeHostId}/media/ref`, {
    method: "POST",
    body: {
      workspaceId: scopeWorkspaceId,
      path: `workspace:${scopeWorkspaceId}/inside.png`,
    },
  });
  assert.equal(scopedMount.status, 200);
  const scopedMedia = (scopedMount.body as { media: string }).media;
  assert.match(scopedMedia, /^[A-Za-z0-9_-]{20,}$/);
  assert.equal(
    (scopedMount.body as { workspaceId: string }).workspaceId,
    scopeWorkspaceId,
  );
  assert.equal("path" in (scopedMount.body as Record<string, unknown>), false);
  const scopedRead = await fetch(
    `${BASE}/api/hosts/${scopeHostId}/media?media=${scopedMedia}`,
    { headers: { cookie } },
  );
  assert.equal(scopedRead.status, 200);
  assert.ok(Buffer.from(await scopedRead.arrayBuffer()).equals(png));

  // An absolute path inside the verified root resolves to the same file; one
  // outside it, or traversal through `..`, is rejected before any read.
  const absoluteMount = await call(`/api/hosts/${scopeHostId}/media/ref`, {
    method: "POST",
    body: { workspaceId: scopeWorkspaceId, path: path.join(scopeRoot, "inside.png") },
  });
  assert.equal(absoluteMount.status, 200);
  assert.equal((absoluteMount.body as { media: string }).media, scopedMedia);
  const outsideMount = await call(`/api/hosts/${scopeHostId}/media/ref`, {
    method: "POST",
    body: { workspaceId: scopeWorkspaceId, path: path.join(dataDir, "outside.png") },
  });
  assert.equal(outsideMount.status, 403);
  assert.equal((outsideMount.body as { code?: string }).code, "path_outside_scope");
  const traversalMount = await call(`/api/hosts/${scopeHostId}/media/ref`, {
    method: "POST",
    body: {
      workspaceId: scopeWorkspaceId,
      path: `workspace:${scopeWorkspaceId}/../outside.png`,
    },
  });
  assert.equal(traversalMount.status, 403);
  assert.equal((traversalMount.body as { code?: string }).code, "path_outside_scope");

  // A lexical path inside the root can still be a symlink to the outside.
  // Explicit refs and token reads both resolve the Host real path.
  const outsideImage = path.join(dataDir, "scope-outside.png");
  fs.writeFileSync(outsideImage, png);
  const escapeLink = path.join(scopeRoot, "escape-link");
  fs.symlinkSync(
    dataDir,
    escapeLink,
    process.platform === "win32" ? "junction" : "dir",
  );
  const escapedMount = await call(`/api/hosts/${scopeHostId}/media/ref`, {
    method: "POST",
    body: {
      workspaceId: scopeWorkspaceId,
      path: `workspace:${scopeWorkspaceId}/escape-link/scope-outside.png`,
    },
  });
  assert.equal(escapedMount.status, 403);
  assert.equal((escapedMount.body as { code?: string }).code, "path_outside_scope");
  const missingMount = await call(`/api/hosts/${scopeHostId}/media/ref`, {
    method: "POST",
    body: { workspaceId: scopeWorkspaceId, path: "missing.png" },
  });
  assert.equal(missingMount.status, 409);
  assert.equal((missingMount.body as { code?: string }).code, "path_unverified");

  const escapedToken = crypto.randomBytes(24).toString("base64url");
  const escapedRefDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  const escapedNow = Date.now();
  escapedRefDb.prepare(
    `INSERT INTO media_refs
      (token, user_id, host_id, scope, workspace_id, path, cwd, kind, mime, name, size,
       created_at, expires_at)
     VALUES (?, ?, ?, 'workspace', ?, ?, NULL, 'image', 'image/png', 'outside.png',
       ?, ?, ?)`,
  ).run(
    escapedToken,
    userId,
    scopeHostId,
    scopeWorkspaceId,
    path.join(escapeLink, "scope-outside.png"),
    png.byteLength,
    escapedNow,
    escapedNow + 60_000,
  );
  escapedRefDb.close();
  const escapedRead = await call(
    `/api/hosts/${scopeHostId}/media?media=${escapedToken}`,
  );
  assert.equal(escapedRead.status, 403);
  assert.equal((escapedRead.body as { code?: string }).code, "path_outside_scope");

  // A Workspace verified by one Host cannot be used through another Host.
  const otherHostWorkspaceResult = await call("/api/workspaces", {
    method: "POST",
    body: { hostId, cwd: path.join(dataDir, "other-host-workspace") },
  });
  assert.equal(otherHostWorkspaceResult.status, 201);
  const otherHostWorkspaceId = (
    otherHostWorkspaceResult.body as { workspace: { id: string } }
  ).workspace.id;
  const crossHostMount = await call(`/api/hosts/${scopeHostId}/media/ref`, {
    method: "POST",
    body: { workspaceId: otherHostWorkspaceId, path: "inside.png" },
  });
  assert.equal(crossHostMount.status, 403);
  assert.equal((crossHostMount.body as { code?: string }).code, "path_outside_scope");

  // An unverified Workspace cannot mint scoped tokens.
  const unverifiedWorkspaceResult = await call("/api/workspaces", {
    method: "POST",
    body: { hostId: scopeHostId, cwd: path.join(dataDir, "media-scope-unverified") },
  });
  assert.equal(unverifiedWorkspaceResult.status, 201);
  const unverifiedWorkspaceId = (
    unverifiedWorkspaceResult.body as { workspace: { id: string } }
  ).workspace.id;
  const unverifiedMount = await call(`/api/hosts/${scopeHostId}/media/ref`, {
    method: "POST",
    body: { workspaceId: unverifiedWorkspaceId, path: "inside.png" },
  });
  assert.equal(unverifiedMount.status, 409);
  assert.equal((unverifiedMount.body as { code?: string }).code, "path_unverified");

  // Session attachments no longer accept a bare Host path; the opaque token is
  // the normal channel, and the attachment is rejected before any Provider call.
  const attachmentsBefore = rpcCalls.length;
  const bareAttachment = await call(
    `/api/hosts/${rpcHostId}/sessions/indexed-codex-thread-1/messages`,
    {
      method: "POST",
      body: {
        text: "bare path attachment",
        attachments: [{ type: "localImage", path: "/tmp/outside.png" }],
      },
    },
  );
  assert.equal(bareAttachment.status, 400);
  assert.equal((bareAttachment.body as { code?: string }).code, "path_mapping_missing");
  assert.equal(rpcCalls.length, attachmentsBefore);

  // Moving the durable media references to an unverified Workspace revokes
  // their path authority without deleting history.
  assert.equal(
    (
      await deleteWorkspaceThroughImpact(
        scopeWorkspaceId,
        unverifiedWorkspaceId,
      )
    ).status,
    200,
  );
  const revokedScopedMedia = await call(
    `/api/hosts/${scopeHostId}/media?media=${scopedMedia}`,
  );
  assert.equal(revokedScopedMedia.status, 409);
  assert.equal((revokedScopedMedia.body as { code?: string }).code, "path_unverified");
  assert.equal(
    (await call(`/api/workspaces/${otherHostWorkspaceId}`, { method: "DELETE" })).status,
    200,
  );
  assert.equal((await call(`/api/hosts/${scopeHostId}`, { method: "DELETE" })).status, 200);

  // A token minted for one Host cannot be replayed against another Host.
  const wrongHostToken = await call(
    `/api/hosts/${rpcHostId}/media?media=${uploaded.media}`,
  );
  assert.equal(wrongHostToken.status, 404);
  assert.equal((wrongHostToken.body as { code?: string }).code, "media_not_found");

  // Tokens live in SQLite: a fresh Gateway process on the same data directory
  // must serve the same URL with the same cookie.
  // PORT + 11 may fall inside a Windows excluded range even when PORT is valid.
  const restartPort = await pickFreePort();
  const restartChild = spawn(
    process.execPath,
    [path.join(distDir, "index.js")],
    {
      cwd: repo,
      env: {
        ...process.env,
        PORT: String(restartPort),
        HOST: "127.0.0.1",
        CODEX_HUB_DATA: dataDir,
        CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
        CODEX_HUB_CLAUDE_BIN: "",
        CODEX_HUB_AGY_BIN: "",
      },
      stdio: "ignore",
      windowsHide: true,
    },
  );
  try {
    let healthy = false;
    // A full serial suite can keep the machine busy well past the usual
    // startup window. Keep this restart probe generous so process contention is
    // not misreported as a persistence failure.
    for (let attempt = 0; attempt < 300 && !healthy; attempt += 1) {
      try {
        healthy = (await fetch(`http://127.0.0.1:${restartPort}/api/health`)).ok;
      } catch {
        /* still starting */
      }
      if (!healthy) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(healthy, true);
    const restarted = await fetch(
      `http://127.0.0.1:${restartPort}${uploaded.url}`,
      { headers: { cookie } },
    );
    assert.equal(restarted.status, 200);
    assert.ok(Buffer.from(await restarted.arrayBuffer()).equals(png));
  } finally {
    restartChild.kill();
    await once(restartChild, "exit");
  }

  // SSE delivery is driven by the synthetic app-server rather than the
  // developer's real Codex sessions, so replay coverage is deterministic.
  const streamUrl = `${BASE}/api/hosts/${rpcHostId}/sessions/indexed-codex-thread-1/stream`;
  const readUntil = async (
    reader: ReadableStreamDefaultReader<Uint8Array>,
    pattern: RegExp,
  ): Promise<string> => {
    let text = "";
    const deadline = Date.now() + 15_000;
    while (!pattern.test(text) && Date.now() < deadline) {
      let value: Uint8Array | undefined;
      let done: boolean;
      try {
        ({ value, done } = await reader.read());
      } catch (error) {
        throw new Error(`SSE read failed while waiting for ${pattern}`, { cause: error });
      }
      if (done) break;
      text += Buffer.from(value ?? new Uint8Array()).toString("utf8");
    }
    if (!pattern.test(text)) {
      throw new Error(`SSE pattern timeout (${pattern}): ${text.slice(0, 2_000)}`);
    }
    return text;
  };
  const observerCursorFor = (text: string, turnId: string): string => {
    const frame = text
      .split(/\r?\n\r?\n/)
      .find((candidate) => candidate.includes("event: codex-observed")
        && candidate.includes(`"turnId":"${turnId}"`));
    const cursor = frame?.match(/(?:^|\r?\n)id: ([0-9a-f-]{36}:\d+)\r?\nevent: codex-observed/)?.[1];
    assert.ok(cursor, `missing observer cursor for ${turnId}`);
    return cursor;
  };
  const observerCursorSequence = (cursor: string): { epoch: string; sequence: number } => {
    const match = /^([0-9a-f-]{36}):(\d+)$/i.exec(cursor);
    assert.ok(match, `invalid observer cursor: ${cursor}`);
    return { epoch: match[1]!, sequence: Number(match[2]) };
  };
  const firstStream = await fetch(streamUrl, {
    headers: { cookie }, signal: AbortSignal.timeout(15_000),
  });
  assert.equal(firstStream.status, 200);
  const firstReader = firstStream.body!.getReader();
  const initialEvents = await readUntil(firstReader, /event: snapshot/);
  assert.match(initialEvents, /event: snapshot/);
  const snapshotId = Number(initialEvents.match(/id: (\d+)\nevent: snapshot/)?.[1]);
  assert.ok(snapshotId > 0);

  const missingObserver = await call("/api/hosts/missing/codex/observer");
  assert.equal(missingObserver.status, 404);
  assert.equal((missingObserver.body as { code?: string }).code, "not_found");

  const invalidObserver = await call(
    `/api/hosts/${rpcHostId}/codex/observer?threadId=${"x".repeat(257)}`,
  );
  assert.equal(invalidObserver.status, 400);
  assert.equal((invalidObserver.body as { code?: string }).code, "validation_failed");

  const disabledObserver = await call(`/api/hosts/${disabledHostId}/codex/observer`);
  assert.equal(disabledObserver.status, 409);
  assert.equal((disabledObserver.body as { code?: string }).code, "conflict");
  assert.equal((disabledObserver.body as { kind?: string }).kind, "disabled");

  const observerStream = await fetch(
    `${BASE}/api/hosts/${rpcHostId}/codex/observer?threadId=indexed-codex-thread-1`,
    { headers: { cookie }, signal: AbortSignal.timeout(60_000) },
  );
  assert.equal(observerStream.status, 200);
  const observerReader = observerStream.body!.getReader();
  const observerDescriptor = await readUntil(observerReader, /event: observer-descriptor/);
  assert.match(observerDescriptor, /event: observer-descriptor/);
  assert.match(observerDescriptor, /codex-app-server\.v2/);
  assert.match(observerDescriptor, /"replay":"bounded"/);
  assert.match(observerDescriptor, /"replayStatus":"initial"/);

  for (const socket of appServerSockets) {
    if (socket.readyState !== WebSocket.OPEN) continue;
    socket.send(JSON.stringify({
      method: "turn/started",
      params: {
        threadId: "indexed-codex-thread-1",
        turnId: "fixture-live-turn",
        turn: { id: "fixture-live-turn" },
      },
    }));
  }
  const incrementalEvent = await readUntil(firstReader, /event: turn/);
  assert.match(incrementalEvent, /event: turn/);
  const incrementalId = Number(incrementalEvent.match(/id: (\d+)\nevent: turn/)?.[1]);
  assert.ok(incrementalId > snapshotId);
  assert.match(incrementalEvent, /fixture-live-turn/);
  const observedStarted = await readUntil(observerReader, /event: codex-observed/);
  assert.match(observedStarted, /event: codex-observed/);
  assert.match(observedStarted, /"status":"started"/);
  assert.match(observedStarted, /"turnId":"fixture-live-turn"/);
  assert.doesNotMatch(observedStarted, /params|transcript/);
  const startedCursor = observerCursorFor(observedStarted, "fixture-live-turn");

  const failedTurnEvent = {
    method: "turn/completed",
    params: {
      threadId: "indexed-codex-thread-1",
      turn: {
        id: "fixture-failed-turn",
        status: "failed",
        completedAt: Math.floor(Date.now() / 1000),
        error: {
          message: "synthetic provider terminal failure at C:\\fixture\\rollout.jsonl",
          codexErrorInfo: "internalServerError",
        },
      },
    },
  };
  for (const socket of appServerSockets) {
    if (socket.readyState !== WebSocket.OPEN) continue;
    socket.send(JSON.stringify(failedTurnEvent));
  }
  const observedFailure = await readUntil(observerReader, /"status":"failed"/);
  assert.match(observedFailure, /"error":"synthetic provider terminal failure at <path>"/);
  assert.doesNotMatch(observedFailure, /rollout\.jsonl/);
  const failureCursor = observerCursorFor(observedFailure, "fixture-failed-turn");
  const startedPosition = observerCursorSequence(startedCursor);
  const failurePosition = observerCursorSequence(failureCursor);
  assert.equal(failurePosition.epoch, startedPosition.epoch);
  assert.ok(failurePosition.sequence > startedPosition.sequence);

  await observerReader.cancel();

  const resumedObserver = await fetch(
    `${BASE}/api/hosts/${rpcHostId}/codex/observer?threadId=indexed-codex-thread-1`,
    {
      headers: { cookie, "Last-Event-ID": startedCursor },
      signal: AbortSignal.timeout(15_000),
    },
  );
  assert.equal(resumedObserver.status, 200);
  const resumedReader = resumedObserver.body!.getReader();
  const resumedDescriptor = await readUntil(resumedReader, /event: observer-descriptor/);
  assert.match(resumedDescriptor, /"replayStatus":"replayed"/);
  const observerReplayedEvent = /fixture-failed-turn/.test(resumedDescriptor)
    ? resumedDescriptor
    : await readUntil(resumedReader, /fixture-failed-turn/);
  assert.match(observerReplayedEvent, /event: codex-observed/);
  assert.match(observerReplayedEvent, /"turnId":"fixture-failed-turn"/);
  assert.equal(observerCursorFor(observerReplayedEvent, "fixture-failed-turn"), failureCursor);
  await resumedReader.cancel();

  let failureBody: {
    failures: Array<Record<string, unknown>>;
    generatedAt: number;
  } | null = null;
  for (let attempt = 0; attempt < 20 && !failureBody; attempt += 1) {
    const response = await call(`/api/sessions/failures?hostId=${rpcHostId}`);
    if (response.status === 200) {
      const body = response.body as {
        failures: Array<Record<string, unknown>>;
        generatedAt: number;
      };
      if (body.failures.length) failureBody = body;
    }
    if (!failureBody) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(failureBody);
  assert.equal(failureBody.failures.length, 1);
  assert.equal(failureBody.failures[0]?.hostId, rpcHostId);
  assert.equal(failureBody.failures[0]?.hostName, "fake app-server host");
  assert.equal(failureBody.failures[0]?.threadId, "indexed-codex-thread-1");
  assert.equal(failureBody.failures[0]?.turnId, "fixture-failed-turn");
  assert.equal(failureBody.failures[0]?.status, "failed");
  assert.equal(failureBody.failures[0]?.errorCode, "internalServerError");
  assert.equal(
    failureBody.failures[0]?.error,
    "synthetic provider terminal failure at <path>",
  );
  assert.equal(Number.isFinite(failureBody.generatedAt), true);
  assert.equal(
    (await call(`/api/sessions/failures?hostId=missing-host`)).status,
    404,
  );

  for (const socket of appServerSockets) {
    if (socket.readyState !== WebSocket.OPEN) continue;
    socket.send(JSON.stringify({
      method: "turn/completed",
      params: {
        threadId: "indexed-codex-thread-1",
        turn: {
          id: "fixture-completed-turn",
          status: "completed",
          completedAt: Math.floor(Date.now() / 1000),
        },
      },
    }));
  }
  let activityBody: {
    running: Array<Record<string, unknown>>;
    runningCount: number;
    completions: Array<Record<string, unknown>>;
    generatedAt: number;
  } | null = null;
  for (let attempt = 0; attempt < 20 && !activityBody; attempt += 1) {
    const response = await call(`/api/sessions/activity?hostId=${rpcHostId}`);
    if (response.status === 200) {
      const body = response.body as {
        running: Array<Record<string, unknown>>;
        runningCount: number;
        completions: Array<Record<string, unknown>>;
        generatedAt: number;
      };
      if (body.completions.length) activityBody = body;
    }
    if (!activityBody) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(activityBody);
  assert.equal(activityBody.completions.length, 1);
  assert.equal(activityBody.completions[0]?.turnId, "fixture-completed-turn");
  assert.equal(activityBody.completions[0]?.status, "completed");
  assert.equal(activityBody.completions[0]?.hostName, "fake app-server host");
  assert.equal(activityBody.completions[0]?.threadId, "indexed-codex-thread-1");
  assert.equal(activityBody.runningCount, 1);
  assert.equal(Number.isFinite(activityBody.generatedAt), true);
  assert.equal(
    activityBody.running.some((turn) => turn.turnId === "fixture-live-turn"),
    true,
  );
  assert.equal(
    (await call(`/api/sessions/activity?hostId=missing-host`)).status,
    404,
  );

  assert.ok(indexedThreadSocket);
  indexedThreadSocket.send(JSON.stringify({
    id: 9001,
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: "indexed-codex-thread-1",
      turnId: "fixture-live-turn",
      itemId: "fixture-command",
      reason: "Run the requested test command?",
    },
  }));
  const approvalEvent = await readUntil(firstReader, /event: request\ndata:/);
  assert.match(approvalEvent, /event: request/);
  assert.match(approvalEvent, /Run the requested test command/);
  const pendingRequests = await call(`/api/hosts/${rpcHostId}/requests`);
  assert.equal(pendingRequests.status, 200);
  const pendingSnapshot = pendingRequests.body as {
    requests: Array<{ id: string }>;
    connected: boolean;
    hostStatus: string;
    inventory: {
      total: number;
      byCategory: Record<string, number>;
      byMethod: Record<string, number>;
      items: Array<{
        id: string;
        method: string;
        category: string;
        threadId: string | null;
        at: number | null;
      }>;
    };
  };
  assert.equal(pendingSnapshot.connected, true);
  assert.equal(pendingSnapshot.hostStatus, "online");
  assert.equal(pendingSnapshot.inventory.total, 1);
  assert.equal(pendingSnapshot.inventory.byCategory.approval, 1);
  assert.equal(pendingSnapshot.inventory.byMethod["item/commandExecution/requestApproval"], 1);
  assert.deepEqual(pendingSnapshot.inventory.items[0]?.threadId, "indexed-codex-thread-1");
  const approvalId = pendingSnapshot.requests[0]?.id;
  assert.match(String(approvalId), /^[0-9a-f-]{36}$/i);
  assert.match(approvalEvent, new RegExp(String(approvalId)));
  const approvalPath = (requestId: string, thread = "indexed-codex-thread-1") =>
    `/api/hosts/${rpcHostId}/sessions/${thread}/approvals/${requestId}`;

  const beforeDiagnoseCalls = rpcCalls.length;
  const beforeDiagnoseResponses = rpcResponses.length;
  returnStructuredThreadReadStatus = true;
  const diagnose = await call(
    `/api/hosts/${rpcHostId}/sessions/indexed-codex-thread-1/input-control/diagnose`,
  );
  returnStructuredThreadReadStatus = false;
  assert.equal(diagnose.status, 200);
  const diagnosis = diagnose.body as {
    readOnly: boolean;
    activeTurn: boolean;
    queuedInput: boolean;
    pendingApprovals: boolean;
    pendingRequests: { total: number; byCategory: Record<string, number> };
    inputControl: { managed: boolean; state: string };
    blockers: Array<{ code: string; requestIds?: string[] }>;
    handoffReady: boolean;
  };
  assert.equal(diagnosis.readOnly, true);
  assert.equal(diagnosis.activeTurn, false);
  assert.equal(diagnosis.queuedInput, false);
  assert.equal(diagnosis.pendingApprovals, true);
  assert.equal(diagnosis.pendingRequests.total, 1);
  assert.equal(diagnosis.pendingRequests.byCategory.approval, 1);
  assert.deepEqual(diagnosis.inputControl, {
    managed: false,
    channel: null,
    state: "unmanaged",
  });
  assert.deepEqual(diagnosis.blockers.map((blocker) => blocker.code), [
    "input_unmanaged",
    "pending_requests",
  ]);
  assert.deepEqual(diagnosis.blockers.at(-1)!.requestIds, [String(approvalId)]);
  assert.equal(diagnosis.handoffReady, false);
  assert.deepEqual(
    rpcCalls.slice(beforeDiagnoseCalls).map((entry) => entry.method),
    ["thread/read", "thread/queue/list"],
  );
  assert.equal(rpcResponses.length, beforeDiagnoseResponses);

  const wrongThreadDecision = await call(
    approvalPath(approvalId, "some-other-thread"),
    { method: "POST", body: { decision: "approved" } },
  );
  assert.equal(wrongThreadDecision.status, 404);
  assert.equal(rpcResponses.some((response) => response.id === 9001), false);
  const approvalHostFallback = await call(`/api/hosts/${rpcHostId}/requests/${approvalId}`, {
    method: "POST", body: { decision: "accept" },
  });
  assert.equal(approvalHostFallback.status, 404);

  const approvalParams = {
    threadId: "indexed-codex-thread-1", turnId: "fixture-live-turn", itemId: "fixture-command",
  };
  const resolved = readUntil(firstReader, /event: request-invalidated/);
  indexedThreadSocket.send(JSON.stringify({
    method: "serverRequest/resolved", params: { threadId: approvalParams.threadId, requestId: 9001 },
  }));
  assert.match(await resolved, new RegExp(approvalId));
  assert.equal((await call(approvalPath(approvalId), {
    method: "POST", body: { decision: "approved" },
  })).status, 404);

  const oldPending = readUntil(firstReader, /Before reconnect/);
  indexedThreadSocket.send(JSON.stringify({
    id: 9001, method: "item/commandExecution/requestApproval",
    params: { ...approvalParams, reason: "Before reconnect" },
  }));
  const oldId = JSON.parse((await oldPending).match(/event: request\ndata: (.+)/)![1]).id as string;
  const invalidated = readUntil(firstReader, /event: request-invalidated/);
  const originalSocket = indexedThreadSocket;
  originalSocket.terminate();
  assert.match(await invalidated, new RegExp(oldId));
  const disconnectedSnapshot = (await call(`/api/hosts/${rpcHostId}/requests`)).body as {
    requests: unknown[];
    connected: boolean;
    hostStatus: string;
    inventory: { total: number; byMethod: Record<string, number>; items: unknown[] };
  };
  assert.deepEqual(disconnectedSnapshot.requests, []);
  assert.equal(disconnectedSnapshot.connected, false);
  assert.equal(disconnectedSnapshot.hostStatus, "offline");
  assert.equal(disconnectedSnapshot.inventory.total, 0);
  assert.deepEqual(disconnectedSnapshot.inventory.byMethod, {});
  assert.deepEqual(disconnectedSnapshot.inventory.items, []);
  await firstReader.cancel();

  const reconnect = await fetch(streamUrl, {
    headers: { cookie, "Last-Event-ID": String(snapshotId) },
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(reconnect.status, 200);
  const reconnectReader = reconnect.body!.getReader();
  const replayedEvent = await readUntil(reconnectReader, /event: snapshot/);
  assert.match(replayedEvent, /event: turn/);
  assert.match(replayedEvent, /fixture-live-turn/);
  assert.equal(Number(replayedEvent.match(/id: (\d+)\nevent: turn/)?.[1]), incrementalId);
  assert.match(replayedEvent, /event: request-state\ndata: \{"requests":\[\]\}/);
  assert.doesNotMatch(replayedEvent, new RegExp(oldId));
  assert.notEqual(indexedThreadSocket, originalSocket);
  indexedThreadSocket.send(JSON.stringify({
    id: 9001, method: "item/commandExecution/requestApproval",
    params: { ...approvalParams, reason: "After reconnect" },
  }));
  const newEvent = await readUntil(reconnectReader, /After reconnect/);
  const newId = JSON.parse(newEvent.match(/event: request\ndata: (.+)/)![1]).id as string;
  assert.notEqual(newId, oldId);
  for (const staleId of [approvalId, oldId, "9001"]) {
    assert.equal((await call(approvalPath(staleId), {
      method: "POST", body: { decision: "approved" },
    })).status, 404);
  }
  assert.equal(rpcResponses.some((response) => response.id === 9001), false);

  const activeReconnect = await fetch(streamUrl, { headers: { cookie }, signal: AbortSignal.timeout(15_000) });
  const activeReader = activeReconnect.body!.getReader();
  assert.match(await readUntil(activeReader, /event: request-state/), new RegExp(newId));
  const settled = readUntil(activeReader, /event: request-invalidated/);
  const approvalDecision = await call(approvalPath(newId), { method: "POST", body: { decision: "denied" } });
  assert.equal(approvalDecision.status, 200);
  assert.match(await settled, new RegExp(newId));
  assert.deepEqual(
    rpcResponses.find((response) => response.id === 9001),
    { id: 9001, result: { decision: "decline" } },
  );
  assert.equal((await call(approvalPath(newId), {
    method: "POST", body: { decision: "approved" },
  })).status, 404);
  await activeReader.cancel();
  await reconnectReader.cancel();

  const agentDir = path.join(dataDir, "approval-fixture-agent");
  fs.mkdirSync(agentDir);
  fs.writeFileSync(path.join(agentDir, "config.json"), JSON.stringify({
    hubUrl: BASE,
    token: (registeredAgent.body as { token: string }).token,
    hosts: ["local"],
    labels: { local: "Approval fixture Agent" },
    basePort: fakeAddress.port,
  }));
  const fixtureAgent = spawn(process.execPath, ["agent/codex-hub-agent.mjs"], {
    cwd: repo,
    env: {
      ...process.env,
      CODEX_HUB_AGENT_DIR: agentDir,
      CODEX_HUB_AGENT_CODEX: path.join(agentDir, "no-real-codex"),
    },
    stdio: "ignore",
    windowsHide: true,
  });
  const agentExited = once(fixtureAgent, "exit");
  t.after(async () => {
    if (fixtureAgent.exitCode === null && fixtureAgent.signalCode === null) fixtureAgent.kill();
    await agentExited;
  });
  const waitForFixture = async <T>(read: () => Promise<T | undefined>, label: string): Promise<T> => {
    for (let i = 0; i < 80; i += 1) {
      const value = await read();
      if (value !== undefined) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail(`fixture timed out: ${label}`);
  };
  const connectorHost = await waitForFixture(async () => {
    const payload = (await call("/api/hosts")).body as { hosts: Array<{ id: string; name: string }> };
    return payload.hosts.find((entry) => entry.name === "Approval fixture Agent");
  }, "agent discovery");
  const connectorSessions = await call(`/api/hosts/${connectorHost.id}/sessions?limit=1`);
  assert.equal(connectorSessions.status, 200);
  assert.ok((connectorSessions.body as { sessions: unknown[] }).sessions.length > 0);
  const connectorCapability = await call(`/api/providers/codex?hostId=${connectorHost.id}`);
  assert.equal((connectorCapability.body as { capabilities: { approval: string } }).capabilities.approval, "supported");
  const upstream = agentProviderSocket as WebSocket | null;
  assert.ok(upstream);
  const connectorRequestsPath = `/api/hosts/${connectorHost.id}/requests`;
  const readConnectorRequests = async () =>
    ((await call(connectorRequestsPath)).body as { requests: Array<{ id: string }> }).requests;
  const connectorApprovalPath = (id: string) =>
    `/api/hosts/${connectorHost.id}/sessions/${approvalParams.threadId}/approvals/${id}`;
  const sendConnectorApproval = (id: number) => upstream.send(JSON.stringify({
    id, method: "item/fileChange/requestApproval", params: approvalParams,
  }));
  sendConnectorApproval(9002);
  const connectorFirst = await waitForFixture(async () => (await readConnectorRequests())[0], "forwarded approval");
  assert.equal((await call(connectorApprovalPath(connectorFirst.id), {
    method: "POST", body: { decision: "abort" },
  })).status, 200);
  await waitForFixture(async () => rpcResponses.find((entry) => entry.id === 9002), "forwarded approval response");
  assert.deepEqual(rpcResponses.find((entry) => entry.id === 9002), {
    id: 9002, result: { decision: "cancel" },
  });
  sendConnectorApproval(9002);
  const connectorOld = await waitForFixture(async () => (await readConnectorRequests())[0], "second forwarded approval");
  assert.notEqual(connectorOld.id, connectorFirst.id);
  upstream.terminate();
  await waitForFixture(async () => (await readConnectorRequests()).length === 0 ? true : undefined, "upstream invalidation");
  assert.equal((await call(connectorApprovalPath(connectorOld.id), {
    method: "POST", body: { decision: "approved" },
  })).status, 404);
  fixtureAgent.kill();
  await agentExited;

  // A graceful bye removes the live session. A fresh poll proves the token
  // still authenticates while the same delayed approval frames remain deduped.
  const reconnectedPoll = await fetch(`${BASE}/api/agent/poll`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${(registeredAgent.body as { token: string }).token}`,
    },
  });
  assert.equal(reconnectedPoll.status, 200);
  const postAgentFrames = async (frames: unknown[]) => fetch(`${BASE}/api/agent/events`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${(registeredAgent.body as { token: string }).token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ frames }),
  });
  const delayedId = crypto.randomUUID();
  const invalidatedFirst = await postAgentFrames([
    { t: "notify", hostId: connectorHost.id, method: "serverRequest/resolved", params: {
      threadId: approvalParams.threadId, requestId: delayedId,
    } },
    { t: "srvReq", hostId: connectorHost.id, method: "item/fileChange/requestApproval",
      params: approvalParams, id: delayedId, requestScope: "connection" },
    { t: "srvReq", hostId: connectorHost.id, method: "item/fileChange/requestApproval",
      params: approvalParams, id: 9003 },
  ]);
  assert.equal(invalidatedFirst.status, 200);
  assert.deepEqual(await readConnectorRequests(), []);

  const legacyAgentCapability = await postAgentFrames([{
    t: "hello", hosts: [{
      alias: "local", label: "Approval fixture Agent", state: "online", providers: ["codex"], requestScope: null,
    }],
  }]);
  assert.equal(legacyAgentCapability.status, 200);
  const unsupportedApproval = await call(`/api/providers/codex?hostId=${connectorHost.id}`);
  assert.equal((unsupportedApproval.body as { capabilities: { approval: string } }).capabilities.approval, "unsupported");

  // Agent host descriptions must use the persisted heartbeat, not a fresh
  // Date.now() on every list request.
  const agentLastSeenAt = Date.now() - 60_000;
  const agentFixtureId = "agent-last-seen-fixture";
  const agentHostFixtureId = "agent-host-last-seen-fixture";
  const agentFixtureDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  agentFixtureDb
    .prepare(
      "INSERT INTO agents (id, user_id, name, token_hash, created_at, last_seen_at, revoked) VALUES (?, ?, ?, ?, ?, ?, 0)",
    )
    .run(
      agentFixtureId,
      userId,
      "last seen fixture",
      crypto.randomUUID(),
      Date.now() - 120_000,
      agentLastSeenAt,
    );
  agentFixtureDb
    .prepare("INSERT INTO hosts (id, user_id, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run(
      agentHostFixtureId,
      userId,
      JSON.stringify({
        name: "agent last-seen fixture",
        kind: "agent",
        agentId: agentFixtureId,
        agentAlias: "fixture",
        enabled: true,
      }),
      Date.now(),
      Date.now(),
    );
  agentFixtureDb.close();
  const agentHostList = await call("/api/hosts");
  const agentDescription = (agentHostList.body as {
    hosts: Array<{
      id: string;
      status: string;
      lastSeenAt: number | null;
      lastAttemptAt: number | null;
      lastErrorAt: number | null;
      errorKind: string | null;
    }>;
  }).hosts.find((host) => host.id === agentHostFixtureId);
  assert.equal(agentDescription?.status, "offline");
  assert.equal(agentDescription?.lastSeenAt, agentLastSeenAt);
  assert.equal(agentDescription?.lastAttemptAt, null);
  assert.equal(agentDescription?.lastErrorAt, null);
  assert.equal(agentDescription?.errorKind, "unreachable");
  const agentFixtureCleanup = new DatabaseSync(path.join(dataDir, "hub.db"));
  agentFixtureCleanup.prepare("DELETE FROM hosts WHERE id = ?").run(agentHostFixtureId);
  agentFixtureCleanup.prepare("DELETE FROM agents WHERE id = ?").run(agentFixtureId);
  agentFixtureCleanup.close();

  // WS Hosts are not eligible for structured runtime unless Codex is explicitly
  // advertised. The existing rpcHost intentionally omits providers, so its
  // dispatch intent remains blocked by host_local. A separate HTTP fixture
  // verifies the positive declaration without invoking a real model.
  const explicitProviderHost = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "explicit codex runtime fixture",
      kind: "ws",
      wsUrl: `ws://127.0.0.1:${fakeAddress.port}`,
      providers: ["codex"],
    },
  });
  assert.equal(explicitProviderHost.status, 200);
  const explicitProviderHostId = (
    explicitProviderHost.body as { host: { id: string } }
  ).host.id;
  assert.deepEqual(
    (explicitProviderHost.body as { host: { providers?: string[] } }).host.providers,
    ["codex"],
  );
  const explicitProviderProject = await call("/api/projects", {
    method: "POST",
    body: { name: "Explicit provider runtime project" },
  });
  assert.equal(explicitProviderProject.status, 201);
  const explicitProviderProjectId = (
    explicitProviderProject.body as { project: { id: string } }
  ).project.id;
  const explicitProviderWorkspace = await call("/api/workspaces", {
    method: "POST",
    body: {
      projectId: explicitProviderProjectId,
      hostId: explicitProviderHostId,
      cwd: verifiedScopeRoot,
      branch: "main",
    },
  });
  assert.equal(explicitProviderWorkspace.status, 201);
  const explicitProviderWorkspaceId = (
    explicitProviderWorkspace.body as { workspace: { id: string } }
  ).workspace.id;
  const explicitProviderScopeDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  const explicitProviderScopeNow = Date.now();
  explicitProviderScopeDb.prepare(
    `INSERT INTO path_mappings
      (id, user_id, host_id, workspace_id, local_root, host_root, state, platform,
       case_sensitivity, home_path, verified_at, error_code, error, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, ?, 'verified', 'posix', 'sensitive', NULL, ?,
       NULL, NULL, ?, ?)`,
  ).run(
    crypto.randomUUID(),
    userId,
    explicitProviderHostId,
    explicitProviderWorkspaceId,
    verifiedScopeRoot,
    explicitProviderScopeNow,
    explicitProviderScopeNow,
    explicitProviderScopeNow,
  );
  // This local fake app-server fixture explicitly reports the versioned
  // runtime contract; the user-facing Host API cannot write this evidence.
  const explicitProviderCapabilityEvidence = fixtureRuntimeCapabilityEvidence({
    hostId: explicitProviderHostId,
    hostUpdatedAt: Number(
      explicitProviderScopeDb.prepare("SELECT updated_at FROM hosts WHERE id = ?")
        .get(explicitProviderHostId)?.updated_at,
    ),
    adapterVersion: "fixture-1",
    observedAt: explicitProviderScopeNow,
  });
  explicitProviderScopeDb.prepare(
    `INSERT INTO provider_runtime_capabilities
       (user_id, host_id, provider_id, evidence_json, updated_at)
     VALUES (?, ?, 'codex', ?, ?)`,
  ).run(
    userId,
    explicitProviderHostId,
    JSON.stringify(explicitProviderCapabilityEvidence),
    explicitProviderScopeNow,
  );
  explicitProviderScopeDb.close();
  const explicitProviderPlan = await call("/api/delegations", {
    method: "POST",
    body: {
      ...delegationBody,
      target: {
        providerId: "codex",
        hostId: explicitProviderHostId,
        workspaceId: explicitProviderWorkspaceId,
      },
    },
  });
  assert.equal(explicitProviderPlan.status, 201);
  const explicitProviderPlanId = (
    explicitProviderPlan.body as { delegation: { id: string } }
  ).delegation.id;
  const explicitProviderSibling = await call("/api/delegations", {
    method: "POST",
    body: {
      ...delegationBody,
      target: {
        providerId: "codex",
        hostId: explicitProviderHostId,
        workspaceId: explicitProviderWorkspaceId,
      },
    },
  });
  assert.equal(explicitProviderSibling.status, 201);
  const explicitProviderSiblingId = (
    explicitProviderSibling.body as { delegation: { id: string } }
  ).delegation.id;
  const explicitProviderIntent = await call(
    `/api/delegations/${explicitProviderPlanId}/dispatch-intent`,
    { method: "POST" },
  );
  assert.equal(explicitProviderIntent.status, 201);
  const explicitProviderIntentBody = explicitProviderIntent.body as {
    intent: { blockers: string[]; unknownChecks: string[] };
  };
  assert.equal(explicitProviderIntentBody.intent.blockers.includes("host_local"), false);
  assert.equal(explicitProviderIntentBody.intent.unknownChecks.includes("host_local"), false);
  assert.equal(
    (explicitProviderIntent.body as { intent: { status: string } }).intent.status,
    "queued_for_confirmation",
  );
  const runtimeBeforeStart = await call(`/api/delegations/${explicitProviderPlanId}/runtime`);
  assert.equal(runtimeBeforeStart.status, 200);
  assert.equal(
    (runtimeBeforeStart.body as { execution: unknown }).execution,
    null,
  );
  const explicitProviderConfirmation = await call(
    `/api/delegations/${explicitProviderPlanId}/dispatch-intent/confirm`,
    { method: "POST" },
  );
  assert.equal(explicitProviderConfirmation.status, 200);
  assert.equal(
    (explicitProviderConfirmation.body as { intent: { status: string } }).intent.status,
    "confirmed",
  );
  const explicitProviderRuntime = await call(
    `/api/delegations/${explicitProviderPlanId}/runtime`,
    {
      method: "POST",
      body: { taskPrompt: "http native runtime fixture" },
    },
  );
  assert.equal(explicitProviderRuntime.status, 202);
  const runtimeExecution = (
    explicitProviderRuntime.body as {
      execution: {
        executionId: string;
        state: string;
        nativeRunId: string | null;
      };
    }
  ).execution;
  assert.equal(runtimeExecution.state, "running");
  assert.match(runtimeExecution.nativeRunId ?? "", /^api-native-/);
  const cancelPlanDuringRuntime = await call(
    `/api/delegations/${explicitProviderPlanId}/cancel`,
    { method: "POST" },
  );
  assert.equal(cancelPlanDuringRuntime.status, 409);
  assert.equal(
    (await call(`/api/delegations/${explicitProviderPlanId}`)).status,
    200,
  );
  const runtimeSiblingIntent = await call(
    `/api/delegations/${explicitProviderSiblingId}/dispatch-intent`,
    { method: "POST" },
  );
  assert.equal(runtimeSiblingIntent.status, 201);
  const runtimeSiblingConfirmation = await call(
    `/api/delegations/${explicitProviderSiblingId}/dispatch-intent/confirm`,
    { method: "POST" },
  );
  assert.equal(runtimeSiblingConfirmation.status, 200);
  const capacityConflictStarts = nativeRunNumber;
  const runtimeSiblingStart = await call(
    `/api/delegations/${explicitProviderSiblingId}/runtime`,
    { method: "POST", body: { taskPrompt: "must remain unstarted at capacity" } },
  );
  assert.equal(runtimeSiblingStart.status, 409);
  assert.equal(
    (runtimeSiblingStart.body as { code?: string; reason?: string }).code,
    "runtime_capacity_exceeded",
  );
  assert.equal(
    (runtimeSiblingStart.body as { reason?: string }).reason,
    "workspace_capacity",
  );
  assert.equal(nativeRunNumber, capacityConflictStarts);
  const runtimeCapacityDb = new DatabaseSync(path.join(dataDir, "hub.db"));
  assert.equal(
    Number(runtimeCapacityDb.prepare(
      "SELECT COUNT(*) AS count FROM delegation_runtime_runs WHERE delegation_id = ?",
    ).get(explicitProviderSiblingId)?.count),
    0,
  );
  runtimeCapacityDb.close();
  const runtimeQueue = await call("/api/delegations/queue");
  assert.equal(runtimeQueue.status, 200);
  const runtimeQueueEntry = (
    runtimeQueue.body as {
      queue: {
        entries: Array<{
          delegationId: string;
          queueState: string;
          executionStatus: string | null;
        }>;
      };
    }
  ).queue.entries.find((entry) => entry.delegationId === explicitProviderPlanId);
  assert.equal(runtimeQueueEntry?.queueState, "active");
  assert.equal(runtimeQueueEntry?.executionStatus, "running");

  const runtimeAdmission = await call(
    "/api/delegations/admission?maxParallel=100&maxPerHost=100&maxPerWorkspace=1",
  );
  assert.equal(runtimeAdmission.status, 200);
  const runtimeAdmissionDecisions = (
    runtimeAdmission.body as {
      decisions: Array<{ delegationId: string; decision: string; reason: string }>;
    }
  ).decisions;
  assert.deepEqual(
    runtimeAdmissionDecisions.find((entry) => entry.delegationId === explicitProviderPlanId),
    {
      delegationId: explicitProviderPlanId,
      decision: "deferred",
      reason: "not_ready",
    },
  );
  assert.equal(
    runtimeAdmissionDecisions.find((entry) => entry.delegationId === explicitProviderSiblingId)
      ?.reason,
    "workspace_capacity",
  );
  const runtimeSchedule = await call(
    "/api/delegations/schedule?maxParallel=100&maxPerHost=100&maxPerWorkspace=1",
  );
  assert.equal(runtimeSchedule.status, 200);
  const runtimeScheduleTasks = (
    runtimeSchedule.body as {
      tasks: Array<{ delegationId: string; decision: string; reason: string }>;
    }
  ).tasks;
  assert.equal(
    runtimeScheduleTasks.find((entry) => entry.delegationId === explicitProviderPlanId)
      ?.decision,
    "deferred",
  );
  assert.equal(
    runtimeScheduleTasks.find((entry) => entry.delegationId === explicitProviderSiblingId)
      ?.reason,
    "workspace_capacity",
  );
  const runtimeIntentState = await call(`/api/delegations/${explicitProviderPlanId}/dispatch-intent`);
  assert.equal(runtimeIntentState.status, 200);
  assert.equal(
    (
      runtimeIntentState.body as {
        intent: {
          checks: Array<{ id: string; state: string }>;
        };
      }
    ).intent.checks.find((check) => check.id === "execution_absent")?.state,
    "fail",
  );
  const runtimeBeforeEvents = await call(
    `/api/delegations/${explicitProviderPlanId}/runtime/${runtimeExecution.executionId}`,
  );
  assert.equal(runtimeBeforeEvents.status, 200);
  assert.equal(
    (runtimeBeforeEvents.body as { execution: { state: string } }).execution.state,
    "running",
  );
  const explicitProviderEvents = await call(
    `/api/delegations/${explicitProviderPlanId}/runtime/${runtimeExecution.executionId}/events`,
  );
  assert.equal(explicitProviderEvents.status, 200);
  const settledExecution = (
    explicitProviderEvents.body as {
      execution: { state: string; result: { summary?: string | null } | null };
      cursor: string | null;
    }
  ).execution;
  assert.equal(settledExecution.state, "succeeded");
  assert.equal(settledExecution.result?.summary, "http native runtime fixture");
  assert.equal(
    (explicitProviderEvents.body as { cursor: string | null }).cursor,
    null,
  );
  const runtimeAfterEvents = await call(
    `/api/delegations/${explicitProviderPlanId}/runtime/${runtimeExecution.executionId}`,
  );
  assert.equal(runtimeAfterEvents.status, 200);
  assert.equal(
    (runtimeAfterEvents.body as { execution: { state: string } }).execution.state,
    "succeeded",
  );
  const terminalRuntimeQueue = await call("/api/delegations/queue");
  assert.equal(terminalRuntimeQueue.status, 200);
  assert.equal(
    (
      terminalRuntimeQueue.body as {
        queue: { entries: Array<{ delegationId: string; queueState: string }> };
      }
    ).queue.entries.find((entry) => entry.delegationId === explicitProviderPlanId)?.queueState,
    "terminal",
  );
  const runtimeSummary = await call(`/api/delegations/${explicitProviderPlanId}/runtime`);
  assert.equal(runtimeSummary.status, 200);
  assert.equal(
    (runtimeSummary.body as { execution: { executionId: string; state: string } }).execution
      .executionId,
    runtimeExecution.executionId,
  );
  assert.equal(
    (runtimeSummary.body as { execution: { state: string } }).execution.state,
    "succeeded",
  );
  const terminalCancel = await call(
    `/api/delegations/${explicitProviderPlanId}/runtime/${runtimeExecution.executionId}/cancel`,
    { method: "POST" },
  );
  assert.equal(terminalCancel.status, 409);
  const updatedRuntimeHost = await call(`/api/hosts/${explicitProviderHostId}`, {
    method: "PATCH",
    body: { name: "updated runtime fixture" },
  });
  assert.equal(updatedRuntimeHost.status, 200);
  const startsBeforeEvidenceInvalidation = nativeRunNumber;
  const runtimeAfterHostUpdate = await call(
    `/api/delegations/${explicitProviderSiblingId}/runtime`,
    { method: "POST", body: { taskPrompt: "must remain unstarted after Host update" } },
  );
  assert.equal(runtimeAfterHostUpdate.status, 409);
  assert.equal(
    (runtimeAfterHostUpdate.body as { code?: string }).code,
    "provider_adapter_unverified",
  );
  assert.equal(nativeRunNumber, startsBeforeEvidenceInvalidation);
  assert.equal(
    (await call(`/api/hosts/${explicitProviderHostId}`, { method: "DELETE" })).status,
    200,
  );

  // A second user must never see the first user's hosts.
  const second = await call("/api/users", {
    method: "POST",
    body: { username: "member1", password: "member-password-1" },
  });
  assert.equal(second.status, 200);

  cookie = "";
  const memberLogin = await call("/api/auth/login", {
    method: "POST",
    body: { username: "member1", password: "member-password-1" },
  });
  assert.equal(memberLogin.status, 200);
  const memberOperation = await call("/api/hosts", {
    method: "POST",
    headers: { "Idempotency-Key": operationId },
    body: operationInput,
  });
  assert.equal(memberOperation.status, 200);
  assert.notEqual((memberOperation.body as { host: { id: string } }).host.id, operationHostId);
  const memberHosts = await call("/api/hosts");
  assert.equal((memberHosts.body as { hosts: unknown[] }).hosts.length, 1);
  const memberSchedule = await call("/api/delegations/schedule");
  assert.equal(memberSchedule.status, 200);
  assert.deepEqual((memberSchedule.body as { tasks: unknown[] }).tasks, []);
  const memberHostId = (memberOperation.body as { host: { id: string } }).host.id;
  const memberCapabilities = await call("/api/providers");
  assert.equal(memberCapabilities.status, 200);
  assert.deepEqual(
    (memberCapabilities.body as { providers: Array<{ hostId: string }> }).providers.map(
      (descriptor) => descriptor.hostId,
    ),
    [memberHostId, memberHostId, memberHostId],
  );
  assert.equal((await call(`/api/providers?hostId=${hostId}`)).status, 404);
  assert.equal((await call(`/api/providers/codex?hostId=${hostId}`)).status, 404);
  const crossUserToken = await call(`/api/hosts/${memberHostId}/media?media=${uploaded.media}`);
  assert.equal(crossUserToken.status, 404);
  assert.equal((crossUserToken.body as { code?: string }).code, "media_not_found");
  const memberProjects = await call("/api/projects");
  assert.deepEqual((memberProjects.body as { projects: unknown[] }).projects, []);
  const memberWorkspace = await call(`/api/workspaces/${rootWorkspaceId}`, {
    method: "PATCH",
    body: { branch: "unauthorized" },
  });
  assert.equal(memberWorkspace.status, 404);
  const memberFork = await call(`/api/sessions/forks/${contextFork.fork.id}`);
  assert.equal(memberFork.status, 404);
  const forbidden = await call(`/api/hosts/${hostId}/sessions`);
  assert.equal(forbidden.status, 404);
  const forbiddenAgy = await call(`/api/hosts/${hostId}/agy/conversations`);
  assert.equal(forbiddenAgy.status, 404);
  const forbiddenMentions = await call(`/api/sessions/mentions?host=${hostId}`);
  assert.equal(forbiddenMentions.status, 404);
  const forbiddenMentionResolve = await call("/api/sessions/mentions/resolve", {
    method: "POST",
    body: {
      provider: "codex",
      hostId,
      nativeId: "indexed-codex-thread-1",
    },
  });
  assert.equal(forbiddenMentionResolve.status, 404);

  // Tampered cookies never authenticate.
  const valid = cookie;
  cookie = `${valid}x`;
  const tampered = await call("/api/me");
  assert.equal(tampered.status, 401);
});
