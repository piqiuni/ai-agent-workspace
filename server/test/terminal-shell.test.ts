import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-terminal-shell-"));
process.env.CODEX_HUB_DATA = temp;

const {
  db,
  createUser,
  insertHost,
  insertWorkspace,
  savePathMapping,
} = await import("../src/db.js");
const { verifiedWorkspaceScopeForCwd, verifiedWorkspaceScopeForRoot } = await import(
  "../src/hostPathScope.js"
);
const {
  getShellTerminalContext,
  isSensitiveOrBroadPath,
  registerAndVerifyTerminalWorkspace,
  resolveShellTerminalCwd,
  ShellTerminalScopeError,
} = await import("../src/terminalShell.js");

const platform = process.platform === "win32" ? "win32" : "posix";
const caseSensitivity =
  process.platform === "win32"
    ? "insensitive"
    : process.platform === "darwin"
      ? "unknown"
      : "sensitive";

createUser({
  id: "user-shell",
  username: "shell-fixture",
  passwordHash: "unused",
  role: "admin",
});

const localHome = fs.mkdtempSync(path.join(temp, "shell-home-"));
const localHost = insertHost("user-shell", "host-shell-local", {
  name: "local shell host",
  kind: "local",
  platform,
  caseSensitivity,
  homePath: localHome,
});

test.after(async () => {
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  await rm(target, { recursive: true, force: true });
});

test("isSensitiveOrBroadPath blocks roots, home dirs, and system dirs while allowing project dirs", () => {
  const winSemantics = {
    platform: "win32" as const,
    caseSensitivity: "insensitive" as const,
    homePath: "C:\\Users\\admin",
  };
  assert.equal(isSensitiveOrBroadPath("C:\\", winSemantics), true);
  assert.equal(isSensitiveOrBroadPath("C:\\Windows", winSemantics), true);
  assert.equal(isSensitiveOrBroadPath("C:\\Windows\\System32", winSemantics), true);
  assert.equal(isSensitiveOrBroadPath("C:\\Program Files\\Node", winSemantics), true);
  assert.equal(isSensitiveOrBroadPath("C:\\Users\\admin", winSemantics), true);
  assert.equal(isSensitiveOrBroadPath("C:\\Projects\\3DPrint", winSemantics), false);

  const posixSemantics = {
    platform: "posix" as const,
    caseSensitivity: "sensitive" as const,
    homePath: "/home/dev",
  };
  assert.equal(isSensitiveOrBroadPath("/", posixSemantics), true);
  assert.equal(isSensitiveOrBroadPath("/etc", posixSemantics), true);
  assert.equal(isSensitiveOrBroadPath("/etc/ssh", posixSemantics), true);
  assert.equal(isSensitiveOrBroadPath("/home/dev", posixSemantics), true);
  assert.equal(isSensitiveOrBroadPath("/srv/projects/3DPrint", posixSemantics), false);
});

test("Windows drive letter casing, slashes, and subdirectories resolve cleanly in hostPathScope", () => {
  const winHost = insertHost("user-shell", "host-shell-win-norm", {
    name: "win normalization fixture",
    kind: "local",
    platform: "win32",
    caseSensitivity: "insensitive",
    homePath: "C:\\Users\\dev",
  });
  insertWorkspace({
    id: "ws-win-norm",
    userId: "user-shell",
    projectId: null,
    hostId: winHost.id,
    cwd: "C:\\Projects\\3DPrint",
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  savePathMapping({
    userId: "user-shell",
    hostId: winHost.id,
    workspaceId: "ws-win-norm",
    localRoot: null,
    hostRoot: "C:\\Projects\\3DPrint",
    state: "verified",
    platform: "win32",
    caseSensitivity: "insensitive",
    homePath: "C:\\Users\\dev",
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });

  const exact = verifiedWorkspaceScopeForRoot("user-shell", winHost, "c:/projects/3dprint/");
  assert.equal(exact.workspaceId, "ws-win-norm");

  const sub = verifiedWorkspaceScopeForCwd("user-shell", winHost, "c:/Projects/3DPrint/models/stl");
  assert.equal(sub.scope.workspaceId, "ws-win-norm");
  assert.equal(sub.target, "C:\\Projects\\3DPrint\\models\\stl");
});

test("shell terminal falls back to local home when cwd is omitted and offers one-click registration for outside dirs", async () => {
  const defaultCwd = await resolveShellTerminalCwd("user-shell", localHost, {});
  assert.equal(defaultCwd, fs.realpathSync(localHome));

  const outsideDir = fs.mkdtempSync(path.join(tempBase, "shell-project-3dprint-"));
  try {
    await assert.rejects(
      resolveShellTerminalCwd("user-shell", localHost, { cwd: outsideDir }),
      (error: unknown) => {
        assert.ok(error instanceof ShellTerminalScopeError);
        assert.equal(error.code, "path_unverified");
        assert.equal(error.recovery.canRegisterWorkspace, true);
        assert.equal(error.recovery.fallbackCwd, fs.realpathSync(localHome));
        return true;
      },
    );

    const registered = await registerAndVerifyTerminalWorkspace("user-shell", localHost, outsideDir);
    assert.equal(registered.verification.state, "verified");
    assert.equal(registered.cwd, fs.realpathSync(outsideDir));

    const resolvedAfterRegister = await resolveShellTerminalCwd("user-shell", localHost, {
      cwd: outsideDir,
    });
    assert.equal(resolvedAfterRegister, fs.realpathSync(outsideDir));

    const context = getShellTerminalContext("user-shell", localHost);
    assert.equal(context.shellSupported, true);
    assert.ok(context.verifiedWorkspaces.some((ws) => ws.root === fs.realpathSync(outsideDir)));
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("registerAndVerifyTerminalWorkspace refuses broad roots, system dirs, and symlinks to them", async () => {
  const rootPath = process.platform === "win32" ? "C:\\" : "/";
  await assert.rejects(
    registerAndVerifyTerminalWorkspace("user-shell", localHost, rootPath),
    (error: unknown) =>
      error instanceof Error && (error as { code?: string }).code === "path_outside_scope",
  );

  const systemPath = process.platform === "win32" ? "C:\\Windows" : "/etc";
  if (fs.existsSync(systemPath)) {
    await assert.rejects(
      registerAndVerifyTerminalWorkspace("user-shell", localHost, systemPath),
      (error: unknown) =>
        error instanceof Error && (error as { code?: string }).code === "path_outside_scope",
    );

    const linkPath = path.join(temp, "symlink-to-system");
    try {
      fs.symlinkSync(systemPath, linkPath, process.platform === "win32" ? "junction" : "dir");
      await assert.rejects(
        registerAndVerifyTerminalWorkspace("user-shell", localHost, linkPath),
        (error: unknown) =>
          error instanceof Error && (error as { code?: string }).code === "path_outside_scope",
      );
    } finally {
      try {
        fs.unlinkSync(linkPath);
      } catch {
        /* ignore if symlink creation was restricted */
      }
    }
  }
});
