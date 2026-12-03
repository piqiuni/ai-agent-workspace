import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express, { type Request } from "express";
import type { HostConnection } from "../src/rpc/host-connection.js";
import { seedRuntimeDbFixture } from "./runtime-db-fixture.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-task-operations-"));
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "task-operations-test-secret";

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const hub = await import("../src/hub.js");
const { delegationRuntimeTaskKey, taskIdFor } = await import("../src/taskProjection.js");
const { delegationRuntimeRouter } = await import("../src/routes/delegationRuntime.js");
const { tasksRouter } = await import("../src/routes/tasks.js");

db.createUser({ id: "ops-user-a", username: "ops-a", passwordHash: "hash", role: "member" });
db.createUser({ id: "ops-user-b", username: "ops-b", passwordHash: "hash", role: "member" });
db.createUser({ id: "ops-retention", username: "ops-retention", passwordHash: "hash", role: "member" });

const agentA = db.insertAgent("ops-user-a", "ops-agent-a", "Ops A", "ops-token-a");
const agentB = db.insertAgent("ops-user-b", "ops-agent-b", "Ops B", "ops-token-b");
const hostA = db.insertHost("ops-user-a", "ops-host-a", { name: "Ops Host A", kind: "local" });
const hostB = db.insertHost("ops-user-b", "ops-host-b", { name: "Ops Host B", kind: "local" });
const workspaceA = db.insertWorkspace({
  id: "ops-workspace-a",
  userId: "ops-user-a",
  projectId: null,
  hostId: hostA.id,
  cwd: path.join(dataDir, "workspace-a"),
  branch: "main",
  kind: "checkout",
  parentWorkspaceId: null,
});
const workspaceB = db.insertWorkspace({
  id: "ops-workspace-b",
  userId: "ops-user-b",
  projectId: null,
  hostId: hostB.id,
  cwd: path.join(dataDir, "workspace-b"),
  branch: "main",
  kind: "checkout",
  parentWorkspaceId: null,
});

interface RuntimeFixture {
  taskKey: string;
  delegationId: string;
  executionId: string;
}

function seedRun(input: {
  user: "a" | "b";
  suffix: string;
  state: "queued" | "running" | "succeeded";
  nativeRunId?: string | null;
}): RuntimeFixture {
  const isA = input.user === "a";
  const userId = isA ? "ops-user-a" : "ops-user-b";
  const agent = isA ? agentA : agentB;
  const host = isA ? hostA : hostB;
  const workspace = isA ? workspaceA : workspaceB;
  const delegationId = `ops-delegation-${input.user}-${input.suffix}`;
  const executionId = `ops-execution-${input.user}-${input.suffix}`;
  db.insertDelegation({
    id: delegationId,
    userId,
    sourceAgentId: agent.id,
    sourceAgentName: agent.name,
    targetProviderId: "codex",
    targetHostId: host.id,
    targetWorkspaceId: workspace.id,
    targetWorkspaceRoot: workspace.cwd,
    taskPrompt: "Sensitive prompt must never enter operation rows",
    permission: "workspace",
    acceptanceCommands: [],
    acceptanceProfileIds: [],
    status: "planned",
    timeoutSeconds: 600,
    expiresAt: Date.now() + 600_000,
    canceledAt: null,
    executionMode: "preview_only",
    worktreeCreation: false,
  });
  const now = Date.now();
  seedRuntimeDbFixture(db.db, {
    executionId,
    userId,
    delegationId,
    providerId: "codex",
    hostId: host.id,
    workspaceId: workspace.id,
    adapterVersion: "fixture-v1",
    now,
  });
  const evidence = {
    revision: "provider-runtime-capabilities-v1",
    providerId: "codex",
    hostId: host.id,
    hostUpdatedAt: host.updatedAt,
    adapterId: "codex-native-structured",
    adapterVersion: "fixture-v1",
    capabilities: {
      start: "supported",
      events: "supported",
      cancel: "supported",
      collect: "supported",
    },
    source: "host-report",
    observedAt: now,
  };
  db.db.prepare(
    `UPDATE delegation_runtime_runs
     SET state = ?, native_run_id = ?, capability_evidence_json = ?,
         ended_at = ?, updated_at = ?
     WHERE user_id = ? AND execution_id = ?`,
  ).run(
    input.state,
    input.nativeRunId ?? null,
    JSON.stringify(evidence),
    input.state === "succeeded" ? now : null,
    now,
    userId,
    executionId,
  );
  return {
    taskKey: delegationRuntimeTaskKey({
      hostId: host.id,
      delegationId,
      executionId,
    }),
    delegationId,
    executionId,
  };
}

