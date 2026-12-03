import crypto from "node:crypto";
import { spawn } from "node:child_process";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import express, { type Request, type Response } from "express";
import pty, { type IPty } from "node-pty";
import { WebSocket, WebSocketServer } from "ws";
import { readSessionToken, requireUser, type AuthenticatedRequest } from "./auth.js";
import {
  ClaudeTranscriptError,
  isClaudeNativeId,
  readClaudeTranscript,
} from "./claude.js";
import { authorizedTerminalCwd } from "./codexTerminal.js";
import { getHost, type HostConfig, type HostRow } from "./db.js";
import { env } from "./env.js";
import {
  HostDisabledError,
  disabledHostPayload,
  ensureHostEnabled,
  isHostDisabled,
} from "./hostDisabled.js";
import { WorkspaceScopeError } from "./hostPathScope.js";
import { runRemoteAsync } from "./rpc/host-connection.js";
import { quote, remoteCommand, sshArgs } from "./rpc/ssh.js";
import { classifySshStderr } from "./sshFailure.js";

const MAX_INPUT_BYTES = 16 * 1024;
const MAX_PENDING_INPUT_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_REMOTE_STDERR_BYTES = 8 * 1024;
const CLAUDE_SESSION_PREFIX = "claude:";
const sessions = new Map<string, ClaudeTerminalSession>();
const starting = new Map<string, Promise<ClaudeTerminalSession>>();

export class ClaudeTerminalError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "ClaudeTerminalError";
    this.status = status;
    this.code = code;
  }
}

interface ClaudeTerminalSession {
  id: string;
  userId: string;
  host: HostRow;
  sessionId: string;
  nativeId: string;
  cwd: string;
  binary: string;
  configDir: string;
  process: ClaudeTerminalProcess | null;
  output: string;
  socket: WebSocket | null;
  exited: { code: number; signal?: number } | null;
  pendingInputBytes: number;
  remote: RemoteTerminalIdentity | null;
  cleanup: Promise<RemoteCleanupResult> | null;
  relaunching: Promise<void> | null;
  startedAt: number;
  lastCleanup?: RemoteCleanupResult;
}

