import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-db-split-"));
process.env.CODEX_HUB_DATA = dataDir;

function columnNames(database: DatabaseSync, table: string): Set<string> {
  return new Set(
    (
      database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    ).map((column) => column.name),
  );
}

test("db barrel keeps its public surface after the slice", async () => {
  const barrel = await import("../src/db.js");
  const expected = [
    "db",
    "insertHost",
    "getHost",
    "updateHost",
    "deleteHost",
    "listHosts",
    "ensureDefaultLocalHost",
    "getHostRuntimeCapabilityEvidence",
    "saveHostRuntimeCapabilityEvidence",
    "insertWorkspace",
    "getWorkspace",
    "listWorkspaces",
    "updateWorkspace",
    "deleteWorkspace",
    "savePathMapping",
    "getPathMappingForWorkspace",
    "deletePathMappingsForHost",
    "insertDelegation",
    "getDelegation",
    "listDelegations",
    "insertDelegationRun",
    "getDelegationRun",
    "listDelegationRuns",
    "markDelegationRunRunning",
    "completeDelegationRun",
    "failDelegationRun",
    "cancelDelegationRun",
    "beginDelegationRunCleanup",
    "finishDelegationRunCleanup",
    "recoverAbandonedDelegationRuns",
    "getDelegationRuntimeRun",
    "getLatestDelegationRuntimeRun",
    "listDelegationRuntimeRuns",
    "reserveDelegationRuntimeRun",
    "transitionDelegationRuntimeRun",
    "recoverAbandonedDelegationRuntimeRuns",
    "insertDelegationReview",
    "getDelegationReview",
    "listDelegationReviews",
    "confirmDelegationReview",
    "cancelDelegationReview",
    "getDelegationDispatchIntent",
    "listDelegationDispatchIntents",
    "insertDelegationDispatchIntent",
    "insertDelegationDispatchIntentsAtomic",
    "confirmDelegationDispatchIntentsAtomic",
    "confirmDelegationDispatchIntent",
    "cancelDelegationDispatchIntent",
    "blockDelegationDispatchIntent",
    "listDelegationQueueExecutionStatuses",
    "getConversationState",
    "saveConversationState",
    "recordHostEvent",
    "listHostEvents",
    "recordTurnActivity",
    "countTurnActivity",
  ] as const;
  for (const name of expected) {
    assert.ok(name in barrel, `expected db barrel export ${name}`);
  }
  assert.equal(typeof barrel.db.prepare, "function");

  const source = fs.readFileSync(path.resolve(import.meta.dirname, "../src/db.ts"), "utf8");
  assert.ok(source.includes("export { db }"), "db.ts must re-export the shared connection");
  assert.ok(
    source.split(/\r?\n/).length < 2900,
    "db.ts should stay below 2900 lines after moving schema and Hosts domains",
  );
});

test("schema initialization is idempotent and converges legacy columns", async () => {
  const { db } = await import("../src/db.js");
  const { initializeSchema, SCHEMA_VERSION } = await import("../src/db/schema.js");
  assert.equal(SCHEMA_VERSION, 1);

  initializeSchema(db);
  initializeSchema(db);
  const tables = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>
    ).map((row) => row.name),
  );
  for (const table of [
    "users",
    "hosts",
    "provider_runtime_capabilities",
    "workspaces",
    "path_mappings",
    "delegations",
    "delegation_runtime_runs",
    "delegation_reviews",
    "delegation_dispatch_intents",
    "media_refs",
    "task_operations",
  ]) {
    assert.ok(tables.has(table), `expected schema table ${table}`);
  }

  const legacy = new DatabaseSync(path.join(dataDir, "legacy.db"));
  legacy.exec(`
    CREATE TABLE codex_input_ownership (
      user_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'structured',
      unresolved_operation TEXT,
      PRIMARY KEY (user_id, host_id, thread_id)
    );
    CREATE TABLE delegation_runtime_runs (
      execution_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      delegation_id TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE delegation_runs (
      delegation_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      executor TEXT NOT NULL,
      status TEXT NOT NULL,
      permission TEXT NOT NULL,
      operation_token_hash TEXT NOT NULL,
      operation_token_expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE delegations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      target_host_id TEXT NOT NULL,
      target_workspace_id TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE media_refs (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      path TEXT NOT NULL,
      cwd TEXT,
      kind TEXT NOT NULL,
      mime TEXT,
      name TEXT,
      size INTEGER,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      UNIQUE (user_id, host_id, path)
    );
  `);
  initializeSchema(legacy);
  initializeSchema(legacy);

  assert.deepEqual(
    columnNames(legacy, "codex_input_ownership"),
    new Set([
      "user_id",
      "host_id",
      "thread_id",
      "channel",
      "unresolved_operation",
      "state",
      "operation_id",
      "owner_epoch",
    ]),
  );
  assert.ok(columnNames(legacy, "delegation_runtime_runs").has("capability_evidence_json"));
  for (const column of [
    "cleanup_status",
    "cleanup_requested_at",
    "cleanup_completed_at",
    "cleanup_worktree_removed",
    "cleanup_branch_removed",
    "cleanup_error",
  ]) {
    assert.ok(columnNames(legacy, "delegation_runs").has(column), `delegation_runs.${column}`);
  }
  for (const column of ["depends_on", "acceptance_profiles", "task_prompt"]) {
    assert.ok(columnNames(legacy, "delegations").has(column), `delegations.${column}`);
  }
  assert.ok(columnNames(legacy, "media_refs").has("scope"));
  assert.ok(columnNames(legacy, "media_refs").has("workspace_id"));
});

