import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-issue-166-"));
const dataDir = path.join(tempRoot, "hub-data");
const projectDir = path.join(tempRoot, "project-zgca");
const worktreeDir = path.join(tempRoot, "project-zgca-wt-feature");
const paseoDir = path.join(tempRoot, "paseo");
const sampleFile = path.join(projectDir, "README.md");

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(projectDir, { recursive: true });
fs.mkdirSync(worktreeDir, { recursive: true });
fs.mkdirSync(path.join(paseoDir, "projects"), { recursive: true });
fs.mkdirSync(path.join(paseoDir, "agents", "zgca"), { recursive: true });
fs.writeFileSync(sampleFile, "# test\n", "utf8");

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "issue-166-test-secret";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const taskWsDb = await import("../src/db/taskWorkspaces.js");
const {
  canonicalSessionIdForPaseoAgent,
  syncLocalPaseoTaskWorkspaces,
  taskWorkspaceIdForPaseo,
} = await import("../src/sessions/paseoTaskWorkspaceSync.js");
const {
  OpenFolderValidationError,
  validateLocalOpenFolderTarget,
} = await import("../src/routes/taskWorkspaces.js");

const userA = dbMod.createUser({
  id: "user-166-a",
  username: "issue166-a",
  passwordHash: authMod.hashPassword("secret-166-a"),
  role: "member",
});

const userB = dbMod.createUser({
  id: "user-166-b",
  username: "issue166-b",
  passwordHash: authMod.hashPassword("secret-166-b"),
  role: "member",
});

const localHostA = dbMod.insertHost(userA.id, "host-local-166", {
  name: "Local Dev",
  kind: "local",
  enabled: true,
});

const remoteHostA = dbMod.insertHost(userA.id, "host-remote-166", {
  name: "Remote SSH",
  kind: "ssh",
  target: "dev@example.com",
  enabled: true,
});

const disabledHostA = dbMod.insertHost(userA.id, "host-disabled-166", {
  name: "Disabled Local",
  kind: "local",
  enabled: false,
});

test("task_workspaces schema is idempotent and supports full CRUD, session binding, tags, archive, and user isolation", () => {
  taskWsDb.ensureTaskWorkspacesSchema();
  taskWsDb.ensureTaskWorkspacesSchema();

  const created = taskWsDb.createTaskWorkspace({
    userId: userA.id,
    hostId: localHostA.id,
    projectCwd: projectDir,
    title: "实现独立任务工作区",
    branchName: "feat/task-ws",
    worktreePath: worktreeDir,
    tags: ["Important", "important", "UI", "  "],
    pinned: true,
    initialSessions: [
      { hostId: localHostA.id, sessionId: "agy:conv-1", provider: "agy" },
    ],
  });

  assert.equal(created.title, "实现独立任务工作区");
  assert.equal(created.branchName, "feat/task-ws");
  assert.equal(created.worktreePath, worktreeDir);
  assert.deepEqual(created.tags, ["Important", "UI"]);
  assert.equal(created.pinned, true);
  assert.equal(created.archived, false);
  assert.equal(created.sessions.length, 1);
  assert.equal(created.sessions[0]?.sessionId, "agy:conv-1");
  assert.equal(created.sessions[0]?.provider, "agy");

  // User isolation: userB cannot see or mutate userA's workspace
  assert.equal(taskWsDb.getTaskWorkspace(userB.id, created.id), null);
  assert.equal(taskWsDb.listTaskWorkspaces(userB.id).length, 0);
  assert.equal(taskWsDb.updateTaskWorkspace(userB.id, created.id, { title: "Hijack" }), null);

  // Bind a second native session (Codex) into the same task workspace
  const withSecond = taskWsDb.bindTaskWorkspaceSession(userA.id, created.id, {
    hostId: localHostA.id,
    sessionId: "codex-thread-99",
    provider: "codex",
  });
  assert.ok(withSecond);
  assert.deepEqual(
    withSecond.sessions.map((s) => `${s.provider}:${s.sessionId}`),
    ["agy:agy:conv-1", "codex:codex-thread-99"],
  );

  // Rename, update tags, archive, and verify includeArchived filtering
  const updated = taskWsDb.updateTaskWorkspace(userA.id, created.id, {
    title: "查看",
    tags: ["Bug", "Follow-up"],
    archived: true,
  });
  assert.ok(updated);
  assert.equal(updated.title, "查看");
  assert.deepEqual(updated.tags, ["Bug", "Follow-up"]);
  assert.equal(updated.archived, true);

  assert.equal(
    taskWsDb.listTaskWorkspaces(userA.id, { hostId: localHostA.id, includeArchived: false }).length,
    0,
  );
  assert.equal(
    taskWsDb.listTaskWorkspaces(userA.id, { hostId: localHostA.id, includeArchived: true }).length,
    1,
  );

  // Unbind a session and delete
  const afterUnbind = taskWsDb.unbindTaskWorkspaceSession(
    userA.id,
    created.id,
    localHostA.id,
    "codex-thread-99",
  );
  assert.equal(afterUnbind?.sessions.length, 1);
  assert.equal(taskWsDb.deleteTaskWorkspace(userA.id, created.id), true);
  assert.equal(taskWsDb.getTaskWorkspace(userA.id, created.id), null);
});

