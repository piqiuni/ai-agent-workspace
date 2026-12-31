import type { SessionSummary } from '../../lib/api';
import { normalizeTimestamp } from '../../lib/format';
import { normalizeSessionOwnership } from '../../lib/readonlySession';
import type { SessionStreamProvider } from '../../lib/sessionStream';

const GENERIC_SESSION_TITLE_RE = /^(?:Untitled session|AGY · [0-9a-f]{6,})$/i;

export function isGenericSessionTitle(title: string | null | undefined): boolean {
  const trimmed = title?.trim() ?? '';
  return !trimmed || GENERIC_SESSION_TITLE_RE.test(trimmed);
}

export type SessionStreamTransport = 'agy-sse' | 'claude-rest' | 'session-sse';

export function resolveSessionStreamTransport(options: {
  sessionId: string;
  agyId: string | null;
  provider: SessionStreamProvider;
}): SessionStreamTransport {
  if (options.sessionId.startsWith('paseo:')) return 'session-sse';
  if (options.provider === 'claude-code') return 'claude-rest';
  if (options.agyId) return 'agy-sse';
  return 'session-sse';
}

export function normalizeStreamSessionSummary(
  incoming: SessionSummary,
  context: {
    sessionId: string;
    isPaseo: boolean;
    agyId: string | null;
    fallbackProvider: SessionStreamProvider;
  },
): SessionSummary {
  if (context.isPaseo) {
    return {
      ...incoming,
      source: 'paseo',
      provider: incoming.provider ?? context.fallbackProvider,
      nativeId: incoming.nativeId ?? context.sessionId,
    };
  }
  return {
    ...incoming,
    provider: context.agyId ? 'agy' : 'codex',
    nativeId: context.agyId ?? context.sessionId,
  };
}

/**
 * Merges incoming SSE session payloads without wiping metadata omitted by a
 * sparse stream event. Canonical idle/error status still clears stale owners.
 */
export function mergeStreamSessionSummary(
  current: SessionSummary | null | undefined,
  incoming: SessionSummary,
): SessionSummary {
  if (!current || current.id !== incoming.id) {
    return normalizeSessionOwnership(incoming);
  }
  const customTitle =
    incoming.customTitle !== undefined ? incoming.customTitle : current.customTitle;
  const originalTitle =
    incoming.originalTitle !== undefined
      ? incoming.originalTitle
      : current.originalTitle ?? (current.customTitle ? undefined : current.title);
  const currentUpdated = normalizeTimestamp(current.updatedAt) ?? 0;
  const incomingUpdated = normalizeTimestamp(incoming.updatedAt) ?? 0;
  const mergedUpdatedAt =
    Math.max(currentUpdated, incomingUpdated) || incoming.updatedAt || current.updatedAt;
  const incomingTitle =
    !isGenericSessionTitle(incoming.title) || isGenericSessionTitle(current.title)
      ? incoming.title
      : current.title;
  return normalizeSessionOwnership({
    ...current,
    ...incoming,
    customTitle,
    originalTitle,
    title: customTitle || incomingTitle || current.title,
    updatedAt: mergedUpdatedAt,
    originSource:
      incoming.originSource !== undefined ? incoming.originSource : current.originSource,
    paseoAgentId:
      incoming.paseoAgentId !== undefined ? incoming.paseoAgentId : current.paseoAgentId,
    paseoProvider:
      incoming.paseoProvider !== undefined ? incoming.paseoProvider : current.paseoProvider,
    tags: incoming.tags !== undefined ? incoming.tags : current.tags,
    pinned: incoming.pinned !== undefined ? incoming.pinned : current.pinned,
    markedUnread:
      incoming.markedUnread !== undefined ? incoming.markedUnread : current.markedUnread,
    externalBusy:
      incoming.externalBusy !== undefined ? incoming.externalBusy : current.externalBusy,
    externalActivity:
      incoming.externalActivity !== undefined
        ? incoming.externalActivity
        : current.externalActivity,
    canDirectResume:
      incoming.canDirectResume !== undefined
        ? incoming.canDirectResume
        : current.canDirectResume,
    liveOwner: incoming.liveOwner !== undefined ? incoming.liveOwner : current.liveOwner,
    ownership: incoming.ownership !== undefined ? incoming.ownership : current.ownership,
    source: incoming.source !== undefined ? incoming.source : current.source,
    archived: incoming.archived !== undefined ? incoming.archived : current.archived,
    archivedBy: incoming.archivedBy !== undefined ? incoming.archivedBy : current.archivedBy,
    archivedByUnresolved:
      incoming.archivedByUnresolved !== undefined
        ? incoming.archivedByUnresolved
        : current.archivedByUnresolved,
    swarmSummary:
      incoming.swarmSummary !== undefined ? incoming.swarmSummary : current.swarmSummary,
    identityKey:
      incoming.identityKey !== undefined ? incoming.identityKey : current.identityKey,
    workspaceId:
      incoming.workspaceId !== undefined ? incoming.workspaceId : current.workspaceId,
    logicalProjectId:
      incoming.logicalProjectId !== undefined
        ? incoming.logicalProjectId
        : current.logicalProjectId,
    forkOrigin: incoming.forkOrigin !== undefined ? incoming.forkOrigin : current.forkOrigin,
  });
}
