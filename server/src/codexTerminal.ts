import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import pty, { type IPty } from "node-pty";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import express, { type Request, type Response } from "express";
import { readSessionToken, requireUser, type AuthenticatedRequest } from "./auth.js";
import type { HostPathSemantics } from "./contracts.js";
import { getHost, type HostRow } from "./db.js";
import { connectionFor } from "./hub.js";
import {
  codexInputStatus,
  handoffCodexInput,
  InputWriteError,
  revalidateCodexInputOwner,
  withCodexInput,
} from "./codexInput.js";
import {
  HostDisabledError,
  disabledHostPayload,
  ensureHostEnabled,
  isHostDisabled,
} from "./hostDisabled.js";
import {
  type ScopeErrorCode,
  verifiedWorkspaceScopeContaining,
  verifiedWorkspaceScopeForRoot,
  verifiedWorkspaceScopes,
  WorkspaceScopeError,
} from "./hostPathScope.js";
import {
  verifyScopedHostRealPath,
  type HostPathRealPathRuntime,
} from "./hostPathRealPath.js";
import { isHostPathWithinScope, normalizeHostAbsolutePath } from "./hostPath.js";
import { redactAbsolutePaths } from "./probe.js";
import {
  codexVersionFromUserAgent,
  createSshTerminalSpawnDir,
  probeGatewayCodexVersion,
  removeSshTerminalSpawnDir,
  type CodexVersionProbeResult,
} from "./codexTerminalPrereq.js";

const MAX_INPUT_BYTES = 16 * 1024;
const MAX_PENDING_INPUT_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_TERMINAL_CWD_LENGTH = 4096;
const sessions = new Map<string, TerminalSession>();
const starting = new Map<string, Promise<TerminalSession>>();

interface TerminalSession {
  id: string;
  userId: string;
  host: HostRow;
  threadId: string;
  /** Local process cwd. Equal to `scopeCwd` on the Gateway host. */
  cwd: string;
  /** Verified thread/workspace root on the Host; remote-only for SSH. */
  scopeCwd: string;
  target: TerminalTarget;
  connection: TerminalRequester;
  process: IPty | null;
  output: string;
  socket: WebSocket | null;
  exited: { code: number; signal?: number } | null;
  inputTail: Promise<void>;
  pendingInputBytes: number;
  disconnectWatch: NodeJS.Timeout | null;
}

interface TerminalTarget {
  kind: "local" | "ssh";
  url: string;
  token: string;
  binary: string;
  serverVersion: string | null;
  codexHome?: string;
}

/** The subset of HostConnection the terminal preparation needs. */
export interface TerminalRequester {
  managedCodexTerminalTarget(): Promise<TerminalTarget>;
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  listPendingRequests(): Array<{ params: Record<string, unknown> }>;
  readonly connected?: boolean;
}

export interface TerminalLaunchOptions {
  /** Deterministic test seam; production always resolves the Hub connection. */
  connection?: TerminalRequester;
  /** Deterministic test seam for the Gateway TUI version probe. */
  probeVersion?: (binary: string) => CodexVersionProbeResult;
  /** Deterministic test seam for remote realpath verification. */
  realPathRuntime?: HostPathRealPathRuntime;
}

/**
 * The Gateway is the local Host's adapter, so it may use its own platform
 * semantics even when no Workspace has been verified on that Host yet.
 */
function localHostPathSemantics(host: HostRow): HostPathSemantics {
  const platform =
    host.config.platform === "posix" || host.config.platform === "win32"
      ? host.config.platform
      : process.platform === "win32"
        ? "win32"
        : "posix";
  const caseSensitivity =
    host.config.caseSensitivity === "sensitive" ||
    host.config.caseSensitivity === "insensitive" ||
    host.config.caseSensitivity === "unknown"
      ? host.config.caseSensitivity
      : platform === "win32"
        ? "insensitive"
        : process.platform === "darwin"
          ? "unknown"
          : "sensitive";
  return {
    platform,
    caseSensitivity,
    homePath:
      typeof host.config.homePath === "string" && host.config.homePath.trim()
        ? host.config.homePath
        : os.homedir() || null,
  };
}

