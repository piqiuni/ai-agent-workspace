import {
  conversationIdentityKey,
  parseConversationIdentityKey,
  PROVIDER_IDS,
  type ConversationArchiveAncestor,
  type ProviderId,
} from "./contracts.js";
import {
  db,
  getConversationForkByTarget,
  getDelegation,
  isConversationEffectivelyArchived,
  listConversationArchiveAncestors,
  listDelegations,
  listDelegationQueueExecutionStatuses,
  type DelegationRow,
  type HostRow,
} from "./db.js";
import {
  type SessionRelationEndpoint,
  type SessionRelationsView,
} from "./sessionRelationsContract.js";
import type { HostAvailabilityEvidence } from "./taskProjection.js";

export const SESSION_ARCHIVE_ANCESTOR_LIMIT = 20;
export const SESSION_DELEGATION_COUNT_LIMIT = 1_000;

function boundedPart(value: string | null): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validIdentityPart(value: string): boolean {
  return value.length > 0 && value.length <= 500 && !/[\u0000-\u001f\u007f]/.test(value);
}

function archiveProjection(
  userId: string,
  identityKey: string,
): {
  archived: boolean;
  archivedBy: ConversationArchiveAncestor[];
  archivedByUnresolved: boolean;
} {
  let unresolved = false;
  const archivedBy = listConversationArchiveAncestors(
    userId,
    identityKey,
    SESSION_ARCHIVE_ANCESTOR_LIMIT,
  ).flatMap((ancestorId) => {
    const identity = parseConversationIdentityKey(ancestorId);
    if (!identity) {
      unresolved = true;
      return [];
    }
    return [
      {
        identityKey: ancestorId,
        providerId: identity.providerId,
        hostId: identity.hostId,
        nativeId: identity.nativeId,
      },
    ];
  });
  return {
    archived: isConversationEffectivelyArchived(userId, identityKey),
    archivedBy,
    archivedByUnresolved: unresolved,
  };
}

/**
 * Hub metadata only. This never asks a Host whether the native thread exists.
 */
export function sessionRelationEndpoint(
  userId: string,
  identityKey: string | null,
  hosts: Map<string, HostRow>,
): SessionRelationEndpoint {
  if (!identityKey) {
    return {
      identityKey: null,
      hostId: null,
      sessionId: null,
      resolution: "unbound",
      archived: false,
      archivedBy: [],
      archivedByUnresolved: false,
    };
  }
  const identity = parseConversationIdentityKey(identityKey);
  if (!identity) {
    return {
      identityKey: null,
      hostId: null,
      sessionId: null,
      resolution: "invalid",
      archived: false,
      archivedBy: [],
      archivedByUnresolved: false,
    };
  }
  if (!hosts.has(identity.hostId)) {
    return {
      identityKey,
      hostId: identity.hostId,
      sessionId: identity.nativeId,
      resolution: "invalid",
      archived: false,
      archivedBy: [],
      archivedByUnresolved: false,
    };
  }
  const archive = archiveProjection(userId, identityKey);
  return {
    identityKey,
    hostId: identity.hostId,
    sessionId: identity.nativeId,
    resolution: "bound",
    ...archive,
  };
}

/**
 * Delegation rows store a Host and native session, not a Provider-qualified
 * identity. Reuse a persisted conversation state when it proves the Provider;
 * otherwise the delegation creation path only binds Codex sessions.
 */
