import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import express from "express";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-r3-plan-auto-gh-"));
process.env.CODEX_HUB_DATA = path.join(tempRoot, "data");

after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore Windows SQLite lock cleanup */
  }
});

function createGitRepoDir(relName: string, remoteUrl: string): string {
  const dir = path.join(tempRoot, relName);
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".git", "config"),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${remoteUrl}\n`,
  );
  return dir;
}

test("buildManagedPmCatalog detects GitHub repo on unverified local workspaces, skips symlinks, checks taskWorkspaces, and reports pmConfigured", async () => {
  const db = await import("../src/db.js");
  const pmDb = await import("../src/db/pmBindings.js");
  const twDb = await import("../src/db/taskWorkspaces.js");
  const { buildManagedPmCatalog } = await import("../src/pm/managedCatalog.js");

  const userId = "u-r3-cat";
  db.createUser({ id: userId, username: "r3cat", passwordHash: "pw", role: "admin" });
  db.insertHost(userId, "h-local", { name: "Local", kind: "local", enabled: true });

  // 1) Unverified local workspace pointing to a real non-symlink repo
  const unverifiedRepo = createGitRepoDir("unverified-repo", "https://github.com/acme/unverified-app.git");
  db.insertProject(userId, "p-unverified", "Unverified Repo");
  db.insertWorkspace({
    id: "ws-unverified",
    userId,
    projectId: "p-unverified",
    hostId: "h-local",
    cwd: unverifiedRepo,
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });

  // 2) Symlink local workspace must not be inspected
  const symlinkTarget = createGitRepoDir("symlink-target", "git@github.com:acme/symlinked.git");
  const symlinkPath = path.join(tempRoot, "symlink-ws");
  fs.symlinkSync(symlinkTarget, symlinkPath, process.platform === "win32" ? "junction" : "dir");
  db.insertProject(userId, "p-symlink", "Symlink Repo");
  db.insertWorkspace({
    id: "ws-symlink",
    userId,
    projectId: "p-symlink",
    hostId: "h-local",
    cwd: symlinkPath,
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });

  // 3) Workspace dir without .git, matched by taskWorkspace whose worktreePath has .git/config
  const plainDir = path.join(tempRoot, "plain-parent");
  const wtRepo = createGitRepoDir("tw-worktree-repo", "git@github.com:acme/from-task-wt.git");
  fs.mkdirSync(plainDir, { recursive: true });
  db.insertProject(userId, "p-tw", "Task Workspace Repo");
  db.insertWorkspace({
    id: "ws-tw",
    userId,
    projectId: "p-tw",
    hostId: "h-local",
    cwd: plainDir,
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });
  twDb.createTaskWorkspace({
    userId,
    hostId: "h-local",
    projectCwd: plainDir,
    title: "Linked task workspace",
    branchName: "feat/test",
    worktreePath: wtRepo,
  });

  const before = buildManagedPmCatalog(userId);
  const pUnv = before.projects.find((p) => p.id === "p-unverified");
  const pSym = before.projects.find((p) => p.id === "p-symlink");
  const pTw = before.projects.find((p) => p.id === "p-tw");

  assert.equal(pUnv?.detectedGithubRepo, "acme/unverified-app");
  assert.equal(pUnv?.pmConfigured, false);
  assert.equal(pUnv?.syncGitHubBoard, false);
  assert.equal(pUnv?.workspaces[0]?.verified, false);

  assert.equal(pSym?.detectedGithubRepo, null);
  assert.equal(pTw?.detectedGithubRepo, "acme/from-task-wt");
  assert.equal(pmDb.defaultProjectPmConfig(userId, "p-unverified").syncGitHubBoard, false);

  // Explicit row sets pmConfigured = true even when syncGitHubBoard is explicitly false
  pmDb.upsertProjectPmConfig(userId, "p-unverified", { syncGitHubBoard: false });
  const afterCfg = buildManagedPmCatalog(userId);
  assert.equal(afterCfg.projects.find((p) => p.id === "p-unverified")?.pmConfigured, true);
  assert.equal(afterCfg.projects.find((p) => p.id === "p-unverified")?.syncGitHubBoard, false);
});

test("PUT /projects/:id/pm/config auto-infers githubRepo from managed local .git/config when omitted or empty", async () => {
  const db = await import("../src/db.js");
  const auth = await import("../src/auth.js");
  const { createPmRouter } = await import("../src/routes/pm.js");

  const userId = "u-r3-route";
  db.createUser({ id: userId, username: "r3route", passwordHash: "pw", role: "admin" });
  db.insertHost(userId, "h-route", { name: "Local", kind: "local", enabled: true });
  const repo = createGitRepoDir("route-infer-repo", "https://github.com/acme/inferred-board.git");
  db.insertProject(userId, "p-route", "Inferred Project");
  db.insertWorkspace({
    id: "ws-route",
    userId,
    projectId: "p-route",
    hostId: "h-route",
    cwd: repo,
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const raw = req.headers.cookie ?? "";
    const cookies: Record<string, string> = {};
    for (const part of raw.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) cookies[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use("/api/projects/:id/pm", createPmRouter());

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const cookie = `ch_session=${encodeURIComponent(auth.createSessionToken(userId))}`;

  try {
    // 1) mode='github' with omitted githubRepo auto-infers
    const r1 = await fetch(`http://127.0.0.1:${addr.port}/api/projects/p-route/pm/config`, {
      method: "PUT",
      headers: { cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "github" }),
    });
    assert.equal(r1.status, 200);
    const b1 = (await r1.json()) as { config: { mode: string; githubRepo: string | null } };
    assert.equal(b1.config.mode, "github");
    assert.equal(b1.config.githubRepo, "acme/inferred-board");

    // 2) syncGitHubBoard=true with empty githubRepo auto-infers
    const r2 = await fetch(`http://127.0.0.1:${addr.port}/api/projects/p-route/pm/config`, {
      method: "PUT",
      headers: { cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ syncGitHubBoard: true, githubRepo: "" }),
    });
    assert.equal(r2.status, 200);
    const b2 = (await r2.json()) as { config: { syncGitHubBoard: boolean; githubRepo: string | null } };
    assert.equal(b2.config.syncGitHubBoard, true);
    assert.equal(b2.config.githubRepo, "acme/inferred-board");

    // 3) explicit githubRepo is preserved
    const r3 = await fetch(`http://127.0.0.1:${addr.port}/api/projects/p-route/pm/config`, {
      method: "PUT",
      headers: { cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "github", syncGitHubBoard: true, githubRepo: "org/explicit" }),
    });
    assert.equal(r3.status, 200);
    const b3 = (await r3.json()) as { config: { githubRepo: string | null } };
    assert.equal(b3.config.githubRepo, "org/explicit");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test("getProjectDefinitionSelection auto-selects unique available checkout among multiple candidates, keeps ambiguous checkouts manual", async () => {
  const db = await import("../src/db.js");
  const { getProjectDefinitionSelection } = await import("../src/pm/projectDefinition.js");

  const userId = "u-r3-def";
  db.createUser({ id: userId, username: "r3def", passwordHash: "pw", role: "admin" });
  db.insertHost(userId, "h-def", { name: "Local", kind: "local", enabled: true });

  const verify = (wsId: string, dir: string) => {
    db.savePathMapping({
      userId,
      hostId: "h-def",
      workspaceId: wsId,
      localRoot: dir,
      hostRoot: dir,
      state: "verified",
      platform: process.platform === "win32" ? "win32" : "posix",
      caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
      homePath: os.homedir(),
      verifiedAt: Date.now(),
      errorCode: null,
      error: null,
    });
  };

  // Unique available checkout + available worktree => auto-select checkout
  const mainDir = path.join(tempRoot, "def-main");
  const wtDir = path.join(tempRoot, "def-wt");
  fs.mkdirSync(mainDir, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });
  db.insertProject(userId, "p-unique-co", "Unique Checkout");
  db.insertWorkspace({
    id: "ws-co-1", userId, projectId: "p-unique-co", hostId: "h-def",
    cwd: mainDir, branch: "main", kind: "checkout", parentWorkspaceId: null,
  });
  db.insertWorkspace({
    id: "ws-wt-1", userId, projectId: "p-unique-co", hostId: "h-def",
    cwd: wtDir, branch: "feat/x", kind: "worktree", parentWorkspaceId: "ws-co-1",
  });
  verify("ws-co-1", mainDir);
  verify("ws-wt-1", wtDir);

  const uniqueSel = getProjectDefinitionSelection(userId, "p-unique-co");
  assert.equal(uniqueSel.requiresWorkspaceSelection, false);
  assert.equal(uniqueSel.bindingWorkspaceId, "ws-co-1");

  // Two available checkouts => remains ambiguous
  const coA = path.join(tempRoot, "def-co-a");
  const coB = path.join(tempRoot, "def-co-b");
  fs.mkdirSync(coA, { recursive: true });
  fs.mkdirSync(coB, { recursive: true });
  db.insertProject(userId, "p-two-co", "Two Checkouts");
  db.insertWorkspace({
    id: "ws-co-a", userId, projectId: "p-two-co", hostId: "h-def",
    cwd: coA, branch: "main", kind: "checkout", parentWorkspaceId: null,
  });
  db.insertWorkspace({
    id: "ws-co-b", userId, projectId: "p-two-co", hostId: "h-def",
    cwd: coB, branch: "main", kind: "checkout", parentWorkspaceId: null,
  });
  verify("ws-co-a", coA);
  verify("ws-co-b", coB);

  const ambSel = getProjectDefinitionSelection(userId, "p-two-co");
  assert.equal(ambSel.requiresWorkspaceSelection, true);
  assert.equal(ambSel.bindingWorkspaceId, null);
});
