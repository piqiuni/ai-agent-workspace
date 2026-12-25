import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-w2-preflight-"));
const dataDir = path.join(tempRoot, "hub-data");
const cleanRepoDir = path.join(tempRoot, "repo-clean");
const dirtyRepoDir = path.join(tempRoot, "repo-dirty");
const plainDir = path.join(tempRoot, "plain-dir");

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(cleanRepoDir, { recursive: true });
fs.mkdirSync(dirtyRepoDir, { recursive: true });
fs.mkdirSync(plainDir, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "w2-preflight-test-secret";

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, "README.md"), "# repo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir, windowsHide: true });
}

initGitRepo(cleanRepoDir);
initGitRepo(dirtyRepoDir);
fs.writeFileSync(path.join(dirtyRepoDir, "README.md"), "# modified\n", "utf8");
fs.writeFileSync(path.join(dirtyRepoDir, "notes.txt"), "untracked\n", "utf8");

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const lifecycleDb = await import("../src/db/workspaceLifecycle.js");
const taskWsDb = await import("../src/db/taskWorkspaces.js");
const { recordTurnActivity } = await import("../src/db/turnActivity.js");
const { turnLeaseCoordinator, turnLeaseKey } = await import("../src/sessions/turnLease.js");
const {
  buildSafeGitStatusArgs,
  inspectDirectoryGitForPreflight,
  runArchivePreflight,
  safeGitArgs,
} = await import("../src/workspaceArchivePreflight.js");
const { workspaceLifecycleRouter } = await import("../src/routes/workspaceArchivePreflight.js");

const userA = dbMod.createUser({
  id: "user-w2-a",
  username: "w2-a",
  passwordHash: authMod.hashPassword("pw-w2-a"),
  role: "member",
});
const userB = dbMod.createUser({
  id: "user-w2-b",
  username: "w2-b",
  passwordHash: authMod.hashPassword("pw-w2-b"),
  role: "member",
});

const localHostA = dbMod.insertHost(userA.id, "host-w2-local", {
  name: "Local Test",
  kind: "local",
  enabled: true,
});
const remoteHostA = dbMod.insertHost(userA.id, "host-w2-ssh", {
  name: "Remote SSH",
  kind: "ssh",
  sshTarget: "dev@example.com",
  enabled: true,
});

const projA = dbMod.insertProject(userA.id, "proj-w2-a", "Alpha Project");
const wsClean = dbMod.insertWorkspace({
  id: "ws-w2-clean",
  userId: userA.id,
  projectId: projA.id,
  hostId: localHostA.id,
  cwd: cleanRepoDir,
  branch: "main",
  kind: "checkout",
  parentWorkspaceId: null,
});
const wsDirty = dbMod.insertWorkspace({
  id: "ws-w2-dirty",
  userId: userA.id,
  projectId: projA.id,
  hostId: localHostA.id,
  cwd: dirtyRepoDir,
  branch: "main",
  kind: "checkout",
  parentWorkspaceId: null,
});
const wsStandalone = dbMod.insertWorkspace({
  id: "ws-w2-standalone",
  userId: userA.id,
  projectId: null,
  hostId: localHostA.id,
  cwd: plainDir,
  branch: null,
  kind: "checkout",
  parentWorkspaceId: null,
});

