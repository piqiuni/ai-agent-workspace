import assert from "node:assert/strict";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "issue-430-workspace-"));
process.env.CODEX_HUB_DATA = temp;

const {
  db,
  createUser,
  getPathMappingForWorkspace,
  insertHost,
  insertProject,
  insertWorkspace,
  listWorkspaces,
  savePathMapping,
  WorkspacePathConflictError,
} = await import("../src/db.js");
const { reconcileWorkspaceIdentities } = await import(
  "../src/db/workspaceIdentityMigration.js"
);
const { canonicalWorkspacePathIdentity } = await import(
  "../src/workspacePathIdentity.js"
);
const { buildWorkspaceVerificationContexts, commitVerifiedPathReport } = await import(
  "../src/workspaceVerification.js"
);
import type { HostConfig, HostRow, WorkspaceRow } from "../src/db.js";

let userCounter = 0;
function newUser(label: string): string {
  userCounter += 1;
  const id = `issue-430-user-${label}-${userCounter}`;
  createUser({
    id,
    username: `${id}-name`,
    passwordHash: "unused",
    role: "admin",
  });
  return id;
}

function host(
  userId: string,
  id: string,
  config: HostConfig,
): HostRow {
  return insertHost(userId, id, config);
}

function workspace(
  userId: string,
  id: string,
  hostId: string,
  cwd: string,
  projectId: string | null = null,
): WorkspaceRow {
  return insertWorkspace({
    id,
    userId,
    projectId,
    hostId,
    cwd,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
}

function mapVerified(
  userId: string,
  hostId: string,
  workspaceId: string,
  hostRoot: string,
): void {
  savePathMapping({
    userId,
    hostId,
    workspaceId,
    localRoot: null,
    hostRoot,
    state: "verified",
    platform: "win32",
    caseSensitivity: "insensitive",
    homePath: null,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
}

test("canonical Host identity rejects slash and case variants of one root", () => {
  const config: HostConfig = {
    name: "Windows build",
    kind: "local",
    platform: "win32",
    caseSensitivity: "insensitive",
  };
  assert.equal(
    canonicalWorkspacePathIdentity("C:\\Projects\\AI创作\\", config),
    canonicalWorkspacePathIdentity("c:/projects/AI创作", config),
  );

  const userId = newUser("duplicate-guard");
  const local = host(userId, "issue-430-host-guard", config);
  const first = workspace(userId, "issue-430-ws-guard-a", local.id, "C:\\Projects\\Repo\\");
  assert.equal(first.hostId, local.id);

  assert.throws(
    () =>
      workspace(
        userId,
        "issue-430-ws-guard-b",
        local.id,
        "c:/projects/repo",
      ),
    (error: unknown) =>
      error instanceof WorkspacePathConflictError &&
      error.existingWorkspaceId === first.id,
  );
  const listed = listWorkspaces(userId).filter((entry) => entry.hostId === local.id);
  assert.deepEqual(listed.map((entry) => entry.id), [first.id]);

  mapVerified(userId, local.id, first.id, "C:\\Projects\\Canonical");
  assert.throws(
    () =>
      workspace(
        userId,
        "issue-430-ws-guard-c",
        local.id,
        "c:/projects/canonical",
      ),
    (error: unknown) =>
      error instanceof WorkspacePathConflictError &&
      error.existingWorkspaceId === first.id,
  );
});

test("legacy duplicate Workspace rows reconcile onto the verified row and keep references", () => {
  const userId = newUser("migration");
  const local = host(userId, "issue-430-host-migration", {
    name: "Legacy Windows",
    kind: "local",
    platform: "win32",
    caseSensitivity: "insensitive",
  });
  const project = insertProject(userId, "issue-430-project-migration", "Migrated");
  const now = Date.now();
  const insertLegacy = (
    id: string,
    cwd: string,
    projectId: string | null,
    kind: "checkout" | "worktree",
  ) => {
    db.prepare(
      `INSERT INTO workspaces
        (id, user_id, project_id, host_id, cwd, branch, kind, parent_workspace_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
    ).run(id, userId, projectId, local.id, cwd, kind, now, now);
  };
  insertLegacy("issue-430-legacy-a", "C:\\Projects\\Legacy\\", project.id, "checkout");
  insertLegacy("issue-430-legacy-b", "c:/projects/legacy", null, "worktree");
  mapVerified(userId, local.id, "issue-430-legacy-b", "C:\\Projects\\Legacy");

  reconcileWorkspaceIdentities(db, { userId, hostId: local.id });
  reconcileWorkspaceIdentities(db, { userId, hostId: local.id });

  const listed = listWorkspaces(userId, project.id);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.id, "issue-430-legacy-b");
  assert.equal(listed[0]?.projectId, project.id);
  assert.equal(getPathMappingForWorkspace(userId, "issue-430-legacy-b")?.state, "verified");
  assert.equal(getPathMappingForWorkspace(userId, "issue-430-legacy-a"), null);
  assert.equal(
    (
      db
        .prepare("SELECT COUNT(*) AS count FROM workspaces WHERE user_id = ?")
        .get(userId) as { count: number }
    ).count,
    1,
  );
});

test("verification context distinguishes cross-Host, conflict, missing, offline and verified states", () => {
  const userId = newUser("context");
  const windowsConfig: HostConfig = {
    name: "win",
    kind: "local",
    platform: "win32",
    caseSensitivity: "insensitive",
  };
  const remoteWindows = host(userId, "issue-430-host-remote", {
    name: "zgca",
    kind: "ssh",
    sshTarget: "zgca.example.test",
    platform: "win32",
    caseSensitivity: "insensitive",
  });
  const local = host(userId, "issue-430-host-local", windowsConfig);

  const sameNameWin = workspace(
    userId,
    "issue-430-same-name-win",
    local.id,
    "C:\\Projects\\AI创作",
  );
  const sameNameRemote = workspace(
    userId,
    "issue-430-same-name-zgca",
    remoteWindows.id,
    "D:\\Work\\AI创作",
  );
  const wrongHost = workspace(
    userId,
    "issue-430-wrong-host",
    local.id,
    "C:\\Shared\\Repo",
  );
  const verifiedHost = workspace(
    userId,
    "issue-430-verified-host",
    remoteWindows.id,
    "c:/shared/repo/",
  );
  mapVerified(userId, remoteWindows.id, verifiedHost.id, "C:\\Shared\\Repo");
  const conflict = workspace(
    userId,
    "issue-430-conflict",
    local.id,
    "C:\\Projects\\Conflict",
  );
  const conflictMapping = savePathMapping({
    userId,
    hostId: remoteWindows.id,
    workspaceId: conflict.id,
    localRoot: null,
    hostRoot: "C:\\Projects\\Conflict",
    state: "verified",
    platform: "win32",
    caseSensitivity: "insensitive",
    homePath: null,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  assert.ok(conflictMapping);

  const missing = workspace(
    userId,
    "issue-430-missing",
    local.id,
    "C:\\Projects\\Missing",
  );
  savePathMapping({
    userId,
    hostId: local.id,
    workspaceId: missing.id,
    localRoot: null,
    hostRoot: null,
    state: "failed",
    platform: "win32",
    caseSensitivity: "insensitive",
    homePath: null,
    verifiedAt: null,
    errorCode: "path_unverified",
    error: "workspace root has not been verified on this Host",
  });
  const offline = workspace(
    userId,
    "issue-430-offline",
    local.id,
    "C:\\Projects\\Offline",
  );
  savePathMapping({
    userId,
    hostId: local.id,
    workspaceId: offline.id,
    localRoot: null,
    hostRoot: null,
    state: "failed",
    platform: "win32",
    caseSensitivity: "insensitive",
    homePath: null,
    verifiedAt: null,
    errorCode: "host_offline",
    error: "host path report failed",
  });
  const toVerify = workspace(
    userId,
    "issue-430-to-verify",
    local.id,
    "C:\\Projects\\Ready",
  );
  const contexts = buildWorkspaceVerificationContexts(userId);
  assert.equal(contexts.get(sameNameWin.id)?.state, "unverified");
  assert.equal(contexts.get(sameNameRemote.id)?.state, "unverified");
  assert.equal(contexts.get(wrongHost.id)?.state, "verified_on_other_host");
  assert.equal(contexts.get(wrongHost.id)?.verifiedHostId, remoteWindows.id);
  assert.equal(contexts.get(verifiedHost.id)?.state, "verified");
  assert.equal(contexts.get(conflict.id)?.state, "mapping_conflict");
  assert.equal(contexts.get(missing.id)?.state, "missing_path");
  assert.equal(contexts.get(offline.id)?.state, "host_offline");

  const localBefore = db
    .prepare("SELECT updated_at FROM hosts WHERE user_id = ? AND id = ?")
    .get(userId, local.id) as { updated_at: number };
  const hostBefore = {
    ...local,
    config: windowsConfig,
    updatedAt: Number(localBefore.updated_at),
  };
  const commit = commitVerifiedPathReport(
    userId,
    hostBefore,
    toVerify,
    {
      hostRoot: "C:\\Projects\\Ready",
      platform: "win32",
      caseSensitivity: "insensitive",
      homePath: null,
    },
    null,
    hostBefore.updatedAt,
  );
  assert.equal(commit.conflict, false);
  assert.equal(buildWorkspaceVerificationContexts(userId).get(toVerify.id)?.state, "verified");
});
