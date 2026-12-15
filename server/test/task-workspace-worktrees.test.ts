import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-worktrees-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");
process.env.PASEO_HOME = path.join(root, "paseo");
const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const taskDb = await import("../src/db/taskWorkspaces.js");
const { taskWorkspacesRouter } = await import("../src/routes/taskWorkspaces.js");
const { gitWorktreesRouter } = await import("../src/routes/gitWorktrees.js");
const { paseoImportRouter } = await import("../src/routes/paseoImport.js");
const service = await import("../src/taskWorkspaceWorktrees.js");
const { db: connection } = await import("../src/db/core.js");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const repo = path.join(root, "repo");
fs.mkdirSync(repo);
git(repo, "init", "-b", "main");
git(repo, "config", "user.name", "Fixture");
git(repo, "config", "user.email", "fixture@example.com");
fs.writeFileSync(path.join(repo, "file.txt"), "base\n");
fs.writeFileSync(path.join(repo, ".gitignore"), "ignored/\n");
git(repo, "add", "."); git(repo, "commit", "-m", "fixture");
const trees = [1, 2, 3].map(index => path.join(root, `tree-${index}`));
trees.forEach((tree, index) => git(repo, "worktree", "add", "-b", `task-${index + 1}`, tree));
const users = ["owner", "other"].map(id => db.createUser({
  id, username: id, passwordHash: auth.hashPassword("fixture-password"), role: "member",
}));
const hosts = users.map((user, index) => db.insertHost(user.id, `local-${index}`, { name: "Local", kind: "local" }));
users.forEach((user, index) => db.insertWorkspace({
  id: `project-${index}`, userId: user.id, projectId: null, hostId: hosts[index].id,
  cwd: repo, branch: "main", kind: "checkout", parentWorkspaceId: null,
}));
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  (req as express.Request & { cookies: Record<string, string> }).cookies =
    Object.fromEntries(String(req.headers.cookie ?? "").split(";").filter(Boolean).map(item => {
      const at = item.indexOf("="); return [item.slice(0, at).trim(), item.slice(at + 1)];
    }));
  next();
});
app.use("/api/task-workspaces", taskWorkspacesRouter);
app.use("/api/hosts", gitWorktreesRouter);
app.use("/api/hosts", paseoImportRouter);
const server = http.createServer(app);
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
async function request(route: string, body?: unknown, method = "POST", user = 0) {
  const response = await fetch(`${base}${route}`, {
    method, headers: { cookie: `ch_session=${auth.createSessionToken(users[user].id)}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as any };
}
test.after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  connection.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("HTTP bindings isolate real checkouts and reject bypasses, dirty cleanup and session migration", async () => {
  const create = (tree: string, user = 0) => request("/task-workspaces", {
    hostId: hosts[user].id, projectCwd: repo, title: "Task", worktreePath: tree,
  }, "POST", user);
  const a = await create(trees[0]); const b = await create(trees[1]);
  assert.equal(a.status, 201, JSON.stringify(a.body));
  assert.equal(b.status, 201, JSON.stringify(b.body));
  const aid = a.body.taskWorkspace.id;
  const bid = b.body.taskWorkspace.id;
  assert.equal((await create(trees[0], 1)).status, 409, "same physical checkout across local host aliases");
  assert.equal((await create(repo)).status, 409, "main worktree is not isolated");
  assert.equal((await create(root)).status, 409, "arbitrary path");
  fs.writeFileSync(path.join(trees[2], "initial-untracked"), "keep");
  assert.equal((await create(trees[2])).body.code, "worktree_not_clean");
  fs.unlinkSync(path.join(trees[2], "initial-untracked"));
  fs.mkdirSync(path.join(trees[2], "ignored"));
  fs.writeFileSync(path.join(trees[2], "ignored", "initial"), "keep");
  assert.equal((await create(trees[2])).body.code, "worktree_not_clean");
  fs.rmSync(path.join(trees[2], "ignored"), { recursive: true });
  assert.equal((await request("/task-workspaces", {
    hostId: hosts[0].id, projectCwd: repo, title: "Existing sessions",
    worktreePath: trees[2], initialSessions: [{ sessionId: "existing" }],
  })).body.code, "workspace_busy");
  git(repo, "worktree", "lock", trees[2]);
  assert.equal((await create(trees[2])).status, 409, "locked checkout");
  git(repo, "worktree", "unlock", trees[2]);
  const alias = path.join(root, "alias");
  fs.symlinkSync(trees[0], alias, process.platform === "win32" ? "junction" : "dir");
  assert.equal((await create(alias, 1)).status, 409, "symlink cannot bypass exclusive binding");
  assert.equal((await request(`/task-workspaces/${aid}`, { worktreePath: trees[2] }, "PATCH")).status, 409);
  assert.equal((await request(`/task-workspaces/${aid}/worktree`, undefined, "GET", 1)).status, 404);
  assert.equal((await request(`/hosts/${hosts[0].id}/git/worktrees/remove`, {
    cwd: repo, worktreePath: trees[0], force: true,
  })).status, 409, "generic force endpoint cannot bypass binding");
  const before = taskDb.getTaskWorkspace(users[0].id, aid);
  const clean = await request(`/task-workspaces/${aid}/worktree`, undefined, "GET");
  assert.equal(clean.body.gitContext.state, "clean");
  assert.deepEqual(taskDb.getTaskWorkspace(users[0].id, aid), before, "status is read-only");
  fs.writeFileSync(path.join(trees[0], "untracked.txt"), "keep");
  assert.equal((await request(`/task-workspaces/${aid}/worktree`, undefined, "GET")).body.gitContext.state, "dirty");
  const change = (id: string, expectedPath: string, action = "bind", worktreePath = trees[2]) =>
    request(`/task-workspaces/${id}/worktree`, {
      action,
      expectedPath: taskDb.getTaskWorkspace(users[0].id, id)?.worktreePath ?? expectedPath,
      worktreePath, confirmed: true,
    });
  assert.equal((await change(aid, trees[0])).status, 409);
  assert.equal((await change(aid, trees[0], "cleanup")).status, 409);
  assert.equal(git(trees[1], "branch", "--show-current"), "task-2");
  assert.equal(git(trees[1], "status", "--porcelain"), "");
  fs.unlinkSync(path.join(trees[0], "untracked.txt"));
  const rebound = await change(aid, trees[0]);
  assert.equal(rebound.status, 200, JSON.stringify(rebound.body));
  assert.equal((await request(`/task-workspaces/${aid}/worktree`, {
    action: "bind", expectedPath: a.body.taskWorkspace.worktreePath,
    worktreePath: trees[0], confirmed: true,
  })).body.code, "binding_conflict");
  assert.equal(git(trees[1], "branch", "--show-current"), "task-2");
  assert.equal((await request(`/task-workspaces/${aid}/sessions`, { sessionId: "native-a" })).status, 200);
  assert.equal((await request(`/task-workspaces/${bid}/sessions`, { sessionId: "native-b" })).status, 200);
  assert.equal((await change(aid, trees[2], "cleanup")).body.code, "workspace_busy");
  assert.equal((await change(aid, trees[2], "bind", trees[0])).body.code, "workspace_busy");
  assert.equal(db.listWorkspaces(users[0].id).find(item => item.id === "project-0")?.cwd, repo);
  await request(`/task-workspaces/${aid}/sessions`, { action: "unbind", sessionId: "native-a" });
  fs.mkdirSync(path.join(trees[2], "ignored")); fs.writeFileSync(path.join(trees[2], "ignored", "asset"), "keep");
  assert.equal((await change(aid, trees[2], "cleanup")).status, 409, "non-force Git removal protects ignored assets");
  assert.equal(fs.existsSync(path.join(trees[2], "ignored", "asset")), true);
  fs.rmSync(path.join(trees[2], "ignored"), { recursive: true });
  assert.equal((await change(aid, trees[2], "cleanup")).status, 200);
  assert.equal(fs.existsSync(trees[2]), false);
  assert.equal(taskDb.getTaskWorkspace(users[0].id, aid)?.worktreePath, null);
});

test("shared fence orders session attachment before rebind validation", async () => {
  const ws = taskDb.createTaskWorkspace({
    userId: users[0].id, hostId: hosts[0].id, projectCwd: repo, title: "Race", worktreePath: trees[0],
  });
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const attachment = service.withTaskWorkspaceFence(async () => {
    entered(); await barrier;
    taskDb.bindTaskWorkspaceSession(users[0].id, ws.id, { sessionId: "busy" });
  });
  await started;
  const cleanup = service.changeTaskWorktree(users[0].id, ws.id, {
    action: "cleanup", expectedPath: trees[0], confirmed: true,
  });
  release();
  await attachment;
  await assert.rejects(cleanup, /native sessions/);
});

test("workspace listing and automatic Paseo synchronization wait for the mutation fence", async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const mutation = service.withTaskWorkspaceFence(async () => { entered(); await barrier; });
  await started;
  let settled = false;
  const listing = request("/task-workspaces", undefined, "GET").then(result => {
    settled = true; return result;
  });
  let importSettled = false;
  const imported = request(`/hosts/${hosts[0].id}/import-paseo`, undefined, "POST").then(result => {
    importSettled = true; return result;
  });
  // A fence checkpoint queued after the GET must remain pending as well.
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(importSettled, false);
  release();
  await mutation;
  assert.equal((await listing).status, 200);
  assert.equal((await imported).status, 200);
});
