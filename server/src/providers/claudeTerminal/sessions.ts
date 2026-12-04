import crypto from "node:crypto";
import type { HostRow } from "../../db.js";
import { ensureHostEnabled } from "../../hostDisabled.js";
import { launch } from "./launch.js";
import { prepareClaudeTerminalLaunch } from "./prepare.js";
import { cleanupRemote } from "./remoteCleanup.js";
import type {
  ClaudeTerminalRuntime,
  ClaudeTerminalSession,
  RemoteCleanupResult,
} from "./types.js";

const sessions = new Map<string, ClaudeTerminalSession>();
const starting = new Map<string, Promise<ClaudeTerminalSession>>();

function sessionKey(userId: string, hostId: string, sessionId: string): string {
  return JSON.stringify([userId, hostId, sessionId]);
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

export async function createOrAttach(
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

export function findSession(
  userId: string,
  hostId: string,
  sessionId: string,
  terminalId?: string,
): ClaudeTerminalSession | null {
  const session = sessions.get(sessionKey(userId, hostId, sessionId));
  return session && (!terminalId || session.id === terminalId) ? session : null;
}

export function deleteSession(userId: string, hostId: string, sessionId: string): void {
  sessions.delete(sessionKey(userId, hostId, sessionId));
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