function stubConnectionRequest(
  connection: HostConnection,
  handler: (method: string) => Promise<unknown>,
): void {
  Object.defineProperty(connection, "request", {
    configurable: true,
    value: handler,
  });
}

function restoreConnectionRequest(connection: HostConnection): void {
  Reflect.deleteProperty(connection, "request");
}

const app = express();
app.use(express.json());
app.use((req: Request, _res, next) => {
  const header = req.headers.cookie;
  const cookies: Record<string, string> = {};
  if (header) {
    for (const part of header.split(";")) {
      const separator = part.indexOf("=");
      if (separator < 0) continue;
      cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
    }
  }
  (req as Request & { cookies: Record<string, string> }).cookies = cookies;
  next();
});
app.use("/api/delegations", delegationRuntimeRouter);
app.use("/api/tasks", tasksRouter);

const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const cookieA = `ch_session=${auth.createSessionToken("ops-user-a")}`;
const cookieB = `ch_session=${auth.createSessionToken("ops-user-b")}`;

async function call(
  method: "GET" | "POST",
  pathname: string,
  cookie: string | null = cookieA,
) {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  const response = await fetch(`${baseUrl}${pathname}`, { method, headers });
  const text = await response.text();
  return {
    status: response.status,
    body: JSON.parse(text) as Record<string, unknown>,
  };
}

function operations(fixture: RuntimeFixture, cookie = cookieA, query = "") {
  return call(
    "GET",
    `/api/tasks/${encodeURIComponent(fixture.taskKey)}/operations${query}`,
    cookie,
  );
}

function cancel(fixture: RuntimeFixture, cookie = cookieA) {
  return call(
    "POST",
    `/api/delegations/${encodeURIComponent(fixture.delegationId)}/runtime/${encodeURIComponent(fixture.executionId)}/cancel`,
    cookie,
  );
}

