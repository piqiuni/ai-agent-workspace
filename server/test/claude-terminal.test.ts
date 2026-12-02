import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;

const dataDir = path.join(os.tmpdir(), `codex-hub-claude-terminal-${crypto.randomUUID()}`);
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;

const {
  db,
  createUser,
  getHost,
  insertHost,
  insertWorkspace,
  savePathMapping,
} = await import(distModule("db.js"));
const {
  prepareClaudeTerminalLaunch,
  claudeChildEnvironment,
  sshChildEnvironment,
  openClaudeTerminal,
  handleClaudeTerminalUpgrade,
  remoteCleanupStatus,
  writeClaudeTerminalInput,
} = await import(distModule("claudeTerminal.js"));
const { HostDisabledError } = await import(distModule("hostDisabled.js"));
import type { HostRow } from "../../server/src/db.js";

const platform = process.platform === "win32" ? "win32" : "posix";
const caseSensitivity =
  process.platform === "win32" ? "insensitive" : process.platform === "darwin" ? "unknown" : "sensitive";

createUser({
  id: "user-claude-terminal",
  username: "claude-terminal-fixture",
  passwordHash: "unused",
  role: "admin",
});

const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-terminal-root-"));
const claudeHome = path.join(os.tmpdir(), `claude-terminal-home-${crypto.randomUUID()}`);
const project = path.join(claudeHome, "projects", "fixture-project");
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(
  path.join(project, "session-1.jsonl"),
  JSON.stringify({
    type: "user",
    uuid: "user-1",
    timestamp: "2026-11-27T10:00:00.000Z",
    cwd: root,
    message: { role: "user", content: [{ type: "text", text: "fixture prompt" }] },
  }),
);

const host = insertHost("user-claude-terminal", "host-claude-terminal", {
  name: "Claude terminal fixture",
  kind: "local",
  claudeHome,
  claudeBin: "claude-fixture",
});
assert.ok(host);

