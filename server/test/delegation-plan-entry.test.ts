import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { WebSocketServer } from "ws";
import { prepareServerDist } from "./dist-fixture.ts";

const repo = path.resolve(import.meta.dirname, "..", "..");
const distDir = prepareServerDist();

async function pickFreePort(): Promise<number> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const port = 31_000 + Math.floor(Math.random() * 4_000);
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
  throw new Error("could not allocate a plan-entry fixture port");
}

const PORT = await pickFreePort();
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = path.join(os.tmpdir(), `codex-hub-plan-entry-${crypto.randomUUID()}`);
fs.mkdirSync(dataDir, { recursive: true });

const child = spawn(process.execPath, [path.join(distDir, "index.js")], {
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

let diagnostics = "";
for (const stream of [child.stdout, child.stderr]) {
  stream.on("data", (chunk: Buffer) => {
    diagnostics = (diagnostics + chunk.toString("utf8")).slice(-4_000);
  });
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
): Promise<{ status: number; body: unknown; headers: Headers }> {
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
  return { status: response.status, body, headers: response.headers };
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
        response.on("data", (chunk) => {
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

async function waitForHealth(): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/api/health`);
      if (response.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not start (port=${PORT}): ${diagnostics}`);
}

interface CapabilityBinding {
  userId: string;
  sourceAgentId: string;
  sourceHostId: string;
  sourceSessionId: string;
}

function bootNonce(): string {
  const boot = JSON.parse(
    fs.readFileSync(path.join(dataDir, "agent-capabilities", ".boot"), "utf8"),
  ) as { bootNonce: string };
  return boot.bootNonce;
}

function mintCapability(
  binding: CapabilityBinding,
  options: { now?: number; bootNonce?: string } = {},
): { nonce: string; filePath: string } {
  const nonce = crypto.randomBytes(32).toString("hex");
  const issuedAt = options.now ?? Date.now();
  const filePath = path.join(dataDir, "agent-capabilities", `${nonce}.token`);
  fs.writeFileSync(
    filePath,
    `${JSON.stringify({
      version: 1,
      nonce,
      userId: binding.userId,
      sourceAgentId: binding.sourceAgentId,
      sourceHostId: binding.sourceHostId,
      sourceSessionId: binding.sourceSessionId,
      bootNonce: options.bootNonce ?? bootNonce(),
      issuedAt,
      expiresAt: issuedAt + 60_000,
    })}\n`,
    { mode: 0o600 },
  );
  return { nonce, filePath };
}

function planBody(hostId: string, workspaceId: string, taskPrompt = "Plan only, never execute") {
  return {
    target: { providerId: "codex", hostId, workspaceId },
    taskPrompt,
    permission: "workspace",
    acceptanceProfiles: ["lint"],
    timeoutSeconds: 120,
  };
}

test("internal delegation plan entry is plan-only and capability-bound", async (t) => {
  const fakeProvider = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(fakeProvider, "listening");
  const fakeAddress = fakeProvider.address();
  assert.ok(fakeAddress && typeof fakeAddress !== "string");
  let providerConnections = 0;
  fakeProvider.on("connection", () => {
    providerConnections += 1;
  });

  t.after(async () => {
    for (const socket of fakeProvider.clients) socket.terminate();
    await new Promise<void>((resolve) => fakeProvider.close(() => resolve()));
    if (child.exitCode === null) {
      child.stdin.write("shutdown\n");
      await Promise.race([
        once(child, "exit"),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
      ]);
    }
    if (child.exitCode === null) {
      child.kill();
      await once(child, "exit");
    }
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* Windows may keep a SQLite handle briefly */
    }
  });

  await waitForHealth();
  const setup = await call("/api/auth/setup", {
    method: "POST",
    body: { username: "plan-admin", password: "plan-admin-password" },
  });
  assert.equal(setup.status, 200);
  const userId = (setup.body as { user: { id: string } }).user.id;

  const agentResponse = await call("/api/agents", {
    method: "POST",
    body: { name: "plan entry source" },
  });
  assert.equal(agentResponse.status, 200);
  const sourceAgentId = (agentResponse.body as { agent: { id: string } }).agent.id;

  const hostResponse = await call("/api/hosts", {
    method: "POST",
    body: {
      name: "plan entry provider host",
      kind: "ws",
      wsUrl: `ws://127.0.0.1:${fakeAddress.port}`,
      providers: ["codex"],
    },
  });
  assert.equal(hostResponse.status, 200);
  const hostId = (hostResponse.body as { host: { id: string } }).host.id;

  const workspaceResponse = await call("/api/workspaces", {
    method: "POST",
    body: { hostId, cwd: "/workspace/plan-entry", branch: "main" },
  });
  assert.equal(workspaceResponse.status, 201);
  const workspaceId = (workspaceResponse.body as { workspace: { id: string } }).workspace.id;
  const verifiedRoot = "/workspace/plan-entry";

  const mappingNow = Date.now();
  const database = new DatabaseSync(path.join(dataDir, "hub.db"));
  database
    .prepare(
      `INSERT INTO path_mappings
        (id, user_id, host_id, workspace_id, local_root, host_root, state, platform,
         case_sensitivity, home_path, verified_at, error_code, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, 'verified', 'posix', 'sensitive', NULL, ?,
         NULL, NULL, ?, ?)`,
    )
    .run(
      crypto.randomUUID(),
      userId,
      hostId,
      workspaceId,
      verifiedRoot,
      mappingNow,
      mappingNow,
      mappingNow,
    );

  const otherUser = await call("/api/users", {
    method: "POST",
    body: { username: "plan-other-user", password: "plan-other-password" },
  });
  assert.equal(otherUser.status, 200);
  const otherUserId = (otherUser.body as { user: { id: string } }).user.id;
  const otherHostId = crypto.randomUUID();
  const otherWorkspaceId = crypto.randomUUID();
  const otherNow = Date.now();
  database
    .prepare("INSERT INTO hosts (id, user_id, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run(
      otherHostId,
      otherUserId,
      JSON.stringify({
        name: "other owner host",
        kind: "ws",
        wsUrl: "ws://127.0.0.1:1",
        providers: ["codex"],
        enabled: true,
      }),
      otherNow,
      otherNow,
    );
  database
    .prepare(
      `INSERT INTO workspaces
        (id, user_id, project_id, host_id, cwd, branch, kind, parent_workspace_id, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, 'main', 'checkout', NULL, ?, ?)`,
    )
    .run(otherWorkspaceId, otherUserId, otherHostId, "/workspace/other-plan-entry", otherNow, otherNow);
  database
    .prepare(
      `INSERT INTO path_mappings
        (id, user_id, host_id, workspace_id, local_root, host_root, state, platform,
         case_sensitivity, home_path, verified_at, error_code, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, 'verified', 'posix', 'sensitive', NULL, ?,
         NULL, NULL, ?, ?)`,
    )
    .run(
      crypto.randomUUID(),
      otherUserId,
      otherHostId,
      otherWorkspaceId,
      "/workspace/other-plan-entry",
      otherNow,
      otherNow,
      otherNow,
    );
  database.close();

  const binding: CapabilityBinding = {
    userId,
    sourceAgentId,
    sourceHostId: hostId,
    sourceSessionId: "main-session-plan-entry",
  };
  const body = planBody(hostId, workspaceId);

  // Cookie-only browser sessions never authorize this entry.
  const browserOnly = await rawCall("/internal/v1/delegation-plans", {
    headers: { cookie },
    body,
  });
  assert.equal(browserOnly.status, 401);

  // A local tunnel cannot relabel an external request as loopback.
  const capability = mintCapability(binding);
  const forwarded = await rawHttpCall(
    "/internal/v1/delegation-plans",
    {
      authorization: `Bearer ${capability.nonce}`,
      "Idempotency-Key": crypto.randomUUID(),
      host: `public.example:${PORT}`,
    },
    body,
  );
  assert.equal(forwarded.status, 403);

  const expired = mintCapability(binding, { now: Date.now() - 61_000 });
  const expiredResponse = await rawCall("/internal/v1/delegation-plans", {
    headers: {
      authorization: `Bearer ${expired.nonce}`,
      "Idempotency-Key": crypto.randomUUID(),
    },
    body,
  });
  assert.equal(expiredResponse.status, 401);

  const staleBoot = mintCapability(binding, { bootNonce: "0".repeat(48) });
  const staleResponse = await rawCall("/internal/v1/delegation-plans", {
    headers: {
      authorization: `Bearer ${staleBoot.nonce}`,
      "Idempotency-Key": crypto.randomUUID(),
    },
    body,
  });
  assert.equal(staleResponse.status, 401);

  const noKeyToken = mintCapability(binding);
  const missingKey = await rawCall("/internal/v1/delegation-plans", {
    headers: { authorization: `Bearer ${noKeyToken.nonce}` },
    body,
  });
  assert.equal(missingKey.status, 400);
  assert.equal((missingKey.body as { code: string }).code, "invalid_operation_id");

  const planToken = mintCapability(binding);
  const planned = await rawCall("/internal/v1/delegation-plans", {
    headers: {
      authorization: `Bearer ${planToken.nonce}`,
      "Idempotency-Key": crypto.randomUUID(),
    },
    body,
  });
  assert.equal(planned.status, 201);
  const plannedBody = planned.body as {
    delegation: {
      id: string;
      sourceAgentId: string;
      sourceHostId: string;
      sourceSessionId: string;
      targetProviderId: string;
      targetHostId: string;
      targetWorkspaceId: string;
      targetWorkspaceRoot: string;
      taskPrompt: string;
      permission: string;
      acceptanceProfiles: Array<{ id: string; status: string }>;
      acceptanceCommands: string[];
      acceptanceExecution: string;
      status: string;
      executionMode: string;
      worktreeCreation: boolean;
      requiresUserConfirmation: boolean;
    };
    executionMode: string;
    requiresUserConfirmation: boolean;
  };
  const plan = plannedBody.delegation;
  assert.equal(plannedBody.executionMode, "preview_only");
  assert.equal(plannedBody.requiresUserConfirmation, true);
  assert.equal(plan.executionMode, "preview_only");
  assert.equal(plan.requiresUserConfirmation, true);
  assert.equal(plan.sourceAgentId, sourceAgentId);
  assert.equal(plan.sourceHostId, hostId);
  assert.equal(plan.sourceSessionId, "main-session-plan-entry");
  assert.equal(plan.targetProviderId, "codex");
  assert.equal(plan.targetHostId, hostId);
  assert.equal(plan.targetWorkspaceId, workspaceId);
  assert.equal(plan.targetWorkspaceRoot, verifiedRoot);
  assert.equal(plan.taskPrompt, body.taskPrompt);
  assert.equal(plan.permission, "workspace");
  assert.deepEqual(plan.acceptanceProfiles, [
    { id: "lint", version: "1", status: "recorded" },
  ]);
  assert.deepEqual(plan.acceptanceCommands, []);
  assert.equal(plan.acceptanceExecution, "blocked");
  assert.equal(plan.status, "planned");
  assert.equal(plan.worktreeCreation, false);
  assert.equal(fs.existsSync(planToken.filePath), false);
  assert.equal(providerConnections, 0);

  const secondCall = await rawCall("/internal/v1/delegation-plans", {
    headers: {
      authorization: `Bearer ${planToken.nonce}`,
      "Idempotency-Key": crypto.randomUUID(),
    },
    body,
  });
  assert.equal(secondCall.status, 401);

  const overrideCases: Array<{ field: Record<string, unknown>; expected: string }> = [
    { field: { sourceAgentId: sourceAgentId }, expected: "sourceAgentId" },
    { field: { executor: "fixture" }, expected: "executor" },
    { field: { acceptanceCommands: ["npm test"] }, expected: "acceptanceCommands" },
    { field: { target: { ...body.target, cwd: "/tmp" } }, expected: "target.cwd" },
  ];
  for (const override of overrideCases) {
    const token = mintCapability(binding);
    const response = await rawCall("/internal/v1/delegation-plans", {
      headers: {
        authorization: `Bearer ${token.nonce}`,
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: { ...body, ...override.field },
    });
    assert.equal(response.status, 400);
    assert.equal((response.body as { field: string }).field, override.expected);
  }

  const idempotencyKey = crypto.randomUUID();
  const firstIdempotent = mintCapability(binding);
  const firstPlan = await rawCall("/internal/v1/delegation-plans", {
    headers: {
      authorization: `Bearer ${firstIdempotent.nonce}`,
      "Idempotency-Key": idempotencyKey,
    },
    body,
  });
  assert.equal(firstPlan.status, 201);
  const firstPlanId = (firstPlan.body as { delegation: { id: string } }).delegation.id;

  const replayCapability = mintCapability(binding);
  const replay = await rawCall("/internal/v1/delegation-plans", {
    headers: {
      authorization: `Bearer ${replayCapability.nonce}`,
      "Idempotency-Key": idempotencyKey,
    },
    body,
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.equal((replay.body as { delegation: { id: string } }).delegation.id, firstPlanId);

  const conflictingCapability = mintCapability(binding);
  const conflict = await rawCall("/internal/v1/delegation-plans", {
    headers: {
      authorization: `Bearer ${conflictingCapability.nonce}`,
      "Idempotency-Key": idempotencyKey,
    },
    body: { ...body, taskPrompt: "different request" },
  });
  assert.equal(conflict.status, 409);
  assert.equal((conflict.body as { code: string }).code, "idempotency_key_reused");

  const isolatedCapability = mintCapability(binding);
  const isolated = await rawCall("/internal/v1/delegation-plans", {
    headers: {
      authorization: `Bearer ${isolatedCapability.nonce}`,
      "Idempotency-Key": crypto.randomUUID(),
    },
    body: planBody(otherHostId, otherWorkspaceId),
  });
  assert.equal(isolated.status, 404);
  assert.equal((isolated.body as { code: string }).code, "not_found");

  const disabledHost = await call("/api/hosts", {
    method: "POST",
    body: { name: "disabled plan host", kind: "ws", wsUrl: "ws://127.0.0.1:1", enabled: false },
  });
  assert.equal(disabledHost.status, 200);
  const disabledHostId = (disabledHost.body as { host: { id: string } }).host.id;
  const disabledToken = mintCapability(binding);
  const disabled = await rawCall("/internal/v1/delegation-plans", {
    headers: {
      authorization: `Bearer ${disabledToken.nonce}`,
      "Idempotency-Key": crypto.randomUUID(),
    },
    body: planBody(disabledHostId, workspaceId),
  });
  assert.equal(disabled.status, 409);
  assert.equal((disabled.body as { kind: string }).kind, "disabled");

  const unverifiedWorkspace = await call("/api/workspaces", {
    method: "POST",
    body: { hostId, cwd: "/workspace/unverified-plan-entry", branch: "main" },
  });
  assert.equal(unverifiedWorkspace.status, 201);
  const unverifiedWorkspaceId = (unverifiedWorkspace.body as {
    workspace: { id: string };
  }).workspace.id;
  const unverifiedToken = mintCapability(binding);
  const unverified = await rawCall("/internal/v1/delegation-plans", {
    headers: {
      authorization: `Bearer ${unverifiedToken.nonce}`,
      "Idempotency-Key": crypto.randomUUID(),
    },
    body: planBody(hostId, unverifiedWorkspaceId),
  });
  assert.equal(unverified.status, 409);
  assert.equal((unverified.body as { code: string }).code, "path_unverified");

  const unknownToken = mintCapability(binding);
  const unknown = await rawCall("/internal/v1/delegation-plans", {
    headers: {
      authorization: `Bearer ${unknownToken.nonce}`,
      "Idempotency-Key": crypto.randomUUID(),
    },
    body: planBody(crypto.randomUUID(), workspaceId),
  });
  assert.equal(unknown.status, 404);

  const db = new DatabaseSync(path.join(dataDir, "hub.db"));
  for (const table of ["delegation_runs", "delegation_runtime_runs", "delegation_dispatch_intents"]) {
    const count = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number };
    assert.equal(Number(count.count), 0);
  }
  const stored = db
    .prepare("SELECT acceptance_commands FROM delegations WHERE id = ?")
    .get(plan.id) as Record<string, unknown>;
  assert.equal(String(stored.acceptance_commands), "[]");
  db.close();
  assert.equal(fs.existsSync(path.join(dataDir, "delegation-worktrees")), false);

  const cliRequestPath = path.join(dataDir, "cli-request.json");
  fs.writeFileSync(cliRequestPath, JSON.stringify(planBody(hostId, workspaceId, "CLI plan")));
  const cliToken = mintCapability(binding);
  const cli = spawnSync(
    process.execPath,
    [
      path.join(distDir, "cli", "delegate-task.js"),
      "--plan-only",
      "--token-file",
      cliToken.filePath,
      "--gateway",
      BASE,
      "--request",
      cliRequestPath,
    ],
    { cwd: repo, encoding: "utf8", windowsHide: true, timeout: 30_000 },
  );
  assert.equal(cli.status, 0, cli.stderr);
  const cliPayload = JSON.parse(cli.stdout) as {
    delegation: { taskPrompt: string; executionMode: string };
    executionMode: string;
    requiresUserConfirmation: boolean;
  };
  assert.equal(cliPayload.executionMode, "preview_only");
  assert.equal(cliPayload.requiresUserConfirmation, true);
  assert.equal(cliPayload.delegation.executionMode, "preview_only");
  assert.equal(cliPayload.delegation.taskPrompt, "CLI plan");
  assert.equal(fs.existsSync(cliToken.filePath), false);
});

test.after(() => {
  // The test body's t.after owns process cleanup; this hook keeps the file's
  // temporary directory from lingering if the body exits early.
  if (child.exitCode !== null) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});