/** The small surface shared by a Gateway ConPTY child and an SSH `-tt` stream. */
export interface ClaudeTerminalProcess {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

interface RemoteTerminalIdentity {
  pidFile: string;
  binary: string;
  nativeId: string;
}

export type RemoteCleanupStatus =
  | "not_remote"
  | "cleaned"
  | "process_not_found"
  | "pid_file_missing"
  | "pid_file_incomplete"
  | "unverified"
  | "still_running"
  | "failed";

export interface RemoteCleanupResult {
  status: RemoteCleanupStatus;
  code: number | null;
  attempts: number;
  timedOut: boolean;
}

export interface ClaudeTerminalInputReceipt {
  type: "input-ack" | "input-error";
  id: string;
  error?: string;
}

/**
 * Apply one WebSocket frame to the Claude PTY. Returns `null` for frames that
 * are not terminal input so the caller keeps ownership of resize/unknown
 * frames. A successful receipt means the bytes were handed to `IPty.write`,
 * never that Claude parsed them or completed a turn.
 */
export function writeClaudeTerminalInput(
  target: { process: Pick<IPty, "write"> | null; pendingInputBytes: number },
  message: Record<string, unknown>,
): ClaudeTerminalInputReceipt | null {
  if (message.type !== "input") return null;
  const id = String(message.id ?? "");
  const data = String(message.data ?? "");
  if (!id || id.length > 100 || Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES) {
    return { type: "input-error", id, error: "terminal input frame is invalid or too large" };
  }
  const bytes = Buffer.byteLength(data, "utf8");
  if (target.pendingInputBytes + bytes > MAX_PENDING_INPUT_BYTES) {
    return { type: "input-error", id, error: "terminal input backlog is full" };
  }
  target.pendingInputBytes += bytes;
  try {
    if (!target.process) throw new Error("Claude terminal process is not running");
    target.process.write(data);
    return { type: "input-ack", id };
  } catch (error) {
    return {
      type: "input-error",
      id,
      error: error instanceof Error ? error.message : "Claude terminal input failed",
    };
  } finally {
    target.pendingInputBytes = Math.max(0, target.pendingInputBytes - bytes);
  }
}

export interface ClaudeTerminalLaunch {
  nativeId: string;
  cwd: string;
  binary: string;
  configDir: string;
}

export interface ClaudeTerminalPreparationRuntime {
  /** Test seam; never replaces the Host's transcript binding in production. */
  readTranscript?: typeof readClaudeTranscript;
  authorizeCwd?: typeof authorizedTerminalCwd;
}

export interface ClaudeTerminalRuntime extends ClaudeTerminalPreparationRuntime {
  /** Test seam for the PTY/SSH spawn; production uses the default launchers. */
  launch?: (session: ClaudeTerminalSession) => void;
}

function sessionKey(userId: string, hostId: string, sessionId: string): string {
  return JSON.stringify([userId, hostId, sessionId]);
}

function claudeConfigDir(home: string): string {
  const expanded = home === "~" || home.startsWith("~/")
    ? path.join(os.homedir(), home === "~" ? "" : home.slice(2))
    : home;
  return path.basename(expanded).toLowerCase() === "projects"
    ? path.dirname(expanded)
    : expanded;
}

/**
 * Every precondition for a Claude PTY, kept separate from the spawn so tests
 * can prove an invalid identity, cwd, or binary never reaches `pty.spawn`.
 */
export async function prepareClaudeTerminalLaunch(
  host: HostRow,
  userId: string,
  sessionId: string,
  runtime: ClaudeTerminalPreparationRuntime = {},
): Promise<ClaudeTerminalLaunch> {
  ensureHostEnabled(host.config);
  if (host.config.kind !== "local" && host.config.kind !== "ssh") {
    throw new ClaudeTerminalError(
      "Claude Code terminal is available only on local and SSH hosts",
      409,
      "conflict",
    );
  }
  if (!sessionId.startsWith(CLAUDE_SESSION_PREFIX)) {
    throw new ClaudeTerminalError("session is not a Claude Code session", 400, "validation_failed");
  }
  const nativeId = sessionId.slice(CLAUDE_SESSION_PREFIX.length);
  if (!isClaudeNativeId(nativeId)) {
    throw new ClaudeTerminalError("Claude Code session ID is invalid", 400, "validation_failed");
  }

  // A Gateway-local executable path cannot be executed on an SSH Host. Remote
  // Claude therefore requires an explicit Host value, never the env fallback.
  const binary = String(
    host.config.kind === "ssh"
      ? host.config.claudeBin || ""
      : host.config.claudeBin || env.claudeBin || "",
  ).trim();
  if (!binary) {
    throw new ClaudeTerminalError(
      host.config.kind === "ssh"
        ? "claudeBin is not configured for this SSH Host"
        : "claudeBin is not configured for this Host",
      409,
      "conflict",
    );
  }

  const configuredHome = String(host.config.claudeHome ?? "").trim();
  if (
    host.config.kind === "ssh" &&
    configuredHome &&
    !configuredHome.startsWith("/") &&
    configuredHome !== "~" &&
    !configuredHome.startsWith("~/")
  ) {
    throw new ClaudeTerminalError(
      "Claude data home must be absolute or start with ~ on an SSH Host",
      400,
      "validation_failed",
    );
  }

  let transcript;
  try {
    transcript = await (runtime.readTranscript ?? readClaudeTranscript)(
      host.config,
      nativeId,
      { turns: 1 },
    );
  } catch (error) {
    if (error instanceof ClaudeTranscriptError) {
      throw new ClaudeTerminalError(error.message, error.status, error.code);
    }
    throw new ClaudeTerminalError(
      "could not read Claude Code session metadata",
      502,
      "upstream_failed",
    );
  }

  const providerCwd = transcript.session.cwd;
  if (!providerCwd) {
    throw new ClaudeTerminalError(
      "Claude Code session has no workspace directory",
      409,
      "path_unverified",
    );
  }
  let cwd: string;
  try {
    cwd = await (runtime.authorizeCwd ?? authorizedTerminalCwd)(userId, host, providerCwd);
  } catch (error) {
    if (error instanceof WorkspaceScopeError) {
      throw new ClaudeTerminalError(error.message, error.status, error.code);
    }
    throw error;
  }

  return {
    nativeId,
    cwd,
    binary,
    configDir:
      host.config.kind === "ssh"
        ? configuredHome
        : claudeConfigDir(host.config.claudeHome || "~/.claude"),
  };
}

function send(socket: WebSocket | null, message: object): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function appendOutput(session: ClaudeTerminalSession, data: string): void {
  session.output = (session.output + data).slice(-MAX_OUTPUT_BYTES);
  send(session.socket, { type: "output", data });
}

export function claudeChildEnvironment(
  source: NodeJS.ProcessEnv = process.env,
  configDir = "",
): Record<string, string> {
  const blocked = /(?:PASSWORD|SECRET|TOKEN|API[_-]?KEY|PRIVATE[_-]?KEY|AUTH)/i;
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== "string" || blocked.test(key) || key.startsWith("CODEX_HUB_")) continue;
    childEnv[key] = value;
  }
  childEnv.TERM = "xterm-256color";
  if (configDir) childEnv.CLAUDE_CONFIG_DIR = configDir;
  return childEnv;
}

