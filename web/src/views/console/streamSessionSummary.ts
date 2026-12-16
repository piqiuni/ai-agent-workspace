import type { SessionSummary } from '../../lib/api';
import { normalizeSessionOwnership } from '../../lib/readonlySession';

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
  return normalizeSessionOwnership({
    ...current,
    ...incoming,
    customTitle,
    originalTitle,
    title: customTitle || incoming.title || current.title,
    originSource:
      incoming.originSource !== undefined ? incoming.originSource : current.originSource,
    paseoAgentId:
      incoming.paseoAgentId !== undefined ? incoming.paseoAgentId : current.paseoAgentId,
    paseoProvider:
      incoming.paseoProvider !== undefined ? incoming.paseoProvider : current.paseoProvider,
    tags: incoming.tags !== undefined ? incoming.tags : current.tags,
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
