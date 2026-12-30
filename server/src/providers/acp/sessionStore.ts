import path from "node:path";
import type {
  SessionStatus,
  SessionSummary,
  TranscriptItem,
} from "../../sessions.js";
import type { AcpStdioClient } from "./stdio.js";
import {
  ACP_SESSION_PREFIX,
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AcpPendingPermission,
  type AcpPromptCapabilities,
  type AcpUsage,
} from "./types.js";

export interface AcpTurnState {
  id: string;
  status: string;
  startedAt: number;
  completedAt: number | null;
  items: Map<string, TranscriptItem>;
  messageItems: Map<string, string>;
  error: string | null;
}

export interface AcpSessionState {
  userId: string;
  hostId: string;
  hostName: string;
  acpSessionId: string;
  canonicalId: string;
  cwd: string;
  title: string;
  status: SessionStatus;
  createdAt: number;
  updatedAt: number;
  lastAccessedAt: number;
  turns: AcpTurnState[];
  currentTurnId: string | null;
  usage: AcpUsage | null;
  configOptions: AcpConfigOption[];
  availableCommands: AcpAvailableCommand[];
  pendingPermissions: Map<string, AcpPendingPermission>;
  listeners: Set<(event: string, data: unknown) => void>;
  adapter: AcpStdioClient;
  turnCounter: number;
  toolCallIds: Set<string>;
  error: string | null;
  /** Capability object returned by ACP `initialize`, including `fork`. */
  sessionCapabilities: Record<string, unknown> | null;
  /** Prompt content capabilities returned by ACP `initialize`. */
  promptCapabilities: AcpPromptCapabilities | null;
  /** The adapter process is shared with the parent ACP session. */
  sharedAdapter: boolean;
  idleReleaseMs: number;
  idleReleaseTimer: NodeJS.Timeout | null;
}

export const sessions = new Map<string, AcpSessionState>();
const activationListeners = new Set<(state: AcpSessionState) => void>();

export function subscribeAcpSessionActivated(
  listener: (state: AcpSessionState) => void,
): () => void {
  activationListeners.add(listener);
  return () => activationListeners.delete(listener);
}

export function notifyAcpSessionActivated(state: AcpSessionState): void {
  for (const listener of activationListeners) {
    try {
      listener(state);
    } catch {
      /* activation observers must never break ACP session registration */
    }
  }
}

export function sessionKey(userId: string, hostId: string, canonicalId: string): string {
  return `${userId}:${hostId}:${canonicalId}`;
}

export function canonicalSessionId(acpSessionId: string): string {
  return `${ACP_SESSION_PREFIX}${acpSessionId}`;
}

export function basenameOf(cwd: string): string {
  const normalized = cwd.replace(/\\/g, "/");
  return path.posix.basename(normalized) || "AGY";
}

export function touchAcpSession(state: AcpSessionState, now = Date.now()): void {
  state.lastAccessedAt = now;
}

export function acpSessionFor(
  userId: string,
  hostId: string,
  sessionId: string,
): AcpSessionState | null {
  const native = sessionId.startsWith(ACP_SESSION_PREFIX)
    ? sessionId.slice(ACP_SESSION_PREFIX.length)
    : sessionId;
  const state =
    sessions.get(sessionKey(userId, hostId, canonicalSessionId(native))) ??
    sessions.get(sessionKey(userId, hostId, sessionId));
  if (state) touchAcpSession(state);
  return state ?? null;
}

export function listAcpSessionsForHost(
  userId: string,
  hostId: string,
): AcpSessionState[] {
  return [...sessions.values()]
    .filter((state) => state.userId === userId && state.hostId === hostId)
    .sort((left, right) => right.updatedAt - left.updatedAt);
}
