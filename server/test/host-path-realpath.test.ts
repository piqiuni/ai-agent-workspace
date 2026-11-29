import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const repo = path.resolve(import.meta.dirname, "..", "..");
const fixtureDir = path.join(repo, "server", "dist", "realpath-test");

/**
 * Compile into a dedicated subdirectory. Other test files rewrite the top level
 * of `server/dist` concurrently; `tsc` truncates each output before writing it,
 * so an import landing in that window can see a module without its exports.
 */
function compileOnce() {
  execFileSync(process.execPath, [
    "node_modules/typescript/bin/tsc",
    "-p",
    "server/tsconfig.json",
    "--outDir",
    fixtureDir,
    "--sourceMap",
    "false",
  ], {
    cwd: repo,
    stdio: "ignore",
  });
}

function fixtureModule(name: string): string {
  return pathToFileURL(path.join(fixtureDir, name)).href;
}

function sshResult(stdout: string, code = 0): {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
} {
  return { ok: code === 0, stdout, stderr: "", code, timedOut: false };
}

function localScope(root: string) {
  return {
    workspaceId: "workspace-realpath",
    hostId: "host-realpath",
    root,
    semantics: {
      platform: process.platform === "win32" ? "win32" : "posix",
      caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
      homePath: null,
    },
    mapping: {
      id: "mapping-realpath",
      userId: "user-realpath",
      hostId: "host-realpath",
      workspaceId: "workspace-realpath",
      localRoot: null,
      hostRoot: root,
      state: "verified",
      platform: process.platform === "win32" ? "win32" : "posix",
      caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
      homePath: null,
      verifiedAt: Date.now(),
      errorCode: null,
      error: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  };
}

test("compiled realpath guard loads", () => {
  compileOnce();
  assert.ok(true);
});

test("realpath fixture is isolated from the shared dist emit", async () => {
  assert.notEqual(fixtureDir, path.join(repo, "server", "dist"));

  const { HostPathError } = await import(fixtureModule("hostPath.js"));
  const error = new HostPathError("platform_unknown", "probe");
  assert.equal(error.code, "platform_unknown");
  assert.equal(error.name, "HostPathError");
});

test("local Host accepts a real file inside the verified root", async () => {
  const { verifyScopedHostRealPath } = await import(fixtureModule("hostPathRealPath.js"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-realpath-"));
  const file = path.join(root, "inside.png");
  fs.writeFileSync(file, "inside");

  const resolved = await verifyScopedHostRealPath(
    { name: "local fixture", kind: "local" },
    localScope(root),
    file,
  );
  assert.equal(resolved, fs.realpathSync(file));

  fs.rmSync(root, { recursive: true, force: true });
});

test("local Host rejects a Workspace symlink that escapes its root", async () => {
  const { verifyScopedHostRealPath } = await import(fixtureModule("hostPathRealPath.js"));
  const { WorkspaceScopeError } = await import(fixtureModule("hostPathScope.js"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-realpath-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-realpath-outside-"));
  fs.writeFileSync(path.join(outside, "secret.png"), "outside");
  fs.symlinkSync(outside, path.join(root, "escape"), process.platform === "win32" ? "junction" : "dir");

  await assert.rejects(
    () =>
      verifyScopedHostRealPath(
        { name: "local fixture", kind: "local" },
        localScope(root),
        path.join(root, "escape", "secret.png"),
      ),
    (error: unknown) =>
      error instanceof WorkspaceScopeError && error.code === "path_outside_scope",
  );

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

test("local Host reports a missing target without guessing", async () => {
  const { verifyScopedHostRealPath } = await import(fixtureModule("hostPathRealPath.js"));
  const { WorkspaceScopeError } = await import(fixtureModule("hostPathScope.js"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-realpath-"));

  await assert.rejects(
    () =>
      verifyScopedHostRealPath(
        { name: "local fixture", kind: "local" },
        localScope(root),
        path.join(root, "missing.png"),
      ),
    (error: unknown) =>
      error instanceof WorkspaceScopeError && error.code === "path_unverified",
  );

  fs.rmSync(root, { recursive: true, force: true });
});

test("SSH Host checks the Host-reported real paths", async () => {
  const { verifyScopedHostRealPath } = await import(fixtureModule("hostPathRealPath.js"));
  const { WorkspaceScopeError } = await import(fixtureModule("hostPathScope.js"));
  const config = { name: "ssh fixture", kind: "ssh", sshTarget: "fixture" };
  const scope = {
    ...localScope("/srv/repo"),
    root: "/srv/repo",
    semantics: { platform: "posix", caseSensitivity: "sensitive", homePath: null },
  };

  const resolved = await verifyScopedHostRealPath(config, scope, "/srv/repo/a.png", {
    runRemoteAsync: async () =>
      sshResult("root=/srv/repo\ntarget=/srv/repo/a.png\n"),
  });
  assert.equal(resolved, "/srv/repo/a.png");

  await assert.rejects(
    () =>
      verifyScopedHostRealPath(config, scope, "/srv/repo/escape.png", {
        runRemoteAsync: async () =>
          sshResult("root=/srv/repo\ntarget=/srv/outside/escape.png\n"),
      }),
    (error: unknown) =>
      error instanceof WorkspaceScopeError && error.code === "path_outside_scope",
  );
  await assert.rejects(
    () =>
      verifyScopedHostRealPath(config, scope, "/srv/repo/missing.png", {
        runRemoteAsync: async () => sshResult("", 4),
      }),
    (error: unknown) =>
      error instanceof WorkspaceScopeError && error.code === "path_unverified",
  );
  await assert.rejects(
    () =>
      verifyScopedHostRealPath(config, scope, "/srv/repo/a.png", {
        runRemoteAsync: async () => sshResult("", 5),
      }),
    (error: unknown) =>
      error instanceof WorkspaceScopeError && error.code === "platform_unsupported",
  );
  await assert.rejects(
    () =>
      verifyScopedHostRealPath(config, scope, "/srv/repo/a.png", {
        runRemoteAsync: async () => sshResult("", 255),
      }),
    (error: unknown) =>
      error instanceof WorkspaceScopeError && error.code === "host_offline",
  );
});

test("SSH Host rejects a changed Workspace root", async () => {
  const { verifyScopedHostRealPath } = await import(fixtureModule("hostPathRealPath.js"));
  const { WorkspaceScopeError } = await import(fixtureModule("hostPathScope.js"));
  const config = { name: "ssh fixture", kind: "ssh", sshTarget: "fixture" };
  const scope = {
    ...localScope("/srv/repo"),
    root: "/srv/repo",
    semantics: { platform: "posix", caseSensitivity: "sensitive", homePath: null },
  };

  await assert.rejects(
    () =>
      verifyScopedHostRealPath(config, scope, "/srv/repo/a.png", {
        runRemoteAsync: async () =>
          sshResult("root=/srv/replaced\ntarget=/srv/replaced/a.png\n"),
      }),
    (error: unknown) =>
      error instanceof WorkspaceScopeError && error.code === "path_unverified",
  );
});

test("WS and Agent Hosts cannot fake realpath containment", async () => {
  const { verifyScopedHostRealPath } = await import(fixtureModule("hostPathRealPath.js"));
  const { WorkspaceScopeError } = await import(fixtureModule("hostPathScope.js"));

  for (const config of [
    { name: "ws fixture", kind: "ws", wsUrl: "ws://127.0.0.1:1" },
    { name: "agent fixture", kind: "agent", agentId: "missing" },
  ]) {
    await assert.rejects(
      () => verifyScopedHostRealPath(config, localScope("/tmp/repo"), "/tmp/repo/a.png"),
      (error: unknown) =>
        error instanceof WorkspaceScopeError && error.code === "platform_unsupported",
    );
  }
});
