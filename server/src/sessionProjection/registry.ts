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
  type SessionProjectionEventRecord,
  type SessionProjectionResponse,
} from "./contracts.js";
import { OrderedSessionProjector } from "./projector.js";

const projectors = new Map<string, OrderedSessionProjector>();
const eventListeners = new Set<
  (userId: string, record: SessionProjectionEventRecord) => void
>();
export interface SessionProjectionResetIdentity {
  userId: string;
  hostId: string;
  providerId: ProviderId;
  providerInstanceId: string;
  sessionId: string;
}
const resetListeners = new Set<
  (identity: SessionProjectionResetIdentity) => void
>();

function notifyEventListeners(
  userId: string,
  record: SessionProjectionEventRecord,
): void {
  for (const listener of [...eventListeners]) {
    try {
      listener(userId, record);
    } catch {
      /* subscribers are observational and must not break projection writes */
    }
  }
}

export function subscribeSessionProjectionEvents(
  listener: (userId: string, record: SessionProjectionEventRecord) => void,
): () => void {
  eventListeners.add(listener);
  return () => {
    eventListeners.delete(listener);
  };
}

export function subscribeSessionProjectionResets(
  listener: (identity: SessionProjectionResetIdentity) => void,
): () => void {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

function notifyResetListeners(projector: OrderedSessionProjector): void {
  const identity: SessionProjectionResetIdentity = {
    userId: projector.identity.userId,
    hostId: projector.identity.hostId,
    providerId: projector.identity.providerId,
    providerInstanceId: projector.identity.providerInstanceId,
    sessionId: projector.identity.sessionId,
  };
  for (const listener of [...resetListeners]) {
    try {
      listener(identity);
    } catch {
      /* lifecycle subscribers are observational and must not break setup */
    }
  }
}

function key(
  userId: string,
  hostId: string,
  providerId: ProviderId,
  providerInstanceId: string,
  sessionId: string,
): string {
  return JSON.stringify([
    userId,
    hostId,
    providerId,
    providerInstanceId,
    sessionId,
  ]);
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
  const mapKey = key(
    input.userId,
    input.host.id,
    input.providerId,
    providerInstanceId,
    input.sessionId,
  );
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
    if (existing.switchEpoch(epoch)) {
      projectors.delete(mapKey);
      projectors.set(mapKey, existing);
    }
    return existing;
  }
  if (existing) {
    projectors.delete(mapKey);
    notifyResetListeners(existing);
  }
  const created = new OrderedSessionProjector({
    userId: input.userId,
    hostId: input.host.id,
    providerId: input.providerId,
    providerInstanceId,
    sessionId: input.sessionId,
    agentGeneration: generation,
    connectionEpoch: epoch,
    connectionEpochOrdinal: 1,
  }, (record) => notifyEventListeners(input.userId, record));
  projectors.set(mapKey, created);
  while (projectors.size > SESSION_PROJECTION_MAX_ENTRIES) {
    const oldest = projectors.entries().next().value as
      | [string, OrderedSessionProjector]
      | undefined;
    if (!oldest) break;
    projectors.delete(oldest[0]);
    notifyResetListeners(oldest[1]);
  }
  return created;
}

export function getSessionProjector(
  userId: string,
  hostId: string,
  sessionId: string,
  providerId: ProviderId = "codex",
  providerInstanceId = "default",
): OrderedSessionProjector | null {
  const mapKey = key(userId, hostId, providerId, providerInstanceId, sessionId);
  const projector = projectors.get(mapKey);
  if (projector) {
    projectors.delete(mapKey);
    projectors.set(mapKey, projector);
  }
  return projector ?? null;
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
  providerId: ProviderId = "codex",
  providerInstanceId = "default",
): ProjectedSessionSnapshot | null {
  const projector = getSessionProjector(
    userId,
    hostId,
    sessionId,
    providerId,
    providerInstanceId,
  );
  if (!projector) return null;
  const observedAt = projector.lastObservedAtClientMs;
  if (observedAt === null || Date.now() - observedAt > maxAgeMs) return null;
  return latestSessionProjection(
    userId,
    hostId,
    sessionId,
    providerId,
    providerInstanceId,
  );
}

export function latestSessionProjection(
  userId: string,
  hostId: string,
  sessionId: string,
  providerId: ProviderId = "codex",
  providerInstanceId = "default",
): ProjectedSessionSnapshot | null {
  return getSessionProjector(
    userId,
    hostId,
    sessionId,
    providerId,
    providerInstanceId,
  )?.snapshot(0)?.snapshot ?? null;
}

export function sessionProjectionResponse(
  userId: string,
  hostId: string,
  sessionId: string,
  afterCursor = 0,
  providerId: ProviderId = "codex",
  providerInstanceId = "default",
): SessionProjectionResponse | null {
  return getSessionProjector(
    userId,
    hostId,
    sessionId,
    providerId,
    providerInstanceId,
  )?.snapshot(afterCursor) ?? null;
}

export function clearSessionProjectionRegistryForTests(): void {
  for (const projector of projectors.values()) notifyResetListeners(projector);
  projectors.clear();
}
