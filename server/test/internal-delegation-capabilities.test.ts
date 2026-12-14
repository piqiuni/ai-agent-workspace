import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { WebSocketServer } from "ws";
import { prepareServerDist } from "./dist-fixture.ts";
import { ephemeralPort, listenOnEphemeralPort } from "./ephemeral-port.ts";

const repo = path.resolve(import.meta.dirname, "..", "..");
const distDir = prepareServerDist();

let PORT = 0;
let BASE = "";
const dataDir = path.join(os.tmpdir(), `codex-hub-capability-issuer-${crypto.randomUUID()}`);
fs.mkdirSync(dataDir, { recursive: true });
const capabilityDir = path.join(dataDir, "agent-capabilities");
const controlPath = path.join(capabilityDir, ".control");
const bootPath = path.join(capabilityDir, ".boot");

let child: ReturnType<typeof spawn> | null = null;
let diagnostics = "";

async function bootGateway(allocatePort = ephemeralPort): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    PORT = await allocatePort();
    BASE = `http://127.0.0.1:${PORT}`;
    try {
      await bootGatewayAttempt();
      return;
    } catch (error) {
      const addressInUse = diagnostics.includes("EADDRINUSE");
      await stopGateway();
      if (!addressInUse || attempt === 4) throw error;
    }
  }
}

async function bootGatewayAttempt(): Promise<void> {
  diagnostics = "";
  let ready = false;
  let spawnError: Error | null = null;
  let startupOutput = "";
  const instance = spawn(process.execPath, [path.join(distDir, "index.js")], {
    cwd: repo,
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: "127.0.0.1",
      CODEX_HUB_DATA: dataDir,
      CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  child = instance;
  instance.once("error", (error) => { spawnError = error; });
  instance.stdout.on("data", (chunk: Buffer) => {
    startupOutput = (startupOutput + chunk.toString("utf8")).slice(-4_000);
    ready ||= startupOutput.includes(`codex-hub listening on ${BASE}`);
  });
  for (const stream of [instance.stdout, instance.stderr]) {
    stream.on("data", (chunk: Buffer) => {
      diagnostics = (diagnostics + chunk.toString("utf8")).slice(-4_000);
    });
  }
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (spawnError) throw spawnError;
    if (instance.exitCode !== null || instance.signalCode !== null) break;
    // A colliding server must never satisfy this child's readiness check.
    if (ready) {
      try {
        const response = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(1_000) });
        if (response.ok) return;
      } catch {
        /* not up yet */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not start (port=${PORT}): ${diagnostics}`);
}

async function stopGateway(): Promise<void> {
  const instance = child;
  if (!instance) return;
  child = null;
  if (instance.exitCode === null && instance.signalCode === null && instance.pid !== undefined) {
    instance.stdin.write("shutdown\n");
    await Promise.race([
      once(instance, "exit"),
      new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
    ]);
  }
  if (instance.exitCode === null && instance.signalCode === null && instance.pid !== undefined) {
    instance.kill();
    await once(instance, "exit");
  }
}

let cookie = "";
async function call(pathname: string, init: Record<string, unknown> = {}): Promise<{
  status: number;
  body: unknown;
  headers: Headers;
}> {
  const headers: Record<string, string> = { ...((init.headers as Record<string, string>) ?? {}) };
  if (cookie) headers.cookie = cookie;
  if (init.body) headers["content-type"] = "application/json";
  const response = await fetch(`${BASE}${pathname}`, {
    method: String(init.method ?? "GET"),
    headers,
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const setCookie = response.headers.getSetCookie?.() ?? [];
  const session = setCookie.find((entry) => entry.startsWith("ch_session="));
  if (session) cookie = session.split(";")[0]!;
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: response.status, body, headers: response.headers };
}

async function rawCall(
  pathname: string,
  init: { headers?: Record<string, string>; body?: Record<string, unknown> },
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${BASE}${pathname}`, {
    method: "POST",
    headers: { ...(init.headers ?? {}), "content-type": "application/json" },
    body: JSON.stringify(init.body ?? {}),
    redirect: "error",
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  return { status: response.status, body };
}

async function rawHttpCall(
  pathname: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        hostname: "127.0.0.1",
        port: PORT,
        path: pathname,
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          text += chunk;
        });
        response.once("end", () => {
          let parsed: unknown = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            /* keep text */
          }
          resolve({ status: response.statusCode ?? 0, body: parsed });
        });
      },
    );
    request.once("error", reject);
    request.end(JSON.stringify(body));
  });
}

