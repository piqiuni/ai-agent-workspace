import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
  findWorkspaceByCanonicalPath,
  getPathMappingForWorkspace,
  getWorkspace,
  insertHost,
  insertProject,
  insertWorkspace,
  listWorkspaces,
  savePathMapping,
} = await import("../src/db.js");
const {
  auditWorkspaceIdentities,
  reconcileWorkspaceIdentities,
} = await import("../src/db/workspaceIdentityMigration.js");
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
  } = {},
) {
  sequence += 1;
  return insertWorkspace({
    id: `workspace-identity-workspace-${label}-${sequence}`,
    userId,
    projectId: input.projectId ?? null,
    hostId,
    cwd,
    branch: null,
    kind: input.kind ?? "checkout",
    parentWorkspaceId: input.parentWorkspaceId ?? null,
  });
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
  const identity = workspacePathIdentity("/srv/sovrel", {
    platform: "posix",
    caseSensitivity: "sensitive",
  });
  assert.notEqual(
    workspacePathIdentityKey("host-a", identity),
    workspacePathIdentityKey("host-b", identity),
  );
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
    { projectId: project.id },
  );
  const verified = insertFixtureWorkspace(
    userId,
    host.id,
    "verified",
    "c:/projects/legacy",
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
  });
  const second = insertFixtureWorkspace(userId, host.id, "conflict-b", "/work/repo/", {
    projectId: projectB.id,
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
