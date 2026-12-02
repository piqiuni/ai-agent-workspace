import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-terminal-cwd-"));
process.env.CODEX_HUB_DATA = temp;

const {
  db,
  createUser,
  insertHost,
  insertWorkspace,
  savePathMapping,
} = await import("../src/db.js");
const {
  authorizedTerminalCwd,
  openCodexTerminal,
  prepareTerminalLaunch,
} = await import("../src/codexTerminal.js");
import type { HostRow } from "../src/db.js";

const platform = process.platform === "win32" ? "win32" : "posix";
const caseSensitivity =
  process.platform === "win32"
    ? "insensitive"
    : process.platform === "darwin"
      ? "unknown"
      : "sensitive";

createUser({
  id: "user-terminal",
  username: "terminal-fixture",
  passwordHash: "unused",
  role: "admin",
});

const localHome = fs.mkdtempSync(path.join(temp, "workspace-terminal-home-"));

const localHost = insertHost("user-terminal", "host-terminal", {
  name: "local terminal fixture",
  kind: "local",
  platform,
  caseSensitivity,
  homePath: localHome,
});

function assertCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    error.name === "WorkspaceScopeError" &&
    (error as { code?: string }).code === code
  );
}

function registerWorkspace(
  id: string,
  host: HostRow,
  root: string,
  state: "verified" | "failed" = "verified",
): string {
  const workspace = insertWorkspace({
    id,
    userId: host.userId,
    projectId: null,
    hostId: host.id,
    cwd: root,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  savePathMapping({
    userId: host.userId,
    hostId: host.id,
    workspaceId: workspace.id,
    localRoot: null,
    hostRoot: state === "verified" ? fs.realpathSync(root) : null,
    state,
    platform,
    caseSensitivity,
    homePath: null,
    verifiedAt: state === "verified" ? Date.now() : null,
    errorCode: state === "verified" ? null : "path_unverified",
    error: state === "verified" ? null : "fixture failure",
  });
  return workspace.id;
}

function registerRemoteWorkspace(id: string, host: HostRow, hostRoot: string): void {
  insertWorkspace({
    id,
    userId: host.userId,
    projectId: null,
    hostId: host.id,
    cwd: hostRoot,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  savePathMapping({
    userId: host.userId,
    hostId: host.id,
    workspaceId: id,
    localRoot: null,
    hostRoot,
    state: "verified",
    platform: "posix",
    caseSensitivity: "sensitive",
    homePath: "/home/fixture",
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
}

test.after(async () => {
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^workspace-terminal-cwd-/);
  await rm(target, { recursive: true, force: true });
});

test("verified workspace root becomes the PTY cwd", async () => {
  const root = fs.mkdtempSync(path.join(tempBase, "workspace-terminal-root-"));
  registerWorkspace("workspace-terminal-a", localHost, root);

  const cwd = await authorizedTerminalCwd(localHost.userId, localHost, root);
  assert.equal(cwd, fs.realpathSync(root));
});

test("unregistered local session cwd inside the Host home is allowed", async () => {
  const sessionCwd = fs.mkdtempSync(path.join(localHome, "session-cwd-"));
  const cwd = await authorizedTerminalCwd(localHost.userId, localHost, sessionCwd);
  assert.equal(cwd, fs.realpathSync(sessionCwd));
});

test("unregistered local session cwd outside the Host home is refused", async () => {
  const stranger = fs.mkdtempSync(path.join(tempBase, "workspace-terminal-stranger-"));
  await assert.rejects(
    authorizedTerminalCwd(localHost.userId, localHost, stranger),
    (error: unknown) =>
      assertCode(error, "path_outside_scope") &&
      /register and verify a workspace/i.test((error as Error).message),
  );
});

test("a missing local session cwd is refused with an actionable code", async () => {
  const missing = path.join(localHome, "missing-session-cwd");
  await assert.rejects(
    authorizedTerminalCwd(localHost.userId, localHost, missing),
    (error: unknown) =>
      assertCode(error, "path_unverified") &&
      /register and verify/i.test((error as Error).message),
  );
});

test("a failed mapping does not grant a cwd outside the Host home", async () => {
  const root = fs.mkdtempSync(path.join(tempBase, "workspace-terminal-failed-"));
  registerWorkspace("workspace-terminal-failed", localHost, root, "failed");
  await assert.rejects(
    authorizedTerminalCwd(localHost.userId, localHost, root),
    (error: unknown) => assertCode(error, "path_outside_scope"),
  );
});

test("a local symlink that escapes the Host home is refused", async () => {
  const outside = fs.mkdtempSync(path.join(tempBase, "workspace-terminal-escape-"));
  const link = path.join(localHome, "escape-link");
  fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");

  await assert.rejects(
    authorizedTerminalCwd(localHost.userId, localHost, link),
    (error: unknown) => assertCode(error, "path_outside_scope"),
  );
  fs.unlinkSync(link);
});

test("a removed workspace directory is refused by the Host realpath check", async () => {
  const root = fs.mkdtempSync(path.join(tempBase, "workspace-terminal-gone-"));
  registerWorkspace("workspace-terminal-gone", localHost, root);
  fs.rmSync(root, { recursive: true, force: true });

  await assert.rejects(
    authorizedTerminalCwd(localHost.userId, localHost, root),
    (error: unknown) => assertCode(error, "path_unverified"),
  );
});

test("another Host's workspace cannot authorize this Host's PTY", async () => {
  const otherHost = insertHost("user-terminal", "host-terminal-other", {
    name: "other terminal fixture",
    kind: "local",
  });
  const otherRoot = fs.mkdtempSync(path.join(tempBase, "workspace-terminal-other-"));
  registerWorkspace("workspace-terminal-other", otherHost, otherRoot);

  await assert.rejects(
    authorizedTerminalCwd(localHost.userId, localHost, otherRoot),
    (error: unknown) => assertCode(error, "path_outside_scope"),
  );
});

test("WS Hosts cannot borrow the Gateway filesystem for PTY cwd", async () => {
  const wsHost = insertHost("user-terminal", "host-terminal-ws", {
    name: "ws terminal fixture",
    kind: "ws",
    wsUrl: "ws://127.0.0.1:1",
  });
  const root = fs.mkdtempSync(path.join(tempBase, "workspace-terminal-ws-"));
  registerWorkspace("workspace-terminal-ws", wsHost, root);

  await assert.rejects(
    authorizedTerminalCwd(wsHost.userId, wsHost, root),
    (error: unknown) => assertCode(error, "platform_unsupported"),
  );
});

test("terminal preparation rejects before the spawn step", async () => {
  const root = fs.mkdtempSync(path.join(tempBase, "workspace-terminal-launch-"));
  registerWorkspace("workspace-terminal-launch", localHost, root);

  let requestCalls = 0;
  const connection = {
    async managedCodexTerminalTarget() {
      return {
        kind: "local",
        url: "ws://127.0.0.1:1",
        token: "fixture",
        binary: "codex",
        serverVersion: null,
      };
    },
    async request<T>(method: string): Promise<T> {
      requestCalls += 1;
      if (method === "thread/turns/list") return { data: [{ id: "fixture-turn" }] } as T;
      assert.equal(method, "thread/read");
      return { thread: { cwd: path.join(tempBase, "not-a-workspace") } } as T;
    },
  };

  await assert.rejects(
    prepareTerminalLaunch(localHost, localHost.userId, "fixture-thread", connection),
    (error: unknown) => assertCode(error, "path_unverified"),
  );
  assert.equal(requestCalls, 2);

  const verified = {
    async managedCodexTerminalTarget() {
      return {
        kind: "local",
        url: "ws://127.0.0.1:1",
        token: "fixture",
        binary: "codex",
        serverVersion: null,
      };
    },
    async request<T>(method: string): Promise<T> {
      if (method === "thread/turns/list") return { data: [{ id: "fixture-turn" }] } as T;
      return { thread: { cwd: root } } as T;
    },
  };
  const prepared = await prepareTerminalLaunch(
    localHost,
    localHost.userId,
    "fixture-thread",
    verified,
  );
  assert.equal(prepared.cwd, fs.realpathSync(root));
});

test("an SSH Host without the managed transport is refused before any connection", async () => {
  const sshHost = insertHost("user-terminal", "host-terminal-ssh", {
    name: "ssh terminal fixture",
    kind: "ssh",
    sshTarget: "fixture@127.0.0.1",
  });
  await assert.rejects(
    openCodexTerminal(sshHost, sshHost.userId, "fixture-thread"),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "conflict" &&
      /managed app-server transport/.test(error.message),
  );
});

test("an SSH Host without a verified workspace refuses with an actionable code", async () => {
  const sshHost = insertHost("user-terminal", "host-terminal-ssh-unmapped", {
    name: "unmapped ssh terminal fixture",
    kind: "ssh",
    sshTarget: "fixture@127.0.0.1",
    platform: "posix",
    caseSensitivity: "sensitive",
    homePath: "/home/fixture",
  });

  await assert.rejects(
    authorizedTerminalCwd(sshHost.userId, sshHost, "/home/fixture/repo"),
    (error: unknown) =>
      assertCode(error, "path_unverified") &&
      /register and verify a workspace/i.test((error as Error).message),
  );
});

test("SSH cwd containment and path failures stay distinct", async () => {
  const sshHost = insertHost("user-terminal", "host-terminal-ssh-mapped", {
    name: "mapped ssh terminal fixture",
    kind: "ssh",
    sshTarget: "fixture@127.0.0.1",
    platform: "posix",
    caseSensitivity: "sensitive",
    homePath: "/home/fixture",
  });
  registerRemoteWorkspace("workspace-terminal-ssh-mapped", sshHost, "/srv/repo");

  const inside = await authorizedTerminalCwd(sshHost.userId, sshHost, "/srv/repo/sub", {
    runRemoteAsync: async () => ({
      ok: true,
      stdout: "root=/srv/repo\ntarget=/srv/repo/sub\n",
      stderr: "",
      code: 0,
      timedOut: false,
    }),
  });
  assert.equal(inside, "/srv/repo/sub");

  await assert.rejects(
    authorizedTerminalCwd(sshHost.userId, sshHost, "/srv/other"),
    (error: unknown) =>
      assertCode(error, "path_outside_scope") &&
      /register and verify the workspace/i.test((error as Error).message),
  );

  await assert.rejects(
    authorizedTerminalCwd(sshHost.userId, sshHost, "/srv/repo/missing", {
      runRemoteAsync: async () => ({
        ok: false,
        stdout: "",
        stderr: "",
        code: 4,
        timedOut: false,
      }),
    }),
    (error: unknown) =>
      assertCode(error, "path_unverified") &&
      /verify the workspace root/i.test((error as Error).message),
  );

  await assert.rejects(
    authorizedTerminalCwd(sshHost.userId, sshHost, "/srv/repo", {
      runRemoteAsync: async () => ({
        ok: false,
        stdout: "",
        stderr: "connection lost",
        code: 255,
        timedOut: false,
      }),
    }),
    (error: unknown) =>
      assertCode(error, "host_offline") &&
      /SSH Host is online/i.test((error as Error).message),
  );
});