async function withServer(
  run: (baseUrl: string, tokenA: string, tokenB: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const cookies: Record<string, string> = {};
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      cookies[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use("/api", workspaceLifecycleRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const tokenA = authMod.createSessionToken(userA.id);
  const tokenB = authMod.createSessionToken(userB.id);
  try {
    await run(`http://127.0.0.1:${address.port}`, tokenA, tokenB);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

test("safeGitArgs rejects control chars and leading-dash pathspecs", () => {
  assert.deepEqual(safeGitArgs(["status", "--porcelain=v2"], { paths: ["src/a.ts"] }), [
    "status",
    "--porcelain=v2",
    "--",
    "src/a.ts",
  ]);
  assert.throws(() => safeGitArgs(["status\0bad"]), /Invalid git argument/);
  assert.throws(() => safeGitArgs(["status"], { paths: ["--exec=evil"] }), /Invalid git pathspec/);
  const statusArgs = buildSafeGitStatusArgs(cleanRepoDir);
  assert.equal(statusArgs.includes("--no-optional-locks"), true);
  assert.equal(statusArgs.includes("--porcelain=v2"), true);
  assert.equal(statusArgs.includes("core.fsmonitor=false"), true);
  assert.equal(statusArgs.includes("safe.bareRepository=explicit"), true);
});

test("archive preflight disables core.fsmonitor and fails closed on unowned turn leases", async () => {
  const fsMonitorRepo = path.join(tempRoot, "repo-fsmonitor");
  fs.mkdirSync(fsMonitorRepo, { recursive: true });
  initGitRepo(fsMonitorRepo);
  const markerPath = path.join(tempRoot, "fsmonitor-executed.marker");
  const scriptPath = path.join(tempRoot, "fsmonitor.mjs");
  fs.writeFileSync(
    scriptPath,
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(markerPath)}, "ran");\n`,
    "utf8",
  );
  const hookCmd = `"${process.execPath.replace(/\\/g, "/")}" "${scriptPath.replace(/\\/g, "/")}"`;
  execFileSync("git", ["config", "core.fsmonitor", hookCmd], {
    cwd: fsMonitorRepo,
    windowsHide: true,
  });

  const gitResult = await inspectDirectoryGitForPreflight(fsMonitorRepo, { hostKind: "local" });
  assert.equal(gitResult.status, "clean");
  assert.equal(fs.existsSync(markerPath), false, "core.fsmonitor hook must never execute during preflight");

  const tw = taskWsDb.createTaskWorkspace({
    userId: userA.id,
    hostId: localHostA.id,
    projectCwd: cleanRepoDir,
    title: "Tenant Lease Check",
    initialSessions: [{ hostId: localHostA.id, sessionId: "thr-unowned-1", provider: "codex" }],
  });
  const unownedLease = turnLeaseCoordinator.acquire(turnLeaseKey(localHostA.id, "thr-unowned-1"), {
    kind: "hub",
    label: "codex",
  });
  const otherUserLease = turnLeaseCoordinator.acquire(turnLeaseKey(localHostA.id, "thr-other-1"), {
    kind: "hub",
    label: "codex",
    userId: userB.id,
  });
  try {
    const preflight = await runArchivePreflight(userA.id, "task-workspace", tw.id);
    assert.ok(preflight);
    assert.equal(preflight.activeAgents.length, 0, "unowned and cross-user leases must be excluded");
  } finally {
    turnLeaseCoordinator.release(unownedLease.key, unownedLease.leaseId);
    turnLeaseCoordinator.release(otherUserLease.key, otherUserLease.leaseId);
    taskWsDb.deleteTaskWorkspace(userA.id, tw.id);
  }
});

test("workspaceLifecycle columns are idempotent and manage standalone pin/archive/restore with user isolation", () => {
  lifecycleDb.ensureWorkspaceLifecycleColumns();
  lifecycleDb.ensureWorkspaceLifecycleColumns();

  const initial = lifecycleDb.listStandaloneWorkspaces(userA.id);
  assert.deepEqual(
    initial.map((w) => w.id),
    [wsStandalone.id],
  );
  assert.equal(lifecycleDb.listStandaloneWorkspaces(userB.id).length, 0);

  const pinned = lifecycleDb.setWorkspaceLifecycle(userA.id, wsStandalone.id, { pinned: true });
  assert.equal(pinned?.pinned, true);
  assert.equal(pinned?.archived, false);
  assert.equal(lifecycleDb.setWorkspaceLifecycle(userB.id, wsStandalone.id, { pinned: false }), null);

  const archived = lifecycleDb.setWorkspaceLifecycle(userA.id, wsStandalone.id, {
    archived: true,
    now: 1_700_000_000_000,
  });
  assert.equal(archived?.archived, true);
  assert.equal(archived?.archivedAt, 1_700_000_000_000);
  assert.equal(lifecycleDb.listStandaloneWorkspaces(userA.id).length, 0);
  assert.equal(lifecycleDb.listStandaloneWorkspaces(userA.id, { includeArchived: true }).length, 1);
  assert.equal(lifecycleDb.listArchivedWorkspaces(userA.id).length, 1);

  const restored = lifecycleDb.setWorkspaceLifecycle(userA.id, wsStandalone.id, { archived: false });
  assert.equal(restored?.archived, false);
  assert.equal(restored?.archivedAt, null);
  assert.equal(lifecycleDb.listArchivedWorkspaces(userA.id).length, 0);
});

test("archive preflight detects clean/dirty git repos, non-git dirs, remote unknown status, and active agents", async () => {
  const cleanGit = await inspectDirectoryGitForPreflight(cleanRepoDir, { hostKind: "local" });
  assert.equal(cleanGit.status, "clean");
  assert.equal(cleanGit.dirty, false);

  const dirtyGit = await inspectDirectoryGitForPreflight(dirtyRepoDir, { hostKind: "local" });
  assert.equal(dirtyGit.status, "dirty");
  assert.equal(dirtyGit.dirty, true);
  assert.equal(dirtyGit.unstagedCount, 1);
  assert.equal(dirtyGit.untrackedCount, 1);
  assert.equal(dirtyGit.totalChanged, 2);

  const nonGit = await inspectDirectoryGitForPreflight(plainDir, { hostKind: "local" });
  assert.equal(nonGit.status, "not_git_repo");
  assert.equal(nonGit.dirty, false);

  const remoteGit = await inspectDirectoryGitForPreflight("/srv/project", { hostKind: "ssh" });
  assert.equal(remoteGit.status, "unknown");

  const tw = taskWsDb.createTaskWorkspace({
    userId: userA.id,
    hostId: localHostA.id,
    projectCwd: cleanRepoDir,
    title: "Active Agent Task",
    initialSessions: [{ hostId: localHostA.id, sessionId: "thr-active-1", provider: "codex" }],
  });

  const lease = turnLeaseCoordinator.acquire(turnLeaseKey(localHostA.id, "thr-active-1"), {
    kind: "hub",
    label: "codex",
    userId: userA.id,
  });
  recordTurnActivity({
    userId: userA.id,
    hostId: localHostA.id,
    threadId: "thr-active-1",
    turnId: "turn-1",
    status: "running",
    at: Date.now(),
  });

  try {
    const cleanPreflight = await runArchivePreflight(userA.id, "workspace", wsClean.id);
    assert.ok(cleanPreflight);
    assert.equal(cleanPreflight.safeToArchive, false);
    assert.equal(cleanPreflight.activeAgents.some((a) => a.sessionId === "thr-active-1"), true);

    const twPreflight = await runArchivePreflight(userA.id, "task-workspace", tw.id);
    assert.ok(twPreflight);
    assert.equal(twPreflight.safeToArchive, false);
    assert.equal(twPreflight.warnings.some((w) => w.code === "active_agents"), true);

    const projPreflight = await runArchivePreflight(userA.id, "project", projA.id);
    assert.ok(projPreflight);
    assert.equal(projPreflight.workspacesChecked, 2);
    assert.equal(projPreflight.git.dirty, true);
    assert.equal(projPreflight.warnings.some((w) => w.code === "uncommitted_changes"), true);
    assert.equal(projPreflight.warnings.some((w) => w.code === "active_agents"), true);
  } finally {
    turnLeaseCoordinator.release(lease.key, lease.leaseId);
    recordTurnActivity({
      userId: userA.id,
      hostId: localHostA.id,
      threadId: "thr-active-1",
      turnId: "turn-1",
      status: "completed",
      at: Date.now(),
    });
  }

  const afterComplete = await runArchivePreflight(userA.id, "workspace", wsClean.id);
  assert.ok(afterComplete);
  assert.equal(afterComplete.safeToArchive, true);
  assert.equal(afterComplete.activeAgents.length, 0);
});

test("HTTP archive-preflight & standalone lifecycle endpoints enforce explicit confirm without deleting files", async () => {
  await withServer(async (baseUrl, tokenA, tokenB) => {
    const authA = { Cookie: `ch_session=${tokenA}`, "Content-Type": "application/json" };
    const authB = { Cookie: `ch_session=${tokenB}`, "Content-Type": "application/json" };

    // Create standalone workspace with auto-allocated scratch directory on local host
    const createRes = await fetch(`${baseUrl}/api/workspaces/standalone`, {
      method: "POST",
      headers: authA,
      body: JSON.stringify({ hostId: localHostA.id, title: "Quick Scratch", pinned: true }),
    });
    assert.equal(createRes.status, 201);
    const createdBody = (await createRes.json()) as { workspace: { id: string; projectId: string | null; cwd: string; pinned: boolean } };
    assert.equal(createdBody.workspace.projectId, null);
    assert.equal(createdBody.workspace.pinned, true);
    assert.equal(fs.existsSync(createdBody.workspace.cwd), true);

    // Remote standalone workspace without cwd is rejected
    const badRemote = await fetch(`${baseUrl}/api/workspaces/standalone`, {
      method: "POST",
      headers: authA,
      body: JSON.stringify({ hostId: remoteHostA.id, title: "Remote Scratch" }),
    });
    assert.equal(badRemote.status, 400);

    // Preflight dirty workspace returns warnings
    const preflightRes = await fetch(`${baseUrl}/api/workspaces/${wsDirty.id}/archive-preflight`, {
      headers: authA,
    });
    assert.equal(preflightRes.status, 200);
    const preflightBody = (await preflightRes.json()) as { preflight: { safeToArchive: boolean; git: { totalChanged: number } } };
    assert.equal(preflightBody.preflight.safeToArchive, false);
    assert.equal(preflightBody.preflight.git.totalChanged, 2);

    // Cross-user preflight denied
    const crossRes = await fetch(`${baseUrl}/api/workspaces/${wsDirty.id}/archive-preflight`, {
      headers: authB,
    });
    assert.equal(crossRes.status, 404);

    // Archiving dirty workspace without explicit confirmArchive returns 409
    const blockedArchive = await fetch(`${baseUrl}/api/workspaces/${wsDirty.id}/lifecycle`, {
      method: "PATCH",
      headers: authA,
      body: JSON.stringify({ archived: true }),
    });
    assert.equal(blockedArchive.status, 409);
    const blockedBody = (await blockedArchive.json()) as { code: string };
    assert.equal(blockedBody.code, "archive_confirmation_required");

    // Explicit confirmArchive succeeds and leaves files intact on disk
    const confirmedArchive = await fetch(`${baseUrl}/api/workspaces/${wsDirty.id}/lifecycle`, {
      method: "PATCH",
      headers: authA,
      body: JSON.stringify({ archived: true, confirmArchive: true }),
    });
    assert.equal(confirmedArchive.status, 200);
    assert.equal(fs.existsSync(path.join(dirtyRepoDir, "notes.txt")), true);

    // Listed under /api/workspaces/archived
    const archivedList = await fetch(`${baseUrl}/api/workspaces/archived`, { headers: authA });
    assert.equal(archivedList.status, 200);
    const archivedBody = (await archivedList.json()) as { workspaces: Array<{ id: string }> };
    assert.equal(archivedBody.workspaces.some((w) => w.id === wsDirty.id), true);

    // Restore succeeds cleanly
    const restoreRes = await fetch(`${baseUrl}/api/workspaces/${wsDirty.id}/lifecycle`, {
      method: "PATCH",
      headers: authA,
      body: JSON.stringify({ archived: false }),
    });
    assert.equal(restoreRes.status, 200);
  });
});

test.after(() => {
  try {
    dbMod.db.close();
  } catch {
    /* already closed */
  }
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* Windows SQLite handle release may lag slightly on exit */
  }
});