/**
 * The Gateway's ssh client needs a usable PATH, terminal-ish locals and the
 * agent socket, plus proxy settings its configured ProxyCommand may consult.
 * Everything else - Hub credentials, provider API keys, unrelated secrets -
 * stays out of the child process.
 */
const SSH_ENV_ALLOWLIST = [
  "PATH",
  // Windows spells PATH as Path and OpenSSH reads its system config from
  // ProgramData; without it ssh.exe exits 255 before printing a diagnostic.
  "Path",
  "HOME",
  "USERPROFILE",
  "ProgramData",
  "SystemRoot",
  "SYSTEMROOT",
  "windir",
  "SystemDrive",
  "ComSpec",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "SSH_ASKPASS",
  "DISPLAY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
] as const;

export function sshChildEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const childEnv: Record<string, string> = {};
  for (const key of SSH_ENV_ALLOWLIST) {
    const value = source[key];
    if (typeof value === "string") childEnv[key] = value;
  }
  return childEnv;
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
  child.onData((data) => appendOutput(session, data));
  child.onExit(({ exitCode, signal }) => {
    session.process = null;
    session.exited = { code: exitCode, ...(signal ? { signal } : {}) };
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
      remoteCommand(config, ["sh", "-c", script]),
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: sshChildEnvironment(),
    },
  );
  session.remote = { pidFile, binary: session.binary, nativeId: session.nativeId };
  session.exited = null;
  let stderr = "";
  let settled = false;

  const finish = (code: number | null): void => {
    if (settled) return;
    settled = true;
    session.process = null;
    session.exited = { code: code ?? 1 };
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

function remoteConfigDirExport(dir: string): string {
  if (dir === "~") return 'export CLAUDE_CONFIG_DIR="$HOME"';
  if (dir.startsWith("~/")) {
    return `export CLAUDE_CONFIG_DIR="$HOME"${quote(dir.slice(1))}`;
  }
  return `export CLAUDE_CONFIG_DIR=${quote(dir)}`;
}

function launch(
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

function cleanupResult(
  status: RemoteCleanupStatus,
  code: number | null,
  attempts = 0,
  timedOut = false,
): RemoteCleanupResult {
  return { status, code, attempts, timedOut };
}

/** Map cleanup exit codes without ever treating an unclear result as success. */
export function remoteCleanupStatus(
  code: number | null,
  timedOut = false,
): RemoteCleanupStatus {
  if (timedOut) return "failed";
  switch (code) {
    case 0:
      return "cleaned";
    case 10:
      return "pid_file_missing";
    case 11:
      return "pid_file_incomplete";
    case 12:
      // The PID file existed but its process is gone; nothing live remains.
      return "process_not_found";
    case 13:
      return "unverified";
    case 14:
      return "still_running";
    default:
      return "failed";
  }
}

function cleanupConfirmed(status: RemoteCleanupStatus): boolean {
  return status === "cleaned" || status === "process_not_found";
}

function cleanupScript(remote: RemoteTerminalIdentity): string {
  const marker = `--resume ${remote.nativeId}`;
  return [
    "set -u",
    `pid_file=${quote(remote.pidFile)}`,
    'if [ ! -e "$pid_file" ]; then exit 10; fi',
    'if [ ! -s "$pid_file" ]; then exit 11; fi',
    'pid=$(cat -- "$pid_file" 2>/dev/null) || exit 11',
    'case "$pid" in ""|*[!0-9]*) rm -f -- "$pid_file"; exit 11 ;; esac',
    'if [ ! -r "/proc/$pid/cmdline" ]; then rm -f -- "$pid_file"; exit 12; fi',
    'args=$(tr "\\0" " " < "/proc/$pid/cmdline" 2>/dev/null || true)',
    `case "$args" in *${quote(remote.binary)}*${quote(marker)}*)`,
    '  kill -TERM "$pid" 2>/dev/null || true',
    '  for _ in 1 2; do kill -0 "$pid" 2>/dev/null || break; sleep 1; done',
    '  args=$(tr "\\0" " " < "/proc/$pid/cmdline" 2>/dev/null || true)',
    `  case "$args" in *${quote(remote.binary)}*${quote(marker)}*) kill -KILL "$pid" 2>/dev/null || true ;; esac`,
    '  if kill -0 "$pid" 2>/dev/null; then exit 14; fi',
    '  ;;',
    '*)',
    '  exit 13',
    '  ;;',
    'esac',
    'rm -f -- "$pid_file"',
  ].join("\n");
}

function runCleanupScript(
  config: HostConfig,
  script: string,
  timeoutMs: number,
): Promise<{ code: number | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let child: ReturnType<typeof spawn> | null = null;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill("SIGTERM");
      } catch {
        /* bounded cleanup */
      }
      finish(null);
      setTimeout(() => {
        try {
          child?.kill("SIGKILL");
        } catch {
          /* abandoned */
        }
      }, 1_000);
    }, timeoutMs);
    try {
      child = spawn(
        "ssh",
        [...sshArgs(config, 4), remoteCommand(config, ["sh", "-c", script])],
        {
          stdio: ["ignore", "ignore", "pipe"],
          windowsHide: true,
          env: sshChildEnvironment(),
        },
      );
    } catch {
      finish(null);
      return;
    }
    child.once("error", () => finish(null));
    child.once("close", (code) => finish(code));
  });
}