function canonicalDirectory(value: string, semantics: HostPathSemantics): string | null {
  try {
    const normalized = normalizeHostAbsolutePath(value, semantics);
    const stat = fs.statSync(normalized, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return null;
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(normalized)
      : fs.realpathSync(normalized);
  } catch {
    return null;
  }
}

function cwdError(code: ScopeErrorCode, message: string): WorkspaceScopeError {
  return new WorkspaceScopeError(code, message);
}

/**
 * A local session cwd from a transcript is not a Workspace registration, but it
 * is still bounded by the Host adapter: the directory must exist, must resolve
 * to a directory, and its canonical path must stay inside the Host home or an
 * already verified Workspace root. A symlink that leaves those roots fails.
 */
function authorizedLocalTerminalCwd(
  userId: string,
  host: HostRow,
  providerCwd: string,
): string {
  const semantics = localHostPathSemantics(host);
  const candidate = String(providerCwd ?? "").trim();
  if (!candidate) {
    throw cwdError(
      "path_mapping_missing",
      "session cwd is missing; register and verify a workspace for this session, then retry",
    );
  }
  if (candidate.length > MAX_TERMINAL_CWD_LENGTH || /[\u0000-\u001f]/.test(candidate)) {
    throw cwdError(
      "invalid_path",
      "session cwd is malformed; reopen the session from its workspace, then retry",
    );
  }

  let normalizedCandidate: string;
  try {
    normalizedCandidate = normalizeHostAbsolutePath(candidate, semantics);
  } catch (error) {
    if (error instanceof Error && error.name === "HostPathError") {
      throw cwdError(
        "invalid_path",
        "session cwd is not an absolute path on this Host; reopen the session from its workspace, then retry",
      );
    }
    throw error;
  }
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(normalizedCandidate, { throwIfNoEntry: false });
  } catch {
    throw cwdError(
      "path_unverified",
      "session cwd cannot be inspected on this Host; register and verify the workspace for this session, then retry",
    );
  }
  if (!stat?.isDirectory()) {
    throw cwdError(
      "path_unverified",
      "session cwd does not exist as a directory on this Host; register and verify the workspace for this session, then retry",
    );
  }

  let realCandidate: string;
  try {
    realCandidate =
      typeof fs.realpathSync.native === "function"
        ? fs.realpathSync.native(normalizedCandidate)
        : fs.realpathSync(normalizedCandidate);
  } catch {
    throw cwdError(
      "path_unverified",
      "session cwd cannot be resolved on this Host; register and verify the workspace for this session, then retry",
    );
  }

  const roots = [
    semantics.homePath,
    ...verifiedWorkspaceScopes(userId, host).map((scope) => scope.root),
  ].filter((root): root is string => typeof root === "string" && root.trim() !== "");

  let checkedRoots = 0;
  for (const root of roots) {
    const realRoot = canonicalDirectory(root, semantics);
    if (!realRoot) continue;
    checkedRoots += 1;
    try {
      if (isHostPathWithinScope(realRoot, realCandidate, semantics)) {
        return normalizeHostAbsolutePath(realCandidate, semantics);
      }
    } catch {
      /* a malformed optional root never widens the check */
    }
  }
  if (checkedRoots === 0) {
    throw cwdError(
      "path_unverified",
      "no Host home or verified workspace root is available; register and verify a workspace for this session, then retry",
    );
  }
  throw cwdError(
    "path_outside_scope",
    "session cwd resolves outside this Host's home and verified workspace roots; register and verify a workspace for this session, then retry",
  );
}

async function authorizedSshTerminalCwd(
  userId: string,
  host: HostRow,
  providerCwd: string,
  runtime: HostPathRealPathRuntime,
): Promise<string> {
  const scope = verifiedWorkspaceScopeContaining(userId, host, providerCwd);
  try {
    return await verifyScopedHostRealPath(host.config, scope, providerCwd, runtime);
  } catch (error) {
    if (error instanceof WorkspaceScopeError) {
      if (error.code === "path_unverified") {
        throw cwdError(
          "path_unverified",
          "session cwd does not exist or cannot be resolved on this Host; verify the workspace root, then retry",
        );
      }
      if (error.code === "path_outside_scope") {
        throw cwdError(
          "path_outside_scope",
          "session cwd resolves outside the verified workspace root on this Host; register and verify the correct workspace, then retry",
        );
      }
      if (error.code === "host_offline") {
        throw cwdError(
          "host_offline",
          `${error.message}; confirm the SSH Host is online, then retry`,
        );
      }
    }
    throw error;
  }
}