function providerForDelegationSource(
  userId: string,
  hostId: string,
  sessionId: string,
): ProviderId {
  const row = db
    .prepare(
      `SELECT provider FROM conversation_state
       WHERE user_id = ? AND host_id = ? AND native_id = ?
       ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(userId, hostId, sessionId) as Record<string, unknown> | undefined;
  const provider = row?.provider;
  return typeof provider === "string" && PROVIDER_IDS.includes(provider as ProviderId)
    ? (provider as ProviderId)
    : "codex";
}

function delegationSourceEndpoint(
  userId: string,
  delegation: DelegationRow,
  hosts: Map<string, HostRow>,
): SessionRelationEndpoint {
  const hostId = boundedPart(delegation.sourceHostId);
  const sessionId = boundedPart(delegation.sourceSessionId);
  if (!hostId && !sessionId) {
    return {
      identityKey: null,
      hostId: null,
      sessionId: null,
      resolution: "unbound",
      archived: false,
      archivedBy: [],
      archivedByUnresolved: false,
    };
  }
  if (
    !hostId ||
    !sessionId ||
    !validIdentityPart(hostId) ||
    !validIdentityPart(sessionId) ||
    !hosts.has(hostId)
  ) {
    return {
      identityKey: null,
      hostId,
      sessionId,
      resolution: "invalid",
      archived: false,
      archivedBy: [],
      archivedByUnresolved: false,
    };
  }
  const identityKey = conversationIdentityKey({
    providerId: providerForDelegationSource(userId, hostId, sessionId),
    hostId,
    nativeId: sessionId,
  });
  return sessionRelationEndpoint(userId, identityKey, hosts);
}

/** One current-user bound source per delegation ID. Never writes archive links. */
export function projectDelegationSources(
  userId: string,
  delegations: DelegationRow[],
  hosts: Map<string, HostRow>,
): Map<string, SessionRelationEndpoint> {
  const byBinding = new Map<string, SessionRelationEndpoint>();
  const sources = new Map<string, SessionRelationEndpoint>();
  for (const delegation of delegations) {
    if (delegation.userId !== userId) continue;
    const binding = `${boundedPart(delegation.sourceHostId) ?? ""}\u0000${
      boundedPart(delegation.sourceSessionId) ?? ""
    }`;
    let endpoint = byBinding.get(binding);
    if (!endpoint) {
      endpoint = delegationSourceEndpoint(userId, delegation, hosts);
      byBinding.set(binding, endpoint);
    }
    sources.set(delegation.id, endpoint);
  }
  return sources;
}

/** One grouped read for index badges. Never expands a delegation graph. */
export function delegationCountsByBinding(userId: string): Map<string, number> {
  const rows = db
    .prepare(
      `SELECT source_host_id, source_session_id, COUNT(*) AS count
       FROM delegations
       WHERE user_id = ?
         AND source_host_id IS NOT NULL
         AND source_session_id IS NOT NULL
       GROUP BY source_host_id, source_session_id
       LIMIT ?`,
    )
    .all(userId, SESSION_DELEGATION_COUNT_LIMIT) as Array<{
      source_host_id: string;
      source_session_id: string;
      count: number;
    }>;
  return new Map(
    rows.map((row) => [
      `${String(row.source_host_id)}\u0000${String(row.source_session_id)}`,
      Math.max(0, Number(row.count)),
    ]),
  );
}

/**
 * Bounded source binding projection for the index. Active counts reuse the
 * same persisted queue/runtime evidence as the Orchestrate view, so a process
 * exit clears the badge without synthesizing a new conversation status.
 */
export function delegationActivityByBinding(
  userId: string,
): Map<string, { count: number; activeCount: number }> {
  const rows = db
    .prepare(
      `SELECT id, source_host_id, source_session_id
       FROM delegations
       WHERE user_id = ?
         AND source_host_id IS NOT NULL
         AND source_session_id IS NOT NULL
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(userId, SESSION_DELEGATION_COUNT_LIMIT) as Array<{
      id: string;
      source_host_id: string;
      source_session_id: string;
    }>;
  const statuses = listDelegationQueueExecutionStatuses(userId);
  const active = new Set([
    "queued",
    "dispatching",
    "running",
    "cancel_requested",
  ]);
  const result = new Map<string, { count: number; activeCount: number }>();
  for (const row of rows) {
    const key = `${String(row.source_host_id)}\u0000${String(row.source_session_id)}`;
    const current = result.get(key) ?? { count: 0, activeCount: 0 };
    current.count += 1;
    if (active.has(statuses.get(String(row.id)) ?? "")) current.activeCount += 1;
    result.set(key, current);
  }
  return result;
}

function hostAvailability(
  hostId: string | null,
  availability: Map<string, HostAvailabilityEvidence>,
): HostAvailabilityEvidence["availability"] {
  if (!hostId) return "unknown";
  return availability.get(hostId)?.availability ?? "unknown";
}

export interface SessionRelationInput {
  userId: string;
  identityKey: string;
  hosts: Map<string, HostRow>;
  availability: Map<string, HostAvailabilityEvidence>;
  now?: number;
}

/**
 * Projects one bounded lineage edge for a bound conversation. Reads SQLite
 * only; availability is supplied by the route from existing Hub evidence, so
 * an offline Host cannot block or rewrite the relation view.
 */
export function buildSessionRelations(input: SessionRelationInput): SessionRelationsView {
  const target = sessionRelationEndpoint(
    input.userId,
    input.identityKey,
    input.hosts,
  );
  if (target.resolution !== "bound") {
    throw new Error("session relation target is not bound");
  }
  const identity = parseConversationIdentityKey(input.identityKey);
  if (!identity) throw new Error("session relation identity is invalid");

  const delegationSources = projectDelegationSources(
    input.userId,
    listDelegations(input.userId),
    input.hosts,
  );
  let delegationCount = 0;
  for (const delegationSource of delegationSources.values()) {
    if (delegationSource.identityKey === input.identityKey) delegationCount += 1;
  }

  let source: SessionRelationEndpoint | null = null;
  const forkOrigin = getConversationForkByTarget(input.userId, input.identityKey);
  if (forkOrigin?.state === "ready" && forkOrigin.targetConversationId === input.identityKey) {
    source = sessionRelationEndpoint(
      input.userId,
      forkOrigin.sourceConversationId,
      input.hosts,
    );
  } else {
    // A delegated Provider run has no conversation row of its own. A bounded
    // latest-runtime lookup can still bind a queried target session back to the
    // delegation's recorded source conversation.
    const runtime = db
      .prepare(
        `SELECT delegation_id
         FROM delegation_runtime_runs
         WHERE user_id = ? AND host_id = ? AND native_run_id = ?
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(
        input.userId,
        identity.hostId,
        identity.nativeId,
      ) as { delegation_id?: string } | undefined;
    if (runtime?.delegation_id) {
      const delegation = getDelegation(input.userId, String(runtime.delegation_id));
      if (delegation) {
        const delegationSource = delegationSourceEndpoint(
          input.userId,
          delegation,
          input.hosts,
        );
        source = delegationSource.resolution === "unbound"
          ? null
          : delegationSource;
      }
    }
  }
  return {
    identityKey: input.identityKey,
    source,
    target,
    availability: {
      source: hostAvailability(source?.hostId ?? null, input.availability),
      target: hostAvailability(target.hostId, input.availability),
    },
    delegationCount,
    generatedAt: input.now ?? Date.now(),
  };
}
