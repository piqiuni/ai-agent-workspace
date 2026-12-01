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
    "media_refs",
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

test.after(() => {
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Windows can keep the sqlite handle briefly after the test process.
  }
});