/**
 * A Provider-reported cwd is a lookup key, never an unconditional grant.
 *
 * Local Hosts may start in an existing session directory as long as its real
 * path stays inside the Host home or a verified Workspace. SSH Hosts require a
 * verified Workspace mapping and re-check the remote real path. Both Terminal
 * and the Codex TUI reach this same function.
 */
export async function authorizedTerminalCwd(
  userId: string,
  host: HostRow,
  providerCwd: string,
  runtime: HostPathRealPathRuntime = {},
): Promise<string> {
  if (host.config.kind === "local") {
    return authorizedLocalTerminalCwd(userId, host, providerCwd);
  }
  if (host.config.kind === "ssh") {
    return await authorizedSshTerminalCwd(userId, host, providerCwd, runtime);
  }
  const scope = verifiedWorkspaceScopeForRoot(userId, host, providerCwd);
  return await verifyScopedHostRealPath(host.config, scope, scope.root, runtime);
}

/**
 * Everything that must succeed before a PTY exists. Kept separate from the
 * spawn path so tests can prove a rejection never reaches `pty.spawn`.
 */
export async function prepareTerminalLaunch(
  host: HostRow,
  userId: string,
  threadId: string,
  connection: TerminalRequester,
  options: TerminalLaunchOptions = {},
): Promise<{ cwd: string; scopeCwd: string; target: TerminalTarget }> {
  const target = await connection.managedCodexTerminalTarget();
  if (target.kind === "ssh") {
    const remoteVersion = codexVersionFromUserAgent(target.serverVersion);
    const local = (options.probeVersion ?? probeGatewayCodexVersion)(target.binary);
    if (!local.ok || !local.version || !remoteVersion || local.version !== remoteVersion) {
      throw new InputWriteError(
        "conflict",
        "Codex SSH terminal requires matching Gateway and host Codex CLI versions",
      );
    }
  }
  let turns: { data?: unknown };
  try {
    turns = await connection.request<{ data?: unknown }>(
      "thread/turns/list",
      { threadId, limit: 1, sortDirection: "desc", itemsView: "summary" },
      20_000,
    );
  } catch (error) {
    if (
      error instanceof Error &&
      /no rollout found for thread id|not materialized yet; thread\/turns\/list is unavailable before first user message/i
        .test(error.message)
    ) {
      throw new InputWriteError(
        "conflict",
        "Send the first message in chat before opening the native Codex terminal",
      );
    }
    throw error;
  }
  if (!Array.isArray(turns.data) || turns.data.length === 0) {
    throw new InputWriteError(
      "conflict",
      "Send the first message in chat before opening the native Codex terminal",
    );
  }
  const result = await connection.request<{ thread?: { cwd?: unknown } }>(
    "thread/read",
    { threadId },
    20_000,
  );
  const providerCwd = typeof result.thread?.cwd === "string" ? result.thread.cwd : "";
  const scopeCwd = await authorizedTerminalCwd(
    userId,
    host,
    providerCwd,
    options.realPathRuntime,
  );
  // The remote app-server reads the thread cwd. The Gateway TUI must not start
  // in the Gateway user's home while the remote cwd is only being verified.
  const cwd = target.kind === "ssh" ? createSshTerminalSpawnDir() : scopeCwd;
  return { cwd, scopeCwd, target };
}

function sessionKey(userId: string, hostId: string, threadId: string): string {
  return JSON.stringify([userId, hostId, threadId]);
}

function send(socket: WebSocket | null, message: Record<string, unknown>): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function appendOutput(session: TerminalSession, data: string): void {
  session.output = (session.output + data).slice(-MAX_OUTPUT_BYTES);
  send(session.socket, { type: "output", data });
}

function stopDisconnectWatch(session: TerminalSession): void {
  if (!session.disconnectWatch) return;
  clearInterval(session.disconnectWatch);
  session.disconnectWatch = null;
}