test.after(async () => {
  hub.dropConnection("ops-user-a", "ops-host-a");
  hub.dropConnection("ops-user-b", "ops-host-b");
  server.close();
  await once(server, "close").catch(() => undefined);
  try {
    db.db.close();
  } catch {
    /* already closed */
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("runtime cancel records scoped outcomes without storing request data", async () => {
  assert.equal((await operations(seedRun({
    user: "a",
    suffix: "unauthorized",
    state: "queued",
  }), null)).status, 401);

  const accepted = seedRun({ user: "a", suffix: "accepted", state: "queued" });
  assert.equal((await cancel(accepted)).status, 200);
  const acceptedOperations = await operations(accepted);
  assert.equal(acceptedOperations.status, 200);
  assert.equal(acceptedOperations.body.taskId, accepted.taskKey);
  const acceptedRows = acceptedOperations.body.operations as Array<Record<string, unknown>>;
  assert.equal(acceptedRows.length, 1);
  assert.equal(acceptedRows[0]!.action, "cancel_delegation_runtime");
  assert.equal(acceptedRows[0]!.outcome, "accepted");
  assert.equal(acceptedRows[0]!.providerCode, "canceled");
  assert.deepEqual(
    Object.keys(acceptedRows[0]!).sort(),
    ["action", "createdAt", "operationId", "outcome", "providerCode", "settledAt"],
  );
  assert.equal(JSON.stringify(acceptedOperations.body).includes("Sensitive prompt"), false);
  assert.equal(JSON.stringify(acceptedOperations.body).includes(dataDir), false);

  const rejected = seedRun({ user: "a", suffix: "rejected", state: "succeeded" });
  assert.equal((await cancel(rejected)).status, 409);
  const rejectedOperations = await operations(rejected);
  assert.equal(
    (rejectedOperations.body.operations as Array<Record<string, unknown>>)[0]!.outcome,
    "rejected",
  );
  assert.equal(
    (rejectedOperations.body.operations as Array<Record<string, unknown>>)[0]!.providerCode,
    "runtime_already_terminal",
  );

  const unknown = seedRun({
    user: "a",
    suffix: "unknown",
    state: "running",
    nativeRunId: "ops-native-unknown",
  });
  const unknownConnection = hub.connectionFor("ops-user-a", hostA);
  let unknownWrites = 0;
  stubConnectionRequest(unknownConnection, async () => {
    unknownWrites += 1;
    throw new Error("socket failed after write");
  });
  const unknownResponse = await cancel(unknown);
  restoreConnectionRequest(unknownConnection);
  assert.equal(unknownWrites, 1);
  assert.equal(unknownResponse.status, 200);
  assert.equal(
    (unknownResponse.body.execution as Record<string, unknown>).state,
    "outcome_unknown",
  );
  const unknownOperations = await operations(unknown);
  assert.equal(
    (unknownOperations.body.operations as Array<Record<string, unknown>>)[0]!.outcome,
    "outcome_unknown",
  );

  const duplicate = seedRun({
    user: "a",
    suffix: "duplicate",
    state: "running",
    nativeRunId: "ops-native-duplicate",
  });
  const duplicateConnection = hub.connectionFor("ops-user-a", hostA);
  let providerWrites = 0;
  stubConnectionRequest(duplicateConnection, async () => {
    providerWrites += 1;
    return { outcome: "acknowledged" };
  });
  assert.equal((await cancel(duplicate)).status, 200);
  assert.equal((await cancel(duplicate)).status, 200);
  restoreConnectionRequest(duplicateConnection);
  assert.equal(providerWrites, 1);
  const duplicateRows = (await operations(duplicate)).body.operations as Array<Record<string, unknown>>;
  assert.deepEqual(duplicateRows.map((operation) => operation.outcome), ["accepted", "accepted"]);

  const beforeForeign = (await operations(accepted)).body.operations as unknown[];
  const foreignAuditBefore = (db.db.prepare(
    "SELECT COUNT(*) AS count FROM task_operations WHERE user_id = ?",
  ).get("ops-user-b") as { count: number }).count;
  assert.equal((await cancel(accepted, cookieB)).status, 404);
  const foreignAuditAfter = (db.db.prepare(
    "SELECT COUNT(*) AS count FROM task_operations WHERE user_id = ?",
  ).get("ops-user-b") as { count: number }).count;
  assert.equal(foreignAuditAfter, foreignAuditBefore + 1);
  assert.equal(
    (db.db.prepare(
      "SELECT provider_code FROM task_operations WHERE user_id = ? ORDER BY created_at DESC LIMIT 1",
    ).get("ops-user-b") as { provider_code: string }).provider_code,
    "runtime_identity_mismatch",
  );
  assert.equal((await operations(accepted, cookieB)).status, 404);
  assert.equal(
    ((await operations(accepted)).body.operations as unknown[]).length,
    beforeForeign.length,
  );
  assert.equal((await operations({ ...accepted, taskKey: "not-a-task" })).status, 404);
  assert.equal((await operations(accepted, cookieA, "?limit=invalid")).status, 400);
});

test("operation retention keeps the newest 1,000 and drops rows older than 90 days", async () => {
  const key = taskIdFor("delegation_run", ["retention-host", "retention-plan", "retention-run"]);
  const now = Date.now();
  const day = 24 * 60 * 60 * 1_000;
  db.recordTaskOperation({
    operationId: "retention-expired",
    userId: "ops-retention",
    taskKey: key,
    action: "cancel_delegation_runtime",
    outcome: "rejected",
    providerCode: "runtime_already_terminal",
    createdAt: now - 91 * day,
    settledAt: now - 91 * day,
  });
  db.recordTaskOperation({
    operationId: "retention-current",
    userId: "ops-retention",
    taskKey: key,
    action: "cancel_delegation_runtime",
    outcome: "accepted",
    providerCode: "cancel_requested",
    createdAt: now,
    settledAt: now,
  });
  assert.equal(
    (db.db.prepare(
      "SELECT COUNT(*) AS count FROM task_operations WHERE user_id = ? AND operation_id = 'retention-expired'",
    ).get("ops-retention") as { count: number }).count,
    0,
  );

  for (let index = 0; index < 1_001; index += 1) {
    const at = now + index + 1;
    db.recordTaskOperation({
      operationId: `retention-${String(index).padStart(4, "0")}`,
      userId: "ops-retention",
      taskKey: key,
      action: "cancel_delegation_runtime",
      outcome: "accepted",
      providerCode: "cancel_requested",
      createdAt: at,
      settledAt: at,
    });
  }
  const count = db.db.prepare(
    "SELECT COUNT(*) AS count FROM task_operations WHERE user_id = ?",
  ).get("ops-retention") as { count: number };
  assert.equal(count.count, 1_000);
});
