import crypto from "node:crypto";

import type { ProviderId } from "../contracts.js";
import type {
  SessionSummary,
  SessionUsage,
  TranscriptItem,
  TranscriptTurn,
} from "../sessions.js";

export const SESSION_PROJECTION_EVENT_SCHEMA = "sovrel.session-event.v1" as const;
export const SESSION_PROJECTION_MAX_EVENTS = 200;
export const SESSION_PROJECTION_MAX_ENTRIES = 128;
export const SESSION_PROJECTION_DETAIL_TRUST_MS = 5_000;
export const SESSION_PROJECTION_MAX_TURNS = 256;
export const SESSION_PROJECTION_MAX_ITEMS_PER_TURN = 512;
export const SESSION_PROJECTION_MAX_EVENT_BYTES = 4 * 1024 * 1024;
export const SESSION_PROJECTION_MAX_TEXT_BYTES = 64 * 1024;

export type SessionProjectionPhase =
  | "unknown"
  | "idle"
  | "executing"
  | "waiting"
  | "finalizing"
  | "failed"
  | "canceled";

export type SessionProjectionTerminalEvidence =
  | "none"
  | "final_assistant"
  | "terminal_failure";

export type SessionProjectionEventType =
  | "snapshot"
  | "status"
  | "turn.started"
  | "turn.progress"
  | "turn.finalizing"
  | "turn.completed"
  | "turn.failed"
  | "turn.canceled"
  | "item.started"
  | "item.completed"
  | "usage.updated"
  | "final"
  | "resync.required";

export interface SessionProjectionUsageInputs {
  outputTokens: number | null;
  totalTokens: number | null;
  lastDurationMs: number | null;
  model: string | null;
  sampledAt: number | null;
}

export interface SessionProjectionEnvelope {
  schemaVersion: typeof SESSION_PROJECTION_EVENT_SCHEMA;
  eventId: string;
  userId: string;
  hostId: string;
  providerId: ProviderId;
  providerInstanceId: string;
  sessionId: string;
  turnId: string | null;
  agentGeneration: string;
  connectionEpoch: string;
  connectionEpochOrdinal: number;
  sequence: number;
  observedAtClientMs: number;
  type: SessionProjectionEventType;
  phase: SessionProjectionPhase;
  terminal: boolean;
  terminalEvidence: SessionProjectionTerminalEvidence;
  itemId: string | null;
  itemType: string | null;
  usageInputs: SessionProjectionUsageInputs | null;
  finalOutputTokens: number | null;
}

export interface SessionProjectionMetadata {
  schemaVersion: typeof SESSION_PROJECTION_EVENT_SCHEMA;
  userId: string;
  hostId: string;
  providerId: ProviderId;
  providerInstanceId: string;
  sessionId: string;
  agentGeneration: string;
  connectionEpoch: string;
  connectionEpochOrdinal: number;
  watermark: number;
  observedAtClientMs: number;
  phase: SessionProjectionPhase;
  activeTurnId: string | null;
  hasOlder: boolean;
  settledTurnIds: string[];
  finalAssistantTurnIds: string[];
}

export interface ProjectedSessionSnapshot {
  session: SessionSummary;
  turns: TranscriptTurn[];
  usage: SessionUsage | null;
  projection: SessionProjectionMetadata;
}

export interface SessionProjectionEventRecord {
  envelope: SessionProjectionEnvelope;
  snapshot: ProjectedSessionSnapshot | null;
  finalAssistantText: string | null;
}

export interface SessionProjectionResponse {
  snapshot: ProjectedSessionSnapshot;
  events: SessionProjectionEventRecord[];
  nextCursor: number;
  cursorReset: boolean;
}

export function sessionProjectionEventId(input: {
  hostId: string;
  sessionId: string;
  userId: string;
  providerId: ProviderId;
  providerInstanceId: string;
  connectionEpoch: string;
  connectionEpochOrdinal: number;
  sequence: number;
}): string {
  const identity = crypto
    .createHash("sha256")
    .update(JSON.stringify([
      input.userId,
      input.hostId,
      input.providerId,
      input.providerInstanceId,
      input.sessionId,
      input.connectionEpochOrdinal,
    ]))
    .digest("hex")
    .slice(0, 16);
  return `session-event:v1:${identity}:${input.connectionEpoch}:${input.sequence}`;
}

export function isFinalAssistantItem(item: TranscriptItem): boolean {
  if (item.type !== "agentMessage" || !item.text?.trim()) return false;
  const raw = item.raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const phase = (raw as Record<string, unknown>).phase;
    if (typeof phase === "string" && phase.trim()) {
      return /final/i.test(phase);
    }
  }
  return true;
}

export function isRunningTurnStatus(status: string): boolean {
  return /inprogress|in_progress|running|active/i.test(status);
}

export function isFailedTurnStatus(status: string): boolean {
  return /fail|error/i.test(status);
}

export function isCanceledTurnStatus(status: string): boolean {
  return /cancel|interrupt/i.test(status);
}

export function isCompletedTurnStatus(status: string): boolean {
  return /complete|done/i.test(status);
}

export function projectionUsageInputs(
  usage: SessionUsage | null | undefined,
): SessionProjectionUsageInputs | null {
  if (!usage) return null;
  const numberOrNull = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  return {
    outputTokens: numberOrNull(usage.outputTokens),
    totalTokens: numberOrNull(usage.totalTokens),
    lastDurationMs: numberOrNull(usage.lastDurationMs),
    model: typeof usage.model === "string" && usage.model ? usage.model : null,
    sampledAt: numberOrNull(usage.sampledAt),
  };
}