function launch(session: TerminalSession): void {
  stopDisconnectWatch(session);
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  env.TERM = "xterm-256color";
  env.CODEX_PTY_REMOTE_TOKEN = session.target.token;
  if (session.target.codexHome) env.CODEX_HOME = session.target.codexHome;
  else delete env.CODEX_HOME;
  const child = pty.spawn(
    session.target.binary,
    [
      "resume",
      "--remote",
      session.target.url,
      "--remote-auth-token-env",
      "CODEX_PTY_REMOTE_TOKEN",
      session.threadId,
    ],
    {
      name: "xterm-256color",
      cols: 100,
      rows: 30,
      cwd: session.cwd,
      env,
      ...(process.platform === "win32" ? { useConpty: true } : {}),
    },
  );
  session.process = child;
  session.exited = null;
  child.onData((data) => appendOutput(session, data));
  child.onExit(({ exitCode, signal }) => {
    stopDisconnectWatch(session);
    session.process = null;
    session.exited = { code: exitCode, ...(signal ? { signal } : {}) };
    send(session.socket, { type: "exit", ...session.exited });
  });
  if (session.target.kind === "ssh") {
    // The remote app-server transport is the terminal's only route. Once that
    // connection is gone the TUI is disconnected: let it exit and never
    // relaunch it on our own.
    session.disconnectWatch = setInterval(() => {
      if (session.process && session.connection.connected === false) {
        stopDisconnectWatch(session);
        try {
          session.process.kill();
        } catch {
          /* onExit still reports the child's own termination */
        }
      }
    }, 1_000);
  }
}

/**
 * A PTY that exited or lost its transport must not be relaunched on the old
 * target. Re-run the complete launch prerequisites, then swap the session's
 * target, connection, and directories in one step. A rejection drops the stale
 * session and every temporary directory it owned, so the next request starts
 * from a clean, fully checked launch instead of a half-updated terminal.
 */
async function reopenTerminal(
  session: TerminalSession,
  host: HostRow,
  userId: string,
  threadId: string,
  options: TerminalLaunchOptions,
): Promise<TerminalSession> {
  const staleCwd = session.cwd;
  let freshCwd: string | null = null;
  try {
    const owner = codexInputStatus(host, threadId);
    if (!owner.managed || owner.channel !== "pty") {
      throw new InputWriteError("conflict", "Native terminal no longer owns this Codex session");
    }
    if (owner.state === "outcome_unknown") {
      throw new InputWriteError(
        "operation_outcome_unknown",
        "Session input outcome is unknown; terminal recovery is blocked",
        owner.operationId,
      );
    }
    const connection = options.connection ?? connectionFor(userId, host);
    try {
      await revalidateCodexInputOwner(host, threadId, "pty", connection);
    } catch (error) {
      // A freshly reconnected SSH app-server has not loaded the rollout yet.
      // Resuming is what a chat message does; only then can ownership
      // revalidation observe a settled idle thread.
      if (
        !(error instanceof Error) ||
        error.message !== "Codex thread is not loaded or has an unknown status"
      ) {
        throw error;
      }
      await connection.request("thread/resume", { threadId }, 30_000);
      await revalidateCodexInputOwner(host, threadId, "pty", connection);
    }
    const prepared = await prepareTerminalLaunch(
      host,
      userId,
      threadId,
      connection,
      options,
    );
    freshCwd = prepared.cwd;
    session.host = host;
    session.target = prepared.target;
    session.connection = connection;
    session.cwd = prepared.cwd;
    session.scopeCwd = prepared.scopeCwd;
    launch(session);
    if (staleCwd !== prepared.cwd) removeSshTerminalSpawnDir(staleCwd);
    return session;
  } catch (error) {
    sessions.delete(sessionKey(userId, host.id, threadId));
    removeSshTerminalSpawnDir(staleCwd);
    if (freshCwd) removeSshTerminalSpawnDir(freshCwd);
    session.socket?.close(1001, "terminal prerequisites failed");
    throw error;
  }
}

