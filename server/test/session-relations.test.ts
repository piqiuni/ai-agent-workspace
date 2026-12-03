import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express, { type Request } from "express";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-relations-"));
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "session-relations-test-secret";

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { conversationIdentityKey, parseConversationIdentityKey } = await import(
  "../src/contracts.js"
);
const {
  delegationCountsByBinding,
  projectDelegationSources,
} = await import("../src/sessionRelations.js");
const { sessionRelationsRouter } = await import("../src/routes/sessionRelations.js");
const { conversationsRouter } = await import("../src/routes/conversations.js");
const { tasksRouter } = await import("../src/routes/tasks.js");
const { parseTaskId } = await import("../src/taskProjection.js");

const userA = "relations-user-a";
const userB = "relations-user-b";
db.createUser({ id: userA, username: "relations-a", passwordHash: "hash", role: "member" });
db.createUser({ id: userB, username: "relations-b", passwordHash: "hash", role: "member" });

let hostConnectionAttempts = 0;
const hostProbe = net.createServer((socket) => {
  hostConnectionAttempts += 1;
  socket.destroy();
});
hostProbe.listen(0, "127.0.0.1");
await once(hostProbe, "listening");
const hostProbePort = (hostProbe.address() as AddressInfo).port;

const hostA = db.insertHost(userA, "relations-host-a", {
  name: "Relations Alpha",
  kind: "ws",
  wsUrl: `ws://127.0.0.1:${hostProbePort}`,
});
const hostB = db.insertHost(userB, "relations-host-b", {
  name: "Relations Beta",
  kind: "ws",
  wsUrl: "ws://127.0.0.1:10",
});
const workspaceA = db.insertWorkspace({
  id: "relations-workspace-a",
  userId: userA,
  projectId: null,
  hostId: hostA.id,
  cwd: "/workspace/relations",
  branch: null,
  kind: "checkout",
  parentWorkspaceId: null,
});
const agentA = db.insertAgent(userA, "relations-agent-a", "Relations agent", "relations-hash");

type Identity = { identityKey: string; hostId: string; nativeId: string };

function identity(nativeId: string, hostId = hostA.id): Identity {
  const identityKey = conversationIdentityKey({
    providerId: "codex",
    hostId,
    nativeId,
  });
  const parsed = parseConversationIdentityKey(identityKey);
  assert.ok(parsed);
  return { identityKey, hostId: parsed.hostId, nativeId: parsed.nativeId };
}

const A = identity("relations-thread-a");
const B = identity("relations-thread-b");
const C = identity("relations-thread-c");
const D = identity("relations-thread-d");

function fork(source: Identity, target: Identity, suffix: string): void {
  const created = db.insertConversationFork({
    id: `relations-fork-${suffix}`,
    userId: userA,
    sourceConversationId: source.identityKey,
    sourceProviderId: "codex",
    sourceProviderInstanceId: null,
    sourceHostId: source.hostId,
    sourceNativeId: source.nativeId,
    sourceTitle: `Source ${source.nativeId}`,
    targetProviderId: "codex",
    targetProviderInstanceId: null,
    targetHostId: target.hostId,
    targetWorkspaceId: workspaceA.id,
    kind: "context",
    state: "creating",
    targetConversationId: null,
    targetNativeId: null,
    transferredContent: null,
    contextHash: null,
    error: null,
  });
  const ready = db.completeConversationFork(
    userA,
    created.id,
    target.identityKey,
    target.nativeId,
  );
  assert.equal(ready?.state, "ready");
}

function archive(identityValue: Identity, archived: boolean) {
  return db.saveConversationStateWithArchiveCascade({
    userId: userA,
    conversationId: identityValue.identityKey,
    provider: "codex",
    hostId: identityValue.hostId,
    nativeId: identityValue.nativeId,
    archived,
  });
}

function delegationPlan(
  id: string,
  sourceHostId: string | null,
  sourceSessionId: string | null,
): void {
  db.insertDelegation({
    id,
    userId: userA,
    sourceAgentId: agentA.id,
    sourceHostId,
    sourceSessionId,
    targetProviderId: "codex",
    targetHostId: hostA.id,
    targetWorkspaceId: workspaceA.id,
    targetWorkspaceRoot: workspaceA.cwd,
    permission: "workspace",
    acceptanceCommands: [],
    status: "planned",
    timeoutSeconds: 60,
    expiresAt: Date.now() + 3_600_000,
    canceledAt: null,
  });
}

