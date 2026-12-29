import crypto from "node:crypto";
import pty from "node-pty";
import type { HostRow } from "../db.js";
import { connectionFor } from "../hub.js";
import {
  codexInputStatus,
  handoffCodexInput,
  InputWriteError,
  revalidateCodexInputOwner,
} from "../codexInput.js";
import { ensureHostEnabled } from "../hostDisabled.js";
import { isLocalCodexThreadHubOwned } from "../providers/codex/ephemeralTurn.js";
import { inspectLocalCodexExternalBusy } from "../providers/codex/writerLock.js";
import { TurnLeaseBusyError, turnLeaseKey } from "../sessions/turnLease.js";
import { recordSpeedEvent } from "../usage/speedTracker.js";
import {
  codexVersionFromUserAgent,
  createSshTerminalSpawnDir,
  probeGatewayCodexVersion,
  removeSshTerminalSpawnDir,
} from "../codexTerminalPrereq.js";
import { authorizedTerminalCwd } from "./cwd.js";
import {
  logTerminalDiagnostic,
  MAX_OUTPUT_BYTES,
  sendTerminalFrame,
  sessionKey,
  type TerminalLaunchOptions,
  type TerminalRequester,
  type TerminalSession,
  type TerminalTarget,
} from "./types.js";

const sessions = new Map<string, TerminalSession>();
const starting = new Map<string, Promise<TerminalSession>>();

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

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

function estimateTerminalTokens(data: string): number {
  const clean = data.replace(ANSI_ESCAPE_RE, "").replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  if (!clean) return 0;
  return Math.min(64, Math.max(1, Math.ceil(clean.length / 4)));
}

function appendOutput(session: TerminalSession, data: string): void {
  session.output = (session.output + data).slice(-MAX_OUTPUT_BYTES);
  const delta = estimateTerminalTokens(data);
  if (delta > 0) {
    recordSpeedEvent({
      userId: session.userId,
      hostId: session.host.id,
      hostName: session.host.config.name,
      provider: "codex",
      sessionId: session.threadId,
      deltaOutputTokens: delta,
      active: true,
      activeReason: "streaming",
    });
  }
  sendTerminalFrame(session.socket, { type: "output", data });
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
  recordSpeedEvent({
    userId: session.userId,
    hostId: session.host.id,
    hostName: session.host.config.name,
    provider: "codex",
    sessionId: session.threadId,
    active: true,
    lifecycle: true,
    activeReason: "thinking",
  });
  child.onData((data) => appendOutput(session, data));
  child.onExit(({ exitCode, signal }) => {
    stopDisconnectWatch(session);
    session.process = null;
    session.exited = { code: exitCode, ...(signal ? { signal } : {}) };
    recordSpeedEvent({
      userId: session.userId,
      hostId: session.host.id,
      hostName: session.host.config.name,
      provider: "codex",
      sessionId: session.threadId,
      active: false,
    });
    sendTerminalFrame(session.socket, { type: "exit", ...session.exited });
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
    if (host.config.kind === "local") {
      const hubOwned = isLocalCodexThreadHubOwned(host.id, threadId);
      if (hubOwned) {
        throw new TurnLeaseBusyError({
          key: turnLeaseKey(host.id, threadId),
          ownerHint: "codex-ephemeral",
          message: "A Hub turn is active on this Codex session; wait for it to finish before reopening the terminal",
        });
      }
      const lockInfo = inspectLocalCodexExternalBusy(threadId, {
        hubOwned: false,
        codexHome: host.config.codexHome,
      });
      if (lockInfo.externalBusy) {
        throw new TurnLeaseBusyError({
          key: turnLeaseKey(host.id, threadId),
          ownerHint: "external_codex_writer",
          message: "This Codex session is currently busy in an external process",
        });
      }
    }
    const connection = options.connection ?? connectionFor(userId, host);
    try {
      await revalidateCodexInputOwner(host, threadId, "pty", connection);
    } catch (error) {
      // A freshly reconnected SSH app-server has not loaded the rollout yet.
      // Resuming is what a chat message does; only then can ownership
      // revalidation observe a settled idle thread. Local hosts never call
      // thread/resume on the long-lived HostConnection so they never pin the lock.
      if (
        host.config.kind !== "ssh" ||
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

export async function createOrAttach(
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
    if (host.config.kind === "local") {
      const hubOwned = isLocalCodexThreadHubOwned(host.id, threadId);
      if (hubOwned) {
        throw new TurnLeaseBusyError({
          key: turnLeaseKey(host.id, threadId),
          ownerHint: "codex-ephemeral",
          message: "A Hub turn is active on this Codex session; wait for it to finish before opening the terminal",
        });
      }
      const lockInfo = inspectLocalCodexExternalBusy(threadId, {
        hubOwned: false,
        codexHome: host.config.codexHome,
      });
      if (lockInfo.externalBusy) {
        throw new TurnLeaseBusyError({
          key: turnLeaseKey(host.id, threadId),
          ownerHint: "external_codex_writer",
          message: "This Codex session is currently busy in an external process",
        });
      }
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

export function hasActiveCodexTerminalsForHost(hostId: string): boolean {
  for (const session of sessions.values()) {
    if (session.host.id === hostId) return true;
  }
  return false;
}

export function findSession(
  userId: string,
  hostId: string,
  threadId: string,
  terminalId?: string,
): TerminalSession | null {
  const session = sessions.get(sessionKey(userId, hostId, threadId));
  return session && (!terminalId || session.id === terminalId) ? session : null;
}

export function releaseTerminalSession(
  userId: string,
  hostId: string,
  session: TerminalSession,
): void {
  sendTerminalFrame(session.socket, { type: "closing", reason: "input control returned to chat" });
  session.socket?.close(1000, "input control returned to chat");
  stopDisconnectWatch(session);
  session.process?.kill();
  recordSpeedEvent({
    userId: session.userId,
    hostId: session.host.id,
    hostName: session.host.config.name,
    provider: "codex",
    sessionId: session.threadId,
    active: false,
  });
  sessions.delete(sessionKey(userId, hostId, session.threadId));
  if (session.target.kind === "ssh") removeSshTerminalSpawnDir(session.cwd);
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