async function createOrAttach(
  host: HostRow,
  userId: string,
  threadId: string,
  options: TerminalLaunchOptions = {},
): Promise<TerminalSession> {
  ensureHostEnabled(host.config);
  // Refuse Host kinds before a connection or PTY attempt. SSH only qualifies
  // through the managed app-server transport that shares the observed runtime.
  if (host.config.kind === "ssh") {
    if (host.config.codexSshTransport !== "managed-websocket") {
      throw new InputWriteError(
        "conflict",
        "Codex SSH terminal requires the managed app-server transport",
      );
    }
  } else if (host.config.kind !== "local") {
    throw new InputWriteError(
      "conflict",
      "Native Codex terminal is available only on the Gateway host or a managed SSH Host",
    );
  }
  const key = sessionKey(userId, host.id, threadId);
  const current = sessions.get(key);
  if (current) {
    if (!current.process) {
      await reopenTerminal(current, host, userId, threadId, options);
    }
    return current;
  }
  const pending = starting.get(key);
  if (pending) return pending;

  const operation = (async () => {
    const owner = codexInputStatus(host, threadId);
    if (!owner.managed) {
      throw new InputWriteError("conflict", "Native terminal requires a Gateway-managed Codex session");
    }
    if (owner.state === "outcome_unknown") {
      throw new InputWriteError(
        "operation_outcome_unknown",
        "Session input outcome is unknown; terminal input is blocked",
        owner.operationId,
      );
    }
    if (owner.state !== "ready") {
      throw new InputWriteError("conflict", "Session input control is busy");
    }

    const connection = options.connection ?? connectionFor(userId, host);
    const { cwd, scopeCwd, target } = await prepareTerminalLaunch(
      host,
      userId,
      threadId,
      connection,
      options,
    );

    let handedOff = false;
    try {
      if (owner.channel === "structured") {
        await handoffCodexInput(host, threadId, "structured", "pty", connection);
        handedOff = true;
      } else if (owner.channel !== "pty") {
        throw new InputWriteError("conflict", "Session input is owned by another channel");
      }

      const session: TerminalSession = {
        id: crypto.randomUUID(),
        userId,
        host,
        threadId,
        cwd,
        scopeCwd,
        target,
        connection,
        process: null,
        output: "",
        socket: null,
        exited: null,
        inputTail: Promise.resolve(),
        pendingInputBytes: 0,
        disconnectWatch: null,
      };
      launch(session);
      sessions.set(key, session);
      return session;
    } catch (error) {
      if (handedOff) {
        try {
          await handoffCodexInput(host, threadId, "pty", "structured", connection);
        } catch {
          /* preserve the PTY owner if safe recovery cannot be proven */
        }
      }
      if (target.kind === "ssh") removeSshTerminalSpawnDir(cwd);
      throw error;
    }
  })();
  starting.set(key, operation);
  try {
    return await operation;
  } finally {
    if (starting.get(key) === operation) starting.delete(key);
  }
}

/** Exported so tests can prove the Host guard runs before any connection. */
export { createOrAttach as openCodexTerminal };

function findSession(
  userId: string,
  hostId: string,
  threadId: string,
  terminalId?: string,
): TerminalSession | null {
  const session = sessions.get(sessionKey(userId, hostId, threadId));
  return session && (!terminalId || session.id === terminalId) ? session : null;
}

export const codexTerminalRouter = express.Router();

function logTerminalDiagnostic(context: string, error: unknown): void {
  try {
    const detail =
      error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`[codex-terminal] ${context}: ${detail}\n`);
  } catch {
    /* diagnostics must never turn a handled failure into an unhandled one */
  }
}

/** The Gateway spawn directory is local process state, not a remote path. */
export function codexTerminalResponse(
  session: {
    id: string;
    process: unknown | null;
    cwd: string;
    target: { kind: "local" | "ssh" };
  },
): Record<string, unknown> {
  return {
    terminalId: session.id,
    running: Boolean(session.process),
    ...(session.target.kind === "ssh" ? {} : { cwd: session.cwd }),
  };
}

export interface CodexTerminalErrorResponse {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Stable error codes and path-redacted messages leave the Gateway. Raw
 * exceptions are written only to the process diagnostic stream.
 */
export function codexTerminalErrorResponse(error: unknown): CodexTerminalErrorResponse {
  if (error instanceof HostDisabledError) {
    return { status: 409, body: disabledHostPayload() };
  }
  if (error instanceof WorkspaceScopeError) {
    return {
      status: error.status,
      body: { error: redactAbsolutePaths(error.message), code: error.code },
    };
  }
  if (error instanceof InputWriteError) {
    return {
      status: 409,
      body: {
        error: redactAbsolutePaths(error.message),
        code: error.code,
        ...(error.operationId ? { operationId: error.operationId } : {}),
      },
    };
  }
  logTerminalDiagnostic("terminal launch failed", error);
  const message =
    error instanceof Error ? redactAbsolutePaths(error.message) : null;
  return {
    status: 502,
    body: {
      error: message || "Codex terminal launch failed",
      code: "terminal_launch_failed",
    },
  };
}

codexTerminalRouter.post(
  "/:id/sessions/:sid/terminal",
  requireUser,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    try {
      const session = await createOrAttach(host, user.id, String(req.params.sid));
      res.json(codexTerminalResponse(session));
    } catch (error) {
      const response = codexTerminalErrorResponse(error);
      res.status(response.status).json(response.body);
    }
  },
);