function runtimeRow(id: string, delegationId: string, state = "failed"): void {
  const now = Date.now();
  db.db
    .prepare(
      `INSERT INTO delegation_runtime_runs
       (execution_id, user_id, delegation_id, provider_id, host_id, workspace_id,
        state, revision, cancel_epoch, native_run_id, adapter_version,
        capability_evidence_json, result_json, worktree_cleanup_json, worker_checks_json,
        error_code, error, started_at, ended_at, created_at, updated_at)
       VALUES (?, ?, ?, 'codex', ?, ?, ?, 1, 0, ?, 'relations-v1',
               NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      userA,
      delegationId,
      hostA.id,
      workspaceA.id,
      state,
      `native-${id}`,
      JSON.stringify({
        summary: "Runtime result must survive archive",
        changedFiles: ["server/src/unchanged.ts"],
        artifactRefs: ["artifact-unchanged"],
        errorCode: state === "failed" ? "runtime_failed" : null,
        error: state === "failed" ? "fixture failure" : null,
        collectedAt: now,
      }),
      JSON.stringify({
        status: "cleaned",
        worktreePath: "/workspace/.worktrees/unchanged",
        branch: "relations/unchanged",
      }),
      JSON.stringify({ checks: [] }),
      state === "failed" ? "runtime_failed" : null,
      state === "failed" ? "fixture failure" : null,
      now,
      state === "failed" ? now : null,
      now,
      now,
    );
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
app.use("/api/sessions", sessionRelationsRouter);
app.use("/api/sessions", conversationsRouter);
app.use("/api/tasks", tasksRouter);

const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const port = (server.address() as AddressInfo).port;
const baseUrl = `http://127.0.0.1:${port}`;
const cookieA = `ch_session=${auth.createSessionToken(userA)}`;
const cookieB = `ch_session=${auth.createSessionToken(userB)}`;

async function call(
  pathname: string,
  cookie: string | null = cookieA,
  method = "GET",
  body?: unknown,
) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

function relations(identityValue: Identity) {
  return call(
    `/api/sessions/relations?identityKey=${encodeURIComponent(identityValue.identityKey)}`,
  );
}

test.after(async () => {
  server.close();
  await once(server, "close").catch(() => undefined);
  hostProbe.close();
  await once(hostProbe, "close").catch(() => undefined);
  try {
    db.db.close();
  } catch {
    /* already closed */
  }
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* Windows may hold the sqlite handle briefly */
  }
});

test("relation route is authenticated, owner-scoped, and read-only", async () => {
  const unauthenticated = await call(
    `/api/sessions/relations?identityKey=${encodeURIComponent(A.identityKey)}`,
    null,
  );
  assert.equal(unauthenticated.status, 401);

  const foreign = await call(
    `/api/sessions/relations?identityKey=${encodeURIComponent(A.identityKey)}`,
    cookieB,
  );
  assert.equal(foreign.status, 404);
  assert.equal(foreign.body.code, "not_found");
  assert.equal(((await call("/api/tasks", cookieB)).body.tasks as unknown[]).length, 0);

  const missingKey = await call("/api/sessions/relations");
  assert.equal(missingKey.status, 400);
  const malformed = await call("/api/sessions/relations?identityKey=not-a-key");
  assert.equal(malformed.status, 400);

  const owned = await call(
    `/api/sessions/relations?identityKey=${encodeURIComponent(A.identityKey)}`,
  );
  assert.equal(owned.status, 200);
  assert.equal(owned.body.identityKey, A.identityKey);
  assert.equal(owned.body.source, null);
  assert.equal((owned.body.target as { resolution: string }).resolution, "bound");
  assert.equal((owned.body.target as { archived: boolean }).archived, false);
  assert.equal((owned.body.target as { identityKey: string }).identityKey, A.identityKey);
  assert.deepEqual(owned.body.availability, { source: "unknown", target: "unknown" });
  assert.equal(owned.body.delegationCount, 0);
});

test("A to B to C archive chain keeps only real roots and recomputes restoration", async () => {
  fork(A, B, "a-b");
  fork(B, C, "b-c");
  archive(A, true);

  const bState = await relations(B);
  assert.equal(bState.status, 200);
  assert.equal((bState.body.source as { archived: boolean }).archived, true);
  assert.equal((bState.body.target as { archived: boolean }).archived, true);
  const bRoots = (bState.body.target as { archivedBy: Array<{ nativeId: string }> }).archivedBy;
  assert.deepEqual(bRoots.map((root) => root.nativeId), [A.nativeId]);
  assert.equal((bState.body.source as { identityKey: string }).identityKey, A.identityKey);
  assert.equal((bState.body.target as { identityKey: string }).identityKey, B.identityKey);

  const cState = await relations(C);
  const cRoots = (cState.body.target as { archivedBy: Array<{ nativeId: string }> }).archivedBy;
  assert.deepEqual(cRoots.map((root) => root.nativeId), [A.nativeId]);

  archive(A, false);
  const restoredB = await relations(B);
  const restoredC = await relations(C);
  assert.equal((restoredB.body.target as { archived: boolean }).archived, false);
  assert.equal((restoredC.body.target as { archived: boolean }).archived, false);
  assert.deepEqual((restoredC.body.target as { archivedBy: unknown[] }).archivedBy, []);
});

test("two archive roots compose, and a child archive choice is not overwritten", async () => {
  archive(A, true);
  archive(B, true);
  const twoRoots = await relations(C);
  const roots = (twoRoots.body.target as { archivedBy: Array<{ nativeId: string }> }).archivedBy;
  assert.deepEqual(new Set(roots.map((root) => root.nativeId)), new Set([A.nativeId, B.nativeId]));

  archive(A, false);
  const oneRoot = await relations(C);
  assert.equal((oneRoot.body.target as { archived: boolean }).archived, true);
  assert.deepEqual(
    (oneRoot.body.target as { archivedBy: Array<{ nativeId: string }> }).archivedBy.map(
      (root) => root.nativeId,
    ),
    [B.nativeId],
  );

  archive(B, false);
  assert.equal(((await relations(C)).body.target as { archived: boolean }).archived, false);

  fork(A, D, "a-d");
  archive(D, true);
  archive(A, true);
  archive(A, false);
  const independentChild = await relations(D);
  assert.equal((independentChild.body.target as { archived: boolean }).archived, true);
  assert.deepEqual((independentChild.body.target as { archivedBy: unknown[] }).archivedBy, []);
});

test("source archive is projected onto new delegations without copying links", async () => {
  delegationPlan("relations-delegation-live", A.hostId, A.nativeId);
  runtimeRow("relations-run-live", "relations-delegation-live", "failed");
  const delegationBefore = db.getDelegation(userA, "relations-delegation-live");
  const runtimeBefore = db.getLatestDelegationRuntimeRun(userA, "relations-delegation-live");
  const rawBefore = db.db
    .prepare("SELECT * FROM delegation_runtime_runs WHERE user_id = ? AND execution_id = ?")
    .get(userA, "relations-run-live") as Record<string, unknown>;

  archive(A, true);
  delegationPlan("relations-delegation-after-archive", A.hostId, A.nativeId);
  runtimeRow("relations-run-after-archive", "relations-delegation-after-archive", "running");
  const relationView = await relations(A);
  assert.equal(relationView.body.delegationCount, 2);
  assert.equal((relationView.body.target as { archived: boolean }).archived, true);
  assert.equal(delegationCountsByBinding(userA).get(`${A.hostId}\u0000${A.nativeId}`), 2);

  const delegatedTarget = identity("native-relations-run-after-archive");
  const delegatedRelation = await relations(delegatedTarget);
  assert.equal((delegatedRelation.body.source as { archived: boolean }).archived, true);
  assert.equal(
    (delegatedRelation.body.source as { identityKey: string }).identityKey,
    A.identityKey,
  );
  assert.equal(
    (delegatedRelation.body.target as { identityKey: string }).identityKey,
    delegatedTarget.identityKey,
  );
  for (const delegationId of [
    "relations-delegation-live",
    "relations-delegation-after-archive",
  ]) {
    const copiedLinks = db.db
      .prepare(
        `SELECT 1 FROM conversation_archive_links
         WHERE user_id = ? AND descendant_conversation_id = ?`,
      )
      .get(userA, delegationId);
    assert.equal(copiedLinks, undefined);
  }

  // A failed task remains visible while its source conversation is archived.
  const tasks = await call("/api/tasks?kind=delegation_run");
  const task = (tasks.body.tasks as Array<Record<string, unknown>>).find(
    (entry) => parseTaskId(String(entry.id))?.parts[1] === "relations-delegation-live",
  );
  assert.ok(task);
  assert.equal(task.state, "failed");
  assert.equal(task.sourceArchived, true);
  const afterArchiveTask = (tasks.body.tasks as Array<Record<string, unknown>>).find(
    (entry) =>
      parseTaskId(String(entry.id))?.parts[1] === "relations-delegation-after-archive",
  );
  assert.ok(afterArchiveTask);
  assert.equal(afterArchiveTask.state, "running");
  assert.equal(afterArchiveTask.sourceArchived, true);
  assert.equal(task.sourceConversationId, A.identityKey);
  assert.equal(task.sourceResolution, "bound");

  const rawAfter = db.db
    .prepare("SELECT * FROM delegation_runtime_runs WHERE user_id = ? AND execution_id = ?")
    .get(userA, "relations-run-live") as Record<string, unknown>;
  assert.deepEqual(rawAfter, rawBefore);
  assert.deepEqual(
    db.getLatestDelegationRuntimeRun(userA, "relations-delegation-live"),
    runtimeBefore,
  );
  assert.deepEqual(db.getDelegation(userA, "relations-delegation-live"), delegationBefore);

  archive(A, false);
  const restored = await relations(A);
  assert.equal((restored.body.target as { archived: boolean }).archived, false);
  assert.equal(restored.body.delegationCount, 2);
});

test("invalid and unbound delegation sources are never claimed bound", async () => {
  delegationPlan("relations-delegation-unbound", null, null);
  delegationPlan("relations-delegation-partial", A.hostId, null);
  delegationPlan("relations-delegation-foreign", hostB.id, "relations-thread-foreign");
  runtimeRow("relations-run-unbound", "relations-delegation-unbound", "running");
  runtimeRow("relations-run-partial", "relations-delegation-partial", "failed");
  runtimeRow("relations-run-foreign", "relations-delegation-foreign", "failed");

  const hosts = new Map(db.listHosts(userA).map((host) => [host.id, host]));
  const sources = projectDelegationSources(userA, db.listDelegations(userA), hosts);
  assert.equal(sources.get("relations-delegation-unbound")?.resolution, "unbound");
  assert.equal(sources.get("relations-delegation-unbound")?.identityKey, null);
  assert.equal(sources.get("relations-delegation-partial")?.resolution, "invalid");
  assert.equal(sources.get("relations-delegation-partial")?.identityKey, null);
  assert.equal(sources.get("relations-delegation-foreign")?.resolution, "invalid");
  assert.equal(sources.get("relations-delegation-foreign")?.identityKey, null);

  const tasks = await call("/api/tasks?kind=delegation_run");
  const rows = tasks.body.tasks as Array<Record<string, unknown>>;
  for (const id of [
    "relations-delegation-unbound",
    "relations-delegation-partial",
    "relations-delegation-foreign",
  ]) {
    const row = rows.find((entry) => parseTaskId(String(entry.id))?.parts[1] === id);
    assert.ok(row);
    assert.notEqual(row.sourceResolution, "bound");
    assert.equal("sourceConversationId" in row, false);
  }
});

test("offline archive and relation reads make no Host RPC and do not hide work", async () => {
  // The WS Host points at an unused port and has no persisted online event. A
  // route that tried to connect or probe would either hang or create evidence.
  const started = Date.now();
  const archived = await call("/api/sessions/state", cookieA, "PATCH", {
    provider: "codex",
    hostId: A.hostId,
    nativeId: A.nativeId,
    archived: true,
  });
  assert.equal(archived.status, 200);
  const view = await relations(A);
  assert.equal(view.status, 200);
  assert.equal(view.body.source, null);
  assert.equal((view.body.target as { archived: boolean }).archived, true);
  assert.deepEqual(view.body.availability, { source: "unknown", target: "unknown" });
  assert.equal(hostConnectionAttempts, 0);
  assert.ok(Date.now() - started < 5_000);
});