/**
 * Precise cleanup of a remote Claude process. The PID comes from our own
 * no-clobber file, and the command line must still contain both the configured
 * executable and this native session ID before any signal is sent.
 *
 * "PID file missing" and "cleanup complete" stay distinct. A terminal closed
 * during startup gets a bounded handshake window for the PID file to appear.
 */
async function cleanupRemote(
  session: ClaudeTerminalSession,
  options: { waitMs?: number } = {},
): Promise<RemoteCleanupResult> {
  const remote = session.remote;
  if (!remote) return cleanupResult("not_remote", 0);

  const previous = session.cleanup;
  if (previous) {
    const result = await previous;
    if (cleanupConfirmed(result.status)) return result;
  }

  const recentlyStarted = Date.now() - session.startedAt < 10_000;
  const waitMs = options.waitMs ?? (recentlyStarted ? 2_000 : 0);
  const deadline = Date.now() + waitMs;
  const operation = (async (): Promise<RemoteCleanupResult> => {
    const script = cleanupScript(remote);
    let attempts = 0;
    let result: RemoteCleanupResult;
    for (;;) {
      attempts += 1;
      // Stay inside the Gateway's shutdown grace period even when SSH is slow.
      const outcome = await runCleanupScript(session.host.config, script, 6_000);
      const status = remoteCleanupStatus(outcome.code, outcome.timedOut);
      result = cleanupResult(status, outcome.code, attempts, outcome.timedOut);
      if (cleanupConfirmed(status)) break;
      // During startup the PID file can appear before the shell execs Claude,
      // so an unverified command line is retryable inside the window too.
      if (
        status !== "pid_file_missing" &&
        status !== "pid_file_incomplete" &&
        status !== "unverified" &&
        status !== "still_running"
      ) {
        break;
      }
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    session.lastCleanup = result;
    return result;
  })();

  session.cleanup = operation;
  try {
    return await operation;
  } finally {
    if (session.cleanup === operation) session.cleanup = null;
  }
}

/**
 * One Gateway-owned Claude PTY per Host/session. Claude has no structured
 * transport or Codex input owner; ownership here is limited to Gateway
 * terminals and never claims that the user's native Claude process is absent.
 */
async function relaunchIfStopped(
  current: ClaudeTerminalSession,
  host: HostRow,
  userId: string,
  sessionId: string,
  runtime: ClaudeTerminalRuntime,
): Promise<void> {
  if (current.process) return;
  if (current.relaunching) {
    await current.relaunching;
    return;
  }
  const operation = (async () => {
    const prepared = await prepareClaudeTerminalLaunch(host, userId, sessionId, runtime);
    // A prior SSH disconnect may still be reclaiming its remote process.
    // Relaunch only after that bounded cleanup settles.
    if (current.cleanup) await current.cleanup;
    // Another caller may have launched while we were preparing. Check again
    // after every await so two reconnects cannot start two remote processes.
    if (current.process) return;
    current.cwd = prepared.cwd;
    current.binary = prepared.binary;
    current.configDir = prepared.configDir;
    launch(current, runtime);
  })();
  current.relaunching = operation;
  try {
    await operation;
  } finally {
    if (current.relaunching === operation) current.relaunching = null;
  }
}

async function createOrAttach(
  host: HostRow,
  userId: string,
  sessionId: string,
  runtime: ClaudeTerminalRuntime = {},
): Promise<ClaudeTerminalSession> {
  ensureHostEnabled(host.config);
  const key = sessionKey(userId, host.id, sessionId);
  const current = sessions.get(key);
  if (current) {
    if (!current.process) await relaunchIfStopped(current, host, userId, sessionId, runtime);
    return current;
  }
  const pending = starting.get(key);
  if (pending) return pending;

  const operation = (async () => {
    const prepared = await prepareClaudeTerminalLaunch(host, userId, sessionId, runtime);
    const session: ClaudeTerminalSession = {
      id: crypto.randomUUID(),
      userId,
      host,
      sessionId,
      nativeId: prepared.nativeId,
      cwd: prepared.cwd,
      binary: prepared.binary,
      configDir: prepared.configDir,
      process: null,
      output: "",
      socket: null,
      exited: null,
      pendingInputBytes: 0,
      remote: null,
      cleanup: null,
      relaunching: null,
      startedAt: Date.now(),
    };
    launch(session, runtime);
    sessions.set(key, session);
    return session;
  })();
  starting.set(key, operation);
  try {
    return await operation;
  } finally {
    if (starting.get(key) === operation) starting.delete(key);
  }
}

export { createOrAttach as openClaudeTerminal };

function findSession(
  userId: string,
  hostId: string,
  sessionId: string,
  terminalId?: string,
): ClaudeTerminalSession | null {
  const session = sessions.get(sessionKey(userId, hostId, sessionId));
  return session && (!terminalId || session.id === terminalId) ? session : null;
}

export const claudeTerminalRouter = express.Router();

claudeTerminalRouter.post(
  "/:id/sessions/:sid/terminal",
  requireUser,
  async (req: Request, res: Response, next) => {
    const sessionId = String(req.params.sid);
    if (!sessionId.startsWith(CLAUDE_SESSION_PREFIX)) {
      next();
      return;
    }
    const user = (req as AuthenticatedRequest).user!;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    try {
      const session = await createOrAttach(host, user.id, sessionId);
      res.json({ terminalId: session.id, cwd: session.cwd, running: Boolean(session.process) });
    } catch (error) {
      responseForError(res, error);
    }
  },
);

claudeTerminalRouter.delete(
  "/:id/sessions/:sid/terminal",
  requireUser,
  async (req: Request, res: Response, next) => {
    const sessionId = String(req.params.sid);
    if (!sessionId.startsWith(CLAUDE_SESSION_PREFIX)) {
      next();
      return;
    }
    const user = (req as AuthenticatedRequest).user!;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    const session = findSession(user.id, host.id, sessionId);
    if (!session) {
      res.status(404).json({ error: "terminal session not found", code: "not_found" });
      return;
    }
    send(session.socket, { type: "closing", reason: "Claude terminal closed" });
    session.socket?.close(1000, "Claude terminal closed");
    session.process?.kill();
    const cleanup = await cleanupRemote(session, { waitMs: 3_000 });
    if (
      cleanup.status !== "not_remote" &&
      cleanup.status !== "cleaned" &&
      cleanup.status !== "process_not_found"
    ) {
      // Fail closed: the Gateway killed its ssh client, but that is not proof
      // that the remote Claude process stopped. Keep the session addressable so
      // a retry can confirm cleanup instead of reporting a silent success.
      res.status(409).json({
        error: "remote Claude process was not confirmed stopped",
        code: "cleanup_unverified",
        cleanup,
      });
      return;
    }
    sessions.delete(sessionKey(user.id, host.id, sessionId));
    res.json({ ok: true, cleanup: cleanup.status });
  },
);

function responseForError(res: Response, error: unknown): void {
  if (error instanceof HostDisabledError) {
    res.status(409).json(disabledHostPayload());
    return;
  }
  if (error instanceof WorkspaceScopeError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof ClaudeTerminalError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(502).json({
    error: error instanceof Error ? error.message : "could not start Claude terminal",
    code: "upstream_failed",
  });
}

function cookieValue(header: string | undefined, name: string): string {
  for (const part of String(header ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator >= 0 && part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim();
    }
  }
  return "";
}

function reject(socket: Duplex, status: number, message: string): void {
  socket.write(
    `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n` +
      `Content-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
  );
  socket.destroy();
}

const terminalSocketServer = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_INPUT_BYTES + 2048,
});

export function handleClaudeTerminalUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): boolean {
  const url = new URL(request.url ?? "/", "http://localhost");
  const match = url.pathname.match(/^\/api\/hosts\/([^/]+)\/sessions\/([^/]+)\/terminal\/socket$/);
  if (!match) return false;
  let sessionId: string;
  let hostId: string;
  try {
    sessionId = decodeURIComponent(match[2]!);
    hostId = decodeURIComponent(match[1]!);
  } catch {
    reject(socket, 400, "invalid terminal path");
    return true;
  }
  if (!sessionId.startsWith(CLAUDE_SESSION_PREFIX)) return false;

  const origin = String(request.headers.origin ?? "");
  if (origin) {
    let allowed = false;
    try {
      const parsed = new URL(origin);
      allowed = parsed.host.toLowerCase() === String(request.headers.host ?? "").toLowerCase()
        || (parsed.protocol === "tauri:" && parsed.host === "localhost");
    } catch {
      allowed = false;
    }
    if (!allowed) {
      reject(socket, 403, "forbidden origin");
      return true;
    }
  }

  const payload = readSessionToken(cookieValue(request.headers.cookie, "ch_session"));
  const host = payload ? getHost(payload.uid, hostId) : null;
  const terminalId = url.searchParams.get("terminalId") ?? "";
  if (host && isHostDisabled(host.config)) {
    reject(socket, 409, "host is disabled");
    return true;
  }
  const session = payload && host ? findSession(payload.uid, host.id, sessionId, terminalId) : null;
  if (!session) {
    reject(socket, payload ? 404 : 401, payload ? "terminal not found" : "unauthenticated");
    return true;
  }

  terminalSocketServer.handleUpgrade(request, socket, head, (ws) => {
    session.socket?.close(4001, "terminal attached from another client");
    session.socket = ws;
    send(ws, {
      type: "ready",
      terminalId: session.id,
      running: Boolean(session.process),
      ...(session.exited ?? {}),
    });
    if (session.output) send(ws, { type: "output", data: session.output });
    ws.on("message", (raw) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        ws.close(1003, "invalid terminal frame");
        return;
      }
      if (message.type === "resize") {
        const cols = Number(message.cols);
        const rows = Number(message.rows);
        if (
          Number.isInteger(cols) && cols >= 2 && cols <= 300 &&
          Number.isInteger(rows) && rows >= 2 && rows <= 300
        ) {
          session.process?.resize(cols, rows);
        }
        return;
      }
      const receipt = writeClaudeTerminalInput(session, message);
      if (receipt) send(ws, receipt);
    });
    ws.on("close", () => {
      if (session.socket === ws) session.socket = null;
    });
    ws.on("error", () => {
      if (session.socket === ws) session.socket = null;
    });
  });
  return true;
}

export async function closeClaudeTerminals(): Promise<void> {
  const cleanup: Promise<RemoteCleanupResult>[] = [];
  for (const session of sessions.values()) {
    try {
      session.socket?.close(1001, "Gateway shutting down");
    } catch {
      /* one socket must not prevent the other terminals from being reclaimed */
    }
    try {
      session.process?.kill();
    } catch {
      /* remote cleanup below is the authoritative process release */
    }
    cleanup.push(cleanupRemote(session));
  }
  sessions.clear();
  await Promise.allSettled(cleanup);
}