function controlSecret(): string {
  return fs.readFileSync(controlPath, "utf8").trim();
}

function bootSecret(): string {
  const boot = JSON.parse(fs.readFileSync(bootPath, "utf8")) as { bootNonce: string };
  return boot.bootNonce;
}

function capabilityCall(
  control: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  return rawCall("/internal/v1/delegation-capabilities", {
    headers: { authorization: `Bearer ${control}` },
    body,
  });
}

test("capability issuer is control-gated, binding-bound and non-dispatching", async (t) => {
  const fakeProvider = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(fakeProvider, "listening");
  const fakeAddress = fakeProvider.address();
  assert.ok(fakeAddress && typeof fakeAddress !== "string");
  let providerConnections = 0;
  fakeProvider.on("connection", () => {
    providerConnections += 1;
  });

  t.after(async () => {
    await stopGateway();
    for (const socket of fakeProvider.clients) socket.terminate();
    await new Promise<void>((resolve) => fakeProvider.close(() => resolve()));
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* Windows may keep a SQLite handle briefly */
    }
  });

  let impostorRequests = 0;
  const occupied = await listenOnEphemeralPort(() => createServer((_request, response) => {
    impostorRequests += 1;
    response.end('{"ok":true}');
  }));
  let allocations = 0;
  try {
    await bootGateway(async () => ++allocations === 1 ? occupied.port : ephemeralPort());
    assert.equal(allocations, 2, "an occupied port must cause one fresh allocation");
    assert.notEqual(PORT, occupied.port);
    assert.equal(impostorRequests, 0, "health must wait for the spawned child's own readiness");
  } finally {
    await new Promise<void>((resolve, reject) =>
      occupied.server.close((error) => error ? reject(error) : resolve()));
  }

  const control = controlSecret();
  assert.match(control, /^[0-9a-f]{64}$/);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(controlPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(capabilityDir).mode & 0o777, 0o700);
  }

  const setup = await call("/api/auth/setup", {
    method: "POST",
    body: { username: "cap-admin", password: "cap-admin-password" },
  });
  assert.equal(setup.status, 200);
  const userId = (setup.body as { user: { id: string } }).user.id;

  const agentResponse = await call("/api/agents", {
    method: "POST",
    body: { name: "capability source agent" },
  });
  assert.equal(agentResponse.status, 200);
  const sourceAgentId = (agentResponse.body as { agent: { id: string } }).agent.id;

  const hostResponse = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "capability source host",
      kind: "ws",
      wsUrl: `ws://127.0.0.1:${fakeAddress.port}`,
      providers: ["codex"],
    },
  });
  assert.equal(hostResponse.status, 200);
  const sourceHostId = (hostResponse.body as { host: { id: string } }).host.id;

  const otherUser = await call("/api/users", {
    method: "POST",
    body: { username: "cap-other-user", password: "cap-other-password" },
  });
  assert.equal(otherUser.status, 200);
  const otherUserId = (otherUser.body as { user: { id: string } }).user.id;

  const sourceSessionId = "main-session-capability-issuer";
  const otherHostId = crypto.randomUUID();
  const otherAgentId = crypto.randomUUID();
  const database = new DatabaseSync(path.join(dataDir, "hub.db"));
  const seededAt = Date.now();
  database
    .prepare(
      `INSERT INTO codex_input_ownership
        (user_id, host_id, thread_id, channel, state, operation_id, owner_epoch)
       VALUES (?, ?, ?, 'structured', 'ready', NULL, 0)`,
    )
    .run(userId, sourceHostId, sourceSessionId);
  database
    .prepare("INSERT INTO hosts (id, user_id, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run(
      otherHostId,
      otherUserId,
      JSON.stringify({ name: "other owner host", kind: "ws", wsUrl: "ws://127.0.0.1:1" }),
      seededAt,
      seededAt,
    );
  database
    .prepare(
      "INSERT INTO agents (id, user_id, name, token_hash, created_at, revoked) VALUES (?, ?, ?, ?, ?, 0)",
    )
    .run(
      otherAgentId,
      otherUserId,
      "other owner agent",
      crypto.randomBytes(32).toString("hex"),
      seededAt,
    );
  database.close();

  const binding = {
    userId,
    sourceAgentId,
    sourceHostId,
    sourceSessionId,
  };

  // No browser surface and no cookie-authenticated mint.
  const browserGet = await call("/api/delegation-capabilities");
  assert.equal(browserGet.status, 404);
  const browserPost = await call("/api/delegation-capabilities", {
    method: "POST",
    body: binding,
  });
  assert.equal(browserPost.status, 404);
  const cookieOnly = await rawCall("/internal/v1/delegation-capabilities", {
    headers: { cookie },
    body: binding,
  });
  assert.equal(cookieOnly.status, 401);
  assert.equal((cookieOnly.body as { code: string }).code, "unauthenticated");

  const missingControl = await rawCall("/internal/v1/delegation-capabilities", {
    body: binding,
  });
  assert.equal(missingControl.status, 401);

  const wrongControl = await capabilityCall("0".repeat(64), binding);
  assert.equal(wrongControl.status, 401);
  assert.equal((wrongControl.body as { code: string }).code, "unauthenticated");

  // A forwarded request cannot masquerade as direct loopback.
  const forwardedAddress = await rawCall("/internal/v1/delegation-capabilities", {
    headers: {
      authorization: `Bearer ${control}`,
      "x-forwarded-for": "203.0.113.9",
    },
    body: binding,
  });
  assert.equal(forwardedAddress.status, 403);
  const publicHost = await rawHttpCall(
    "/internal/v1/delegation-capabilities",
    { authorization: `Bearer ${control}`, host: `public.example:${PORT}` },
    binding,
  );
  assert.equal(publicHost.status, 403);

  const malformedCases: Array<{ body: Record<string, unknown>; field: string }> = [
    { body: { ...binding, userId: 7 }, field: "userId" },
    { body: { ...binding, sourceAgentId: "" }, field: "sourceAgentId" },
    { body: { ...binding, sourceSessionId: "bad\u0001session" }, field: "sourceSessionId" },
    { body: { ...binding, sourceSessionId: "x".repeat(513) }, field: "sourceSessionId" },
    { body: { ...binding, execute: true }, field: "execute" },
    { body: { ...binding, dispatch: "now" }, field: "dispatch" },
    { body: { ...binding, confirm: true }, field: "confirm" },
    {
      body: { userId, sourceAgentId, sourceHostId },
      field: "sourceSessionId",
    },
  ];
  for (const malformed of malformedCases) {
    const response = await capabilityCall(control, malformed.body);
    assert.equal(response.status, 400);
    assert.equal((response.body as { code: string }).code, "validation_failed");
    assert.equal((response.body as { field: string }).field, malformed.field);
  }

  const unknownUser = await capabilityCall(control, {
    ...binding,
    userId: crypto.randomUUID(),
  });
  assert.equal(unknownUser.status, 403);
  assert.equal((unknownUser.body as { code: string }).code, "forbidden");

  const foreignAgent = await capabilityCall(control, { ...binding, sourceAgentId: otherAgentId });
  assert.equal(foreignAgent.status, 403);

  const foreignHost = await capabilityCall(control, { ...binding, sourceHostId: otherHostId });
  assert.equal(foreignHost.status, 403);

  const unprovenSession = await capabilityCall(control, {
    ...binding,
    sourceSessionId: crypto.randomUUID(),
  });
  assert.equal(unprovenSession.status, 403);
  assert.equal((unprovenSession.body as { code: string }).code, "forbidden");

  const minted = await capabilityCall(control, binding);
  assert.equal(minted.status, 201);
  const issued = minted.body as {
    filePath: string;
    nonce: string;
    expiresAt: number;
    aclUnverified: boolean;
  };
  assert.deepEqual(Object.keys(issued).sort(), [
    "aclUnverified",
    "expiresAt",
    "filePath",
    "nonce",
  ]);
  assert.match(issued.nonce, /^[0-9a-f]{64}$/);
  assert.equal(issued.filePath, path.join(capabilityDir, `${issued.nonce}.token`));
  assert.equal(issued.aclUnverified, process.platform === "win32");
  assert.equal(fs.existsSync(issued.filePath), true);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(issued.filePath).mode & 0o777, 0o600);
  }
  assert.equal(JSON.stringify(minted.body).includes(control), false);
  assert.equal(diagnostics.includes(issued.filePath), false);

  const stored = JSON.parse(fs.readFileSync(issued.filePath, "utf8")) as {
    version: number;
    nonce: string;
    userId: string;
    sourceAgentId: string;
    sourceHostId: string;
    sourceSessionId: string;
    issuedAt: number;
    expiresAt: number;
  };
  assert.equal(stored.version, 1);
  assert.equal(stored.nonce, issued.nonce);
  assert.equal(stored.userId, userId);
  assert.equal(stored.sourceAgentId, sourceAgentId);
  assert.equal(stored.sourceHostId, sourceHostId);
  assert.equal(stored.sourceSessionId, sourceSessionId);
  assert.equal(stored.expiresAt - stored.issuedAt, 60_000);
  assert.equal(issued.expiresAt, stored.expiresAt);
  assert.ok(stored.expiresAt > Date.now() && stored.expiresAt <= Date.now() + 61_000);

  const rateLimited = await capabilityCall(control, binding);
  assert.equal(rateLimited.status, 429);
  assert.deepEqual(rateLimited.body, {
    error: "delegation capability issuance is rate limited",
    code: "rate_limited",
  });

  // The plan entry consumes the capability before validating its own body, so a
  // rejected plan still burns the token. A second attempt cannot reuse it.
  const consumed = await rawCall("/internal/v1/delegation-plans", {
    headers: {
      authorization: `Bearer ${issued.nonce}`,
      "Idempotency-Key": crypto.randomUUID(),
    },
    body: {},
  });
  assert.equal(consumed.status, 400);
  assert.equal(fs.existsSync(issued.filePath), false);
  const replay = await rawCall("/internal/v1/delegation-plans", {
    headers: {
      authorization: `Bearer ${issued.nonce}`,
      "Idempotency-Key": crypto.randomUUID(),
    },
    body: {},
  });
  assert.equal(replay.status, 401);

  const persisted = new DatabaseSync(path.join(dataDir, "hub.db"));
  for (const table of [
    "delegations",
    "delegation_runs",
    "delegation_runtime_runs",
    "delegation_dispatch_intents",
  ]) {
    const count = persisted.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
      count: number;
    };
    assert.equal(Number(count.count), 0);
  }
  persisted.close();
  assert.equal(providerConnections, 0);
  assert.equal(fs.existsSync(path.join(dataDir, "delegation-worktrees")), false);
  assert.equal(diagnostics.includes(control), false);

  // Boot rotates both the marker and the control secret. A caller from the
  // previous Gateway process cannot mint, while the new Tauri process can.
  const previousControl = control;
  const previousBoot = bootSecret();
  await stopGateway();
  await bootGateway();
  const rotatedControl = controlSecret();
  assert.match(rotatedControl, /^[0-9a-f]{64}$/);
  assert.notEqual(rotatedControl, previousControl);
  assert.notEqual(bootSecret(), previousBoot);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(controlPath).mode & 0o777, 0o600);
  }

  const expiredControl = await capabilityCall(previousControl, binding);
  assert.equal(expiredControl.status, 401);
  assert.equal((expiredControl.body as { code: string }).code, "unauthenticated");

  const rotatedMint = await capabilityCall(rotatedControl, binding);
  assert.equal(rotatedMint.status, 201);
  const rotatedIssued = rotatedMint.body as {
    filePath: string;
    nonce: string;
    expiresAt: number;
    aclUnverified: boolean;
  };
  assert.equal(fs.existsSync(rotatedIssued.filePath), true);
  assert.equal(JSON.stringify(rotatedMint.body).includes(rotatedControl), false);
  assert.equal(diagnostics.includes(rotatedControl), false);
  assert.equal(diagnostics.includes(rotatedIssued.filePath), false);
});

test.after(() => {
  if (child?.exitCode !== null) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});