function registerWorkspace(id: string, state: "verified" | "failed" = "verified"): void {
  insertWorkspace({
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
    workspaceId: id,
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
}

registerWorkspace("workspace-claude-terminal");

test.after(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(claudeHome, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function codeOf(error: unknown, name: string, code: string): boolean {
  return (
    error instanceof Error &&
    error.name === name &&
    (error as { code?: string }).code === code
  );
}

test("Claude terminal preparation resolves native identity, cwd, binary and config dir", async () => {
  const prepared = await prepareClaudeTerminalLaunch(host as HostRow, host.userId, "claude:session-1");
  assert.equal(prepared.nativeId, "session-1");
  assert.equal(prepared.cwd, fs.realpathSync(root));
  assert.equal(prepared.binary, "claude-fixture");
  assert.equal(prepared.configDir, claudeHome);
});

test("Claude terminal rejects unknown, malformed and traversal identities", async () => {
  await assert.rejects(
    prepareClaudeTerminalLaunch(host as HostRow, host.userId, "claude:missing-session"),
    (error: unknown) => codeOf(error, "ClaudeTerminalError", "not_found"),
  );
  await assert.rejects(
    prepareClaudeTerminalLaunch(host as HostRow, host.userId, "claude:../session-1"),
    (error: unknown) => codeOf(error, "ClaudeTerminalError", "validation_failed"),
  );
  await assert.rejects(
    prepareClaudeTerminalLaunch(host as HostRow, host.userId, "codex:session-1"),
    (error: unknown) => codeOf(error, "ClaudeTerminalError", "validation_failed"),
  );
});

test("Claude terminal requires a cwd inside the Host home or a verified workspace, and an explicit binary", async () => {
  const unverified = insertHost("user-claude-terminal", "host-claude-terminal-unverified", {
    name: "Claude terminal unverified fixture",
    kind: "local",
    claudeHome,
    claudeBin: "claude-fixture",
    platform,
    caseSensitivity,
    homePath: fs.mkdtempSync(path.join(dataDir, "claude-terminal-unverified-home-")),
  });
  await assert.rejects(
    prepareClaudeTerminalLaunch(unverified as HostRow, unverified.userId, "claude:session-1"),
    (error: unknown) => codeOf(error, "ClaudeTerminalError", "path_outside_scope"),
  );

  const noBinary = insertHost("user-claude-terminal", "host-claude-terminal-no-bin", {
    name: "Claude terminal no binary fixture",
    kind: "local",
    claudeHome,
  });
  insertWorkspace({
    id: "workspace-claude-terminal-no-bin",
    userId: noBinary.userId,
    projectId: null,
    hostId: noBinary.id,
    cwd: root,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  savePathMapping({
    userId: noBinary.userId,
    hostId: noBinary.id,
    workspaceId: "workspace-claude-terminal-no-bin",
    localRoot: null,
    hostRoot: fs.realpathSync(root),
    state: "verified",
    platform,
    caseSensitivity,
    homePath: null,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  await assert.rejects(
    prepareClaudeTerminalLaunch(noBinary as HostRow, noBinary.userId, "claude:session-1"),
    (error: unknown) => codeOf(error, "ClaudeTerminalError", "conflict"),
  );
});

test("Claude SSH preparation requires an explicit Host binary and keeps the remote home", async () => {
  const sshHost = insertHost("user-claude-terminal", "host-claude-terminal-ssh", {
    name: "Claude terminal ssh fixture",
    kind: "ssh",
    sshTarget: "fixture@127.0.0.1",
    claudeHome: "/srv/claude-home",
    claudeBin: "/usr/local/bin/claude",
  });
  const prepared = await prepareClaudeTerminalLaunch(
    sshHost as HostRow,
    sshHost.userId,
    "claude:session-1",
    {
      readTranscript: async () => ({ session: { cwd: "/srv/project" } }) as never,
      authorizeCwd: async () => "/srv/project",
    },
  );
  assert.equal(prepared.binary, "/usr/local/bin/claude");
  assert.equal(prepared.configDir, "/srv/claude-home");
  assert.equal(prepared.cwd, "/srv/project");

  const noBinary = insertHost("user-claude-terminal", "host-claude-terminal-ssh-no-bin", {
    name: "Claude terminal ssh no binary fixture",
    kind: "ssh",
    sshTarget: "fixture@127.0.0.1",
    claudeHome: "/srv/claude-home",
  });
  let readTranscriptCalled = false;
  await assert.rejects(
    prepareClaudeTerminalLaunch(noBinary as HostRow, noBinary.userId, "claude:session-1", {
      readTranscript: async () => {
        readTranscriptCalled = true;
        return { session: { cwd: "/srv/project" } } as never;
      },
    }),
    (error: unknown) => codeOf(error, "ClaudeTerminalError", "conflict"),
  );
  assert.equal(readTranscriptCalled, false);
});

test("Claude terminal fails closed for other Host kinds and disabled Hosts", async () => {
  const wsHost = insertHost("user-claude-terminal", "host-claude-terminal-ws", {
    name: "Claude terminal ws fixture",
    kind: "ws",
    wsUrl: "ws://127.0.0.1:8811",
    claudeBin: "claude-fixture",
  });
  await assert.rejects(
    prepareClaudeTerminalLaunch(wsHost as HostRow, wsHost.userId, "claude:session-1"),
    (error: unknown) => codeOf(error, "ClaudeTerminalError", "conflict"),
  );

  await assert.rejects(
    prepareClaudeTerminalLaunch(
      { ...(getHost(host.userId, host.id) as HostRow), config: { ...host.config, enabled: false } },
      host.userId,
      "claude:session-1",
    ),
    HostDisabledError,
  );
});

test("Claude terminal websocket upgrade claims only Claude sessions", () => {
  const codexRequest = {
    url: "/api/hosts/h/sessions/thread-1/terminal/socket?terminalId=x",
    headers: {},
  } as never;
  assert.equal(
    handleClaudeTerminalUpgrade(codexRequest, { write() {}, destroy() {} } as never, Buffer.alloc(0)),
    false,
  );

  let response = "";
  const socket = {
    write(chunk: unknown) {
      response += String(chunk);
    },
    destroy() {},
  } as never;
  const claudeRequest = {
    url: "/api/hosts/h/sessions/claude:session-1/terminal/socket?terminalId=x",
    headers: {},
  } as never;
  assert.equal(handleClaudeTerminalUpgrade(claudeRequest, socket, Buffer.alloc(0)), true);
  assert.match(response, /401 unauthenticated/);
});

test("Claude PTY environment excludes Gateway secrets", () => {
  const child = claudeChildEnvironment(
    {
      PATH: "C:\\Windows",
      HOME: "C:\\Users\\fixture",
      CODEX_HUB_SECRET: "hub-secret",
      CODEX_HUB_ADMIN_PASSWORD: "admin-password",
      ANTHROPIC_API_KEY: "provider-key",
      SAFE_FLAG: "1",
    },
    "C:\\Users\\fixture\\.claude",
  );
  assert.equal(child.PATH, "C:\\Windows");
  assert.equal(child.HOME, "C:\\Users\\fixture");
  assert.equal(child.SAFE_FLAG, "1");
  assert.equal(child.CLAUDE_CONFIG_DIR, "C:\\Users\\fixture\\.claude");
  assert.equal(child.CODEX_HUB_SECRET, undefined);
  assert.equal(child.CODEX_HUB_ADMIN_PASSWORD, undefined);
  assert.equal(child.ANTHROPIC_API_KEY, undefined);
});

test("SSH child environment keeps transport needs and drops Gateway secrets", () => {
  const child = sshChildEnvironment({
    PATH: "/usr/bin:/bin",
    Path: "C:\\Windows\\System32",
    HOME: "/home/fixture",
    ProgramData: "C:\\ProgramData",
    SSH_AUTH_SOCK: "/run/user/1000/agent.sock",
    HTTPS_PROXY: "http://proxy.internal:8080",
    http_proxy: "http://proxy.internal:8080",
    LANG: "C.UTF-8",
    CODEX_HUB_SECRET: "hub-secret",
    CODEX_HUB_ADMIN_PASSWORD: "admin-password",
    ANTHROPIC_API_KEY: "provider-key",
    OPENAI_API_KEY: "provider-key",
    CODEX_HOME: "/home/fixture/.codex",
    NODE_OPTIONS: "--require=/tmp/hook.js",
    UNRELATED_SECRET: "secret",
  });
  assert.equal(child.PATH, "/usr/bin:/bin");
  assert.equal(child.Path, "C:\\Windows\\System32");
  assert.equal(child.HOME, "/home/fixture");
  assert.equal(child.ProgramData, "C:\\ProgramData");
  assert.equal(child.SSH_AUTH_SOCK, "/run/user/1000/agent.sock");
  assert.equal(child.HTTPS_PROXY, "http://proxy.internal:8080");
  assert.equal(child.http_proxy, "http://proxy.internal:8080");
  assert.equal(child.LANG, "C.UTF-8");
  assert.equal(child.CODEX_HUB_SECRET, undefined);
  assert.equal(child.CODEX_HUB_ADMIN_PASSWORD, undefined);
  assert.equal(child.ANTHROPIC_API_KEY, undefined);
  assert.equal(child.OPENAI_API_KEY, undefined);
  assert.equal(child.CODEX_HOME, undefined);
  assert.equal(child.NODE_OPTIONS, undefined);
  assert.equal(child.UNRELATED_SECRET, undefined);
});

test("SSH cleanup exit codes keep missing PID files distinct from success", () => {
  assert.equal(remoteCleanupStatus(0), "cleaned");
  assert.equal(remoteCleanupStatus(10), "pid_file_missing");
  assert.equal(remoteCleanupStatus(11), "pid_file_incomplete");
  assert.equal(remoteCleanupStatus(12), "process_not_found");
  assert.equal(remoteCleanupStatus(13), "unverified");
  assert.equal(remoteCleanupStatus(14), "still_running");
  assert.equal(remoteCleanupStatus(1), "failed");
  assert.equal(remoteCleanupStatus(null), "failed");
  assert.equal(remoteCleanupStatus(null, true), "failed");
});

test("concurrent Claude SSH reconnects prepare and launch only once", async () => {
  const sshHost = insertHost("user-claude-terminal", "host-claude-terminal-reconnect", {
    name: "Claude terminal reconnect fixture",
    kind: "ssh",
    sshTarget: "fixture@127.0.0.1",
    claudeHome: "/srv/claude-home",
    claudeBin: "/usr/local/bin/claude",
  });
  let preparations = 0;
  let launches = 0;
  const runtime = {
    readTranscript: async () => {
      preparations += 1;
      return { session: { cwd: "/srv/project" } } as never;
    },
    authorizeCwd: async () => "/srv/project",
    launch: (session: { process: unknown }) => {
      launches += 1;
      session.process = { write() {}, resize() {}, kill() {} };
    },
  };

  const first = await openClaudeTerminal(
    sshHost,
    sshHost.userId,
    "claude:session-1",
    runtime,
  );
  assert.equal(launches, 1);
  assert.equal(preparations, 1);
  assert.ok(first.process);

  // Simulate an exited process, then attach from two concurrent callers.
  first.process = null;
  const [left, right] = await Promise.all([
    openClaudeTerminal(sshHost, sshHost.userId, "claude:session-1", runtime),
    openClaudeTerminal(sshHost, sshHost.userId, "claude:session-1", runtime),
  ]);
  assert.equal(left.id, right.id);
  assert.equal(launches, 2);
  assert.equal(preparations, 2);
  assert.ok(left.process);
});

test("Claude terminal writes raw input bytes and acknowledges the frame", () => {
  const written: string[] = [];
  const target = {
    process: { write: (data: string) => written.push(data) },
    pendingInputBytes: 0,
  };
  const data = "hello\r\u0000\u001b[A";
  assert.deepEqual(
    writeClaudeTerminalInput(target, { type: "input", id: "frame-1", data }),
    { type: "input-ack", id: "frame-1" },
  );
  // Bytes are handed over verbatim; no trimming or newline normalization.
  assert.deepEqual(written, [data]);
  assert.equal(target.pendingInputBytes, 0);

  // Resize and unknown frames are not Claude input and keep their own handler.
  assert.equal(
    writeClaudeTerminalInput(target, { type: "resize", cols: 100, rows: 30 }),
    null,
  );
  assert.equal(writeClaudeTerminalInput(target, { type: "unknown" }), null);
});

test("Claude terminal reports invalid, oversized and backlogged input failures", () => {
  const write = () => {};
  assert.deepEqual(
    writeClaudeTerminalInput({ process: { write }, pendingInputBytes: 0 }, {
      type: "input",
      id: "",
      data: "payload",
    }),
    { type: "input-error", id: "", error: "terminal input frame is invalid or too large" },
  );
  assert.deepEqual(
    writeClaudeTerminalInput({ process: { write }, pendingInputBytes: 0 }, {
      type: "input",
      id: "too-long",
      data: "x".repeat(16 * 1024 + 1),
    }),
    {
      type: "input-error",
      id: "too-long",
      error: "terminal input frame is invalid or too large",
    },
  );

  const backlogged = { process: { write }, pendingInputBytes: 256 * 1024 };
  assert.deepEqual(
    writeClaudeTerminalInput(backlogged, { type: "input", id: "full", data: "x" }),
    { type: "input-error", id: "full", error: "terminal input backlog is full" },
  );
  // A rejected frame must not consume the accounting budget.
  assert.equal(backlogged.pendingInputBytes, 256 * 1024);
});

test("Claude terminal fails closed when the PTY is not running or the write throws", () => {
  const stopped = { process: null, pendingInputBytes: 0 };
  assert.deepEqual(
    writeClaudeTerminalInput(stopped, { type: "input", id: "stopped", data: "prompt\r" }),
    { type: "input-error", id: "stopped", error: "Claude terminal process is not running" },
  );
  assert.equal(stopped.pendingInputBytes, 0);

  const throwing = {
    process: {
      write: () => {
        throw new Error("pty stream is closed");
      },
    },
    pendingInputBytes: 0,
  };
  assert.deepEqual(
    writeClaudeTerminalInput(throwing, { type: "input", id: "throwing", data: "prompt\r" }),
    { type: "input-error", id: "throwing", error: "pty stream is closed" },
  );
  assert.equal(throwing.pendingInputBytes, 0);
});
