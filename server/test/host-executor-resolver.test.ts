import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-host-resolver-"));
process.env.CODEX_HUB_DATA = temp;

const {
  createUser,
  db,
  getDelegation,
  insertAgent,
  insertDelegation,
  insertHost,
  insertWorkspace,
  savePathMapping,
  updateHost,
} = await import("../src/db.js");
const { verifiedWorkspaceScope } = await import("../src/hostPathScope.js");
const { dbHostExecutorResolver, workspaceRootDigest } = await import("../src/hostExecutorResolver.js");
import type { HostExecutorRequestV1 } from "../src/delegationRuntime.js";

const userId = "resolver-user";
const hostId = "resolver-host";
const workspaceId = "resolver-workspace";
const delegationId = "resolver-delegation";
const root = "/workspace/resolver-root";
const branch = "feature/runtime";

createUser({ id: userId, username: "resolver-owner", passwordHash: "fixture", role: "member" });
insertAgent(userId, "resolver-agent", "resolver source", "resolver-token");
insertHost(userId, hostId, { name: "resolver local", kind: "local" });
insertWorkspace({
  id: workspaceId,
  userId,
  projectId: null,
  hostId,
  cwd: root,
  branch,
  kind: "checkout",
  parentWorkspaceId: null,
});
savePathMapping({
  userId,
  hostId,
  workspaceId,
  localRoot: null,
  hostRoot: root,
  state: "verified",
  platform: "posix",
  caseSensitivity: "sensitive",
  homePath: null,
  verifiedAt: 100,
  errorCode: null,
  error: null,
});
insertDelegation({
  id: delegationId,
  userId,
  sourceAgentId: "resolver-agent",
  sourceAgentName: "resolver source",
  targetProviderId: "codex",
  targetHostId: hostId,
  targetWorkspaceId: workspaceId,
  targetWorkspaceRoot: root,
  permission: "workspace",
  acceptanceCommands: [],
  acceptanceProfileIds: ["lint"],
  status: "planned",
  timeoutSeconds: 600,
  expiresAt: Date.now() + 600_000,
  canceledAt: null,
  executionMode: "preview_only",
  worktreeCreation: false,
});

function validRequest(): HostExecutorRequestV1 {
  const host = {
    id: hostId,
    userId,
    config: { name: "resolver local", kind: "local" as const },
    createdAt: 0,
    updatedAt: 0,
  };
  const scope = verifiedWorkspaceScope(userId, host, workspaceId);
  return {
    version: "host-executor-v1",
    executionId: "resolver-execution",
    delegationId,
    hostId,
    providerId: "codex",
    workspace: { id: workspaceId, rootDigest: workspaceRootDigest(scope) },
    worktree: { branch, directoryId: workspaceId },
    policy: {
      permission: "workspace",
      taskPrompt: "implement the requested change",
      acceptanceProfileIds: ["lint"],
      deadline: getDelegation(userId, delegationId)!.expiresAt,
      cancelEpoch: 0,
    },
  };
}

test("DB resolver accepts only the current verified delegation identity", async () => {
  const resolved = await dbHostExecutorResolver(userId).resolve(validRequest());
  assert.deepEqual(resolved, {
    userId,
    hostId,
    workspaceId,
    workspaceRootDigest: validRequest().workspace.rootDigest,
    worktreeBranch: branch,
    worktreeDirectoryId: workspaceId,
  });
});

test("DB resolver rejects forged root, branch, provider, unverified mappings and disabled Hosts", async () => {
  const resolver = dbHostExecutorResolver(userId);
  const request = validRequest();

  assert.equal(
    await resolver.resolve({
      ...request,
      workspace: { ...request.workspace, rootDigest: "a".repeat(64) },
    }),
    null,
  );
  assert.equal(
    await resolver.resolve({ ...request, worktree: { ...request.worktree, branch: "main" } }),
    null,
  );
  assert.equal(await resolver.resolve({ ...request, providerId: "agy" as "codex" }), null);

  savePathMapping({
    userId,
    hostId,
    workspaceId,
    localRoot: null,
    hostRoot: root,
    state: "unverified",
    platform: "posix",
    caseSensitivity: "sensitive",
    homePath: null,
    verifiedAt: null,
    errorCode: "path_unverified",
    error: "fixture",
  });
  assert.equal(await resolver.resolve(request), null);

  savePathMapping({
    userId,
    hostId,
    workspaceId,
    localRoot: null,
    hostRoot: root,
    state: "verified",
    platform: "posix",
    caseSensitivity: "sensitive",
    homePath: null,
    verifiedAt: 101,
    errorCode: null,
    error: null,
  });
  updateHost(userId, hostId, { name: "resolver local", kind: "local", enabled: false });
  assert.equal(await resolver.resolve(request), null);
});

test.after(async () => {
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  await rm(target, { recursive: true, force: true });
});