test("runtime schema migration drops the one-run-per-delegation constraint", async () => {
  const { db } = await import("../src/db.js");
  const { initializeSchema } = await import("../src/db/schema.js");
  initializeSchema(db);

  db.exec("PRAGMA foreign_keys = OFF");
  db.exec(`
    ALTER TABLE delegation_runtime_runs RENAME TO delegation_runtime_runs_legacy;
    CREATE TABLE delegation_runtime_runs (
      execution_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      delegation_id TEXT NOT NULL UNIQUE REFERENCES delegations(id) ON DELETE CASCADE,
      provider_id TEXT NOT NULL,
      host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      state TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      cancel_epoch INTEGER NOT NULL DEFAULT 0,
      native_run_id TEXT,
      adapter_version TEXT,
      capability_evidence_json TEXT,
      result_json TEXT,
      error_code TEXT,
      error TEXT,
      started_at INTEGER,
      ended_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    DROP TABLE delegation_runtime_runs_legacy;
  `);
  db.exec("PRAGMA foreign_keys = ON");

  initializeSchema(db);
  const table = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'delegation_runtime_runs'",
    )
    .get() as { sql: string } | undefined;
  assert.ok(table);
  assert.ok(table.sql.includes("delegation_id TEXT NOT NULL REFERENCES delegations(id)"));
  assert.ok(!table.sql.includes("delegation_id TEXT NOT NULL UNIQUE"));
});

