import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  Host,
  LogicalProject,
  SessionSummary,
  Workspace,
} from '../../lib/api';
import {
  SOVREL_LAUNCH_ASSIST_SESSION_EVENT,
  type LaunchAssistSessionDetail,
} from '../../lib/agentAssistPrompts';
import {
  draftTabIdOf,
  isDraftTabId,
  resolveDraftSession,
  type DraftSessionSeed,
  type DraftSessionState,
} from '../../lib/draftSession';
import { prepareReadonlyContinuationDraft } from '../../lib/readonlySession';
import type { WorkspaceTabItem } from '../../components/WorkspaceTabBar';
import type { Translator } from '../../i18n/store';

export interface UseDraftSessionOptions {
  hosts: Host[];
  logicalProjects: LogicalProject[];
  workspaces: Workspace[];
  activeWorkspace: {
    hostId: string;
    workspaceId: string | null;
    cwd: string | null;
  } | null;
  selectedHostId: string | null;
  selectedSession: SessionSummary | null;
  onActivateSessionsSurface: () => void;
  onCloseOverlays: () => void;
  onSessionCreated: (hostId: string, created: SessionSummary) => void;
}

export function useDraftSession({
  hosts,
  logicalProjects,
  workspaces,
  activeWorkspace,
  selectedHostId,
  selectedSession,
  onActivateSessionsSurface,
  onCloseOverlays,
  onSessionCreated,
}: UseDraftSessionOptions) {
  const [draftSession, setDraftSession] = useState<DraftSessionState | null>(null);

  const openDraftSession = useCallback(
    (projectId?: string | null, seed?: DraftSessionSeed) => {
      onActivateSessionsSurface();
      onCloseOverlays();
      setDraftSession(
        resolveDraftSession({
          hosts,
          logicalProjects,
          workspaces,
          activeWorkspace,
          selectedHostId,
          selectedSession,
          seed: { ...seed, projectId: seed?.projectId ?? projectId ?? null },
        }),
      );
    },
    [
      activeWorkspace,
      hosts,
      logicalProjects,
      onActivateSessionsSurface,
      onCloseOverlays,
      selectedHostId,
      selectedSession,
      workspaces,
    ],
  );

  const openReadonlyContinuation = useCallback(
    (contextSummary: string) => {
      if (!selectedHostId) return;
      const seed = prepareReadonlyContinuationDraft({
        hostId: selectedHostId,
        session: selectedSession,
        workspaces,
        contextSummary,
      });
      openDraftSession(null, seed);
    },
    [openDraftSession, selectedHostId, selectedSession, workspaces],
  );

  const clearDraftSession = useCallback(() => {
    setDraftSession(null);
  }, []);

  const handleDraftCreated = useCallback(
    (hostId: string, created: SessionSummary) => {
      setDraftSession(null);
      onSessionCreated(hostId, created);
    },
    [onSessionCreated],
  );

  const draftTabId = useMemo(
    () => (draftSession ? draftTabIdOf(draftSession) : null),
    [draftSession],
  );

  const decorateTabItems = useCallback(
    (items: WorkspaceTabItem[], t: Translator['t']): WorkspaceTabItem[] => {
      if (!draftSession || !draftTabId) return items;
      return [
        ...items,
        {
          id: draftTabId,
          kind: 'agent',
          title: t('console.draft.tabTitle'),
          running: false,
          approval: false,
          dormant: false,
        },
      ];
    },
    [draftSession, draftTabId],
  );

  return {
    draftSession,
    draftTabId,
    isDraftTabId,
    setDraftSession,
    openDraftSession,
    openReadonlyContinuation,
    clearDraftSession,
    handleDraftCreated,
    decorateTabItems,
  };
}

export function useAssistSessionBridge({
  hosts,
  openDraftSession,
  onBeforeLaunch,
}: {
  hosts: Host[];
  openDraftSession: (projectId?: string | null, seed?: DraftSessionSeed) => void;
  onBeforeLaunch?: () => void;
}) {
  const launchRef = useRef<(detail: LaunchAssistSessionDetail) => void>(() => {});
  launchRef.current = (detail) => {
    const prompt = detail.prompt.trim();
    if (!prompt) return;
    onBeforeLaunch?.();
    const enabled = hosts.filter((host) => host.enabled !== false);
    const localHost = enabled.find((host) => host.kind === 'local') ?? enabled[0] ?? null;
    openDraftSession(null, { hostId: localHost?.id ?? null, initialText: prompt });
  };
  useEffect(() => {
    const onAssist = (event: Event) => {
      const detail = (event as CustomEvent<LaunchAssistSessionDetail>).detail;
      if (detail) launchRef.current(detail);
    };
    window.addEventListener(SOVREL_LAUNCH_ASSIST_SESSION_EVENT, onAssist);
    return () => window.removeEventListener(SOVREL_LAUNCH_ASSIST_SESSION_EVENT, onAssist);
  }, []);
}
