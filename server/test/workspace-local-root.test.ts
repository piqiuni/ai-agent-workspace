import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

/**
 * Focused fixture for `PathMapping.localRoot`. All writes go through the same
 * verified-report commit that the API route uses; no server is started.
 */
const tempBase = await realpath(tmpdir());
const dataDir = await mkdtemp(path.join(tempBase, "workspace-local-root-data-"));
const repoRoot = await mkdtemp(path.join(tempBase, "workspace-local-root-repo-"));
process.env.CODEX_HUB_DATA = dataDir;

const {
  createUser,
  deleteWorkspace,
  getHost,
  getPathMappingForWorkspace,
  insertHost,
  insertWorkspace,
  savePathMapping,
} = await import("../src/db.js");
const { HostPathReportError, reportHostPath } = await import("../src/hostPathReport.js");
const { commitVerifiedPathReport } = await import("../src/workspaceVerification.js");
const {
  WorkspaceScopeError,
  pathWithinVerifiedScope,
  verifiedWorkspaceScope,
} = await import("../src/hostPathScope.js");
import type { HostRow, WorkspaceRow } from "../src/db.js";
import type { HostPathReport } from "../src/hostPathReport.js";

const userId = "user-workspace-local-root";
createUser({ id: userId, username: "workspace-local-root", passwordHash: "unused", role: "admin" });

function fixture(
  kind: "local" | "ssh" | "ws" | "agent",
  suffix: string,
  cwd = repoRoot,
): { host: HostRow; workspace: WorkspaceRow } {
  const host = insertHost(userId, `host-local-root-${suffix}`, {
    name: `local root ${suffix}`,
    kind,
    ...(kind === "ssh" ? { sshTarget: "fixture" } : {}),
    ...(kind === "ws" ? { wsUrl: "ws://127.0.0.1:1" } : {}),
    ...(kind === "agent" ? { agentId: "missing" } : {}),
  });
  const workspace = insertWorkspace({
    id: `workspace-local-root-${suffix}`,
    userId,
    projectId: null,
    hostId: host.id,
    cwd,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  return { host, workspace };
}

test("a verified local mapping records the adapter-canonical Gateway root", async () => {
  const { host, workspace } = fixture("local", "local");
  const report = await reportHostPath(host.config, workspace.cwd);
  const commit = commitVerifiedPathReport(userId, host, workspace, report, null, host.updatedAt);

  assert.equal(commit.conflict, false);
  assert.equal(commit.mapping.state, "verified");
  assert.equal(commit.mapping.hostRoot, report.hostRoot);
  assert.equal(commit.mapping.localRoot, report.hostRoot);
  assert.equal(fs.realpathSync(commit.mapping.localRoot!), fs.realpathSync(repoRoot));
});

test("an SSH verified mapping keeps localRoot null", async () => {
  const { host, workspace } = fixture("ssh", "ssh", "/srv/repo");
  const report: HostPathReport = {
    hostRoot: "/srv/repo",
    platform: "posix",
    caseSensitivity: "sensitive",
    homePath: "/home/dev",
  };
  const commit = commitVerifiedPathReport(userId, host, workspace, report, null, host.updatedAt);

  assert.equal(commit.conflict, false);
  assert.equal(commit.mapping.hostRoot, "/srv/repo");
  assert.equal(commit.mapping.localRoot, null);
});

test("WS and Agent Hosts cannot produce localRoot", async () => {
  for (const kind of ["ws", "agent"] as const) {
    const { host, workspace } = fixture(kind, kind, "/srv/workspace");
    await assert.rejects(
      () => reportHostPath(host.config, workspace.cwd),
      (error: unknown) =>
        error instanceof HostPathReportError && error.code === "platform_unsupported",
    );

    const report: HostPathReport = {
      hostRoot: "/srv/workspace",
      platform: "posix",
      caseSensitivity: "sensitive",
      homePath: null,
    };
    const commit = commitVerifiedPathReport(userId, host, workspace, report, null, host.updatedAt);
    assert.equal(commit.conflict, false);
    assert.equal(commit.mapping.localRoot, null);
  }
});

test("localRoot metadata never gains path authority", async () => {
  const { host, workspace } = fixture("local", "authority");
  const report = await reportHostPath(host.config, workspace.cwd);
  const commit = commitVerifiedPathReport(userId, host, workspace, report, null, host.updatedAt);
  assert.equal(commit.conflict, false);

  const outside = await mkdtemp(path.join(tempBase, "workspace-local-root-outside-"));
  savePathMapping({
    userId,
    hostId: host.id,
    workspaceId: workspace.id,
    localRoot: outside,
    hostRoot: report.hostRoot,
    state: "verified",
    platform: report.platform,
    caseSensitivity: report.caseSensitivity,
    homePath: report.homePath,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });

  const scope = verifiedWorkspaceScope(userId, getHost(userId, host.id)!, workspace.id);
  assert.equal(scope.root, report.hostRoot);
  assert.equal(scope.mapping.localRoot, outside);
  assert.equal(
    pathWithinVerifiedScope(path.join(report.hostRoot, "inside.txt"), scope),
    path.join(report.hostRoot, "inside.txt"),
  );
  assert.throws(
    () => pathWithinVerifiedScope(path.join(outside, "escape.txt"), scope),
    (error: unknown) =>
      error instanceof WorkspaceScopeError && error.code === "path_outside_scope",
  );
});

test("deleting a Workspace clears its localRoot mapping", async () => {
  const { host, workspace } = fixture("local", "delete");
  const report = await reportHostPath(host.config, workspace.cwd);
  const commit = commitVerifiedPathReport(userId, host, workspace, report, null, host.updatedAt);
  assert.equal(commit.conflict, false);
  assert.ok(getPathMappingForWorkspace(userId, workspace.id)?.localRoot);

  deleteWorkspace(userId, workspace.id);
  assert.equal(getPathMappingForWorkspace(userId, workspace.id), null);
});
