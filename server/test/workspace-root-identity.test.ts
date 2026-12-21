import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";

const dataDir = mkdtempSync(path.join(tmpdir(), "sovrel-workspace-identity-"));
process.env.CODEX_HUB_DATA = dataDir;
after(() => {
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* Windows may keep the shared SQLite handle open for the lifetime of the runner. */
  }
});

const {
  db,
  createUser,
  deleteWorkspace,
  findWorkspaceByCanonicalPath,
  getHost,
  getPathMappingForWorkspace,
  getWorkspace,
  insertHost,
  insertAgent,
  insertProject,
  insertWorkspace,
  insertWorkspaceIfMissing,
  listWorkspaces,
  savePathMapping,
  updateHost,
  WorkspacePathConflictError,
} = await import("../src/db.js");
const {
  auditWorkspaceIdentities,
  reconcileWorkspaceIdentities,
} = await import("../src/db/workspaceIdentityMigration.js");
const {
  workspaceReparentTargetIds,
  workspaceReferenceSnapshot,
  WorkspaceReferenceError,
} = await import("../src/db/workspaceReferences.js");
const { resolveWorkspaceDeletion } = await import("../src/workspaceDeletion.js");
const { publicWorkspaceWithMapping } = await import("../src/workspacePayload.js");
const { commitVerifiedPathReport } = await import("../src/workspaceVerification.js");
const {
  workspacePathIdentity,
  workspacePathIdentityKey,
} = await import("../src/workspacePathIdentity.js");
import type { HostConfig, HostRow } from "../src/db.js";

let sequence = 0;
function createFixtureUser(label: string): string {
  sequence += 1;
  const id = `workspace-identity-${label}-${sequence}`;
  createUser({
    id,
    username: `${id}-name`,
    passwordHash: "unused",
    role: "admin",
  });
  return id;
}

function insertFixtureHost(userId: string, label: string, config: HostConfig): HostRow {
  sequence += 1;
  return insertHost(userId, `workspace-identity-host-${label}-${sequence}`, config);
}