codexTerminalRouter.delete(
  "/:id/sessions/:sid/terminal",
  requireUser,
  async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const host = getHost(user.id, String(req.params.id));
    if (!host) {
      res.status(404).json({ error: "host not found", code: "not_found" });
      return;
    }
    const session = findSession(user.id, host.id, String(req.params.sid));
    if (!session) {
      res.status(404).json({ error: "terminal session not found", code: "not_found" });
      return;
    }
    try {
      // Closing a terminal is cleanup, not new host activity. A disabled Host
      // must still be able to release its PTY without reconnecting.
      if (!isHostDisabled(host.config)) {
        await handoffCodexInput(
          host,
          session.threadId,
          "pty",
          "structured",
          connectionFor(user.id, host),
        );
      }
      send(session.socket, { type: "closing", reason: "input control returned to chat" });
      session.socket?.close(1000, "input control returned to chat");
      stopDisconnectWatch(session);
      session.process?.kill();
      sessions.delete(sessionKey(user.id, host.id, session.threadId));
      if (session.target.kind === "ssh") removeSshTerminalSpawnDir(session.cwd);
      res.json({ ok: true });
    } catch (error) {
      const response = codexTerminalErrorResponse(error);
      res.status(response.status).json(response.body);
    }
  },
);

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

const terminalSocketServer = new WebSocketServer({ noServer: true, maxPayload: MAX_INPUT_BYTES + 2048 });

export function handleCodexTerminalUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): boolean {
  const url = new URL(request.url ?? "/", "http://localhost");
  const match = url.pathname.match(/^\/api\/hosts\/([^/]+)\/sessions\/([^/]+)\/terminal\/socket$/);
  if (!match) return false;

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
  const user = payload ? getHost(payload.uid, decodeURIComponent(match[1]!)) : null;
  const threadId = decodeURIComponent(match[2]!);
  const terminalId = url.searchParams.get("terminalId") ?? "";
  if (user && isHostDisabled(user.config)) {
    reject(socket, 409, "host is disabled");
    return true;
  }
  const session = user ? findSession(payload!.uid, user.id, threadId, terminalId) : null;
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
          Number.isInteger(cols) && cols >= 2 && cols <= 300
          && Number.isInteger(rows) && rows >= 2 && rows <= 300
        ) {
          session.process?.resize(cols, rows);
        }
        return;
      }
      if (message.type !== "input") return;
      const id = String(message.id ?? "");
      const data = String(message.data ?? "");
      if (!id || id.length > 100 || Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES) {
        send(ws, { type: "input-error", id, error: "terminal input frame is invalid or too large" });
        return;
      }
      const bytes = Buffer.byteLength(data, "utf8");
      if (session.pendingInputBytes + bytes > MAX_PENDING_INPUT_BYTES) {
        send(ws, { type: "input-error", id, error: "terminal input backlog is full" });
        return;
      }
      session.pendingInputBytes += bytes;
      const operation = session.inputTail.then(() =>
        withCodexInput(session.host, session.threadId, "pty", (dispatch) =>
          dispatch(async () => {
            if (!session.process) throw new Error("Codex terminal process is not running");
            session.process.write(data);
            return true;
          }),
        ),
      );
      session.inputTail = operation.then(() => undefined, () => undefined);
      void operation.then(
        () => send(ws, { type: "input-ack", id }),
        (error) => send(ws, {
          type: "input-error",
          id,
          error: (error as Error).message,
          ...(error instanceof InputWriteError
            ? { code: error.code, operationId: error.operationId }
            : {}),
        }),
      ).finally(() => {
        session.pendingInputBytes = Math.max(0, session.pendingInputBytes - bytes);
      });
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

export function closeCodexTerminals(): void {
  for (const session of sessions.values()) {
    stopDisconnectWatch(session);
    try {
      session.socket?.close(1001, "Gateway shutting down");
    } catch (error) {
      logTerminalDiagnostic("terminal socket close failed", error);
    }
    try {
      session.process?.kill();
    } catch (error) {
      logTerminalDiagnostic("terminal PTY kill failed", error);
    }
    if (session.target.kind === "ssh") {
      try {
        removeSshTerminalSpawnDir(session.cwd);
      } catch (error) {
        logTerminalDiagnostic("terminal spawn directory cleanup failed", error);
      }
    }
  }
  sessions.clear();
}