test("syncLocalPaseoTaskWorkspaces imports Paseo workspaces.json & agents workspaceId links non-destructively", () => {
  fs.writeFileSync(
    path.join(paseoDir, "projects", "workspaces.json"),
    JSON.stringify([
      {
        workspaceId: "wks_view_01",
        projectId: "prj_zgca",
        cwd: projectDir,
        displayName: "北京中关村学院 ZGCA",
        title: "查看",
        branch: null,
        worktreeRoot: null,
        mainRepoRoot: null,
        createdAt: "2026-12-05T10:00:00.000Z",
        updatedAt: "2026-12-05T12:00:00.000Z",
        archivedAt: null,
        pinnedAt: null,
      },
      {
        workspaceId: "wks_archived_02",
        projectId: "prj_zgca",
        cwd: projectDir,
        displayName: "北京中关村学院 ZGCA",
        title: "已归档任务",
        branch: "feat/old",
        worktreeRoot: worktreeDir,
        mainRepoRoot: projectDir,
        createdAt: "2026-12-04T10:00:00.000Z",
        updatedAt: "2026-12-04T12:00:00.000Z",
        archivedAt: "2026-12-05T01:00:00.000Z",
        pinnedAt: null,
      },
    ]),
    "utf8",
  );

  // Two AGY native conversations linked to the same Paseo task workspace ("查看")
  fs.writeFileSync(
    path.join(paseoDir, "agents", "zgca", "agent-agy-1.json"),
    JSON.stringify({
      id: "agent-agy-1",
      provider: "antigravity",
      cwd: projectDir,
      workspaceId: "wks_view_01",
      title: "查看",
      createdAt: "2026-12-05T10:01:00.000Z",
      updatedAt: "2026-12-05T11:00:00.000Z",
      runtimeInfo: {
        provider: "antigravity",
        sessionId: 'plugin:{"version":1,"data":{"sessionId":"11111111-aaaa-4bbb-8ccc-111111111111"}}',
      },
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(paseoDir, "agents", "zgca", "agent-agy-2.json"),
    JSON.stringify({
      id: "agent-agy-2",
      provider: "antigravity",
      cwd: projectDir,
      workspaceId: "wks_view_01",
      title: "你觉得这个专利",
      createdAt: "2026-12-05T10:05:00.000Z",
      updatedAt: "2026-12-05T11:30:00.000Z",
      runtimeInfo: {
        provider: "antigravity",
        sessionId: 'plugin:{"version":1,"data":{"sessionId":"22222222-aaaa-4bbb-8ccc-222222222222"}}',
      },
    }),
    "utf8",
  );

  const firstSync = syncLocalPaseoTaskWorkspaces(userA.id, localHostA, {
    paseoDir,
    verifyExistsOnDisk: true,
  });
  assert.equal(firstSync.importedTaskWorkspaces, 2);
  assert.equal(firstSync.linkedTaskSessions, 2);

  const viewWs = taskWsDb.getTaskWorkspace(userA.id, taskWorkspaceIdForPaseo("wks_view_01"));
  assert.ok(viewWs);
  assert.equal(viewWs.title, "查看");
  assert.equal(viewWs.archived, false);
  assert.deepEqual(
    viewWs.sessions.map((s) => s.sessionId),
    [
      "agy:11111111-aaaa-4bbb-8ccc-111111111111",
      "agy:22222222-aaaa-4bbb-8ccc-222222222222",
    ],
  );

  const archivedWs = taskWsDb.getTaskWorkspace(
    userA.id,
    taskWorkspaceIdForPaseo("wks_archived_02"),
  );
  assert.ok(archivedWs);
  assert.equal(archivedWs.archived, true);
  assert.equal(archivedWs.branchName, "feat/old");
  assert.equal(archivedWs.worktreePath, worktreeDir);

  // Non-destructive re-sync: user rename & tags in Sovrel must never be overwritten
  taskWsDb.updateTaskWorkspace(userA.id, viewWs.id, {
    title: "专利核对（已自定义）",
    tags: ["Important"],
  });
  const secondSync = syncLocalPaseoTaskWorkspaces(userA.id, localHostA, {
    paseoDir,
    verifyExistsOnDisk: true,
  });
  assert.equal(secondSync.importedTaskWorkspaces, 0);
  const afterResync = taskWsDb.getTaskWorkspace(userA.id, viewWs.id);
  assert.equal(afterResync?.title, "专利核对（已自定义）");
  assert.deepEqual(afterResync?.tags, ["Important"]);

  // Verify canonicalSessionIdForPaseoAgent mapping across providers
  assert.deepEqual(
    canonicalSessionIdForPaseoAgent({
      agentId: "a1",
      underlyingProvider: "codex",
      underlyingSessionId: "thr_123",
    }),
    { sessionId: "thr_123", provider: "codex" },
  );
  assert.deepEqual(
    canonicalSessionIdForPaseoAgent({
      agentId: "a2",
      underlyingProvider: "claude-code",
      underlyingSessionId: "cld_456",
    }),
    { sessionId: "claude:cld_456", provider: "claude-code" },
  );
  assert.deepEqual(
    canonicalSessionIdForPaseoAgent({
      agentId: "a3",
      underlyingProvider: "agy",
      underlyingSessionId: null,
    }),
    { sessionId: "paseo:a3", provider: "agy" },
  );
});

test("validateLocalOpenFolderTarget enforces local host, absolute real directory, and anti-injection checks", () => {
  const validResolved = validateLocalOpenFolderTarget(localHostA, projectDir);
  assert.equal(validResolved, fs.realpathSync(projectDir));

  // Remote host rejected
  assert.throws(
    () => validateLocalOpenFolderTarget(remoteHostA, projectDir),
    (err: unknown) =>
      err instanceof OpenFolderValidationError &&
      err.status === 409 &&
      err.code === "platform_unsupported",
  );

  // Disabled host rejected
  assert.throws(
    () => validateLocalOpenFolderTarget(disabledHostA, projectDir),
    (err: unknown) =>
      err instanceof OpenFolderValidationError &&
      err.status === 409 &&
      err.code === "host_disabled",
  );

  // Relative path & control character injection rejected
  assert.throws(
    () => validateLocalOpenFolderTarget(localHostA, "../relative"),
    (err: unknown) => err instanceof OpenFolderValidationError && err.status === 400,
  );
  assert.throws(
    () => validateLocalOpenFolderTarget(localHostA, `${projectDir}\0; calc.exe`),
    (err: unknown) => err instanceof OpenFolderValidationError && err.status === 400,
  );

  // Broad filesystem root rejected
  const broadRoot = process.platform === "win32" ? "C:\\" : "/";
  assert.throws(
    () => validateLocalOpenFolderTarget(localHostA, broadRoot),
    (err: unknown) =>
      err instanceof OpenFolderValidationError &&
      err.status === 403 &&
      err.code === "forbidden_path",
  );

  // Non-existent path rejected
  assert.throws(
    () => validateLocalOpenFolderTarget(localHostA, path.join(tempRoot, "does-not-exist")),
    (err: unknown) => err instanceof OpenFolderValidationError && err.status === 404,
  );

  // File (not directory) rejected
  assert.throws(
    () => validateLocalOpenFolderTarget(localHostA, sampleFile),
    (err: unknown) => err instanceof OpenFolderValidationError && err.status === 400,
  );
});