function insertFixtureWorkspace(
  userId: string,
  hostId: string,
  label: string,
  cwd: string,
  input: {
    projectId?: string | null;
    parentWorkspaceId?: string | null;
    kind?: "checkout" | "worktree";
    legacyRaw?: boolean;
  } = {},
) {
  sequence += 1;
  const id = `workspace-identity-workspace-${label}-${sequence}`;
  const record = {
    id,
    userId,
    projectId: input.projectId ?? null,
    hostId,
    cwd,
    branch: null,
    kind: input.kind ?? "checkout",
    parentWorkspaceId: input.parentWorkspaceId ?? null,
  };
  if (input.legacyRaw) {
    const now = Date.now();
    db.prepare(
      `INSERT INTO workspaces
        (id, user_id, project_id, host_id, cwd, branch, kind, parent_workspace_id,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id,
      record.userId,
      record.projectId,
      record.hostId,
      record.cwd,
      record.branch,
      record.kind,
      record.parentWorkspaceId,
      now,
      now,
    );
    return { ...record, createdAt: now, updatedAt: now };
  }
  return insertWorkspaceIfMissing(record).workspace;
}

test("workspace identity follows Host case and separator semantics", () => {
  const windowsInsensitive = {
    platform: "win32" as const,
    caseSensitivity: "insensitive" as const,
  };
  assert.equal(
    workspacePathIdentity("C:\\Projects\\Sovrel\\", windowsInsensitive).scopeKey,
    workspacePathIdentity("c:/projects/sovrel", windowsInsensitive).scopeKey,
  );
  assert.notEqual(
    workspacePathIdentity("C:\\Projects\\Sovrel", {
      platform: "win32",
      caseSensitivity: "sensitive",
    }).scopeKey,
    workspacePathIdentity("c:\\projects\\sovrel", {
      platform: "win32",
      caseSensitivity: "sensitive",
    }).scopeKey,
  );
  assert.equal(
    workspacePathIdentity("/Work//Sovrel/", {
      platform: "posix",
      caseSensitivity: "insensitive",
    }).scopeKey,
    workspacePathIdentity("/work/sovrel", {
      platform: "posix",
      caseSensitivity: "insensitive",
    }).scopeKey,
  );
  assert.notEqual(
    workspacePathIdentity("/Work/Sovrel", {
      platform: "posix",
      caseSensitivity: "sensitive",
    }).scopeKey,
    workspacePathIdentity("/work/sovrel", {
      platform: "posix",
      caseSensitivity: "sensitive",
    }).scopeKey,
  );
  assert.notEqual(
    workspacePathIdentity("C:\\Projects\\Sovrel", {
      platform: "unknown",
      caseSensitivity: "unknown",
    }).scopeKey,
    workspacePathIdentity("c:/projects/sovrel", {
      platform: "unknown",
      caseSensitivity: "unknown",
    }).scopeKey,
  );
  assert.equal(
    workspacePathIdentity("C:\\Projects\\Sovrel", {
      platform: "win32",
      caseSensitivity: "unknown",
    }).scopeKey,
    workspacePathIdentity("C:/Projects/Sovrel/", {
      platform: "win32",
      caseSensitivity: "unknown",
    }).scopeKey,
  );
  assert.notEqual(
    workspacePathIdentity("C:\\Projects\\Sovrel", {
      platform: "win32",
      caseSensitivity: "unknown",
    }).scopeKey,
    workspacePathIdentity("c:\\projects\\sovrel", {
      platform: "win32",
      caseSensitivity: "unknown",
    }).scopeKey,
  );
  const identity = workspacePathIdentity("/srv/sovrel", {
    platform: "posix",
    caseSensitivity: "sensitive",
  });
  assert.notEqual(
    workspacePathIdentityKey("host-a", identity),
    workspacePathIdentityKey("host-b", identity),
  );
});

test("reconciliation preserves unknown-platform and unknown-case variants", () => {
  const userId = createFixtureUser("unknown-semantics");
  const unknownPlatform = insertFixtureHost(userId, "unknown-platform", {
    name: "Unreported Host",
    kind: "ssh",
  });
  const platformA = insertFixtureWorkspace(
    userId,
    unknownPlatform.id,
    "unknown-platform-a",
    "C:\\Projects\\UnknownPlatform",
    { legacyRaw: true },
  );
  const platformB = insertFixtureWorkspace(
    userId,
    unknownPlatform.id,
    "unknown-platform-b",
    "c:/projects/unknownplatform/",
    { legacyRaw: true },
  );
  assert.equal(
    reconcileWorkspaceIdentities(db, {
      userId,
      hostId: unknownPlatform.id,
    }).reconciledGroups,
    0,
  );
  assert.ok(getWorkspace(userId, platformA.id));
  assert.ok(getWorkspace(userId, platformB.id));

  const unknownCase = insertFixtureHost(userId, "unknown-case", {
    name: "Windows with unreported case semantics",
    kind: "ssh",
    platform: "win32",
  });
  const caseA = insertFixtureWorkspace(
    userId,
    unknownCase.id,
    "unknown-case-a",
    "C:\\Projects\\UnknownCase",
    { legacyRaw: true },
  );
  const caseB = insertFixtureWorkspace(
    userId,
    unknownCase.id,
    "unknown-case-b",
    "c:\\projects\\unknowncase",
    { legacyRaw: true },
  );
  assert.equal(
    reconcileWorkspaceIdentities(db, {
      userId,
      hostId: unknownCase.id,
    }).reconciledGroups,
    0,
  );
  assert.ok(getWorkspace(userId, caseA.id));
  assert.ok(getWorkspace(userId, caseB.id));
});

test("canonical lookup reuses one Host binding without crossing Hosts", () => {
  const userId = createFixtureUser("lookup");
  const config: HostConfig = {
    name: "Windows",
    kind: "local",
    platform: "win32",
    caseSensitivity: "insensitive",
  };
  const hostA = insertFixtureHost(userId, "a", config);
  const hostB = insertFixtureHost(userId, "b", { ...config, name: "Windows SSH", kind: "ssh" });
  const workspaceA = insertFixtureWorkspace(userId, hostA.id, "a", "C:\\Projects\\Repo");
  const workspaceB = insertFixtureWorkspace(userId, hostB.id, "b", "C:\\Projects\\Repo");

  const found = findWorkspaceByCanonicalPath(userId, hostA, "c:/projects/repo/");
  assert.equal(found?.id, workspaceA.id);
  assert.equal(found?.hostId, hostA.id);
  assert.notEqual(found?.id, workspaceB.id);
  assert.equal(findWorkspaceByCanonicalPath(userId, hostB, "c:/projects/repo/")?.id, workspaceB.id);
  const reused = insertWorkspaceIfMissing({
    id: "workspace-identity-canonical-reuse",
    userId,
    projectId: null,
    hostId: hostA.id,
    cwd: "c:/projects/repo/",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  assert.equal(reused.created, false);
  assert.equal(reused.workspace.id, workspaceA.id);
  assert.throws(
    () =>
      insertWorkspace({
        id: "workspace-identity-strict-conflict",
        userId,
        projectId: null,
        hostId: hostA.id,
        cwd: "c:/projects/repo/",
        branch: null,
        kind: "checkout",
        parentWorkspaceId: null,
      }),
    (error: unknown) =>
      error instanceof WorkspacePathConflictError &&
      error.existingWorkspaceId === workspaceA.id,
  );

  const hostWithoutReportedSemantics = insertFixtureHost(userId, "unreported", {
    name: "Windows SSH pending probe",
    kind: "ssh",
  });
  const verifiedLater = insertFixtureWorkspace(
    userId,
    hostWithoutReportedSemantics.id,
    "verified-later",
    "C:\\Projects\\Later",
  );
  savePathMapping({
    userId,
    hostId: hostWithoutReportedSemantics.id,
    workspaceId: verifiedLater.id,
    localRoot: null,
    hostRoot: "C:\\Projects\\Later",
    state: "verified",
    platform: "win32",
    caseSensitivity: "insensitive",
    homePath: null,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  assert.equal(
    findWorkspaceByCanonicalPath(
      userId,
      hostWithoutReportedSemantics,
      "c:/projects/later/",
    )?.id,
    verifiedLater.id,
  );
});

test("every production Workspace creation path uses the canonical upsert", () => {
  const sourceRoot = path.resolve(import.meta.dirname, "..", "src");
  const files: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory)) {
      const absolute = path.join(directory, entry);
      if (statSync(absolute).isDirectory()) visit(absolute);
      else if (entry.endsWith(".ts")) files.push(absolute);
    }
  };
  visit(sourceRoot);
  const rawInsertCallers = files
    .filter((file) => path.basename(file) !== "hosts.ts")
    .filter((file) => /\binsertWorkspace\s*\(/.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(sourceRoot, file).replaceAll("\\", "/"));
  assert.deepEqual(rawInsertCallers, []);
  const rawSqlWriters = files
    .filter((file) => path.basename(file) !== "hosts.ts")
    .filter((file) => /INSERT\s+INTO\s+workspaces\b/i.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(sourceRoot, file).replaceAll("\\", "/"));
  assert.deepEqual(rawSqlWriters, []);
});

test("migration moves session and media references before removing a duplicate", () => {
  const userId = createFixtureUser("migration");
  const host = insertFixtureHost(userId, "migration", {
    name: "Windows",
    kind: "local",
    platform: "win32",
    caseSensitivity: "insensitive",
  });
  const project = insertProject(userId, "workspace-identity-project", "Identity project");
  const plain = insertFixtureWorkspace(
    userId,
    host.id,
    "plain",
    "C:\\Projects\\Legacy\\",
    { projectId: project.id, legacyRaw: true },
  );
  const verified = insertFixtureWorkspace(
    userId,
    host.id,
    "verified",
    "c:/projects/legacy",
    { legacyRaw: true },
  );
  savePathMapping({
    userId,
    hostId: host.id,
    workspaceId: verified.id,
    localRoot: "C:\\Projects\\Legacy",
    hostRoot: "C:\\Projects\\Legacy",
    state: "verified",
    platform: "win32",
    caseSensitivity: "insensitive",
    homePath: null,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  const child = insertFixtureWorkspace(
    userId,
    host.id,
    "child",
    "C:\\Projects\\Legacy-worktree",
    { parentWorkspaceId: plain.id, kind: "worktree" },
  );
  const now = Date.now();
  db.prepare(
    `INSERT INTO conversation_side_chats
      (id, user_id, parent_conversation_id, child_conversation_id, provider, host_id,
       workspace_id, fork_kind, storage, requested_storage, storage_downgraded,
       boundary_json, status, permission, created_at, updated_at, closed_at)
     VALUES (?, ?, ?, NULL, 'codex', ?, ?, 'native', 'persistent', 'persistent', 0,
             '{}', 'ready', 'readonly', ?, ?, NULL)`,
  ).run("identity-side-chat", userId, "parent-conversation", host.id, plain.id, now, now);
  db.prepare(
    `INSERT INTO media_refs
      (token, user_id, host_id, scope, workspace_id, path, kind, created_at, expires_at)
     VALUES (?, ?, ?, 'upload', ?, ?, 'file', ?, ?)`,
  ).run("identity-media", userId, host.id, plain.id, "/tmp/sanitized.png", now, now + 60_000);

  const result = reconcileWorkspaceIdentities(db, { userId, hostId: host.id });
  assert.equal(result.reconciledGroups, 1);
  assert.equal(result.conflicts.length, 0);
  assert.equal(getWorkspace(userId, plain.id), null);
  assert.equal(getWorkspace(userId, verified.id)?.projectId, project.id);
  assert.equal(getPathMappingForWorkspace(userId, verified.id)?.state, "verified");
  assert.equal(getWorkspace(userId, child.id)?.parentWorkspaceId, verified.id);
  assert.equal(
    (
      db
        .prepare("SELECT workspace_id FROM conversation_side_chats WHERE id = ?")
        .get("identity-side-chat") as { workspace_id: string }
    ).workspace_id,
    verified.id,
  );
  assert.equal(
    (
      db.prepare("SELECT workspace_id FROM media_refs WHERE token = ?").get("identity-media") as {
        workspace_id: string;
      }
    ).workspace_id,
    verified.id,
  );
  assert.equal(
    listWorkspaces(userId).filter((workspace) => workspace.hostId === host.id).length,
    2,
    "one canonical duplicate and its child should remain",
  );

  const reopened = new DatabaseSync(path.join(dataDir, "hub.db"));
  try {
    assert.equal(
      reconcileWorkspaceIdentities(reopened, { userId, hostId: host.id }).reconciledGroups,
      0,
    );
  } finally {
    reopened.close();
  }
});

test("migration groups both cwd and verified hostRoot aliases", () => {
  const userId = createFixtureUser("alias-migration");
  const host = insertFixtureHost(userId, "alias-migration", {
    name: "Windows before probe",
    kind: "ssh",
  });
  const cwdOnly = insertFixtureWorkspace(
    userId,
    host.id,
    "alias-cwd",
    "C:\\Projects\\AliasedRoot",
    { legacyRaw: true },
  );
  const mappedAlias = insertFixtureWorkspace(
    userId,
    host.id,
    "alias-mapped",
    "D:\\LinkToRoot",
    { legacyRaw: true },
  );
  savePathMapping({
    userId,
    hostId: host.id,
    workspaceId: mappedAlias.id,
    localRoot: null,
    hostRoot: "C:\\Projects\\AliasedRoot",
    state: "verified",
    platform: "win32",
    caseSensitivity: "insensitive",
    homePath: null,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });

  const result = reconcileWorkspaceIdentities(db, { userId, hostId: host.id });
  assert.equal(result.reconciledGroups, 1);
  assert.equal(getWorkspace(userId, cwdOnly.id), null);
  assert.equal(getWorkspace(userId, mappedAlias.id)?.hostId, host.id);
  assert.equal(getPathMappingForWorkspace(userId, mappedAlias.id)?.hostRoot, "C:\\Projects\\AliasedRoot");
});

test("failed reference reconciliation is persisted in the audit result", () => {
  const userId = createFixtureUser("failed-reference");
  const host = insertFixtureHost(userId, "failed-reference", {
    name: "Windows",
    kind: "local",
    platform: "win32",
    caseSensitivity: "insensitive",
  });
  const first = insertFixtureWorkspace(userId, host.id, "ref-a", "C:\\Projects\\RefConflict", {
    legacyRaw: true,
  });
  const second = insertFixtureWorkspace(userId, host.id, "ref-b", "c:/projects/refconflict", {
    legacyRaw: true,
  });
  db.exec(`
    CREATE TABLE IF NOT EXISTS issue439_reference_unique (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      label TEXT NOT NULL,
      UNIQUE (user_id, workspace_id, label)
    )
  `);
  db.prepare(
    `INSERT INTO issue439_reference_unique (id, user_id, workspace_id, label)
     VALUES (?, ?, ?, 'same-label')`,
  ).run("issue439-ref-row-a", userId, first.id);
  db.prepare(
    `INSERT INTO issue439_reference_unique (id, user_id, workspace_id, label)
     VALUES (?, ?, ?, 'same-label')`,
  ).run("issue439-ref-row-b", userId, second.id);

  const result = reconcileWorkspaceIdentities(db, { userId, hostId: host.id });
  assert.equal(result.reconciledGroups, 0);
  assert.ok(result.conflicts.some((conflict) => conflict.reasons.includes("reference_conflict")));
  assert.ok(getWorkspace(userId, first.id));
  assert.ok(getWorkspace(userId, second.id));
  const audit = auditWorkspaceIdentities(db, userId).find(
    (group) => group.kind === "same_host_duplicate",
  );
  assert.equal(audit?.autoMergeAllowed, false);
  assert.ok(audit?.conflictReasons.includes("previous_reference_conflict"));
});

test("conflicting project owners are reported instead of auto-merged", () => {
  const userId = createFixtureUser("conflict");
  const host = insertFixtureHost(userId, "conflict", {
    name: "Linux",
    kind: "ssh",
    platform: "posix",
    caseSensitivity: "insensitive",
  });
  const projectA = insertProject(userId, "workspace-identity-project-a", "Project A");
  const projectB = insertProject(userId, "workspace-identity-project-b", "Project B");
  const first = insertFixtureWorkspace(userId, host.id, "conflict-a", "/work/Repo", {
    projectId: projectA.id,
    legacyRaw: true,
  });
  const second = insertFixtureWorkspace(userId, host.id, "conflict-b", "/work/repo/", {
    projectId: projectB.id,
    legacyRaw: true,
  });

  const result = reconcileWorkspaceIdentities(db, { userId, hostId: host.id });
  assert.equal(result.reconciledGroups, 0);
  assert.ok(result.conflicts.some((conflict) => conflict.reasons.includes("project_conflict")));
  assert.ok(getWorkspace(userId, first.id));
  assert.ok(getWorkspace(userId, second.id));
  const audit = auditWorkspaceIdentities(db, userId).find(
    (group) => group.kind === "same_host_duplicate",
  );
  assert.equal(audit?.autoMergeAllowed, false);
});

test("Workspace cleanup rejects stale snapshots and preserves durable references", () => {
  const userId = createFixtureUser("cleanup");
  const config: HostConfig = {
    name: "Windows",
    kind: "local",
    platform: "win32",
    caseSensitivity: "insensitive",
  };
  const host = insertFixtureHost(userId, "cleanup", config);
  const otherHost = insertFixtureHost(userId, "cleanup-other", { ...config, name: "Other Host" });
  const project = insertProject(userId, "issue439-cleanup-project", "Cleanup project");
  const source = insertFixtureWorkspace(
    userId,
    host.id,
    "cleanup-source",
    "D:\\SourceAlias\\CleanupRoot",
    { projectId: project.id },
  );
  const target = insertFixtureWorkspace(
    userId,
    host.id,
    "cleanup-target",
    "E:\\TargetAlias\\CleanupRoot",
  );
  const verifiedRoot = "C:\\Projects\\CleanupRoot";
  for (const workspace of [source, target]) {
    savePathMapping({
      userId,
      hostId: host.id,
      workspaceId: workspace.id,
      localRoot: null,
      hostRoot: verifiedRoot,
      state: "verified",
      platform: "win32",
      caseSensitivity: "insensitive",
      homePath: null,
      verifiedAt: Date.now(),
      errorCode: null,
      error: null,
    });
  }
  const otherHostTarget = insertFixtureWorkspace(
    userId,
    otherHost.id,
    "cleanup-other-target",
    "C:\\Projects\\CleanupRoot",
  );
  const unrelatedTarget = insertFixtureWorkspace(
    userId,
    host.id,
    "cleanup-unrelated",
    "F:\\Unrelated",
  );
  savePathMapping({
    userId,
    hostId: host.id,
    workspaceId: unrelatedTarget.id,
    localRoot: null,
    hostRoot: "F:\\DifferentRoot",
    state: "verified",
    platform: "win32",
    caseSensitivity: "insensitive",
    homePath: null,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  const otherProject = insertProject(
    userId,
    "issue439-cleanup-other-project",
    "Other project",
  );
  const projectConflictTarget = insertFixtureWorkspace(
    userId,
    host.id,
    "cleanup-project-conflict",
    "G:\\OtherProjectAlias",
    { projectId: otherProject.id },
  );
  savePathMapping({
    userId,
    hostId: host.id,
    workspaceId: projectConflictTarget.id,
    localRoot: null,
    hostRoot: verifiedRoot,
    state: "verified",
    platform: "win32",
    caseSensitivity: "insensitive",
    homePath: null,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  const child = insertFixtureWorkspace(
    userId,
    host.id,
    "cleanup-child",
    "C:\\Projects\\CleanupSource-worktree",
    { parentWorkspaceId: source.id, kind: "worktree" },
  );
  const now = Date.now();
  db.prepare(
    `INSERT INTO conversation_side_chats
      (id, user_id, parent_conversation_id, child_conversation_id, provider, host_id,
       workspace_id, fork_kind, storage, requested_storage, storage_downgraded,
       boundary_json, status, permission, created_at, updated_at, closed_at)
     VALUES (?, ?, ?, NULL, 'codex', ?, ?, 'native', 'persistent', 'persistent', 0,
             '{}', 'ready', 'readonly', ?, ?, NULL)`,
  ).run("issue439-cleanup-side-chat", userId, "parent-cleanup", host.id, source.id, now, now);
  const insertMedia = (token: string, pathname: string) => {
    db.prepare(
      `INSERT INTO media_refs
        (token, user_id, host_id, scope, workspace_id, path, kind, created_at, expires_at)
       VALUES (?, ?, ?, 'upload', ?, ?, 'file', ?, ?)`,
    ).run(token, userId, host.id, source.id, pathname, now, now + 60_000);
  };
  insertMedia("issue439-cleanup-media-a", "/tmp/issue439-a.png");

  const agent = insertAgent(
    userId,
    "issue439-cleanup-agent",
    "Cleanup source agent",
    "sanitized-token-hash",
  );
  db.prepare(
    `INSERT INTO delegations
      (id, user_id, source_agent_id, source_host_id, source_session_id,
       target_provider, target_host_id, target_workspace_id, target_workspace_root,
       task_prompt, permission, acceptance_commands, status, timeout_seconds,
       expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, 'codex', ?, ?, ?, '', 'readonly', '[]', 'planned',
             60, ?, ?, ?)`,
  ).run(
    "issue439-cleanup-delegation",
    userId,
    agent.id,
    host.id,
    host.id,
    source.id,
    "D:\\SourceAlias\\CleanupRoot",
    now + 60_000,
    now,
    now,
  );
  db.prepare(
    `INSERT INTO conversation_state
      (user_id, conversation_id, provider, host_id, native_id, archived, last_read_at,
       marked_unread, tags, promoted_at, promoted_workspace_id, promoted_project_id, updated_at)
     VALUES (?, ?, 'codex', ?, ?, 0, 0, 0, '[]', ?, ?, ?, ?)`,
  ).run(
    userId,
    "issue439-cleanup-conversation",
    host.id,
    "issue439-cleanup-native",
    now,
    source.id,
    project.id,
    now,
  );
  db.prepare(
    `INSERT INTO delegation_runtime_runs
      (execution_id, user_id, delegation_id, provider_id, host_id, workspace_id,
       state, created_at, updated_at)
     VALUES (?, ?, ?, 'codex', ?, ?, 'queued', ?, ?)`,
  ).run(
    "issue439-cleanup-runtime",
    userId,
    "issue439-cleanup-delegation",
    host.id,
    source.id,
    now,
    now,
  );
  db.prepare(
    `INSERT INTO conversation_forks
      (id, user_id, source_conversation_id, source_provider, source_host_id,
       source_native_id, source_title, target_provider, target_host_id,
       target_workspace_id, kind, state, created_at, updated_at)
     VALUES (?, ?, ?, 'codex', ?, ?, 'Cleanup fork', 'codex', ?, ?, 'native',
             'ready', ?, ?)`,
  ).run(
    "issue439-cleanup-fork",
    userId,
    "source-cleanup-conversation",
    host.id,
    "source-cleanup-native",
    host.id,
    source.id,
    now,
    now,
  );

  const initial = workspaceReferenceSnapshot(db, userId, source.id);
  assert.ok(initial);
  assert.equal(initial.requiresResolution, true);
  const rejected = resolveWorkspaceDeletion(userId, source.id, {});
  assert.equal(rejected.kind, "rejected");
  assert.ok(getWorkspace(userId, source.id));
  assert.throws(
    () => deleteWorkspace(userId, source.id),
    WorkspaceReferenceError,
    "the low-level delete must also refuse durable references",
  );

  insertMedia("issue439-cleanup-media-b", "/tmp/issue439-b.png");
  const stale = resolveWorkspaceDeletion(userId, source.id, {
    confirm: true,
    expectedFingerprint: initial.fingerprint,
    reparentToWorkspaceId: target.id,
  });
  assert.equal(stale.kind, "stale");
  assert.ok(getWorkspace(userId, source.id));
  assert.equal(
    (
      db.prepare("SELECT workspace_id FROM media_refs WHERE token = ?").get(
        "issue439-cleanup-media-b",
      ) as { workspace_id: string }
    ).workspace_id,
    source.id,
  );

  const current = workspaceReferenceSnapshot(db, userId, source.id);
  assert.ok(current);
  assert.notEqual(current.fingerprint, initial.fingerprint);
  const wrongHost = resolveWorkspaceDeletion(userId, source.id, {
    confirm: true,
    expectedFingerprint: current.fingerprint,
    reparentToWorkspaceId: otherHostTarget.id,
  });
  assert.equal(wrongHost.kind, "target_host_mismatch");
  assert.ok(getWorkspace(userId, source.id));

  savePathMapping({
    userId,
    hostId: host.id,
    workspaceId: source.id,
    localRoot: null,
    hostRoot: verifiedRoot,
    state: "verified",
    platform: "win32",
    caseSensitivity: "insensitive",
    homePath: null,
    verifiedAt: Date.now() + 1_000,
    errorCode: null,
    error: null,
  });
  const staleMapping = resolveWorkspaceDeletion(userId, source.id, {
    confirm: true,
    expectedFingerprint: current.fingerprint,
    reparentToWorkspaceId: target.id,
  });
  assert.equal(staleMapping.kind, "stale");
  assert.ok(getWorkspace(userId, source.id));

  const refreshed = workspaceReferenceSnapshot(db, userId, source.id);
  assert.ok(refreshed);
  assert.notEqual(refreshed.fingerprint, current.fingerprint);
  const eligibleTargets = workspaceReparentTargetIds(db, userId, source.id);
  assert.ok(eligibleTargets.includes(target.id));
  assert.equal(eligibleTargets.includes(unrelatedTarget.id), false);
  assert.equal(eligibleTargets.includes(projectConflictTarget.id), false);
  assert.throws(
    () =>
      resolveWorkspaceDeletion(userId, source.id, {
        confirm: true,
        expectedFingerprint: refreshed.fingerprint,
        reparentToWorkspaceId: unrelatedTarget.id,
      }),
    (error: unknown) =>
      error instanceof WorkspaceReferenceError &&
      error.code === "reparent_target_not_canonical",
  );
  assert.throws(
    () =>
      resolveWorkspaceDeletion(userId, source.id, {
        confirm: true,
        expectedFingerprint: refreshed.fingerprint,
        reparentToWorkspaceId: projectConflictTarget.id,
      }),
    (error: unknown) =>
      error instanceof WorkspaceReferenceError &&
      error.code === "reparent_project_conflict",
  );

  const applied = resolveWorkspaceDeletion(userId, source.id, {
    confirm: true,
    expectedFingerprint: refreshed.fingerprint,
    reparentToWorkspaceId: target.id,
  });
  assert.equal(applied.kind, "reparented");
  assert.equal(getWorkspace(userId, source.id), null);
  assert.equal(getWorkspace(userId, child.id)?.parentWorkspaceId, target.id);
  assert.equal(
    (
      db.prepare("SELECT workspace_id FROM conversation_side_chats WHERE id = ?").get(
        "issue439-cleanup-side-chat",
      ) as { workspace_id: string }
    ).workspace_id,
    target.id,
  );
  assert.equal(
    (
      db.prepare("SELECT target_workspace_root FROM delegations WHERE id = ?").get(
        "issue439-cleanup-delegation",
      ) as { target_workspace_root: string }
    ).target_workspace_root,
    verifiedRoot,
  );
  assert.equal(
    (
      db.prepare("SELECT target_workspace_id FROM delegations WHERE id = ?").get(
        "issue439-cleanup-delegation",
      ) as { target_workspace_id: string }
    ).target_workspace_id,
    target.id,
  );
  const promoted = db
    .prepare(
      `SELECT promoted_workspace_id, promoted_project_id
       FROM conversation_state
       WHERE user_id = ? AND conversation_id = ?`,
    )
    .get(userId, "issue439-cleanup-conversation") as {
    promoted_workspace_id: string;
    promoted_project_id: string;
  };
  assert.equal(promoted.promoted_workspace_id, target.id);
  assert.equal(promoted.promoted_project_id, project.id);
  assert.equal(getWorkspace(userId, target.id)?.projectId, project.id);
  assert.equal(
    (
      db.prepare("SELECT workspace_id FROM delegation_runtime_runs WHERE execution_id = ?").get(
        "issue439-cleanup-runtime",
      ) as { workspace_id: string }
    ).workspace_id,
    target.id,
  );
  assert.equal(
    (
      db.prepare("SELECT target_workspace_id FROM conversation_forks WHERE id = ?").get(
        "issue439-cleanup-fork",
      ) as { target_workspace_id: string }
    ).target_workspace_id,
    target.id,
  );
  const mediaWorkspaces = db
    .prepare(
      `SELECT workspace_id FROM media_refs
       WHERE token IN ('issue439-cleanup-media-a', 'issue439-cleanup-media-b')
       ORDER BY token`,
    )
    .all() as Array<{ workspace_id: string }>;
  assert.deepEqual(
    mediaWorkspaces.map((row) => row.workspace_id),
    [target.id, target.id],
    "both durable media references must survive explicit reparenting",
  );

  const referenceFree = insertFixtureWorkspace(
    userId,
    host.id,
    "reference-free",
    "C:\\Projects\\ReferenceFree",
  );
  assert.equal(resolveWorkspaceDeletion(userId, referenceFree.id, {}).kind, "deleted");
  assert.equal(getWorkspace(userId, referenceFree.id), null);
});

test("delete-impact fingerprint changes when the Host revision changes", () => {
  const userId = createFixtureUser("cleanup-host-revision");
  const config: HostConfig = {
    name: "Windows before revision",
    kind: "local",
    platform: "win32",
    caseSensitivity: "insensitive",
  };
  const host = insertFixtureHost(userId, "cleanup-host-revision", config);
  const workspace = insertFixtureWorkspace(
    userId,
    host.id,
    "cleanup-host-revision",
    "C:\\Projects\\HostRevision",
  );
  savePathMapping({
    userId,
    hostId: host.id,
    workspaceId: workspace.id,
    localRoot: "C:\\Projects\\HostRevision",
    hostRoot: "C:\\Projects\\HostRevision",
    state: "verified",
    platform: "win32",
    caseSensitivity: "insensitive",
    homePath: null,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  db.prepare(
    `INSERT INTO media_refs
      (token, user_id, host_id, scope, workspace_id, path, kind, created_at, expires_at)
     VALUES (?, ?, ?, 'workspace', ?, ?, 'file', ?, ?)`,
  ).run(
    "issue439-host-revision-media",
    userId,
    host.id,
    workspace.id,
    "C:\\Projects\\HostRevision\\image.png",
    Date.now(),
    Date.now() + 60_000,
  );
  const before = workspaceReferenceSnapshot(db, userId, workspace.id);
  assert.ok(before);
  updateHost(userId, host.id, { ...config, name: "Windows after revision" });
  const after = workspaceReferenceSnapshot(db, userId, workspace.id);
  assert.ok(after);
  assert.notEqual(after.fingerprint, before.fingerprint);
  assert.equal(
    resolveWorkspaceDeletion(userId, workspace.id, {
      confirm: true,
      expectedFingerprint: before.fingerprint,
      reparentToWorkspaceId: workspace.id,
    }).kind,
    "stale",
  );
});

test("verification commit rolls back mapping, media, and Host semantics together", () => {
  const userId = createFixtureUser("verification-rollback");
  const host = insertFixtureHost(userId, "verification-rollback", {
    name: "Windows",
    kind: "local",
    platform: "win32",
    caseSensitivity: "sensitive",
    homePath: "C:\\Users\\old",
  });
  const workspace = insertFixtureWorkspace(
    userId,
    host.id,
    "verification-rollback",
    "C:\\Projects\\Verify",
  );
  const mappingBefore = savePathMapping({
    userId,
    hostId: host.id,
    workspaceId: workspace.id,
    localRoot: "C:\\OldRoot",
    hostRoot: "C:\\OldRoot",
    state: "verified",
    platform: "win32",
    caseSensitivity: "sensitive",
    homePath: "C:\\Users\\old",
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  const now = Date.now();
  db.prepare(
    `INSERT INTO media_refs
      (token, user_id, host_id, scope, workspace_id, path, kind, created_at, expires_at)
     VALUES (?, ?, ?, 'workspace', ?, ?, 'file', ?, ?)`,
  ).run(
    "issue439-verification-media",
    userId,
    host.id,
    workspace.id,
    "C:\\OldRoot\\image.png",
    now,
    now + 60_000,
  );
  db.exec(`
    CREATE TRIGGER issue439_abort_verification_host
    BEFORE UPDATE ON hosts
    WHEN OLD.id = '${host.id}'
    BEGIN
      SELECT RAISE(ABORT, 'planned verification rollback');
    END
  `);
  try {
    assert.throws(() =>
      commitVerifiedPathReport(
        userId,
        host,
        workspace,
        {
          hostRoot: "C:\\NewRoot",
          platform: "win32",
          caseSensitivity: "insensitive",
          homePath: "C:\\Users\\new",
        },
        mappingBefore,
        host.updatedAt,
      ),
    );
  } finally {
    db.exec("DROP TRIGGER IF EXISTS issue439_abort_verification_host");
  }
  assert.equal(getPathMappingForWorkspace(userId, workspace.id)?.hostRoot, "C:\\OldRoot");
  assert.equal(getHost(userId, host.id)?.config.caseSensitivity, "sensitive");
  assert.equal(
    (
      db
        .prepare("SELECT COUNT(*) AS count FROM media_refs WHERE token = ?")
        .get("issue439-verification-media") as { count: number }
    ).count,
    1,
  );
});

test("verification commit reconciles duplicates after persisting Host semantics", () => {
  const userId = createFixtureUser("verification-reconcile");
  const host = insertFixtureHost(userId, "verification-reconcile", {
    name: "Windows before verification",
    kind: "local",
  });
  const first = insertFixtureWorkspace(
    userId,
    host.id,
    "verification-reconcile-a",
    "C:\\Projects\\Verified",
    { legacyRaw: true },
  );
  const second = insertFixtureWorkspace(
    userId,
    host.id,
    "verification-reconcile-b",
    "c:/projects/verified",
    { legacyRaw: true },
  );
  const commit = commitVerifiedPathReport(
    userId,
    host,
    second,
    {
      hostRoot: "C:\\Projects\\Verified",
      platform: "win32",
      caseSensitivity: "insensitive",
      homePath: null,
    },
    null,
    host.updatedAt,
  );
  assert.equal(commit.conflict, false);
  assert.equal(getWorkspace(userId, first.id), null);
  assert.equal(getWorkspace(userId, second.id)?.id, second.id);
  assert.equal(getHost(userId, host.id)?.config.caseSensitivity, "insensitive");
});

test("verification commit returns the surviving Workspace when its verified row loses reconciliation", () => {
  const userId = createFixtureUser("verification-loser");
  const host = insertFixtureHost(userId, "verification-loser", {
    name: "Windows before loser reconciliation",
    kind: "local",
  });
  const project = insertProject(userId, "issue439-verification-project", "Verification project");
  const winner = insertFixtureWorkspace(
    userId,
    host.id,
    "verification-winner",
    "C:\\Projects\\LoserVerified",
    { projectId: project.id, legacyRaw: true },
  );
  const loser = insertFixtureWorkspace(
    userId,
    host.id,
    "verification-loser",
    "c:/projects/loserverified",
    { legacyRaw: true },
  );
  savePathMapping({
    userId,
    hostId: host.id,
    workspaceId: winner.id,
    localRoot: "C:\\Projects\\LoserVerified",
    hostRoot: "C:\\Projects\\LoserVerified",
    state: "verified",
    platform: "win32",
    caseSensitivity: "insensitive",
    homePath: null,
    verifiedAt: Date.now() - 1_000,
    errorCode: null,
    error: null,
  });

  const committed = commitVerifiedPathReport(
    userId,
    host,
    loser,
    {
      hostRoot: "C:\\Projects\\LoserVerified",
      platform: "win32",
      caseSensitivity: "insensitive",
      homePath: null,
    },
    null,
    host.updatedAt,
  );
  assert.equal(committed.conflict, false);
  if (committed.conflict) return;
  assert.equal(committed.workspace.id, winner.id);
  assert.equal(committed.mapping.workspaceId, winner.id);
  assert.equal(committed.mapping.state, "verified");
  assert.equal(getWorkspace(userId, loser.id), null);
  assert.equal(getPathMappingForWorkspace(userId, loser.id), null);
  assert.equal(getPathMappingForWorkspace(userId, winner.id)?.id, committed.mapping.id);
});

test("shared Workspace payload keeps worktree responses on the documented contract", () => {
  const userId = createFixtureUser("payload");
  const host = insertFixtureHost(userId, "payload", {
    name: "Worktree Host",
    kind: "ssh",
    platform: "posix",
    caseSensitivity: "sensitive",
  });
  const workspace = insertFixtureWorkspace(
    userId,
    host.id,
    "payload-worktree",
    "/srv/worktree",
    { kind: "worktree" },
  );
  const payload = publicWorkspaceWithMapping(workspace, null) as Record<string, unknown>;
  assert.equal(payload.hostName, "Worktree Host");
  assert.equal(payload.hostKind, "ssh");
  assert.equal(payload.kind, "worktree");

  const gitRoute = readFileSync(
    path.resolve(import.meta.dirname, "..", "src", "routes", "git.ts"),
    "utf8",
  );
  assert.match(gitRoute, /publicWorkspaceWithMapping\(/);
  assert.doesNotMatch(gitRoute, /function publicWorkspacePayload/);
});

test("same root on different Hosts is diagnostic-only", () => {
  const userId = createFixtureUser("cross-host");
  const config: HostConfig = {
    name: "Windows",
    kind: "ssh",
    platform: "win32",
    caseSensitivity: "insensitive",
  };
  const hostA = insertFixtureHost(userId, "cross-a", config);
  const hostB = insertFixtureHost(userId, "cross-b", { ...config, name: "Windows second" });
  const first = insertFixtureWorkspace(userId, hostA.id, "cross-a", "C:\\Work\\Shared");
  const second = insertFixtureWorkspace(userId, hostB.id, "cross-b", "c:/work/shared/");

  const result = reconcileWorkspaceIdentities(db, { userId });
  assert.equal(result.reconciledGroups, 0);
  assert.ok(getWorkspace(userId, first.id));
  assert.ok(getWorkspace(userId, second.id));
  const audit = auditWorkspaceIdentities(db, userId).find(
    (group) => group.kind === "cross_host_match",
  );
  assert.equal(audit?.autoMergeAllowed, false);
  assert.deepEqual(new Set(audit?.hostIds), new Set([hostA.id, hostB.id]));
});
