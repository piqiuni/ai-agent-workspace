import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "w20-git-worktrees-test-"));
process.env.CODEX_HUB_DATA = tmpRoot;

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const inspectorMod = await import("../src/git/inspector.js");
const worktreesMod = await import("../src/git/worktrees.js");
const { gitWorktreeSettingsRouter, gitWorktreesRouter } = await import("../src/routes/gitWorktrees.js");
const { gitRouter } = await import("../src/routes/git.js");

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* ignore cleanup timing */
  }
});

test("parseWorktreePorcelain extracts main, branch, locked, and prunable entries", () => {
  const sample = [
    "worktree /srv/app",
    "HEAD 1111222233334444",
    "branch refs/heads/main",
    "",
    "worktree /srv/app-wt/feat-x",
    "HEAD aaaabbbbccccdddd",
    "branch refs/heads/sovrel/feat-x",
    "locked manual hold",
    "",
    "worktree /srv/app-wt/gone",
    "HEAD deadbeef",
    "detached",
    "prunable gitdir file points to non-existent location",
  ].join("\n");

  const entries = worktreesMod.parseWorktreePorcelain(sample);
  assert.equal(entries.length, 3);
  assert.equal(entries[0]!.isMain, true);
  assert.equal(entries[0]!.branch, "main");
  assert.equal(entries[1]!.isMain, false);
  assert.equal(entries[1]!.locked, true);
  assert.equal(entries[1]!.lockReason, "manual hold");
  assert.equal(entries[2]!.detached, true);
  assert.equal(entries[2]!.prunable, true);
  assert.match(entries[2]!.pruneReason ?? "", /non-existent/);
});

test("SSH Git cwd containment and argv helpers enforce registered workspace scope", () => {
  const allowed = worktreesMod.resolveAuthorizedSshGitCwd("/srv/repos/app/sub", [
    "/srv/repos/app",
  ]);
  assert.equal(allowed, "/srv/repos/app/sub");

  assert.throws(
    () => worktreesMod.resolveAuthorizedSshGitCwd("/etc/passwd", ["/srv/repos/app"]),
    /inside a registered Workspace|filesystem root/i,
  );
  assert.throws(
    () => worktreesMod.resolveAuthorizedSshGitCwd("/srv/repos/../secret", ["/srv/repos/app"]),
    /POSIX/,
  );

  assert.deepEqual(worktreesMod.buildSshGitArgv("/srv/app", ["worktree", "list", "--porcelain"]), [
    "git",
    "-C",
    "/srv/app",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "safe.bareRepository=explicit",
    "-c",
    "diff.relative=false",
    "-c",
    "diff.suppressBlankEmpty=false",
    "-c",
    "diff.textconv=false",
    "worktree",
    "list",
    "--porcelain",
  ]);
});

test("settings persistence and real local Git worktree lifecycle protect main and run hooks", async () => {
  const userId = "u-wt-1";
  dbMod.createUser({
    id: userId,
    username: "wt_user",
    passwordHash: authMod.hashPassword("pw-123456"),
    role: "admin",
  });
  const hostId = "h-local-wt";
  dbMod.insertHost(userId, hostId, { name: "local", kind: "local" });
  const host = dbMod.getHost(userId, hostId)!;

  const updated = worktreesMod.setUserGitWorktreeSettings(userId, {
    branchPrefix: "feature",
    defaultBaseBranch: "main",
    autoFetchOnOpen: true,
    postCreateHook: "echo hook-ran",
  });
  assert.equal(updated.branchPrefix, "feature/");
  assert.equal(updated.autoFetchOnOpen, true);
  assert.equal(updated.postCreateHook, "echo hook-ran");
  assert.deepEqual(worktreesMod.getUserGitWorktreeSettings(userId), updated);

  const repoDir = path.join(tmpRoot, "sample-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

  dbMod.insertWorkspace({
    id: "ws-wt-1",
    userId,
    projectId: null,
    hostId,
    cwd: repoDir,
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });

  const worktreeBase = path.join(tmpRoot, "wt-out");
  const created = await inspectorMod.createSessionWorktree(repoDir, {
    branchName: "feature/test-wt",
    baseBranch: "main",
    worktreeRootDir: worktreeBase,
  });
  assert.equal(created.branch, "feature/test-wt");

  const listed = await worktreesMod.listGitWorktrees(host, repoDir);
  assert.equal(listed.worktrees.length, 2);
  assert.equal(listed.worktrees[0]!.isMain, true);
  assert.equal(listed.worktrees[1]!.branch, "feature/test-wt");
  assert.equal(listed.worktrees[0]!.dirty, false);
  assert.equal(listed.worktrees[1]!.dirty, false);
  fs.writeFileSync(path.join(created.worktreePath, "dirty-only.txt"), "pending\n", "utf8");
  const dirty = await worktreesMod.listGitWorktrees(host, repoDir);
  assert.equal(dirty.worktrees[1]!.branch, "feature/test-wt");
  assert.equal(dirty.worktrees[1]!.dirty, true);
  fs.unlinkSync(path.join(created.worktreePath, "dirty-only.txt"));

  const hookRes = await worktreesMod.runPostCreateHook(host, created.worktreePath, "echo hook-ran");
  assert.equal(hookRes.executed, true);
  assert.equal(hookRes.ok, true);
  assert.match(hookRes.stdout, /hook-ran/);

  await assert.rejects(
    () => worktreesMod.removeGitWorktree(host, repoDir, listed.worktrees[0]!.path),
    /primary repository worktree/i,
  );

  const cookie = `ch_session=${authMod.createSessionToken(userId)}`;
  const app = express();
  app.use((req, _res, next) => {
    const out: Record<string, string> = {};
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = out;
    next();
  });
  app.use(express.json());
  app.use("/api/settings", gitWorktreeSettingsRouter);
  app.use("/api/hosts", gitRouter);
  app.use("/api/hosts", gitWorktreesRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/api`;
  try {
    const getPrefs = await fetch(`${baseUrl}/settings/git-worktrees`, { headers: { cookie } });
    assert.equal(getPrefs.status, 200);

    const removeRes = await fetch(`${baseUrl}/hosts/${hostId}/git/worktrees/remove`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ cwd: repoDir, worktreePath: created.worktreePath, force: true }),
    });
    assert.equal(removeRes.status, 200);

    const pruneRes = await fetch(`${baseUrl}/hosts/${hostId}/git/worktrees/prune`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ cwd: repoDir }),
    });
    assert.equal(pruneRes.status, 200);

    const afterList = await worktreesMod.listGitWorktrees(host, repoDir);
    assert.equal(afterList.worktrees.length, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