test("Hosts, Workspaces and PathMappings round-trip through the new modules", async () => {
  const {
    createUser,
    insertHost,
    getHost,
    updateHost,
    deleteHost,
    ensureDefaultLocalHost,
    insertWorkspace,
    getWorkspace,
    listWorkspaces,
    updateWorkspace,
    deleteWorkspace,
    savePathMapping,
    getPathMappingForWorkspace,
    deletePathMappingsForHost,
  } = await import("../src/db.js");

  createUser({
    id: "user-split",
    username: "split-user",
    passwordHash: "hash",
    role: "member",
  });
  const host = insertHost("user-split", "host-split", {
    name: "Split Host",
    kind: "ssh",
    sshTarget: "split@example.test",
  });
  assert.equal(host.config.kind, "ssh");
  assert.equal(getHost("user-split", "host-split")?.config.name, "Split Host");

  const updatedHost = updateHost("user-split", "host-split", {
    name: "Renamed Host",
    kind: "ssh",
    sshTarget: "split@example.test",
  });
  assert.equal(updatedHost?.config.name, "Renamed Host");
  assert.ok((updatedHost?.updatedAt ?? 0) > host.updatedAt);

  const ensured = ensureDefaultLocalHost("user-split");
  assert.equal(ensured.created, true);
  assert.equal(ensured.host.config.kind, "local");

  const workspace = insertWorkspace({
    id: "workspace-split",
    userId: "user-split",
    projectId: null,
    hostId: "host-split",
    cwd: "/srv/split",
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });
  assert.equal(workspace.cwd, "/srv/split");
  assert.equal(listWorkspaces("user-split").length, 1);
  const updatedWorkspace = updateWorkspace("user-split", "workspace-split", {
    projectId: null,
    branch: "feature",
    kind: "worktree",
    parentWorkspaceId: null,
  });
  assert.equal(updatedWorkspace?.branch, "feature");
  assert.equal(updatedWorkspace?.kind, "worktree");
  assert.equal(getWorkspace("user-split", "workspace-split")?.kind, "worktree");

  const first = savePathMapping({
    userId: "user-split",
    hostId: "host-split",
    workspaceId: "workspace-split",
    localRoot: "/local/split",
    hostRoot: "/srv/split",
    state: "verified",
    platform: "posix",
    caseSensitivity: "sensitive",
    homePath: "/home/split",
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  const second = savePathMapping({
    userId: "user-split",
    hostId: "host-split",
    workspaceId: "workspace-split",
    localRoot: "/local/split",
    hostRoot: "/srv/split-2",
    state: "verified",
    platform: "posix",
    caseSensitivity: "sensitive",
    homePath: "/home/split",
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  assert.equal(second.id, first.id);
  assert.equal(getPathMappingForWorkspace("user-split", "workspace-split")?.hostRoot, "/srv/split-2");

  deletePathMappingsForHost("user-split", "host-split");
  assert.equal(getPathMappingForWorkspace("user-split", "workspace-split"), null);
  assert.equal(deleteWorkspace("user-split", "workspace-split"), true);
  deleteHost("user-split", "host-split");
  assert.equal(getHost("user-split", "host-split"), null);
});

test("Delegation storage round-trips through the barrel and preserves runtime CAS recovery", async () => {
  const barrel = await import("../src/db.js");
  const delegations = await import("../src/db/delegations.js");
  for (const name of [
    "insertDelegation",
    "insertDelegationRun",
    "reserveDelegationRuntimeRun",
    "transitionDelegationRuntimeRun",
    "insertDelegationReview",
    "insertDelegationDispatchIntent",
  ] as const) {
    assert.equal(barrel[name], delegations[name], `db barrel must re-export ${name}`);
  }

  const {
    confirmDelegationDispatchIntent,
    confirmDelegationReview,
    createUser,
    getDelegation,
    getDelegationReview,
    getDelegationRun,
    getDelegationRuntimeRun,
    insertAgent,
    insertDelegation,
    insertDelegationDispatchIntent,
    insertDelegationReview,
    insertDelegationRun,
    insertHost,
    insertWorkspace,
    listDelegations,
    markDelegationRunRunning,
    recoverAbandonedDelegationRuns,
    recoverAbandonedDelegationRuntimeRuns,
    reserveDelegationRuntimeRun,
    saveHostRuntimeCapabilityEvidence,
    transitionDelegationRuntimeRun,
  } = barrel;

  const userId = "user-delegation-split";
  createUser({
    id: userId,
    username: "delegation-split-user",
    passwordHash: "hash",
    role: "member",
  });
  const agent = insertAgent(userId, "delegation-split-agent", "Delegation Split Agent", "token-hash");
  const host = insertHost(userId, "delegation-split-host", {
    name: "Delegation Split Host",
    kind: "local",
  });
  const runtimeWorkspace = insertWorkspace({
    id: "delegation-split-runtime-workspace",
    userId,
    projectId: null,
    hostId: host.id,
    cwd: "/srv/delegation-runtime",
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });
  const legacyWorkspace = insertWorkspace({
    id: "delegation-split-legacy-workspace",
    userId,
    projectId: null,
    hostId: host.id,
    cwd: "/srv/delegation-legacy",
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });
  const now = Date.now();
  const plan = (id: string, targetWorkspaceId: string) =>
    insertDelegation({
      id,
      userId,
      sourceAgentId: agent.id,
      sourceAgentName: agent.name,
      targetProviderId: "codex",
      targetHostId: host.id,
      targetWorkspaceId,
      targetWorkspaceRoot: `/srv/${targetWorkspaceId}`,
      taskPrompt: "Exercise the delegation barrel",
      permission: "workspace",
      acceptanceCommands: ["npm test"],
      acceptanceProfileIds: ["lint"],
      status: "planned",
      timeoutSeconds: 600,
      expiresAt: now + 600_000,
      canceledAt: null,
      executionMode: "preview_only",
      worktreeCreation: false,
    });

  const runtimePlan = plan("delegation-split-runtime-plan", runtimeWorkspace.id);
  const legacyPlan = plan("delegation-split-legacy-plan", legacyWorkspace.id);
  assert.equal(getDelegation(userId, runtimePlan.id)?.taskPrompt, "Exercise the delegation barrel");
  assert.deepEqual(
    listDelegations(userId).map((entry) => entry.id).sort(),
    [legacyPlan.id, runtimePlan.id].sort(),
  );
  assert.deepEqual(getDelegation(userId, legacyPlan.id)?.acceptanceProfileIds, ["lint"]);

  const legacyRun = insertDelegationRun({
    delegationId: legacyPlan.id,
    userId,
    permission: "workspace",
    operationTokenHash: "a".repeat(64),
    operationTokenExpiresAt: now + 60_000,
  });
  assert.equal(legacyRun?.status, "queued");
  assert.equal(legacyRun?.operationTokenHash, "a".repeat(64));
  assert.equal(markDelegationRunRunning(userId, legacyPlan.id, now + 1)?.status, "running");
  assert.equal(recoverAbandonedDelegationRuns(now + 2), 1);
  const recoveredLegacy = getDelegationRun(userId, legacyPlan.id);
  assert.equal(recoveredLegacy?.status, "failed");
  assert.equal(recoveredLegacy?.errorCode, "operation_outcome_unknown");

  const evidence = {
    revision: "provider-runtime-capabilities-v1" as const,
    providerId: "codex" as const,
    hostId: host.id,
    hostUpdatedAt: host.updatedAt,
    adapterId: "codex-native-structured",
    adapterVersion: "fixture-v1",
    capabilities: {
      start: "supported" as const,
      events: "supported" as const,
      cancel: "supported" as const,
      collect: "supported" as const,
    },
    source: "host-report" as const,
    observedAt: now,
  };
  saveHostRuntimeCapabilityEvidence(userId, evidence, now);
  const intent = insertDelegationDispatchIntent({
    delegationId: runtimePlan.id,
    userId,
    status: "queued_for_confirmation",
    blockers: [],
  });
  assert.equal(intent?.status, "queued_for_confirmation");
  assert.equal(confirmDelegationDispatchIntent(userId, runtimePlan.id, now + 3)?.status, "confirmed");

  const reserved = reserveDelegationRuntimeRun({
    executionId: "delegation-split-runtime-execution",
    userId,
    delegationId: runtimePlan.id,
    providerId: "codex",
    hostId: host.id,
    workspaceId: runtimeWorkspace.id,
    adapterVersion: evidence.adapterVersion,
    capabilityEvidence: evidence,
    now: now + 4,
  });
  assert.equal(reserved?.state, "queued");
  assert.equal(reserved?.revision, 0);
  assert.equal(reserved?.capabilityEvidence?.source, "host-report");

  const dispatching = transitionDelegationRuntimeRun({
    userId,
    executionId: reserved!.executionId,
    expectedRevision: reserved!.revision,
    expectedStates: ["queued"],
    nextState: "dispatching",
    now: now + 5,
  });
  assert.equal(dispatching?.state, "dispatching");
  assert.equal(dispatching?.revision, 1);
  const running = transitionDelegationRuntimeRun({
    userId,
    executionId: reserved!.executionId,
    expectedRevision: dispatching!.revision,
    expectedStates: ["dispatching"],
    nextState: "running",
    now: now + 6,
  });
  assert.equal(running?.state, "running");
  assert.equal(running?.revision, 2);

  assert.equal(recoverAbandonedDelegationRuntimeRuns(now + 7), 1);
  const recoveredRuntime = getDelegationRuntimeRun(userId, reserved!.executionId);
  assert.equal(recoveredRuntime?.state, "outcome_unknown");
  assert.equal(recoveredRuntime?.errorCode, "operation_outcome_unknown");
  assert.equal(recoveredRuntime?.revision, 3);

  const review = insertDelegationReview({
    id: "delegation-split-review",
    userId,
    aggregationAgentId: agent.id,
    aggregationAgentName: agent.name,
    maxRounds: 2,
    planIds: [runtimePlan.id, legacyPlan.id],
  });
  assert.equal(review.status, "pending_confirmation");
  assert.deepEqual(getDelegationReview(userId, review.id)?.planIds, [runtimePlan.id, legacyPlan.id]);
  const confirmedReview = confirmDelegationReview(userId, review.id, now + 8);
  assert.equal(confirmedReview?.status, "confirmed");
  assert.equal(confirmedReview?.confirmedAt, now + 8);
});

test.after(() => {
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Windows can keep the sqlite handle briefly after the test process.
  }
});
