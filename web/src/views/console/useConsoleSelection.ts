import {
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type {
  MediaRef,
  SessionSummary,
} from '../../lib/api';
import type { InspectorMode } from '../../components/WorkspaceHeader';
import type { TerminalDraftHandoff } from '../../lib/terminalHandoff';
import { sessionKey } from './sessionEvents';

type ForkDialog =
  | { kind: 'create'; hostId: string; source: SessionSummary }
  | { kind: 'details'; forkId: string }
  | null;

export interface ConsoleSelection {
  provider: 'codex' | 'agy' | 'claude-code';
  setProvider: (provider: 'codex' | 'agy' | 'claude-code') => void;
  selectedHostId: string | null;
  setSelectedHostId: (hostId: string | null) => void;
  selectedSessionId: string | null;
  setSelectedSessionId: (sessionId: string | null) => void;
  session: SessionSummary | null;
  setSession: Dispatch<SetStateAction<SessionSummary | null>>;
  selectedAgyId: string | null;
  selectedClaude: boolean;
  selectedIndexedSession: SessionSummary | null;
  selectedForkOrigin: SessionSummary['forkOrigin'] | undefined;
  selectSession: (hostId: string, sessionId: string) => void;
  selectForkSource: (source: {
    sourceProviderId: string;
    sourceHostId: string;
    sourceNativeId: string;
  }) => void;
  handleForkCreated: (hostId: string, created: SessionSummary) => void;
}

export function useConsoleSelection({
  tabSessionsByHost,
  error,
  onRetryStream,
  openAgent,
  resolveWorkspaceKey,
  markReadSession,
  markIndexedSessionRead,
  setSessionsByHost,
  setHostFilter,
  setPreview,
  setPanelMode,
  setDrawerOpen,
  setArtifactOpen,
  setTerminalHandoff,
  setForkDialog,
}: {
  tabSessionsByHost: Map<string, SessionSummary[]>;
  error: string;
  onRetryStream: () => void;
  openAgent: (hostId: string, sessionId: string, workspaceKey?: string | null) => void;
  resolveWorkspaceKey?: (
    hostId: string,
    sessionSummary: Pick<SessionSummary, 'cwd' | 'workspaceId'> | null,
  ) => string;
  markReadSession: (key: string) => void;
  markIndexedSessionRead: (hostId: string, indexed: SessionSummary) => void;
  setSessionsByHost: (
    update: (
      current: Map<string, SessionSummary[]>,
    ) => Map<string, SessionSummary[]>,
  ) => void;
  setHostFilter: (hostId: string) => void;
  setPreview: (preview: MediaRef | null) => void;
  setPanelMode: (mode: InspectorMode) => void;
  setDrawerOpen: (open: boolean) => void;
  setArtifactOpen: (open: boolean) => void;
  setTerminalHandoff: (
    handoff: (TerminalDraftHandoff & { hostId: string; sessionId: string }) | null,
  ) => void;
  setForkDialog: (dialog: ForkDialog) => void;
}): ConsoleSelection {
  const [provider, setProvider] = useState<'codex' | 'agy' | 'claude-code'>(
    'codex',
  );
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    null,
  );
  const [session, setSession] = useState<SessionSummary | null>(null);

  const selectedAgyId =
    selectedSessionId?.startsWith('agy:') ? selectedSessionId.slice(4) : null;
  const selectedClaude = selectedSessionId?.startsWith('claude:') ?? false;
  const selectedIndexedSession = useMemo(
    () =>
      selectedHostId && selectedSessionId
        ? tabSessionsByHost
            .get(selectedHostId)
            ?.find((entry) => entry.id === selectedSessionId) ?? null
        : null,
    [selectedHostId, selectedSessionId, tabSessionsByHost],
  );
  const selectedForkOrigin =
    selectedIndexedSession?.forkOrigin ?? session?.forkOrigin ?? null;

  const selectSession = (hostId: string, sessionId: string) => {
    const indexed =
      tabSessionsByHost.get(hostId)?.find((entry) => entry.id === sessionId) ??
      null;
    const providerId =
      indexed?.provider ?? (sessionId.startsWith('agy:') ? 'agy' : 'codex');
    setProvider(providerId);
    setSelectedHostId(hostId);
    setSelectedSessionId(sessionId);
    setSession(indexed);
    setPreview(null);
    setPanelMode('changes');
    setDrawerOpen(false);
    setArtifactOpen(false);
    setTerminalHandoff(null);
    // Re-selecting the open session is the user's retry gesture after a stream
    // error; an ordinary metadata refresh must stay a no-op.
    if (hostId === selectedHostId && sessionId === selectedSessionId && error) {
      onRetryStream();
    }
    openAgent(
      hostId,
      sessionId,
      resolveWorkspaceKey ? resolveWorkspaceKey(hostId, indexed) : undefined,
    );
    if (indexed) markIndexedSessionRead(hostId, indexed);
    else markReadSession(sessionKey(hostId, sessionId));
  };

  const selectForkSource = (source: {
    sourceProviderId: string;
    sourceHostId: string;
    sourceNativeId: string;
  }) => {
    const sessionId =
      source.sourceProviderId === 'agy'
        ? `agy:${source.sourceNativeId}`
        : source.sourceNativeId;
    setForkDialog(null);
    selectSession(source.sourceHostId, sessionId);
  };

  const handleForkCreated = (hostId: string, created: SessionSummary) => {
    const indexed: SessionSummary = {
      ...created,
      hostId,
      provider: created.provider ?? 'codex',
      nativeId: created.nativeId ?? created.id.replace(/^agy:/, ''),
    };
    setProvider(indexed.provider === 'agy' ? 'agy' : 'codex');
    setHostFilter(hostId);
    setSelectedHostId(hostId);
    setSelectedSessionId(indexed.id);
    setSession(indexed);
    setDrawerOpen(false);
    setArtifactOpen(false);
    setSessionsByHost((current) => {
      const next = new Map(current);
      const existing = next.get(hostId) ?? [];
      next.set(
        hostId,
        [indexed, ...existing.filter((entry) => entry.id !== indexed.id)],
      );
      return next;
    });
    openAgent(
      hostId,
      indexed.id,
      resolveWorkspaceKey ? resolveWorkspaceKey(hostId, indexed) : undefined,
    );
    markIndexedSessionRead(hostId, indexed);
  };

  return {
    provider,
    setProvider,
    selectedHostId,
    setSelectedHostId,
    selectedSessionId,
    setSelectedSessionId,
    session,
    setSession,
    selectedAgyId,
    selectedClaude,
    selectedIndexedSession,
    selectedForkOrigin,
    selectSession,
    selectForkSource,
    handleForkCreated,
  };
}
