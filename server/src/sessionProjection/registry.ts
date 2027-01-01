import crypto from "node:crypto";

import type { ProviderId } from "../contracts.js";
import {
  getHost,
  issueAgentMessageGeneration,
  type HostRow,
} from "../db.js";
import type {
  SessionSummary,
  SessionUsage,
  TranscriptTurn,
} from "../sessions.js";
import {
  SESSION_PROJECTION_DETAIL_TRUST_MS,
  SESSION_PROJECTION_MAX_ENTRIES,
  type ProjectedSessionSnapshot,
  type SessionProjectionResponse,
} from "./contracts.js";
import { OrderedSessionProjector } from "./projector.js";

const projectors = new Map<string, OrderedSessionProjector>();

function key(userId: string, hostId: string, sessionId: string): string {
  return `${userId}\u0000${hostId}\u0000${sessionId}`;
}

function generationFor(input: {
  userId: string;
  host: HostRow;
  providerId: ProviderId;
  providerInstanceId: string;
  sessionId: string;
}): string {
  if (!getHost(input.userId, input.host.id)) {
    const digest = crypto.createHash("sha256").update(JSON.stringify([
      input.userId,
      input.host.id,
      input.host.updatedAt,
      input.providerId,
      input.providerInstanceId,
      input.sessionId,
    ])).digest("hex").slice(0, 32);
    return `session-generation:v1:${digest}`;
  }
  return issueAgentMessageGeneration({
    userId: input.userId,
    hostId: input.host.id,
    providerId: input.providerId,
    providerInstanceId: input.providerInstanceId,
    sessionId: input.sessionId,
    hostUpdatedAt: input.host.updatedAt,
  }).row.id;
}

export function sessionProjectorFor(input: {
  userId: string;
  host: HostRow;
  providerId: ProviderId;
  providerInstanceId?: string | null;
  sessionId: string;
  connectionEpoch?: string | null;
}): OrderedSessionProjector {
  const providerInstanceId = input.providerInstanceId?.trim() || "default";
  const generation = generationFor({ ...input, providerInstanceId });
  const mapKey = key(input.userId, input.host.id, input.sessionId);
  const existing = projectors.get(mapKey);
  const epoch =
    input.connectionEpoch?.trim()
    || existing?.currentEpoch
    || `session-connection:v1:${crypto.randomUUID()}`;
  if (
    existing
    && existing.identity.agentGeneration === generation
    && existing.identity.providerId === input.providerId
    && existing.identity.providerInstanceId === providerInstanceId
  ) {
    existing.switchEpoch(epoch);
    return existing;
  }
  if (existing) projectors.delete(mapKey);
  const created = new OrderedSessionProjector({
    userId: input.userId,
    hostId: input.host.id,
    providerId: input.providerId,
    providerInstanceId,
    sessionId: input.sessionId,
    agentGeneration: generation,
    connectionEpoch: epoch,
  });
  projectors.set(mapKey, created);
  while (projectors.size > SESSION_PROJECTION_MAX_ENTRIES) {
    const oldest = projectors.keys().next().value as string | undefined;
    if (!oldest) break;
    projectors.delete(oldest);
  }
  return created;
}

export function getSessionProjector(
  userId: string,
  hostId: string,
  sessionId: string,
): OrderedSessionProjector | null {
  return projectors.get(key(userId, hostId, sessionId)) ?? null;
}

export function observeSessionSnapshot(input: {
  userId: string;
  host: HostRow;
  providerId: ProviderId;
  providerInstanceId?: string | null;
  sessionId: string;
  connectionEpoch?: string | null;
  session: SessionSummary;
  turns: TranscriptTurn[];
  usage?: SessionUsage | null;
  hasOlder?: boolean;
  at?: number;
}): {
  projected: ProjectedSessionSnapshot;
  epochReset: boolean;
  event: ReturnType<OrderedSessionProjector["observeSnapshot"]>["event"];
} {
  const projector = sessionProjectorFor({
    userId: input.userId,
    host: input.host,
    providerId: input.providerId,
    providerInstanceId: input.providerInstanceId,
    sessionId: input.sessionId,
    connectionEpoch: input.connectionEpoch,
  });
  const result = projector.observeSnapshot({
    epoch: projector.currentEpoch,
    session: input.session,
    turns: input.turns,
    usage: input.usage,
    hasOlder: input.hasOlder,
    at: input.at,
  });
  return {
    projected: result.snapshot,
    epochReset: result.epochReset,
    event: result.event,
  };
}

export function recentSessionProjection(
  userId: string,
  hostId: string,
  sessionId: string,
  maxAgeMs = SESSION_PROJECTION_DETAIL_TRUST_MS,
): ProjectedSessionSnapshot | null {
  const projector = getSessionProjector(userId, hostId, sessionId);
  if (!projector) return null;
  const observedAt = projector.lastObservedAtClientMs;
  if (observedAt === null || Date.now() - observedAt > maxAgeMs) return null;
  return latestSessionProjection(userId, hostId, sessionId);
}

export function latestSessionProjection(
  userId: string,
  hostId: string,
  sessionId: string,
): ProjectedSessionSnapshot | null {
  return getSessionProjector(userId, hostId, sessionId)?.snapshot(0)?.snapshot ?? null;
}

export function sessionProjectionResponse(
  userId: string,
  hostId: string,
  sessionId: string,
  afterCursor = 0,
): SessionProjectionResponse | null {
  return getSessionProjector(userId, hostId, sessionId)?.snapshot(afterCursor) ?? null;
}

export function clearSessionProjectionRegistryForTests(): void {
  projectors.clear();
}
