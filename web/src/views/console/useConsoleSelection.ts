import {
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type {
  CrossAgentHandoffResponse,
  MediaRef,
  ProviderId,
  SessionSummary,
} from '../../lib/api';
import type { InspectorMode } from '../../components/WorkspaceHeader';
import type { TerminalDraftHandoff } from '../../lib/terminalHandoff';
import {
  resolveAgyConversationId,
  resolveEffectiveSessionProvider,
  sessionProviderFor,
} from '../../lib/sessionStream';
import { parseTaskWorkspaceKey } from '../../lib/workspaceContextMenu';
import { parseWorkspaceKey } from '../../lib/workspaceTabs';
import { sessionKey } from './sessionEvents';

export function inferSessionProvider(sessionId: string): ProviderId {
  if (sessionId.startsWith('agy:')) return 'agy';
  if (sessionId.startsWith('claude:')) return 'claude-code';
  return 'codex';
}

export function buildHandoffTargetSummary(
  hostId: string,
  result: CrossAgentHandoffResponse,
  existing: SessionSummary | null,
  fallbackCwd?: string | null,
  now = Date.now(),
): SessionSummary {
  const matchedLink =
    [...(result.links ?? [])]
      .reverse()
      .find((entry) => entry.sessionId === result.targetSessionId) ?? null;
  const provider = result.targetProvider ?? existing?.provider ?? inferSessionProvider(result.targetSessionId);
  const nativeId = result.targetSessionId.replace(/^(?:agy:|claude:)/, '');
  const cwd =
    result.cwd ??
    matchedLink?.cwd ??
    existing?.cwd ??
    fallbackCwd ??
    null;
  const title =
    result.title ??
    matchedLink?.title ??
    existing?.title ??
    `${provider.toUpperCase()} · ${nativeId.slice(0, 8)}`;
  return {
    ...(existing ?? {}),
    id: result.targetSessionId,
    hostId,
    provider,
    nativeId,
    title,
    cwd,
    nativeProjectId: existing?.nativeProjectId ?? null,
    projectId: existing?.projectId ?? null,
    source: existing?.source ?? null,
    status: 'running',
    model: existing?.model ?? null,
    reasoningEffort: existing?.reasoningEffort ?? null,
    preview: existing?.preview ?? null,
    liveOwner: existing?.liveOwner ?? 'hub',
    ownership: existing?.ownership ?? 'hub-owned',
    updatedAt: now,
    createdAt: existing?.createdAt ?? now,
    archived: false,
  };
}

export function upsertSessionInHostMap(
  current: ReadonlyMap<string, SessionSummary[]>,
  hostId: string,
  summary: SessionSummary,
): Map<string, SessionSummary[]> {
  const next = new Map(current);
  const existing = next.get(hostId) ?? [];
  next.set(hostId, [summary, ...existing.filter((entry) => entry.id !== summary.id)]);
  return next;
}

type ForkDialog =
  | {
      kind: 'create';
      hostId: string;
      source: SessionSummary;
      contextOnly?: boolean;
    }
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
  selectSession: (hostId: string, sessionId: string, workspaceKey?: string | null) => void;
  selectVerifiedSession: (
    hostId: string,
    summary: SessionSummary,
    workspaceKey?: string | null,
  ) => void;
  selectForkSource: (source: {
    sourceProviderId: string;
    sourceHostId: string;
    sourceNativeId: string;
  }) => void;
  handleForkCreated: (
    hostId: string,
    created: SessionSummary,
    explicitWorkspaceKey?: string | null,
  ) => void;
  handleHandoffComplete: (
    hostId: string,
    result: CrossAgentHandoffResponse,
    fallbackCwd?: string | null,
    previousSessionId?: string | null,
  ) => void;
}

