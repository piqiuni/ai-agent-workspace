import { api, type ProviderId, type SessionSummary } from '../../lib/api';
import { sessionFitsArchiveView, unarchiveBlockedReason } from '../../lib/sessionArchive';
import { useT } from '../../i18n/store';
import {
  archiveToggleBlockedReason,
  messageOf,
} from './sessionEvents';

export function resolveSessionArchiveIdentity(
  hostId: string,
  indexed: Pick<SessionSummary, 'id' | 'provider' | 'nativeId' | 'identityKey'>,
): {
  provider: ProviderId;
  hostId: string;
  nativeId: string;
  identityKey?: string;
} {
  const provider: ProviderId =
    indexed.provider ??
    (indexed.id.startsWith('agy:')
      ? 'agy'
      : indexed.id.startsWith('claude:')
        ? 'claude-code'
        : 'codex');
  const nativeId =
    indexed.nativeId ??
    (provider === 'agy'
      ? indexed.id.replace(/^agy:/, '')
      : provider === 'claude-code'
        ? indexed.id.replace(/^claude:/, '')
        : indexed.id);
  return {
    provider,
    hostId,
    nativeId,
    identityKey: indexed.identityKey,
  };
}

export function useSessionArchiveToggle({
  archivedView,
  setSessionsByHost,
  setKnownSessionsByHost,
  setSession,
  setError,
  onArchiveUpdated,
}: {
  archivedView: boolean;
  setSessionsByHost: (
    update: (
      current: Map<string, SessionSummary[]>,
    ) => Map<string, SessionSummary[]>,
  ) => void;
  setKnownSessionsByHost?: (
    update: (
      current: Map<string, SessionSummary[]>,
    ) => Map<string, SessionSummary[]>,
  ) => void;
  setSession: (
    update: (
      current: SessionSummary | null,
    ) => SessionSummary | null,
  ) => void;
  setError: (message: string) => void;
  onArchiveUpdated?: (hostId: string, updated: SessionSummary) => void;
}) {
  const { t } = useT();

  return async (
    hostId: string,
    indexed: SessionSummary,
    archived: boolean,
  ): Promise<boolean> => {
    const blockedReason = archiveToggleBlockedReason(indexed, archived);
    if (blockedReason) {
      setError(blockedReason);
      return false;
    }
    const identity = resolveSessionArchiveIdentity(hostId, indexed);
    try {
      const result = await api.updateSessionState({
        ...identity,
        archived,
      });
      const effectiveArchived = result.archived;
      const updatedEntry: SessionSummary = {
        ...indexed,
        archived: effectiveArchived,
        archivedBy: result.archivedBy,
        archivedByUnresolved: result.archivedByUnresolved,
      };
      setSessionsByHost((current) => {
        const list = current.get(hostId) ?? [];
        const next = new Map(current);
        const hasEntry = list.some((entry) => entry.id === indexed.id);
        const mergedList = hasEntry
          ? list.map((entry) => (entry.id === indexed.id ? updatedEntry : entry))
          : sessionFitsArchiveView(updatedEntry, archivedView)
            ? [updatedEntry, ...list]
            : list;
        next.set(
          hostId,
          mergedList.filter((entry) => sessionFitsArchiveView(entry, archivedView)),
        );
        return next;
      });
      setKnownSessionsByHost?.((current) => {
        const list = current.get(hostId) ?? [];
        const next = new Map(current);
        const hasEntry = list.some((entry) => entry.id === indexed.id);
        next.set(
          hostId,
          hasEntry
            ? list.map((entry) => (entry.id === indexed.id ? updatedEntry : entry))
            : [updatedEntry, ...list],
        );
        return next;
      });
      onArchiveUpdated?.(hostId, updatedEntry);
      setSession((current) =>
        current?.id === indexed.id
          ? {
              ...current,
              archived: effectiveArchived,
              archivedBy: result.archivedBy,
              archivedByUnresolved: result.archivedByUnresolved,
            }
          : current,
      );
      if (effectiveArchived !== archived) {
        setError(
          archived
            ? t('console.error.sessionStillArchived')
            : unarchiveBlockedReason({
                ...indexed,
                archived: true,
                archivedBy: result.archivedBy,
                archivedByUnresolved: result.archivedByUnresolved,
              }) ?? t('console.error.sessionRestoreFailed'),
        );
        return false;
      }
      return true;
    } catch (cause: unknown) {
      setError(messageOf(cause, t('console.error.archiveState')));
      return false;
    }
  };
}
