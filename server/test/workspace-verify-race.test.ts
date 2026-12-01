import assert from "node:assert/strict";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

/**
 * Direct fixture for the Workspace verify write-back guard. The bounded Host
 * probe is replaced by "the snapshots were taken, then another writer acted",
 * which is exactly the window a real slow SSH report produces. No server or
 * remote process is started.
 */
const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-verify-race-"));
process.env.CODEX_HUB_DATA = temp;

const {
  db,
  createUser,
  deleteMediaRefsForHost,
  deletePathMappingsForHost,
  getHost,
  getPathMappingForWorkspace,
  getWorkspace,
  insertHost,
  insertWorkspace,
  savePathMapping,
  updateHost,
} = await import("../src/db.js");
const { commitVerifiedPathReport } = await import("../src/workspaceVerification.js");
import type { HostRow, WorkspaceRow } from "../src/db.js";
import type { HostPathReport } from "../src/hostPathReport.js";

const userId = "user-workspace-verify-race";
createUser({ id: userId, username: "verify-race", passwordHash: "unused", role: "admin" });

const platform = process.platform === "win32" ? "win32" : "posix";
const caseSensitivity =
  process.platform === "win32"
    ? "insensitive"
    : process.platform === "darwin"
      ? "unknown"
      : "sensitive";

const report: HostPathReport = {
  hostRoot: temp,
  platform,
  caseSensitivity,
  homePath: null,
};

