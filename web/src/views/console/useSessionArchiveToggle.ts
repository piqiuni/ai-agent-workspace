import { api, type SessionSummary } from '../../lib/api';
import { sessionFitsArchiveView, unarchiveBlockedReason } from '../../lib/sessionArchive';
import { useT } from '../../i18n/store';
import {
  archiveToggleBlockedReason,
  messageOf,
} from './sessionEvents';

export function useSessionArchiveToggle({
  archivedView,
  setSessionsByHost,
  setSession,
  setError,
}: {
  archivedView: boolean;
  setSessionsByHost: (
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
}) {
  const { t } = useT();

  return (
    hostId: string,
    indexed: SessionSummary,
    archived: boolean,
  ) => {
    const blockedReason = archiveToggleBlockedReason(indexed, archived);
    if (blockedReason) {
      setError(blockedReason);
      return;
    }
    const providerId =
      indexed.provider ?? (indexed.id.startsWith('agy:') ? 'agy' : 'codex');
    const nativeId =
      indexed.nativeId ??
      (providerId === 'agy' ? indexed.id.replace(/^agy:/, '') : indexed.id);
    void api
      .updateSessionState({
        provider: providerId,
        hostId,
        nativeId,
        identityKey: indexed.identityKey,
        archived,
      })
      .then((result) => {
        const effectiveArchived = result.archived;
        setSessionsByHost((current) => {
          const list = current.get(hostId);
          if (!list) return current;
          const next = new Map(current);
          next.set(
            hostId,
            list
              .map((entry) =>
                entry.id === indexed.id
                  ? {
                      ...entry,
                      archived: effectiveArchived,
                      archivedBy: result.archivedBy,
                      archivedByUnresolved: result.archivedByUnresolved,
                    }
                  : entry,
              )
              .filter((entry) => sessionFitsArchiveView(entry, archivedView)),
          );
          return next;
        });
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
        }
      })
      .catch((cause: unknown) => {
        setError(messageOf(cause, t('console.error.archiveState')));
      });
  };
}
