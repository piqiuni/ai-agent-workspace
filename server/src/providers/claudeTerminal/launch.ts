import crypto from "node:crypto";
import { spawn } from "node:child_process";
import pty from "node-pty";
import { WebSocket } from "ws";
import { quote, remoteCommand, sshArgs } from "../../rpc/ssh.js";
import { wrapRemoteShellCommand } from "../../rpc/remotePathBootstrap.js";
import { classifySshStderr } from "../../sshFailure.js";
import { recordSpeedEvent } from "../../usage/speedTracker.js";
import {
  claudeChildEnvironment,
  remoteConfigDirExport,
  sshChildEnvironment,
} from "./env.js";
import { cleanupRemote } from "./remoteCleanup.js";
import {
  MAX_OUTPUT_BYTES,
  MAX_REMOTE_STDERR_BYTES,
  type ClaudeTerminalRuntime,
  type ClaudeTerminalSession,
} from "./types.js";

export function send(socket: WebSocket | null, message: object): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

function estimateTerminalTokens(data: string): number {
  const clean = data.replace(ANSI_ESCAPE_RE, "").replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  if (!clean) return 0;
  return Math.min(64, Math.max(1, Math.ceil(clean.length / 4)));
}

function appendOutput(session: ClaudeTerminalSession, data: string): void {
  session.output = (session.output + data).slice(-MAX_OUTPUT_BYTES);
  const delta = estimateTerminalTokens(data);
  if (delta > 0) {
    recordSpeedEvent({
      userId: session.userId,
      hostId: session.host.id,
      hostName: session.host.config.name,
      provider: "claude-code",
      sessionId: session.sessionId,
      deltaOutputTokens: delta,
      active: true,
      activeReason: "streaming",
    });
  }
  send(session.socket, { type: "output", data });
}

function launchLocal(session: ClaudeTerminalSession): void {
  const childEnv = claudeChildEnvironment(process.env, session.configDir);

  const child = pty.spawn(
    session.binary,
    ["--resume", session.nativeId],
    {
      name: "xterm-256color",
      cols: 100,
      rows: 30,
      cwd: session.cwd,
      env: childEnv,
      ...(process.platform === "win32" ? { useConpty: true } : {}),
    },
  );
  session.process = child;
  session.remote = null;
  session.exited = null;
  recordSpeedEvent({
    userId: session.userId,
    hostId: session.host.id,
    hostName: session.host.config.name,
    provider: "claude-code",
    sessionId: session.sessionId,
    active: true,
    lifecycle: true,
    activeReason: "thinking",
  });
  child.onData((data) => appendOutput(session, data));
  child.onExit(({ exitCode, signal }) => {
    session.process = null;
    session.exited = { code: exitCode, ...(signal ? { signal } : {}) };
    recordSpeedEvent({
      userId: session.userId,
      hostId: session.host.id,
      hostName: session.host.config.name,
      provider: "claude-code",
      sessionId: session.sessionId,
      active: false,
    });
    send(session.socket, { type: "exit", ...session.exited });
  });
}

/**
 * `ssh -tt` gives the remote CLI a real terminal. The Gateway only forwards
 * bytes to that SSH stream; it does not create a local PTY or parse the
 * remote terminal output.
 */
function launchRemote(session: ClaudeTerminalSession): void {
  const config = session.host.config;
  const runtimeId = crypto.randomBytes(8).toString("hex");
  const pidFile = `/tmp/aiaw-claude-pty-${runtimeId}.pid`;
  const script = [
    "umask 077",
    `cd ${quote(session.cwd)}`,
    `(set -C; printf '%s\\n' "$$" > ${quote(pidFile)}) || exit 1`,
    ...(session.configDir ? [remoteConfigDirExport(session.configDir)] : []),
    `exec ${quote(session.binary)} --resume ${quote(session.nativeId)}`,
  ].join("\n");

  const child = spawn(
    "ssh",
    [
      ...sshArgs(config, 15, { allocateTty: true }),
      wrapRemoteShellCommand(remoteCommand(config, ["sh", "-c", script])),
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: sshChildEnvironment(),
    },
  );
  session.remote = { pidFile, binary: session.binary, nativeId: session.nativeId };
  session.exited = null;
  recordSpeedEvent({
    userId: session.userId,
    hostId: session.host.id,
    hostName: session.host.config.name,
    provider: "claude-code",
    sessionId: session.sessionId,
    active: true,
    lifecycle: true,
    activeReason: "thinking",
  });
  let stderr = "";
  let settled = false;

  const finish = (code: number | null): void => {
    if (settled) return;
    settled = true;
    session.process = null;
    session.exited = { code: code ?? 1 };
    recordSpeedEvent({
      userId: session.userId,
      hostId: session.host.id,
      hostName: session.host.config.name,
      provider: "claude-code",
      sessionId: session.sessionId,
      active: false,
    });
    const reason = classifySshStderr(stderr);
    send(session.socket, { type: "exit", ...session.exited, ...(reason ? { reason } : {}) });
    void cleanupRemote(session);
  };

  child.stdout?.on("data", (chunk: Buffer) => appendOutput(session, chunk.toString("utf8")));
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderr.length < MAX_REMOTE_STDERR_BYTES) {
      stderr = (stderr + chunk.toString("utf8")).slice(-MAX_REMOTE_STDERR_BYTES);
    }
  });
  child.once("error", () => finish(1));
  child.once("close", (code) => finish(code));

  session.process = {
    write(data: string) {
      if (!child.stdin?.writable) throw new Error("SSH Claude terminal is not running");
      child.stdin.write(data);
    },
    resize() {
      // A remote PTY size cannot be changed through plain `ssh -tt`; keep the
      // remote session on its default size instead of pretending to resize it.
    },
    kill() {
      child.kill();
    },
  };
}

export function launch(
  session: ClaudeTerminalSession,
  runtime: ClaudeTerminalRuntime = {},
): void {
  session.startedAt = Date.now();
  if (runtime.launch) {
    runtime.launch(session);
    return;
  }
  if (session.host.config.kind === "ssh") launchRemote(session);
  else launchLocal(session);
}