function fixture(suffix: string): { host: HostRow; workspace: WorkspaceRow } {
  const host = insertHost(userId, `host-verify-race-${suffix}`, {
    name: `verify race ${suffix}`,
    kind: "local",
  });
  const workspace = insertWorkspace({
    id: `workspace-verify-race-${suffix}`,
    userId,
    projectId: null,
    hostId: host.id,
    cwd: temp,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  return { host, workspace };
}

function mediaRefs(workspaceId: string): number {
  return Number(
    db
      .prepare("SELECT COUNT(*) AS count FROM media_refs WHERE workspace_id = ?")
      .get(workspaceId)?.count,
  );
}

function verifiedMapping(hostId: string, workspaceId: string, hostRoot: string) {
  const now = Date.now();
  return savePathMapping({
    userId,
    hostId,
    workspaceId,
    localRoot: null,
    hostRoot,
    state: "verified",
    platform,
    caseSensitivity,
    homePath: null,
    verifiedAt: now,
    errorCode: null,
    error: null,
  });
}

test("a Host edit during the probe blocks the stale success write", () => {
  const { host, workspace } = fixture("host-edit");
  const hostBefore = getHost(userId, host.id)!;
  const mappingBefore = getPathMappingForWorkspace(userId, workspace.id);
  db.prepare(
    `INSERT INTO media_refs
       (token, user_id, host_id, workspace_id, path, kind, created_at, expires_at)
     VALUES (?, ?, ?, ?, '/tmp/verify-race/a.png', 'image', ?, ?)`,
  ).run("token-verify-race", userId, host.id, workspace.id, Date.now(), Date.now() + 3_600_000);

  const edited = updateHost(userId, host.id, {
    ...hostBefore.config,
    name: "edited during probe",
  });
  assert.ok(edited);

  const commit = commitVerifiedPathReport(
    userId,
    hostBefore,
    workspace,
    report,
    mappingBefore,
    hostBefore.updatedAt,
  );
  assert.deepEqual(commit, { conflict: true });
  assert.equal(getPathMappingForWorkspace(userId, workspace.id), null);
  assert.equal(getHost(userId, host.id)?.config.name, "edited during probe");
  assert.equal(mediaRefs(workspace.id), 1);
});

test("a mapping written during the probe is not overwritten by a stale success", () => {
  const { host, workspace } = fixture("mapping-edit");
  const hostBefore = getHost(userId, host.id)!;
  verifiedMapping(host.id, workspace.id, "/seed/root");
  const mappingBefore = getPathMappingForWorkspace(userId, workspace.id);
  assert.ok(mappingBefore);

  verifiedMapping(host.id, workspace.id, "/newer/root");

  const commit = commitVerifiedPathReport(
    userId,
    hostBefore,
    workspace,
    report,
    mappingBefore,
    hostBefore.updatedAt,
  );
  assert.deepEqual(commit, { conflict: true });
  assert.equal(getPathMappingForWorkspace(userId, workspace.id)?.hostRoot, "/newer/root");
});

test("a Workspace removed during the probe blocks the stale success write", () => {
  const { host, workspace } = fixture("workspace-gone");
  const hostBefore = getHost(userId, host.id)!;
  const mappingBefore = getPathMappingForWorkspace(userId, workspace.id);
  db.prepare("DELETE FROM workspaces WHERE id = ?").run(workspace.id);

  const commit = commitVerifiedPathReport(
    userId,
    hostBefore,
    workspace,
    report,
    mappingBefore,
    hostBefore.updatedAt,
  );
  assert.deepEqual(commit, { conflict: true });
  assert.equal(getPathMappingForWorkspace(userId, workspace.id), null);
});

test("a Workspace moved to another Host blocks the stale success write", () => {
  const { host, workspace } = fixture("workspace-moved");
  const otherHost = insertHost(userId, "host-verify-race-moved-to", {
    name: "verify race moved to",
    kind: "local",
  });
  const hostBefore = getHost(userId, host.id)!;
  const mappingBefore = getPathMappingForWorkspace(userId, workspace.id);
  db.prepare("UPDATE workspaces SET host_id = ? WHERE id = ?").run(otherHost.id, workspace.id);

  const commit = commitVerifiedPathReport(
    userId,
    hostBefore,
    workspace,
    report,
    mappingBefore,
    hostBefore.updatedAt,
  );
  assert.deepEqual(commit, { conflict: true });
  assert.equal(getPathMappingForWorkspace(userId, workspace.id), null);
  assert.equal(getWorkspace(userId, workspace.id)?.hostId, otherHost.id);
});

test("a Workspace cwd change during the probe blocks the stale success write", () => {
  const { host, workspace } = fixture("workspace-cwd");
  const hostBefore = getHost(userId, host.id)!;
  const mappingBefore = getPathMappingForWorkspace(userId, workspace.id);
  const movedCwd = path.join(temp, "moved-root");
  db.prepare("UPDATE workspaces SET cwd = ? WHERE id = ?").run(movedCwd, workspace.id);

  const commit = commitVerifiedPathReport(
    userId,
    hostBefore,
    workspace,
    report,
    mappingBefore,
    hostBefore.updatedAt,
  );
  assert.deepEqual(commit, { conflict: true });
  assert.equal(getPathMappingForWorkspace(userId, workspace.id), null);
  assert.equal(getWorkspace(userId, workspace.id)?.cwd, movedCwd);
});

test("a Host disabled during the probe blocks the stale success write", () => {
  const { host, workspace } = fixture("host-disabled");
  const hostBefore = getHost(userId, host.id)!;
  const mappingBefore = verifiedMapping(host.id, workspace.id, temp);
  db.prepare(
    `INSERT INTO media_refs
       (token, user_id, host_id, workspace_id, path, kind, created_at, expires_at)
     VALUES (?, ?, ?, ?, '/tmp/verify-race/disabled.png', 'image', ?, ?)`,
  ).run("token-verify-race-disabled", userId, host.id, workspace.id, Date.now(), Date.now() + 3_600_000);

  // Mirror PATCH /hosts/:id: disabling deletes mappings but keeps media refs.
  updateHost(userId, host.id, { ...hostBefore.config, enabled: false });
  deletePathMappingsForHost(userId, host.id);

  const commit = commitVerifiedPathReport(
    userId,
    hostBefore,
    workspace,
    report,
    mappingBefore,
    hostBefore.updatedAt,
  );
  assert.deepEqual(commit, { conflict: true });
  assert.equal(getPathMappingForWorkspace(userId, workspace.id), null);
  assert.equal(getHost(userId, host.id)?.config.enabled, false);
  assert.equal(mediaRefs(workspace.id), 1);
});

test("a Host identity reconfigured during the probe blocks the stale success write", () => {
  const host = insertHost(userId, "host-verify-race-reconfigure", {
    name: "verify race reconfigure",
    kind: "ssh",
    sshTarget: "old.example.test",
  });
  const workspace = insertWorkspace({
    id: "workspace-verify-race-reconfigure",
    userId,
    projectId: null,
    hostId: host.id,
    cwd: "/srv/verify-race",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  const hostBefore = getHost(userId, host.id)!;
  const mappingBefore = verifiedMapping(host.id, workspace.id, "/srv/verify-race");
  db.prepare(
    `INSERT INTO media_refs
       (token, user_id, host_id, workspace_id, path, kind, created_at, expires_at)
     VALUES (?, ?, ?, ?, '/srv/verify-race/reconfigured.png', 'image', ?, ?)`,
  ).run("token-verify-race-reconfigured", userId, host.id, workspace.id, Date.now(), Date.now() + 3_600_000);

  // Mirror PATCH /hosts/:id for an identity change: refs and mappings drop.
  updateHost(userId, host.id, { ...hostBefore.config, sshTarget: "new.example.test" });
  deleteMediaRefsForHost(userId, host.id);
  deletePathMappingsForHost(userId, host.id);

  const commit = commitVerifiedPathReport(
    userId,
    hostBefore,
    workspace,
    report,
    mappingBefore,
    hostBefore.updatedAt,
  );
  assert.deepEqual(commit, { conflict: true });
  assert.equal(getPathMappingForWorkspace(userId, workspace.id), null);
  assert.equal(getHost(userId, host.id)?.config.sshTarget, "new.example.test");
  assert.equal(mediaRefs(workspace.id), 0);
});

test("an unchanged Host commits the verification and returns the current Workspace", () => {
  const { host, workspace } = fixture("commit");
  const hostBefore = getHost(userId, host.id)!;
  const mappingBefore = getPathMappingForWorkspace(userId, workspace.id);

  const commit = commitVerifiedPathReport(
    userId,
    hostBefore,
    workspace,
    report,
    mappingBefore,
    hostBefore.updatedAt,
  );
  assert.equal(commit.conflict, false);
  assert.equal(commit.workspace.id, workspace.id);
  assert.equal(commit.workspace.hostId, host.id);
  assert.equal(commit.mapping.state, "verified");
  assert.equal(commit.mapping.hostRoot, temp);
  assert.equal(getPathMappingForWorkspace(userId, workspace.id)?.state, "verified");
  assert.equal(getHost(userId, host.id)?.config.platform, platform);
  assert.equal(getHost(userId, host.id)?.config.caseSensitivity, caseSensitivity);
});

test("two Workspaces on a Host with known semantics both commit from one snapshot", () => {
  const { host, workspace } = fixture("parallel-a");
  const second = insertWorkspace({
    id: "workspace-verify-race-parallel-b",
    userId,
    projectId: null,
    hostId: host.id,
    cwd: path.join(temp, "parallel-b"),
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  // Adapter semantics are already known on this Host. A successful verification
  // must not rewrite the identical config, bump updatedAt or clear capabilities.
  const seeded = updateHost(userId, host.id, {
    ...host.config,
    platform,
    caseSensitivity,
  });
  assert.ok(seeded);
  db.prepare(
    `INSERT INTO provider_runtime_capabilities
       (user_id, host_id, provider_id, evidence_json, updated_at)
     VALUES (?, ?, 'codex', '{}', ?)`,
  ).run(userId, host.id, Date.now());
  const capabilityRows = () =>
    Number(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM provider_runtime_capabilities WHERE user_id = ? AND host_id = ?",
        )
        .get(userId, host.id)?.count,
    );

  const hostBefore = getHost(userId, host.id)!;
  const mappingBeforeA = getPathMappingForWorkspace(userId, workspace.id);
  const mappingBeforeB = getPathMappingForWorkspace(userId, second.id);

  const first = commitVerifiedPathReport(
    userId,
    hostBefore,
    workspace,
    report,
    mappingBeforeA,
    hostBefore.updatedAt,
  );
  assert.equal(first.conflict, false);
  assert.equal(getHost(userId, host.id)?.updatedAt, hostBefore.updatedAt);
  assert.equal(capabilityRows(), 1);

  const secondCommit = commitVerifiedPathReport(
    userId,
    hostBefore,
    second,
    report,
    mappingBeforeB,
    hostBefore.updatedAt,
  );
  assert.equal(secondCommit.conflict, false);
  assert.equal(getPathMappingForWorkspace(userId, workspace.id)?.state, "verified");
  assert.equal(getPathMappingForWorkspace(userId, second.id)?.state, "verified");
  assert.equal(getHost(userId, host.id)?.updatedAt, hostBefore.updatedAt);
  assert.equal(capabilityRows(), 1);
});
