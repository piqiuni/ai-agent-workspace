import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "wt-sync-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const taskDb = await import("../src/db/taskWorkspaces.js");
const { syncPaseoTaskWorkspacesFromSnapshot } = await import("../src/sessions/paseoTaskWorkspaceSync.js");
const { listGitBranches } = await import("../src/git/worktrees.js");
const { taskWorkspaceGitContext } = await import("../src/taskWorkspaceWorktrees.js");
const { db: connection } = await import("../src/db/core.js");

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

test.after(() => {
  connection.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("syncPaseoTaskWorkspacesFromSnapshot rejects main-repo symlink alias as worktreePath, preserves branch, heals legacy rows, and keeps real linked worktrees", () => {
  const user = dbMod.createUser({
    id: "u-wt",
    username: "wt-user",
    passwordHash: authMod.hashPassword("pw"),
    role: "member",
  });
  const sshHost = dbMod.insertHost(user.id, "zgca", {
    name: "zgca",
    kind: "ssh",
    sshTarget: "ldl@zgca.test",
    homePath: "/home/ldl",
  });
  const legacyId = `paseo:${sshHost.id}:wks_legacy`;
  taskDb.createTaskWorkspace({
    id: legacyId,
    userId: user.id,
    hostId: sshHost.id,
    projectCwd: "/home/ldl/nav_agent",
    title: "Legacy Alias Task",
    branchName: "main",
    worktreePath: "/homes/250404017/nav_agent",
  });

  const summary = syncPaseoTaskWorkspacesFromSnapshot(user.id, sshHost, {
    projects: [{ projectId: "p1", rootPath: "/home/ldl/nav_agent", _realRootPath: "/homes/250404017/nav_agent" }],
    workspaces: [
      {
        workspaceId: "wks_legacy",
        projectId: "p1",
        cwd: "/home/ldl/nav_agent",
        worktreeRoot: "/homes/250404017/nav_agent",
        branch: "main",
        _realCwd: "/homes/250404017/nav_agent",
        _realWorktreeRoot: "/homes/250404017/nav_agent",
        _worktreeIsMainRepo: true,
      },
      {
        workspaceId: "wks_alias_new",
        projectId: "p1",
        title: "New Main Repo Task",
        cwd: "/home/ldl/nav_agent",
        worktreeRoot: "/homes/250404017/nav_agent",
        branch: "feat/main-checkout",
        _realCwd: "/homes/250404017/nav_agent",
        _realWorktreeRoot: "/homes/250404017/nav_agent",
        _worktreeIsMainRepo: true,
      },
      {
        workspaceId: "wks_real_wt",
        projectId: "p1",
        title: "Real Linked WT",
        cwd: "/homes/250404017/tmp/vln_wt/exp1",
        worktreeRoot: "/homes/250404017/tmp/vln_wt/exp1",
        branch: "exp/vln-1",
        _realCwd: "/homes/250404017/tmp/vln_wt/exp1",
        _realWorktreeRoot: "/homes/250404017/tmp/vln_wt/exp1",
        _worktreeIsMainRepo: false,
      },
    ],
    agents: [],
  });

  assert.equal(summary.importedTaskWorkspaces, 2);
  const healed = taskDb.getTaskWorkspace(user.id, legacyId);
  assert.equal(healed?.worktreePath, null, "legacy main-repo alias should be cleared");
  assert.equal(healed?.branchName, "main");

  const newAlias = taskDb.getTaskWorkspace(user.id, `paseo:${sshHost.id}:wks_alias_new`);
  assert.equal(newAlias?.worktreePath, null);
  assert.equal(newAlias?.branchName, "feat/main-checkout");

  const realWt = taskDb.getTaskWorkspace(user.id, `paseo:${sshHost.id}:wks_real_wt`);
  assert.equal(realWt?.worktreePath, "/homes/250404017/tmp/vln_wt/exp1");
  assert.equal(realWt?.branchName, "exp/vln-1");
});

test("listGitBranches and taskWorkspaceGitContext expose repoWorktrees and local branches", async () => {
  const repo = path.join(root, "nav-repo");
  const linked = path.join(root, "nav-wt-exp");
  fs.mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Fixture");
  git(repo, "config", "user.email", "fixture@example.com");
  fs.writeFileSync(path.join(repo, "README.md"), "ok\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");
  git(repo, "branch", "side-branch-only");
  git(repo, "worktree", "add", "-b", "exp/wt", linked);

  const user = dbMod.createUser({
    id: "u-wt-local",
    username: "wt-local",
    passwordHash: authMod.hashPassword("pw"),
    role: "member",
  });
  const localHost = dbMod.insertHost(user.id, "local-wt", { name: "Local", kind: "local" });
  dbMod.insertWorkspace({
    id: "ws-nav-local",
    userId: user.id,
    projectId: null,
    hostId: localHost.id,
    cwd: repo,
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });

  const branches = await listGitBranches(localHost, repo);
  assert.ok(branches.some((b) => b.name === "main" && b.current));
  assert.ok(branches.some((b) => b.name === "side-branch-only" && !b.worktreePath));
  assert.ok(branches.some((b) => b.name === "exp/wt" && Boolean(b.worktreePath)));

  const tw = taskDb.createTaskWorkspace({
    userId: user.id,
    hostId: localHost.id,
    projectCwd: repo,
    title: "Exp Task",
    worktreePath: linked,
    branchName: "exp/wt",
  });
  const ctx = await taskWorkspaceGitContext(tw);
  assert.equal(ctx.state, "clean");
  assert.ok((ctx.repoWorktrees?.length ?? 0) >= 2);
  assert.ok(ctx.branches?.some((b) => b.name === "side-branch-only"));
});