export function useConsoleSelection({
  tabSessionsByHost,
  error,
  onRetryStream,
  openAgent,
  rebindAgent,
  activeWorkspaceKey,
  resolveWorkspaceKey,
  markReadSession,
  markIndexedSessionRead,
  setSessionsByHost,
  setKnownSessionsByHost,
  onRefreshSessions,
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
  rebindAgent?: (
    hostId: string,
    fromSessionId: string,
    toSessionId: string,
    workspaceKey?: string | null,
  ) => void;
  activeWorkspaceKey?: string | null;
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
  setKnownSessionsByHost?: (
    update: (
      current: Map<string, SessionSummary[]>,
    ) => Map<string, SessionSummary[]>,
  ) => void;
  onRefreshSessions?: () => void;
  setHostFilter: Dispatch<SetStateAction<string>>;
  setPreview: (preview: MediaRef | null) => void;
  setPanelMode: (mode: InspectorMode) => void;
  setDrawerOpen: (open: boolean) => void;
  setArtifactOpen: (open: boolean) => void;
  setTerminalHandoff: (
    handoff: (TerminalDraftHandoff & { hostId: string; sessionId: string }) | null,
  ) => void;
  setForkDialog: (dialog: ForkDialog) => void;
}): ConsoleSelection {
  const [providerState, setProvider] = useState<'codex' | 'agy' | 'claude-code'>(
    'codex',
  );
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    null,
  );
  const [session, setSession] = useState<SessionSummary | null>(null);

  const selectedIndexedSession = useMemo(
    () =>
      selectedHostId && selectedSessionId
        ? tabSessionsByHost
            .get(selectedHostId)
            ?.find((entry) => entry.id === selectedSessionId && entry.provider === providerState) ?? null
        : null,
    [selectedHostId, selectedSessionId, tabSessionsByHost, providerState],
  );
  const activeSessionMeta =
    session && session.id === selectedSessionId && session.hostId === selectedHostId
      && session.provider === providerState ? session : selectedIndexedSession;
  const provider: ProviderId = selectedSessionId
    ? resolveEffectiveSessionProvider({
        sessionId: selectedSessionId,
        session: activeSessionMeta,
        provider: providerState,
      })
    : providerState;
  const selectedAgyId = resolveAgyConversationId(
    selectedSessionId,
    activeSessionMeta,
    provider,
  );
  const selectedClaude = provider === 'claude-code';
  const selectedForkOrigin =
    selectedIndexedSession?.forkOrigin ?? session?.forkOrigin ?? null;

  const applySelectSession = (
    hostId: string,
    sessionId: string,
    verified?: SessionSummary,
    explicitWorkspaceKey?: string | null,
  ) => {
    const indexed =
      verified ?? tabSessionsByHost.get(hostId)?.find((entry) => entry.id === sessionId) ??
      null;
    const providerId = indexed?.provider ?? inferSessionProvider(sessionId);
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
    const activeTaskKey = parseTaskWorkspaceKey(activeWorkspaceKey);
    const activeWsKey = parseWorkspaceKey(activeWorkspaceKey);
    const activeKeyMatchesHost =
      activeTaskKey?.hostId === hostId || activeWsKey?.hostId === hostId;
    const workspaceKey =
      explicitWorkspaceKey ||
      (activeTaskKey?.hostId === hostId ? activeWorkspaceKey : undefined) ||
      (indexed
        ? resolveWorkspaceKey?.(hostId, indexed)
        : activeKeyMatchesHost
          ? activeWorkspaceKey
          : resolveWorkspaceKey?.(hostId, null));
    openAgent(hostId, sessionId, workspaceKey);
    if (indexed) markIndexedSessionRead(hostId, indexed);
    else markReadSession(sessionKey(hostId, sessionId));
  };

  const selectSession = (
    hostId: string,
    sessionId: string,
    explicitWorkspaceKey?: string | null,
  ) => applySelectSession(hostId, sessionId, undefined, explicitWorkspaceKey);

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

  const handleForkCreated = (
    hostId: string,
    created: SessionSummary,
    explicitWorkspaceKey?: string | null,
  ) => {
    const resolvedProvider = sessionProviderFor(created.id, created);
    const indexed: SessionSummary = {
      ...created,
      hostId,
      provider: resolvedProvider,
      nativeId: created.nativeId ?? created.id.replace(/^(?:agy:|claude:)/, ''),
    };
    setProvider(resolvedProvider);
    setHostFilter((current) => (current === 'all' || current === hostId ? current : 'all'));
    setSelectedHostId(hostId);
    setSelectedSessionId(indexed.id);
    setSession(indexed);
    setDrawerOpen(false);
    setArtifactOpen(false);
    setSessionsByHost((current) => upsertSessionInHostMap(current, hostId, indexed));
    setKnownSessionsByHost?.((current) => upsertSessionInHostMap(current, hostId, indexed));
    const explicitTaskKey = parseTaskWorkspaceKey(explicitWorkspaceKey);
    const explicitWsKey = parseWorkspaceKey(explicitWorkspaceKey);
    const explicitMatchesHost =
      explicitTaskKey?.hostId === hostId || explicitWsKey?.hostId === hostId;
    const targetWorkspaceKey =
      explicitTaskKey?.hostId === hostId
        ? explicitWorkspaceKey
        : !indexed.cwd && explicitMatchesHost
          ? explicitWorkspaceKey
          : resolveWorkspaceKey
            ? resolveWorkspaceKey(hostId, indexed)
            : undefined;
    openAgent(hostId, indexed.id, targetWorkspaceKey);
    markIndexedSessionRead(hostId, indexed);
  };

  const handleHandoffComplete = (
    hostId: string,
    result: CrossAgentHandoffResponse,
    fallbackCwd?: string | null,
    previousSessionId?: string | null,
  ) => {
    const targetId = result.targetSessionId?.trim();
    if (!targetId) return;
    const existing =
      tabSessionsByHost.get(hostId)?.find((entry) => entry.id === targetId) ?? null;
    const summary = buildHandoffTargetSummary(hostId, result, existing, fallbackCwd);
    setSessionsByHost((current) => upsertSessionInHostMap(current, hostId, summary));
    setKnownSessionsByHost?.((current) => upsertSessionInHostMap(current, hostId, summary));
    setProvider(summary.provider ?? inferSessionProvider(targetId));
    setSelectedHostId(hostId);
    setSelectedSessionId(targetId);
    setSession(summary);
    setPreview(null);
    setDrawerOpen(false);
    setArtifactOpen(false);
    setTerminalHandoff(null);
    const activeTaskKey = parseTaskWorkspaceKey(activeWorkspaceKey);
    const workspaceKey =
      activeTaskKey?.hostId === hostId
        ? activeWorkspaceKey
        : summary.cwd
          ? resolveWorkspaceKey?.(hostId, summary)
          : activeWorkspaceKey ?? resolveWorkspaceKey?.(hostId, summary);
    if (previousSessionId && previousSessionId !== targetId && rebindAgent) {
      rebindAgent(hostId, previousSessionId, targetId, workspaceKey);
    } else {
      openAgent(hostId, targetId, workspaceKey);
    }
    markIndexedSessionRead(hostId, summary);
    if (!result.reused) onRefreshSessions?.();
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
    selectVerifiedSession: (hostId, summary, explicitWorkspaceKey) =>
      applySelectSession(hostId, summary.id, summary, explicitWorkspaceKey),
    selectForkSource,
    handleForkCreated,
    handleHandoffComplete,
  };
}
