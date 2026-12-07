import { useCallback, useState, type Dispatch, type SetStateAction } from 'react';
import { api, type SessionSummary } from '../../lib/api';
import { parseWorkspaceTabId } from '../../lib/workspaceTabs';

export interface MissingTabNotice {
  tabId: string;
  hostId: string;
  sessionId: string;
}

/**
 * Handles clicking a dormant/unindexed agent tab: attempts an on-demand single
 * session fetch first; if found, merges it into known sessions and activates it;
 * if confirmed 404/absent, marks it missing and exposes a clear close prompt.
 */
export function useMissingTabProbe({
  tabSessionsByHost,
  setSessionsByHost,
  setKnownSessionsByHost,
  pruneTab,
  closeTab,
  selectWorkspaceTab,
}: {
  tabSessionsByHost: Map<string, SessionSummary[]>;
  setSessionsByHost: Dispatch<SetStateAction<Map<string, SessionSummary[]>>>;
  setKnownSessionsByHost: Dispatch<SetStateAction<Map<string, SessionSummary[]>>>;
  pruneTab: (tabId: string) => void;
  closeTab: (tabId: string) => void;
  selectWorkspaceTab: (tabId: string) => void;
}) {
  const [confirmedMissingKeys, setConfirmedMissingKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [missingTabNotice, setMissingTabNotice] = useState<MissingTabNotice | null>(null);

  const probeOrSelectTab = useCallback(
    (tabId: string) => {
      setMissingTabNotice(null);
      const parsed = parseWorkspaceTabId(tabId);
      if (!parsed || parsed.kind !== 'agent') {
        selectWorkspaceTab(tabId);
        return;
      }
      const indexed = tabSessionsByHost
        .get(parsed.hostId)
        ?.find((entry) => entry.id === parsed.entityId);
      if (indexed) {
        selectWorkspaceTab(tabId);
        return;
      }

      const key = `${parsed.hostId}:${parsed.entityId}`;
      if (confirmedMissingKeys.has(key)) {
        setMissingTabNotice({ tabId, hostId: parsed.hostId, sessionId: parsed.entityId });
        return;
      }

      const fetcher = parsed.entityId.startsWith('agy:')
        ? api
            .agySession(parsed.hostId, parsed.entityId.slice('agy:'.length))
            .then((res) => res.session)
        : api
            .session(parsed.hostId, parsed.entityId, { turns: 1 })
            .then((res) => res.session);

      void fetcher
        .then((fetched) => {
          const summary: SessionSummary = { ...fetched, hostId: parsed.hostId };
          const merge = (current: Map<string, SessionSummary[]>) => {
            const next = new Map(current);
            const list = next.get(parsed.hostId) ?? [];
            next.set(parsed.hostId, [
              summary,
              ...list.filter((entry) => entry.id !== summary.id),
            ]);
            return next;
          };
          setSessionsByHost(merge);
          setKnownSessionsByHost(merge);
          selectWorkspaceTab(tabId);
        })
        .catch(() => {
          setConfirmedMissingKeys((current) => {
            const next = new Set(current);
            next.add(key);
            return next;
          });
          setMissingTabNotice({ tabId, hostId: parsed.hostId, sessionId: parsed.entityId });
        });
    },
    [
      confirmedMissingKeys,
      selectWorkspaceTab,
      setKnownSessionsByHost,
      setSessionsByHost,
      tabSessionsByHost,
    ],
  );

  const dismissMissingTab = useCallback(
    (tabId: string) => {
      setMissingTabNotice(null);
      pruneTab(tabId);
      closeTab(tabId);
    },
    [closeTab, pruneTab],
  );

  return {
    confirmedMissingKeys,
    missingTabNotice,
    clearMissingNotice: () => setMissingTabNotice(null),
    probeOrSelectTab,
    dismissMissingTab,
  };
}
