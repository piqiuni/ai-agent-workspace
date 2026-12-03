import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  Folder,
  FolderInput,
  Globe,
  GitBranch,
  GitFork,
  Inbox,
  ListFilter,
  ListTodo,
  Menu,
  Monitor,
  MoreHorizontal,
  PanelRight,
  PanelRightClose,
  Plus,
  RefreshCw,
  Settings,
  SquareTerminal,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  type AcpConfigOption,
  type AcpUsage,
  type ApprovalDecision,
  type ApprovalEvent,
  type Host,
  type Item,
  type MediaRef,
  type NewSessionResult,
  type ProviderId,
  type ServiceInfo,
  type SessionStatus,
  type SessionSummary,
  type Turn,
  type User,
  type Workspace,
} from '../lib/api';
import { desktopBridge, type AttentionSnapshot } from '../lib/desktop';
import {
  attentionBadgeCount,
  attentionBadgeLabel,
  loadAttentionMuted,
} from '../lib/attention';
import { attachActivityOpen } from '../lib/activityOpen';
import {
  asRecord,
  basename,
  formatDuration,
  normalizeTimestamp,
  readNumber,
  readString,
} from '../lib/format';
import {
  connectAgyStream,
  connectSessionStream,
  type StreamHandle,
  type StreamCallbacks,
  type StreamPhase,
} from '../lib/sse';
import { TranscriptStore, type TurnView } from '../lib/transcriptStore';
import {
  resolveSessionStream,
  sessionProviderFor,
} from '../lib/sessionStream';
import { readUsage } from '../lib/sessionUsage';
import {
  sessionFitsArchiveView,
  unarchiveBlockedReason,
} from '../lib/sessionArchive';
import {
  capabilityBoundToHost,
  type BoundCapabilityDescriptor,
} from '../lib/providerCapability';
import type { TerminalDraftHandoff } from '../lib/terminalHandoff';
import {
  claudeDetailFor,
  claudeSetupFor,
  claudeTerminalReadiness,
  type ClaudeSetupState,
  type ClaudeTranscriptDetail,
} from '../lib/claudeTerminalReadiness';
import { summarizeSessionIndexWarnings } from '../lib/sessionIndexWarnings';
import { loadedHostCount } from '../lib/loadedHosts';
import { showHeaderSettings } from '../lib/settingsEntry';
import { ArtifactPanel } from '../components/ArtifactPanel';
import { Composer } from '../components/Composer';
import { Rail } from '../components/Rail';
import { Transcript } from '../components/Transcript';
import { TerminalPanel } from '../components/TerminalPanel';
import { CodexObserverPanel } from '../components/CodexObserverPanel';
import { CodexWorkerPanel } from '../components/CodexWorkerPanel';
import { ServicePanel } from '../components/ServicePanel';
import { ServiceTabView } from '../components/ServiceTabView';
import { SessionUsageMetrics } from '../components/SessionUsageMetrics';
import { WorkspaceHeader, type InspectorMode } from '../components/WorkspaceHeader';
import { WorkspaceOnboardingCard } from '../components/WorkspaceOnboardingCard';
import { WorkspaceTabBar, type WorkspaceTabItem } from '../components/WorkspaceTabBar';
import { applyLocalHostSetup } from '../lib/localSetup';
import { IconButton, Spinner, StatusDot } from '../components/ui';
import { SettingsDrawer } from './SettingsDrawer';
import { LazyPanel } from '../components/LazyPanel';
import { useHostsData } from './console/useHostsData';
import { mergeKnownSessionIndex, useSessionIndex } from './console/useSessionIndex';
import { useWorkspaceTabs } from './console/useWorkspaceTabs';
import { useT } from '../i18n/store';

const READ_KEY = 'codex-hub.read.v1';

function loadWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = desktopBridge.storage.getItem(key);
    if (raw !== null) {
      const value = Number(raw);
      if (Number.isFinite(value)) return Math.min(max, Math.max(min, value));
    }
  } catch {
    /* private mode */
  }
  return fallback;
}

function sessionKey(hostId: string, sessionId: string): string {
  return `${hostId}:${sessionId}`;
}

function loadReadMap(): Record<string, number> {
  try {
    const raw = desktopBridge.storage.getItem(READ_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    const record = asRecord(parsed);
    if (!record) return {};
    const next: Record<string, number> = {};
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === 'number') next[key] = value;
    }
    return next;
  } catch {
    return {};
  }
}

function saveReadMap(map: Record<string, number>): void {
  try {
    desktopBridge.storage.setItem(READ_KEY, JSON.stringify(map));
  } catch {
    // Private-mode storage failures should not break the console.
  }
}

function readSnapshot(
  data: unknown,
): { session: SessionSummary; turns: Turn[]; usage: AcpUsage | null } | null {
  const record = asRecord(data);
  if (!record) return null;
  const session = asRecord(record.session);
  if (!session || !Array.isArray(record.turns)) return null;
  return {
    session: session as unknown as SessionSummary,
    turns: record.turns.filter(isTurnRecord) as Turn[],
    usage: readUsage(record.usage),
  };
}

function isTurnRecord(value: unknown): boolean {
  const record = asRecord(value);
  return Boolean(record && typeof record.id === 'string' && Array.isArray(record.items));
}

function readTurn(data: unknown): Turn | null {
  const record = asRecord(data);
  const turn = record ? asRecord(record.turn) : null;
  return turn && typeof turn.id === 'string' && Array.isArray(turn.items)
    ? (turn as unknown as Turn)
    : null;
}

function readItemEvent(data: unknown): { turnId: string; item: Item } | null {
  const record = asRecord(data);
  if (!record) return null;
  const item = asRecord(record.item);
  const turnId = readString(record, 'turnId');
  if (!turnId || !item || typeof item.id !== 'string' || typeof item.type !== 'string') {
    return null;
  }
  return { turnId, item: item as unknown as Item };
}

function readStatusEvent(data: unknown): { status: SessionStatus; threadId: string } | null {
  const record = asRecord(data);
  if (!record) return null;
  const status = readString(record, 'status');
  const threadId = readString(record, 'threadId');
  if (!status || !threadId) return null;
  const allowed: SessionStatus[] = ['running', 'waiting', 'idle', 'error', 'unknown'];
  if (!allowed.includes(status as SessionStatus)) return null;
  return { status: status as SessionStatus, threadId };
}

function readApprovalEvent(data: unknown): ApprovalEvent | null {
  const record = asRecord(data);
  if (!record) return null;
  const approvalId = readString(record, 'approvalId');
  const kind = readString(record, 'kind');
  if (!approvalId) return null;
  return { approvalId, kind: kind ?? 'approval', params: record.params };
}

function readPendingRequest(data: unknown): ApprovalEvent | null {
  const record = asRecord(data);
  if (!record) return null;
  const method = readString(record, 'method');
  if (
    method !== 'item/commandExecution/requestApproval' &&
    method !== 'item/fileChange/requestApproval' &&
    method !== 'session/request_permission'
  ) {
    return null;
  }
  const rawId = record.id;
  if (typeof rawId !== 'string' && typeof rawId !== 'number') return null;
  return {
    approvalId: String(rawId),
    kind: method,
    params: record.params,
  };
}

function readAcpConfigOptions(data: unknown): AcpConfigOption[] | null {
  const record = asRecord(data);
  const values = record?.configOptions;
  if (!Array.isArray(values)) return null;
  return values.flatMap((entry) => {
    const option = asRecord(entry);
    if (!option) return [];
    const id = readString(option, 'id');
    const name = readString(option, 'name');
    if (!id || !name) return [];
    const type = readString(option, 'type') === 'boolean' ? 'boolean' : 'select';
    const rawOptions = Array.isArray(option.options) ? option.options : [];
    return [{
      id,
      name,
      description: readString(option, 'description'),
      category: readString(option, 'category'),
      type,
      currentValue:
        type === 'boolean' ? option.currentValue === true : String(option.currentValue ?? ''),
      options:
        type === 'select'
          ? rawOptions.flatMap((candidate) => {
              const value = asRecord(candidate);
              const optionValue = value ? readString(value, 'value') : null;
              const optionName = value ? readString(value, 'name') : null;
              return optionValue && optionName
                ? [{
                    value: optionValue,
                    name: optionName,
                    description: value ? readString(value, 'description') : null,
                  }]
                : [];
            })
          : null,
    }];
  });
}

function isRunningStatus(status: string): boolean {
  return /run|inprogress|active/i.test(status);
}

export function archiveToggleBlockedReason(
  session: SessionSummary,
  archived: boolean,
): string | null {
  return archived ? null : unarchiveBlockedReason(session);
}

function latestRunningTurn(turns: Turn[]): Turn | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (!turn) continue;
    if (isRunningStatus(turn.status) && turn.startedAt) return turn;
  }
  return null;
}

function lastRunningTurnView(turns: TurnView[]): TurnView | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn && isRunningStatus(turn.status)) return turn;
  }
  return null;
}

export function ConsoleView({ user, onSignedOut }: { user: User; onSignedOut: () => void }) {
  const { t } = useT();
  const store = useRef(new TranscriptStore()).current;
  const [structure, setStructure] = useState<TurnView[]>([]);
  const { hosts, setHosts, hostsLoading, hostsLoadError, loadHosts } = useHostsData();
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [provider, setProvider] = useState<'codex' | 'agy' | 'claude-code'>('codex');
  const [archivedView, setArchivedView] = useState(false);
  const [hostFilter, setHostFilter] = useState('all');
  const [providerFilter, setProviderFilter] = useState<ProviderId | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<SessionStatus | 'all'>('all');
  const [projectFilter, setProjectFilter] = useState('all');
  const [search, setSearch] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [session, setSession] = useState<SessionSummary | null>(null);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [streamPhase, setStreamPhase] = useState<StreamPhase>('connecting');
  const [streamAttempt, setStreamAttempt] = useState(0);
  const [streamRetryKey, setStreamRetryKey] = useState(0);
  const [approvals, setApprovals] = useState<ApprovalEvent[]>([]);
  const [acpUsage, setAcpUsage] = useState<AcpUsage | null>(null);
  const [acpConfigOptions, setAcpConfigOptions] = useState<AcpConfigOption[]>([]);
  const [acpConfigBusy, setAcpConfigBusy] = useState(false);
  const [showActivity, setShowActivity] = useState(false);
  const [approvalBusyId, setApprovalBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [localSetupBusy, setLocalSetupBusy] = useState(false);
  const [sessionActionsOpen, setSessionActionsOpen] = useState(false);
  const [hostDialog, setHostDialog] = useState<
    { host: Host | null; importOpen?: boolean } | null
  >(null);
  const [forkDialog, setForkDialog] = useState<
    | { kind: 'create'; hostId: string; source: SessionSummary }
    | { kind: 'details'; forkId: string }
    | null
  >(null);
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [newSessionProjectId, setNewSessionProjectId] = useState<string | null>(null);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [delegationComposeOpen, setDelegationComposeOpen] = useState(false);
  const [attention, setAttention] = useState<AttentionSnapshot | null>(null);
  const [delegationReview, setDelegationReview] = useState<{ initialId: string | null } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [railMode, setRailMode] = useState<'projects' | 'sessions'>('projects');
  const [projectImportOpen, setProjectImportOpen] = useState(false);
  const [compactHeader, setCompactHeader] = useState(() =>
    window.matchMedia('(max-width: 639px)').matches,
  );
  const [focusDrawerSearch, setFocusDrawerSearch] = useState(false);
  const [artifactOpen, setArtifactOpen] = useState(false);
  const [terminalHandoff, setTerminalHandoff] = useState<
    (TerminalDraftHandoff & { hostId: string; sessionId: string }) | null
  >(null);
  // `undefined` while the descriptor is loading, `null` when it could not be
  // read. Both non-terminal states leave Claude input closed. The hostId keeps
  // a descriptor from the previous Host out of the new selection's render.
  const [claudeCapability, setClaudeCapability] = useState<
    BoundCapabilityDescriptor | undefined
  >(undefined);
  const [claudeDetail, setClaudeDetail] = useState<ClaudeTranscriptDetail | null>(null);
  const [claudeSetup, setClaudeSetup] = useState<ClaudeSetupState | null>(null);
  const [claudeCapabilityReload, setClaudeCapabilityReload] = useState(0);
  const [preview, setPreview] = useState<MediaRef | null>(null);
  const [panelMode, setPanelMode] = useState<InspectorMode>('changes');
  const [servicesOpen, setServicesOpen] = useState(false);
  const [services, setServices] = useState<ServiceInfo[]>([]);
  const [cliProbe, setCliProbe] = useState<
    { status: 'unknown' | 'ready' | 'missing' | 'checking'; detail: string }
  >({ status: 'unknown', detail: t('console.cli.notChecked') });
  const [readMap, setReadMap] = useState<Record<string, number>>(loadReadMap);
  const [runningStarts, setRunningStarts] = useState<Map<string, number | null>>(new Map());
  const [clock, setClock] = useState(() => Date.now());
  const [railWidth, setRailWidth] = useState(() =>
    loadWidth('codex.prefs.railWidth', 272, 220, 440),
  );
  const [artifactWidth, setArtifactWidth] = useState(() =>
    loadWidth('codex.prefs.artifactWidth', 312, 260, 620),
  );
  const [resizing, setResizing] = useState<'rail' | 'artifact' | null>(null);
  const {
    sessionsByHost,
    knownSessionsByHost,
    setSessionsByHost,
    projectsByHost,
    logicalProjects,
    setLogicalProjects,
    sessionsLoading,
    sessionsLoadError,
    indexWarnings,
    retrySessions,
  } = useSessionIndex({
    hosts,
    hostFilter,
    search,
    archivedView,
    providerFilter,
    statusFilter,
    projectFilter,
    onWorkspacesLoaded: setWorkspaces,
    onSessionsMerged: (mergedSessions) => {
      setRunningStarts((current) => {
        const merged = new Map(current);
        for (const [hostId, sessions] of mergedSessions) {
          for (const item of sessions) {
            if (
              item.status === 'running' &&
              (!item.provider || item.provider === 'codex') &&
              !merged.has(sessionKey(hostId, item.id))
            ) {
              merged.set(sessionKey(hostId, item.id), normalizeTimestamp(item.updatedAt));
            }
          }
        }
        return merged;
      });
    },
  });

  // Validity follows the union of the filtered index and every row this Host
  // has reported before. A search debounce or live-status refresh therefore
  // cannot turn the open tab into "missing" and swap the active session.
  const tabSessionsByHost = useMemo(
    () =>
      mergeKnownSessionIndex(
        knownSessionsByHost,
        sessionsByHost,
        hosts.filter((host) => host.enabled !== false).map((host) => host.id),
      ),
    [knownSessionsByHost, sessionsByHost, hosts],
  );

  const selectedAgyId =
    selectedSessionId?.startsWith('agy:') ? selectedSessionId.slice(4) : null;
  const selectedClaude = selectedSessionId?.startsWith('claude:') ?? false;
  const claudeDescriptor = capabilityBoundToHost(claudeCapability, selectedHostId);
  const selectedIndexedSession =
    selectedHostId && selectedSessionId
      ? tabSessionsByHost.get(selectedHostId)?.find((entry) => entry.id === selectedSessionId) ??
        null
      : null;
  const selectedForkOrigin = selectedIndexedSession?.forkOrigin ?? session?.forkOrigin ?? null;
  const indexWarning = sessionsLoadError
    ? {
        hosts: [],
        summary: t('console.error.sessionRefresh'),
        detail: sessionsLoadError,
      }
    : summarizeSessionIndexWarnings(indexWarnings, hosts);
  const attentionCount = attentionBadgeCount(attention);
  const modalOpen = Boolean(
    hostDialog ||
      forkDialog ||
      newSessionOpen ||
      inboxOpen ||
      delegationComposeOpen ||
      delegationReview ||
      settingsOpen ||
      projectImportOpen ||
      servicesOpen,
  );
  const workspaceTabs = useWorkspaceTabs({
    userId: user.id,
    hosts,
    sessions: tabSessionsByHost,
    services,
    modalOpen,
    shortcuts: true,
    onNewTab: () => {
      setSettingsOpen(false);
      setNewSessionProjectId(null);
      setNewSessionOpen(true);
    },
    stopTab: async (tab) => {
      if (tab.kind !== 'terminal') return;
      if (
        terminalHandoff?.hostId === tab.hostId &&
        terminalHandoff.sessionId === tab.sessionId
      ) {
        setTerminalHandoff(null);
      }
      await (tab.sessionId.startsWith('claude:')
        ? api.stopClaudeTerminal(tab.hostId, tab.sessionId)
        : api.stopCodexTerminal(tab.hostId, tab.sessionId));
    },
  });

  // Services are read-only preview descriptors. Keeping one shared list avoids
  // cloning the ServicesDialog state into the tab bar or inspector.
  useEffect(() => {
    if (hosts.length === 0) {
      setServices([]);
      return;
    }
    let active = true;
    void Promise.all(
      hosts.map(async (host) => {
        try {
          const result = await api.services(host.id);
          return result.services;
        } catch {
          return [];
        }
      }),
    ).then((lists) => {
      if (active) setServices(lists.flat());
    });
    return () => {
      active = false;
    };
  }, [hosts]);

  const activeTabView = workspaceTabs.activeTab;
  const activeTab = activeTabView?.tab ?? null;
  const activeTabKind = activeTab?.kind ?? null;
  const streamRef = useMemo(
    () =>
      resolveSessionStream({
        hostId: selectedHostId,
        sessionId: selectedSessionId,
        provider: sessionProviderFor(selectedSessionId),
        surface: activeTabKind,
      }),
    [selectedHostId, selectedSessionId, activeTabKind],
  );

  const startResize = (side: 'rail' | 'artifact', event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const start = side === 'rail' ? railWidth : artifactWidth;
    setResizing(side);
    const move = (moveEvent: PointerEvent) => {
      const delta = moveEvent.clientX - startX;
      const next =
        side === 'rail'
          ? Math.min(440, Math.max(220, start + delta))
          : Math.min(620, Math.max(260, start - delta));
      if (side === 'rail') setRailWidth(next);
      else setArtifactWidth(next);
      try {
        desktopBridge.storage.setItem(
          side === 'rail' ? 'codex.prefs.railWidth' : 'codex.prefs.artifactWidth',
          String(Math.round(next)),
        );
      } catch {
        /* private mode */
      }
    };
    const stop = () => {
      setResizing(null);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
  };

  const openClaudeTerminal = () => {
    if (selectedHostId && selectedSessionId) {
      workspaceTabs.openTerminal(selectedHostId, selectedSessionId);
    }
  };

  useEffect(() => {
    store.setStructureListener((next) => setStructure(next));
    return () => store.setStructureListener(null);
  }, [store]);

  const markReadSession = (key: string) => {
    const stamp = Date.now();
    setReadMap((current) => {
      if ((current[key] ?? 0) >= stamp - 500) return current;
      const next = { ...current, [key]: stamp };
      saveReadMap(next);
      return next;
    });
  };

  const markIndexedSessionRead = (hostId: string, indexed: SessionSummary) => {
    const providerId =
      indexed.provider ?? (indexed.id.startsWith('agy:') ? 'agy' : 'codex');
    const nativeId =
      indexed.nativeId ??
      (providerId === 'agy' ? indexed.id.replace(/^agy:/, '') : indexed.id);
    markReadSession(sessionKey(hostId, indexed.id));
    void api
      .updateSessionState({
        provider: providerId,
        hostId,
        nativeId,
        identityKey: indexed.identityKey,
        readThroughAt: indexed.updatedAt ?? Date.now(),
      })
      .then(() => {
        setSessionsByHost((current) => {
          const sessions = current.get(hostId);
          if (!sessions) return current;
          const next = new Map(current);
          next.set(
            hostId,
            sessions.map((entry) =>
              entry.id === indexed.id ? { ...entry, unread: false } : entry,
            ),
          );
          return next;
        });
      })
      .catch(() => {
        /* local read state remains available if the Hub is temporarily offline */
      });
  };

  const setUpLocalHost = async () => {
    if (localSetupBusy) return;
    setLocalSetupBusy(true);
    setError('');
    try {
      await applyLocalHostSetup(
        api.ensureLocalHost,
        (host) =>
          setHosts((current) =>
            current.some((entry) => entry.id === host.id)
              ? current.map((entry) => (entry.id === host.id ? host : entry))
              : [...current, host],
          ),
        checkCliForHost,
      );
    } catch (cause) {
      setError(messageOf(cause, t('console.error.setupLocal')));
    } finally {
      setLocalSetupBusy(false);
    }
  };

  const checkCliForHost = async (host: Host) => {
    setCliProbe({
      status: 'checking',
      detail: t('console.cli.checking', { name: host.name }),
    });
    try {
      const result = await api.providerCapabilities(host.id);
      const available = result.providers.filter(
        (provider) => provider.availability === 'available',
      );
      if (available.length > 0) {
        const providers = available
          .map((provider) =>
            provider.provider === 'claude-code'
              ? t('console.cli.providerClaude')
              : provider.provider.toUpperCase(),
          )
          .join(' + ');
        setCliProbe({
          status: 'ready',
          detail: t('console.cli.ready', { providers, name: host.name }),
        });
      } else {
        setCliProbe({
          status: 'missing',
          detail: t('console.cli.none', { name: host.name }),
        });
      }
    } catch (cause) {
      setCliProbe({
        status: 'missing',
        detail: messageOf(cause, t('console.error.checkCli', { name: host.name })),
      });
    }
  };

  const checkCli = async () => {
    const host =
      visibleHosts.find((entry) => entry.kind === 'local' || entry.kind === 'agent') ??
      visibleHosts[0] ??
      null;
    if (!host) {
      setCliProbe({
        status: 'missing',
        detail: t('console.cli.noHost'),
      });
      return;
    }
    await checkCliForHost(host);
  };

  // Native tray attention is detected by the Rust worker; this only mirrors the
  // counts into the badge and re-applies the per-device mute preference.
  useEffect(() => {
    let unsubscribe: (() => void) | null = null;
    let closed = false;
    void desktopBridge
      .serveAttention((snapshot) => setAttention(snapshot))
      .then((unlisten) => {
        if (closed) unlisten();
        else unsubscribe = unlisten;
      });
    // Recover the badge if the webview was hidden or reloaded while the worker
    // published an event we could not receive.
    void desktopBridge.attentionSnapshot().then((snapshot) => {
      if (snapshot && !closed) {
        // Never overwrite an event that already arrived after this read.
        setAttention((current) => current ?? snapshot);
      }
    });
    void desktopBridge.setAttentionMuted(loadAttentionMuted());
    return () => {
      closed = true;
      unsubscribe?.();
    };
  }, []);

  // The native Activity menu is a navigation command, not a write action. It
  // opens the same read-only inbox dialog that already owns session routing.
  useEffect(() => {
    let unsubscribe: (() => void) | null = null;
    let closed = false;
    const openActivity = () => {
      if (closed) return;
      setDrawerOpen(false);
      setInboxOpen(true);
    };
    void attachActivityOpen(desktopBridge, openActivity, () => closed)
      .then((unlisten) => {
        if (closed) unlisten();
        else unsubscribe = unlisten;
      });
    return () => {
      closed = true;
      unsubscribe?.();
      unsubscribe = null;
    };
  }, []);

  useEffect(() => {
    if (hosts.length === 0) return;
    const running = [...sessionsByHost.entries()].flatMap(([hostId, sessions]) =>
      sessions
        .filter((item) => item.status === 'running' && (!item.provider || item.provider === 'codex'))
        .slice(0, 2)
        .map((item) => ({ hostId, sessionId: item.id })),
    );
    if (running.length === 0) return;

    void Promise.all(
      running.map(async ({ hostId, sessionId }) => {
        try {
          const detail = await api.session(hostId, sessionId, { turns: 2 });
          const turn = latestRunningTurn(detail.turns);
          return {
            key: sessionKey(hostId, sessionId),
            startedAt: normalizeTimestamp(turn?.startedAt),
          };
        } catch {
          return { key: sessionKey(hostId, sessionId), startedAt: null };
        }
      }),
    ).then((results) => {
      setRunningStarts((current) => {
        const merged = new Map(current);
        for (const result of results) {
          if (result.startedAt !== null) merged.set(result.key, result.startedAt);
        }
        return merged;
      });
    });
  }, [hosts, sessionsByHost]);

  // One stream per stable identity. Index metadata is deliberately absent from
  // these dependencies: a summary patch or a 220ms search refresh must never
  // reset the transcript or open a second SSE connection.
  useEffect(() => {
    const ref = streamRef;
    if (!ref || ref.surface !== 'agent') {
      setStructure([]);
      store.reset([]);
      setApprovals([]);
      setStreamPhase('stopped');
      setClaudeDetail(null);
      setClaudeSetup(null);
      if (ref?.surface === 'terminal') {
        const indexed =
          tabSessionsByHost.get(ref.hostId)?.find((entry) => entry.id === ref.sessionId) ??
          null;
        if (indexed) setSession(indexed);
      } else if (ref?.surface === 'service') {
        setSession(null);
      }
      return;
    }

    const hostId = ref.hostId;
    const sessionId = ref.sessionId;
    const agyId = ref.provider === 'agy' ? sessionId.slice('agy:'.length) : null;
    const claude = ref.provider === 'claude-code';
    const key = sessionKey(hostId, sessionId);
    let active = true;
    let handle: StreamHandle | null = null;
    let delivered = false;
    store.reset([]);
    setApprovals([]);
    setAcpUsage(null);
    setAcpConfigOptions([]);
    setError('');
    if (claude) {
      setSessionLoading(true);
      setStreamPhase('stopped');
      setClaudeDetail(null);
      void api
        .session(hostId, sessionId, { turns: 20 })
        .then((detail) => {
          if (!active) return;
          setSession(detail.session);
          setClaudeDetail({
            hostId,
            sessionId,
            cwd: detail.session.cwd ?? null,
          });
          store.reset(detail.turns);
          delivered = true;
          markIndexedSessionRead(hostId, {
            ...detail.session,
            provider: 'claude-code',
            nativeId: sessionId.slice('claude:'.length),
          });
        })
        .catch((cause: unknown) => {
          if (active) setError(messageOf(cause, t('console.error.openClaude')));
        })
        .finally(() => {
          if (active) setSessionLoading(false);
        });
      return () => {
        active = false;
        markReadSession(key);
      };
    }
    setSessionLoading(true);
    setStreamPhase('connecting');

    const streamCallbacks: StreamCallbacks = {
      onPhase: (phase, attempt) => {
        if (!active) return;
        setStreamPhase(phase);
        setStreamAttempt(attempt);
        if (phase === 'retrying' && !agyId) setApprovals([]);
      },
      onEvent: (event, data) => {
        if (!active) return;
        if (event === 'meta') {
          const record = asRecord(data);
          const sessionRecord = record ? asRecord(record.session) : null;
          if (!sessionRecord) return;
          delivered = true;
          const metaSession = {
            ...(sessionRecord as unknown as SessionSummary),
            provider: agyId ? 'agy' : 'codex',
            nativeId: agyId ?? sessionId,
          } satisfies SessionSummary;
          setSession(metaSession);
          setSessionLoading(false);
          patchSessionSummary(hostId, sessionId, metaSession);
          return;
        }
        if (event === 'snapshot') {
          const snapshot = readSnapshot(data);
          if (!snapshot) return;
          delivered = true;
          setSessionLoading(false);
          const indexedSession = {
            ...snapshot.session,
            provider: agyId ? 'agy' : 'codex',
            nativeId: agyId ?? sessionId,
          } satisfies SessionSummary;
          setSession(indexedSession);
          store.reset(snapshot.turns);
          if (snapshot.usage) setAcpUsage(snapshot.usage);
          markIndexedSessionRead(hostId, indexedSession);
          patchSessionSummary(hostId, sessionId, {
            ...indexedSession,
            lastTurnStatus: snapshot.turns.at(-1)?.status ?? null,
          });
          const runningTurn = latestRunningTurn(snapshot.turns);
          setRunningStarts((current) =>
            new Map(current).set(
              key,
              normalizeTimestamp(runningTurn?.startedAt) ??
                normalizeTimestamp(snapshot.session.updatedAt),
            ),
          );
          return;
        }
        if (event === 'patch') {
          const record = asRecord(data);
          const sessionRecord = record ? asRecord(record.session) : null;
          if (sessionRecord) {
            delivered = true;
            const patchedSession = {
              ...(sessionRecord as unknown as SessionSummary),
              provider: agyId ? 'agy' : 'codex',
              nativeId: agyId ?? sessionId,
            } satisfies SessionSummary;
            setSession(patchedSession);
            const patchedTurns =
              record && Array.isArray(record.turns)
                ? (record.turns as unknown[]).filter(isTurnRecord) as Turn[]
                : [];
            patchSessionSummary(hostId, sessionId, {
              ...patchedSession,
              lastTurnStatus: patchedTurns.at(-1)?.status ?? patchedSession.lastTurnStatus,
            });
          }
          if (record && Array.isArray(record.turns)) {
            for (const candidate of record.turns) {
              if (isTurnRecord(candidate)) store.applyTurn(candidate as Turn);
            }
          }
          setSessionLoading(false);
          return;
        }
        if (event === 'turn') {
          const record = asRecord(data);
          const turn = readTurn(data);
          if (turn) {
            store.applyTurn(turn);
          }
          const turnId = record ? readString(record, 'turnId') : null;
          const turnStatus = record ? readString(record, 'status') : null;
          if (turnId && turnStatus) store.setTurnStatus(turnId, turnStatus);
          if (turn && isRunningStatus(turn.status) && turn.startedAt) {
            setRunningStarts((current) =>
              new Map(current).set(key, normalizeTimestamp(turn.startedAt)),
            );
          }
          return;
        }
        if (event === 'item') {
          const itemEvent = readItemEvent(data);
          if (!itemEvent) return;
          store.upsertItem(itemEvent.turnId, itemEvent.item);
          return;
        }
        if (event === 'status') {
          const status = readStatusEvent(data);
          if (!status) return;
          setSession((current) =>
            current ? { ...current, status: status.status } : current,
          );
          patchSessionStatus(hostId, sessionId, status.status);
          if (status.status === 'running') {
            const runningTurn = lastRunningTurnView(store.getStructure());
            setRunningStarts((current) =>
              new Map(current).set(
                key,
                normalizeTimestamp(runningTurn?.startedAt) ?? current.get(key) ?? null,
              ),
            );
          }
          return;
        }
        if (event === 'usage') {
          const usage = readUsage(data);
          if (usage) setAcpUsage(usage);
          return;
        }
        if (event === 'config') {
          const options = readAcpConfigOptions(data);
          if (options) setAcpConfigOptions(options);
          return;
        }
        if (event === 'approval') {
          const approval = readApprovalEvent(data);
          if (!approval) return;
          addApproval(approval);
          return;
        }
        if (event === 'request') {
          const approval = readPendingRequest(data);
          if (approval) addApproval(approval);
          return;
        }
        if (event === 'request-state') {
          const requests = asRecord(data)?.requests;
          if (Array.isArray(requests)) {
            setApprovals(requests.flatMap((request) => {
              const approval = readPendingRequest(request);
              return approval ? [approval] : [];
            }));
          }
          return;
        }
        if (event === 'request-invalidated') {
          const id = asRecord(data)?.id;
          setApprovals((current) => current.filter((entry) => entry.approvalId !== id));
          return;
        }
        if (event === 'error') {
          const record = asRecord(data);
          const message = record ? readString(record, 'message') : null;
          setError(message ?? t('console.error.stream'));
          return;
        }
        if (event === 'warning') {
          const record = asRecord(data);
          const message = record ? readString(record, 'message') : null;
          if (message) setError(message);
        }
      },
    };
    handle = agyId
      ? connectAgyStream(hostId, agyId, streamCallbacks)
      : connectSessionStream(hostId, sessionId, streamCallbacks);

    // The SSE stream sends header + snapshot itself. Reading the same thread a
    // second time here doubled the first-open latency, so only fall back when
    // the stream produced nothing at all.
    const fallback = agyId ? null : window.setTimeout(() => {
      if (!active || delivered) return;
      void api
        .session(hostId, sessionId, { turns: 8 })
        .then((detail) => {
          if (!active) return;
          setSession(detail.session);
          store.reset(detail.turns);
          markIndexedSessionRead(hostId, {
            ...detail.session,
            provider: 'codex',
            nativeId: sessionId,
          });
        })
        .catch((cause: unknown) => {
          if (active) setError(messageOf(cause, t('console.error.openSession')));
        })
        .finally(() => {
          if (active) setSessionLoading(false);
        });
    }, 8_000);

    return () => {
      active = false;
      if (fallback !== null) window.clearTimeout(fallback);
      handle?.close();
      markReadSession(key);
    };
  }, [streamRef?.key ?? null, streamRetryKey]);

  // Terminal tabs own no SSE stream; keep their indexed summary fresh without
  // touching the transcript store.
  useEffect(() => {
    if (streamRef?.surface !== 'terminal') return;
    const indexed =
      tabSessionsByHost.get(streamRef.hostId)?.find(
        (entry) => entry.id === streamRef.sessionId,
      ) ?? null;
    if (indexed) setSession(indexed);
  }, [streamRef?.key ?? null, tabSessionsByHost]);

  // Claude has no structured send path. Only a verified local terminal may be
  // offered; an SSH Host, an unknown descriptor or a failed read stays closed.
  useEffect(() => {
    if (!selectedClaude || !selectedHostId) {
      setClaudeCapability(undefined);
      return;
    }
    const hostId = selectedHostId;
    let active = true;
    setClaudeCapability(undefined);
    void api
      .providerCapabilities(hostId)
      .then((result) => {
        if (!active) return;
        setClaudeCapability({
          hostId,
          descriptor: result.providers.find((entry) => entry.provider === 'claude-code') ?? null,
        });
      })
      .catch(() => {
        if (active) setClaudeCapability({ hostId, descriptor: null });
      });
    return () => {
      active = false;
    };
  }, [selectedClaude, selectedHostId, claudeCapabilityReload]);

  const addApproval = (approval: ApprovalEvent) => {
    setApprovals((current) =>
      current.some((entry) => entry.approvalId === approval.approvalId)
        ? current
        : [...current, approval],
    );
  };

  const patchSessionStatus = (
    hostId: string,
    sessionId: string,
    status: SessionStatus,
  ) => {
    setSessionsByHost((current) => {
      const list = current.get(hostId);
      if (!list) return current;
      if (!list.some((entry) => entry.id === sessionId && entry.status !== status)) {
        return current;
      }
      const next = new Map(current);
      next.set(
        hostId,
        list.map((entry) => (entry.id === sessionId ? { ...entry, status } : entry)),
      );
      return next;
    });
  };

  const patchSessionSummary = (hostId: string, sessionId: string, next: SessionSummary) => {
    setSessionsByHost((current) => {
      const list = current.get(hostId);
      if (!list) return current;
      const updated = new Map(current);
      updated.set(
        hostId,
        list.map((entry) =>
          entry.id === sessionId
            ? {
                ...entry,
                title: next.title,
                preview: next.preview,
                model: next.model,
                status: next.status,
                updatedAt: next.updatedAt,
                lastTurnStatus: next.lastTurnStatus ?? entry.lastTurnStatus ?? null,
              }
            : entry,
        ),
      );
      return updated;
    });
  };

  const selectSession = (hostId: string, sessionId: string) => {
    const indexed =
      tabSessionsByHost.get(hostId)?.find((entry) => entry.id === sessionId) ?? null;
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
      setStreamRetryKey((key) => key + 1);
    }
    workspaceTabs.openAgent(hostId, sessionId);
    if (indexed) markIndexedSessionRead(hostId, indexed);
    else markReadSession(sessionKey(hostId, sessionId));
  };

  const selectForkSource = (source: {
    sourceProviderId: string;
    sourceHostId: string;
    sourceNativeId: string;
  }) => {
    const sessionId =
      source.sourceProviderId === 'agy' ? `agy:${source.sourceNativeId}` : source.sourceNativeId;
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
    setError('');
    setSessionsByHost((current) => {
      const next = new Map(current);
      const existing = next.get(hostId) ?? [];
      next.set(hostId, [indexed, ...existing.filter((entry) => entry.id !== indexed.id)]);
      return next;
    });
    workspaceTabs.openAgent(hostId, indexed.id);
    markIndexedSessionRead(hostId, indexed);
  };

  const decideApproval = async (approval: ApprovalEvent, decision: ApprovalDecision) => {
    if (!selectedHostId || !selectedSessionId || approvalBusyId) return;
    setApprovalBusyId(approval.approvalId);
    setError('');
    try {
      await api.decideApproval(
        selectedHostId,
        selectedSessionId,
        approval.approvalId,
        decision,
      );
      setApprovals((current) =>
        current.filter((entry) => entry.approvalId !== approval.approvalId),
      );
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) {
        setApprovals((current) => current.filter((entry) => entry.approvalId !== approval.approvalId));
      }
      setError(messageOf(cause, t('console.error.approval')));
    } finally {
      setApprovalBusyId(null);
    }
  };

  const updateAcpConfig = async (configId: string, value: string | boolean) => {
    if (!selectedHostId || !selectedSessionId || acpConfigBusy) return;
    setAcpConfigBusy(true);
    setError('');
    try {
      const result = await api.agySetConfig(
        selectedHostId,
        selectedSessionId,
        configId,
        value,
      );
      setAcpConfigOptions(result.configOptions);
    } catch (cause) {
      setError(messageOf(cause, t('console.error.stream')));
    } finally {
      setAcpConfigBusy(false);
    }
  };

  const unread = useMemo(() => {
    const set = new Set<string>();
    for (const [hostId, sessions] of sessionsByHost) {
      for (const entry of sessions) {
        const key = sessionKey(hostId, entry.id);
        const updatedAt = normalizeTimestamp(entry.updatedAt);
        const locallyRead = updatedAt !== null && (readMap[key] ?? 0) >= updatedAt;
        const isUnread = locallyRead
          ? false
          : entry.unread ?? (updatedAt !== null && (readMap[key] ?? 0) < updatedAt);
        if (isUnread) {
          set.add(key);
        }
      }
    }
    return set;
  }, [sessionsByHost, readMap]);

  const tabItems: WorkspaceTabItem[] = workspaceTabs.tabs.map((view) => {
    const { tab } = view;
    if (tab.kind === 'service') {
      const service = services.find(
        (entry) => entry.hostId === tab.hostId && entry.id === tab.serviceId,
      );
      return {
        id: tab.id,
        kind: tab.kind,
        title: service?.label ?? `Service ${tab.serviceId.slice(0, 6)}`,
        running: false,
        approval: false,
        dormant: view.dormant,
      };
    }
    const indexed =
      tabSessionsByHost.get(tab.hostId)?.find((entry) => entry.id === tab.sessionId) ?? null;
    return {
      id: tab.id,
      kind: tab.kind,
      title:
        tab.kind === 'terminal'
          ? `Terminal · ${indexed?.title || 'session'}`
          : indexed?.title || t('console.title.untitledSession'),
      running: indexed?.status === 'running' || indexed?.status === 'waiting',
      approval:
        tab.kind === 'agent' &&
        tab.sessionId === selectedSessionId &&
        approvals.length > 0,
      dormant: view.dormant,
    };
  });
  const currentService =
    activeTab?.kind === 'service'
      ? services.find(
          (entry) =>
            entry.hostId === activeTab.hostId && entry.id === activeTab.serviceId,
        ) ?? null
      : null;

  // A tab is the single source of truth for the open surface. Invalid tabs are
  // intentionally ignored here; activeWorkspaceTabId already fell back to the
  // newest live tab, so no SSE stream is opened for an archived or missing one.
  useEffect(() => {
    if (!activeTab) {
      if (workspaceTabs.state.tabs.length === 0 && (selectedHostId || selectedSessionId)) {
        setSelectedHostId(null);
        setSelectedSessionId(null);
        setSession(null);
        setArtifactOpen(false);
      }
      return;
    }
    if (activeTab.kind === 'service') {
      if (selectedHostId !== null || selectedSessionId !== null) {
        setSelectedHostId(null);
        setSelectedSessionId(null);
        setSession(null);
      }
      setArtifactOpen(false);
      return;
    }
    if (
      activeTab.hostId === selectedHostId &&
      activeTab.sessionId === selectedSessionId
    ) {
      return;
    }
    const indexed =
      tabSessionsByHost.get(activeTab.hostId)?.find(
        (entry) => entry.id === activeTab.sessionId,
      ) ?? null;
    setSelectedHostId(activeTab.hostId);
    setSelectedSessionId(activeTab.sessionId);
    if (indexed) setSession(indexed);
  }, [
    activeTab,
    activeTabKind,
    selectedHostId,
    selectedSessionId,
    sessionsByHost,
    workspaceTabs.state.tabs.length,
  ]);

  const projectTitle = (() => {
    if (activeTab?.kind === 'service') {
      return currentService?.label ?? t('console.title.servicePreview');
    }
    const cwd = session?.cwd ?? null;
    if (cwd && selectedHostId) {
      const normalize = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '');
      const target = normalize(cwd);
      const logical = logicalProjects.find((project) =>
        project.workspaces.some((workspace) => {
          if (workspace.hostId !== selectedHostId) return false;
          const root = normalize(workspace.cwd);
          return target === root || target.startsWith(`${root}/`);
        }),
      );
      if (logical) return logical.name;
    }
    if (session?.projectId) {
      const named = logicalProjects.find((project) => project.id === session.projectId);
      if (named) return named.name;
    }
    if (cwd) return basename(cwd) || t('console.title.workspace');
    if (projectFilter !== 'all') {
      return (
        logicalProjects.find((project) => project.id === projectFilter)?.name ??
        t('console.title.selectedProject')
      );
    }
    return t('console.title.workspace');
  })();

  const running = session?.status === 'running';
  const activeTurn = lastRunningTurnView(structure);
  const selectedHost = hosts.find((host) => host.id === selectedHostId) ?? null;
  // UI hint only: the Claude PTY route re-resolves the verified Workspace and
  // real path before accepting input, so this never grants authority. Readiness
  // waits for the transcript detail for this exact Host+session; an indexed
  // session's cached cwd is not evidence that the detail loaded.
  const claudeScopeKey =
    selectedHostId && selectedSessionId ? `${selectedHostId}:${selectedSessionId}` : null;
  const claudeTranscript = claudeDetailFor(claudeDetail, selectedHostId, selectedSessionId);
  const claudeReadiness =
    selectedClaude && claudeDescriptor !== undefined && claudeTranscript
      ? claudeTerminalReadiness({
          descriptor: claudeDescriptor,
          hostKind: selectedHost?.kind ?? null,
          hostId: selectedHostId,
          sessionCwd: claudeTranscript.cwd,
          workspaces,
        })
      : null;
  const claudeSetupHere = claudeSetupFor(claudeSetup, claudeScopeKey);
  const claudeWorkspaceBusy = Boolean(claudeSetupHere?.busy);
  const claudeWorkspaceError = claudeSetupHere?.error ?? '';

  const prepareClaudeWorkspace = async () => {
    if (!selectedHostId || !claudeScopeKey || claudeWorkspaceBusy || !claudeReadiness?.cwd) {
      return;
    }
    const key = claudeScopeKey;
    const cwd = claudeReadiness.cwd;
    setClaudeSetup({ key, busy: true, error: '' });
    try {
      const workspaceId =
        (claudeReadiness.action === 'verify' ? claudeReadiness.workspace?.id : null) ??
        (await api.createWorkspace({ hostId: selectedHostId, cwd })).workspace.id;
      const result = await api.verifyWorkspace(workspaceId);
      setWorkspaces((current) =>
        current.some((entry) => entry.id === result.workspace.id)
          ? current.map((entry) => (entry.id === result.workspace.id ? result.workspace : entry))
          : [...current, result.workspace],
      );
      setClaudeSetup({ key, busy: false, error: '' });
    } catch (cause) {
      setClaudeSetup({
        key,
        busy: false,
        error: messageOf(cause, t('console.error.prepareClaude')),
      });
      // Registration or verification may have persisted a row before failing;
      // refresh so the next action targets the server's current state.
      try {
        const refreshed = await api.workspaces();
        setWorkspaces(refreshed.workspaces);
      } catch {
        /* keep the action error */
      }
    }
  };

  const visibleHosts = hosts.filter((host) => host.enabled !== false);
  const scopeProjectName =
    projectFilter === 'all'
      ? t('console.title.allProjects')
      : logicalProjects.find((project) => project.id === projectFilter)?.name ??
        t('console.title.selectedProject');
  const scopeHostName =
    hostFilter === 'all'
      ? t('console.title.allHosts')
      : hosts.find((host) => host.id === hostFilter)?.name ??
        t('console.title.unavailableHost');
  const scopeLabel = `Projects · ${scopeProjectName} · ${
    visibleHosts.length === 0 ? t('console.title.noActiveHosts') : scopeHostName
  }`;
  const hasSearch = search.trim().length > 0;
  const filtersActive =
    providerFilter !== 'all' ||
    statusFilter !== 'all' ||
    projectFilter !== 'all' ||
    hostFilter !== 'all';
  const hasQuery = hasSearch || filtersActive;
  const visibleSessionCount = visibleHosts.reduce(
    (total, host) => total + (sessionsByHost.get(host.id)?.length ?? 0),
    0,
  );
  const loadedHosts = loadedHostCount(visibleHosts, indexWarnings);
  const loadedHostLabel = `${loadedHosts} loaded host${loadedHosts === 1 ? '' : 's'}`;
  const loadedSessionLabel = `${visibleSessionCount} session${visibleSessionCount === 1 ? '' : 's'}`;
  const matchVerb = visibleSessionCount === 1 ? 'matches' : 'match';
  const matchEmpty = hasQuery && visibleSessionCount === 0;

  const clearSessionFilters = () => {
    setHostFilter('all');
    setProviderFilter('all');
    setStatusFilter('all');
    setProjectFilter('all');
  };
  useEffect(() => {
    setSessionActionsOpen(false);
  }, [selectedHostId, selectedSessionId]);

  useEffect(() => {
    setTerminalHandoff(null);
  }, [selectedHostId, selectedSessionId]);

  useEffect(() => {
    if (!sessionActionsOpen) return;
    const close = () => setSessionActionsOpen(false);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        close();
        document.getElementById('session-actions-trigger')?.focus();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest('.session-actions')) close();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [sessionActionsOpen]);

  const setHostEnabled = async (host: Host, enabled: boolean): Promise<Host> => {
    const result = await api.updateHost(host.id, { enabled });
    setHosts((current) =>
      current.map((entry) => (entry.id === result.host.id ? result.host : entry)),
    );
    if (!enabled && selectedHostId === host.id) {
      setSelectedHostId(null);
      setSelectedSessionId(null);
      setSession(null);
    }
    return result.host;
  };

  const workspaceIdForSession = (hostId: string | null, cwd: string | null): string | null => {
    if (!hostId || !cwd) return null;
    const normalize = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '');
    const target = normalize(cwd);
    const candidates = workspaces.filter((workspace) => workspace.hostId === hostId);
    const exact = candidates
      .filter((workspace) => {
        const root = normalize(workspace.cwd);
        return target === root || target.startsWith(`${root}/`);
      })
      .sort((left, right) => right.cwd.length - left.cwd.length)[0];
    if (exact) return exact.id;
    const lowerTarget = target.toLowerCase();
    return (
      candidates
        .filter((workspace) => {
          const root = normalize(workspace.cwd).toLowerCase();
          return lowerTarget === root || lowerTarget.startsWith(`${root}/`);
        })
        .sort((left, right) => right.cwd.length - left.cwd.length)[0]?.id ?? null
    );
  };

  const openLocalFile = (rawPath: string) => {
    if (!selectedHostId) return;
    const path = rawPath.replace(/^sandbox:/i, '').replace(/^file:\/\//i, '');
    if (!path) return;
    const workspaceId = workspaceIdForSession(selectedHostId, session?.cwd ?? null);
    if (!workspaceId) {
      setPreview(null);
      setError(t('console.error.openFileOutside'));
      return;
    }
    setPanelMode('changes');
    setArtifactOpen(true);
    // Transcript paths are explicit user input, not batch-minted references.
    void api
      .mountMedia(selectedHostId, path, session?.cwd ?? null, workspaceId)
      .then((media) => setPreview(media))
      .catch((cause: unknown) => {
        setPreview(null);
        setError(messageOf(cause, t('console.error.openFile')));
      });
  };

  const openMedia = (media: MediaRef) => {
    setPreview(media);
    setPanelMode('changes');
    setArtifactOpen(true);
  };

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  useEffect(() => {
    const media = window.matchMedia('(min-width: 1024px)');
    const onChange = () => {
      if (!media.matches) setArtifactOpen(false);
    };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    const media = window.matchMedia('(max-width: 639px)');
    const sync = () => setCompactHeader(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  // One global owner for Ctrl/Cmd+K: focus the visible rail, or open the
  // drawer first when the rail is hidden at narrow and tablet widths.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.shiftKey ||
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== 'k'
      ) {
        return;
      }
      event.preventDefault();
      const rail = document.querySelector<HTMLElement>('aside.rail:not(.rail--drawer)');
      const visibleRail = rail && rail.getClientRects().length ? rail : null;
      const drawer = document.querySelector<HTMLElement>('aside.rail--drawer');
      const input = (visibleRail ?? drawer)?.querySelector<HTMLInputElement>(
        'input[aria-label="Search sessions"]',
      );
      if (input) {
        input.focus();
        input.select();
        return;
      }
      if (!visibleRail) {
        setDrawerOpen(true);
        setFocusDrawerSearch(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (!focusDrawerSearch || !drawerOpen) return;
    const input = document.querySelector<HTMLInputElement>(
      'aside.rail--drawer input[aria-label="Search sessions"]',
    );
    input?.focus();
    input?.select();
    setFocusDrawerSearch(false);
  }, [drawerOpen, focusDrawerSearch]);

  const openNewSession = (projectId?: string | null) => {
    setSettingsOpen(false);
    setNewSessionProjectId(projectId ?? null);
    setNewSessionOpen(true);
  };

  const openProjectImport = () => {
    setSettingsOpen(false);
    setProjectImportOpen(true);
  };

  const refreshAfterProjectImport = () => {
    void Promise.all([api.logicalProjects(), api.workspaces()])
      .then(([projectResult, workspaceResult]) => {
        setLogicalProjects(projectResult.projects);
        setWorkspaces(workspaceResult.workspaces);
      })
      .catch((cause: unknown) => {
        setError(messageOf(cause, t('console.error.refreshProjects')));
      })
      .finally(() => retrySessions());
  };

  const railProps = {
    user,
    hosts: visibleHosts,
    sessionsByHost,
    projectsByHost,
    logicalProjects,
    archivedView,
    loadingSessions: sessionsLoading,
    hostFilter,
    providerFilter,
    statusFilter,
    projectFilter,
    search,
    searchInputRef,
    selectedSessionId,
    selectedHostId,
    unread,
    runningStarts,
    indexWarning,
    railMode,
    onSearch: setSearch,
    onRetrySessions: retrySessions,
    onArchivedView: setArchivedView,
    onHostFilter: setHostFilter,
    onProviderFilter: setProviderFilter,
    onStatusFilter: setStatusFilter,
    onProjectFilter: setProjectFilter,
    onSelectSession: selectSession,
    onToggleArchive: (hostId: string, indexed: SessionSummary, archived: boolean) => {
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
                  }) ??
                  t('console.error.sessionRestoreFailed'),
            );
          }
        })
        .catch((cause: unknown) => {
          setError(messageOf(cause, t('console.error.archiveState')));
        });
    },
    onNewSession: openNewSession,
    onOpenWorkspace: () => {
      setSelectedHostId(null);
      setSelectedSessionId(null);
      setSession(null);
      setPreview(null);
      setArtifactOpen(false);
      setDrawerOpen(false);
    },
    onAddHost: () => setHostDialog({ host: null }),
    onEditHost: (host: Host) => setHostDialog({ host }),
    onOpenSettings: () => setSettingsOpen(true),
    onRailModeChange: setRailMode,
    onImportProjects: openProjectImport,
    onSearchAllSessions: () => setRailMode('sessions'),
  };

  const openServiceTab = (service: ServiceInfo) => {
    workspaceTabs.openService(service.hostId, service.id);
    setArtifactOpen(false);
  };

  const openTerminalTab = () => {
    const target =
      activeTab && activeTab.kind !== 'service'
        ? activeTab
        : workspaceTabs.tabs
            .filter((view) => view.tab.kind !== 'service' && !view.dormant)
            .sort((left, right) => right.tab.lastActiveAt - left.tab.lastActiveAt)[0]
            ?.tab ?? null;
    if (target && target.kind !== 'service') {
      workspaceTabs.openTerminal(target.hostId, target.sessionId);
    }
  };

  const handoffDraftToTerminal = (draft: string) => {
    if (!selectedHostId || !selectedSessionId) return;
    setTerminalHandoff({
      id: globalThis.crypto.randomUUID(),
      hostId: selectedHostId,
      sessionId: selectedSessionId,
      text: draft,
    });
    workspaceTabs.openTerminal(selectedHostId, selectedSessionId);
    setDrawerOpen(false);
    setArtifactOpen(false);
  };

  const showInspector = (mode: InspectorMode) => {
    setPanelMode(mode);
    setArtifactOpen(true);
  };

  const inspectorAvailable: Partial<Record<InspectorMode, boolean>> = {
    changes: Boolean(session) && !selectedClaude,
    terminal: Boolean(selectedSessionId),
    preview: services.length > 0,
  };

  const sessionActionsNode = session ? (
    <div className="session-actions">
      <IconButton
        id="session-actions-trigger"
        icon={MoreHorizontal}
        label={t('console.action.moreSessionActions')}
        aria-expanded={sessionActionsOpen}
        aria-controls="session-actions-menu"
        onClick={() => setSessionActionsOpen((open) => !open)}
      />
      {sessionActionsOpen ? (
        <div className="session-actions__menu" id="session-actions-menu">
          {selectedForkOrigin?.id ? (
            <button
              type="button"
              className="session-actions__item"
              onClick={() => {
                setSessionActionsOpen(false);
                setForkDialog({ kind: 'details', forkId: selectedForkOrigin.id });
              }}
            >
              <GitBranch size={14} aria-hidden="true" />
              <span>{t('console.action.forkDetails')}</span>
            </button>
          ) : null}
          {provider === 'codex' || provider === 'agy' ? (
            <button
              type="button"
              className="session-actions__item"
              onClick={() => {
                setSessionActionsOpen(false);
                if (!selectedHostId) return;
                setForkDialog({
                  kind: 'create',
                  hostId: selectedHostId,
                  source: {
                    ...session,
                    provider,
                    hostId: selectedHostId,
                    nativeId:
                      selectedAgyId ?? session.nativeId ?? selectedSessionId ?? undefined,
                  },
                });
              }}
            >
              <GitFork size={14} aria-hidden="true" />
              <span>{t('console.action.forkConversation')}</span>
            </button>
          ) : null}
          {!selectedClaude ? (
            <>
              <button
                type="button"
                className="session-actions__item"
                onClick={() => {
                  setSessionActionsOpen(false);
                  setServicesOpen(true);
                }}
              >
                <Globe size={14} aria-hidden="true" />
                <span>{t('console.action.webServices')}</span>
              </button>
              <button
                type="button"
                className="session-actions__item"
                onClick={() => {
                  setSessionActionsOpen(false);
                  setShowActivity((current) => !current);
                }}
              >
                <ListFilter size={14} aria-hidden="true" />
                <span>
                  {showActivity
                    ? t('console.action.hideActivity')
                    : t('console.action.showActivity')}
                </span>
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  ) : null;

  return (
    <div
      className={`console${railCollapsed ? ' console--rail-collapsed' : ''}`}
      style={
        {
          '--rail-width': `${railWidth}px`,
          '--artifact-width': `${artifactWidth}px`,
        } as CSSProperties
      }
    >
      <Rail {...railProps} />

      <div
        className={`pane-splitter pane-splitter--rail${
          resizing === 'rail' ? ' pane-splitter--active' : ''
        }`}
        role="separator"
        aria-label={t('console.action.resizeRail')}
        onPointerDown={(event) => startResize('rail', event)}
      />

      <div className="rail-strip" aria-label={t('console.action.sessionRail')}>
        <IconButton
          icon={Menu}
          label={t('console.action.openSessionList')}
          onClick={() => setDrawerOpen(true)}
        />
        <span
          className="strip-host"
          title={selectedHost?.name ?? hosts[0]?.name ?? t('console.start.noHost')}
        >
          <StatusDot status={selectedHost?.status ?? hosts[0]?.status ?? 'unknown'} />
          <span className="strip-host-name">
            {selectedHost?.name ?? hosts[0]?.name ?? t('console.start.noHost')}
          </span>
        </span>
        <IconButton
          icon={Plus}
          label={t('common.action.addHostShort')}
          onClick={() => setHostDialog({ host: null })}
        />
        <IconButton
          icon={Inbox}
          label={attentionBadgeLabel(attention, t)}
          badge={attentionCount}
          onClick={() => setInboxOpen(true)}
        />
        <IconButton
          icon={Settings}
          label={t('common.label.settings')}
          onClick={() => setSettingsOpen(true)}
        />
      </div>

      {drawerOpen ? (
        <div className="drawer-layer" role="presentation">
          <Rail
            {...railProps}
            drawer
            onCloseDrawer={() => setDrawerOpen(false)}
          />
        </div>
      ) : null}

      <main className="workbench">
        <WorkspaceHeader
          title={projectTitle}
          railCollapsed={railCollapsed}
          onToggleRail={() => {
            if (compactHeader) setDrawerOpen(true);
            else setRailCollapsed((value) => !value);
          }}
          approvalCount={attentionCount}
          onOpenInbox={() => {
            setDrawerOpen(false);
            setInboxOpen(true);
          }}
          onOpenTasks={() => {
            setDrawerOpen(false);
            setTasksOpen(true);
          }}
          inspector={panelMode}
          inspectorOpen={artifactOpen}
          onInspector={showInspector}
          inspectorAvailable={inspectorAvailable}
          onOpenWorker={() => {
            setPanelMode('worker');
            setArtifactOpen(true);
          }}
          onOpenSettings={() => setSettingsOpen(true)}
          showSettings={showHeaderSettings({
            compactHeader,
            drawerOpen,
            railCollapsed,
          })}
          sessionActions={sessionActionsNode}
        />
        <WorkspaceTabBar
          items={tabItems}
          activeId={workspaceTabs.activeId}
          compact={compactHeader}
          onSelect={workspaceTabs.select}
          onClose={workspaceTabs.close}
          onNewSession={() => openNewSession()}
          onOpenTerminal={openTerminalTab}
        />

        {indexWarning && !sessionsLoading ? (
          <div className="workbench-index-warning" title={indexWarning.detail}>
            <span>{indexWarning.summary}</span>
            <button
              type="button"
              className="button button--small"
              onClick={retrySessions}
            >
              {t('common.action.retry')}
            </button>
          </div>
        ) : null}

        {error ? (
          <div className="console-error">
            <span>{error}</span>
            <IconButton
              icon={X}
              label={t('console.action.dismissError')}
              onClick={() => setError('')}
            />
          </div>
        ) : null}

        {!activeTab ? (
          <div className="workbench-empty">
            {hostsLoading ? (
              <span className="session-loading">
                <Spinner />
                {t('console.start.loadingHosts')}
              </span>
            ) : hostsLoadError && hosts.length === 0 ? (
              <section
                className="workbench-start"
                aria-label={t('console.start.hostsUnavailable')}
              >
                <p className="workbench-start__scope">
                  <Folder size={13} aria-hidden="true" />
                  <span>{t('common.label.projects')}</span>
                  <span aria-hidden="true">·</span>
                  <Monitor size={13} aria-hidden="true" />
                  <span>{t('console.start.hostsUnavailable')}</span>
                </p>
                <h1>{t('console.start.hostsUnavailable')}</h1>
                <p className="workbench-start__detail">
                  {t('console.start.hostsUnavailableDetail')}
                </p>
                <button
                  type="button"
                  className="button button--small button--accent"
                  onClick={() => void loadHosts()}
                >
                  {t('common.action.retry')}
                </button>
              </section>
            ) : visibleHosts.length === 0 ? (
              <section
                className="workbench-start"
                aria-label={t('console.start.workspaceOverview')}
              >
                <p className="workbench-start__scope">
                  <Folder size={13} aria-hidden="true" />
                  <span>{t('common.label.projects')}</span>
                  <span aria-hidden="true">·</span>
                  <Monitor size={13} aria-hidden="true" />
                  <span>{hosts.length === 0 ? t('console.start.noHost') : scopeHostName}</span>
                </p>
                <h1>
                  {hosts.length === 0
                    ? t('console.start.noHostsConfigured')
                    : t('console.start.noActiveHosts')}
                </h1>
                <p className="workbench-start__detail">
                  {hosts.length === 0
                    ? t('console.start.detailLocal')
                    : t('console.start.detailEnable')}
                </p>
                <button
                  type="button"
                  className="button button--small button--accent"
                  disabled={localSetupBusy}
                  onClick={() => void setUpLocalHost()}
                >
                  {localSetupBusy ? <Spinner /> : null}
                  {t('console.start.setupLocal')}
                </button>
              </section>
            ) : logicalProjects.length === 0 ? (
              <section className="workbench-start" aria-label={t('console.start.importTitle')}>
                <p className="workbench-start__scope">
                  <Folder size={13} aria-hidden="true" />
                  <span>{t('common.label.projects')}</span>
                  <span aria-hidden="true">·</span>
                  <Monitor size={13} aria-hidden="true" />
                  <span>{scopeHostName}</span>
                </p>
                <h1>{t('console.start.importTitle')}</h1>
                <p className="workbench-start__detail">
                  {t('console.start.importDetail')}
                </p>
                <button
                  type="button"
                  className="button button--small button--accent"
                  onClick={openProjectImport}
                >
                  <FolderInput size={12} aria-hidden="true" />
                  {t('common.action.importProjects')}
                </button>
              </section>
            ) : (
              <WorkspaceOnboardingCard
                scopeHostName={scopeHostName}
                hostCount={hosts.length}
                visibleSessionCount={visibleSessionCount}
                cliProbe={cliProbe}
                onCheckCli={() => void checkCli()}
                onAddHost={() => setHostDialog({ host: null })}
                onNewSession={() => openNewSession()}
              />
            )}
          </div>
        ) : activeTabKind === 'service' ? (
          currentService ? (
            <ServiceTabView
              service={currentService}
              host={hosts.find((entry) => entry.id === currentService.hostId) ?? null}
              onClose={() => workspaceTabs.close(activeTab.id)}
            />
          ) : (
            <div className="workbench-empty">
              <section
                className="workbench-start"
                aria-label={t('console.start.serviceUnavailable')}
              >
                <h1>{t('console.start.serviceUnavailable')}</h1>
                <p className="workbench-start__detail">
                  {t('console.start.serviceDetail')}
                </p>
                <button
                  type="button"
                  className="button button--small"
                  onClick={() => workspaceTabs.close(activeTab.id)}
                >
                  {t('console.start.closeTab')}
                </button>
              </section>
            </div>
          )
        ) : activeTabKind === 'terminal' && selectedHostId && selectedSessionId ? (
          <TerminalPanel
            hostId={selectedHostId}
            sessionId={selectedSessionId}
            cwd={session?.cwd ?? null}
            hostKind={selectedHost?.kind ?? null}
            provider={selectedClaude ? 'claude-code' : 'codex'}
            handoff={
              terminalHandoff?.hostId === selectedHostId &&
              terminalHandoff.sessionId === selectedSessionId
                ? terminalHandoff
                : null
            }
            onHandoffPasted={() => setTerminalHandoff(null)}
            onClose={() => workspaceTabs.close(activeTab.id)}
          />
        ) : sessionLoading && structure.length === 0 ? (
          <div className="workbench-empty">
            <span className="session-loading">
              <Spinner />
              {t('console.start.openingSession')}
            </span>
          </div>
        ) : (
          <>
            {showActivity && !selectedClaude ? (
              <CodexObserverPanel
                hostId={selectedHostId ?? ''}
                threadId={selectedSessionId ?? ''}
                enabled={provider === 'codex'}
              />
            ) : null}
            <Transcript
              structure={structure}
              store={store}
              approvals={approvals}
              approvalBusyId={approvalBusyId}
              onApprovalDecision={(approval, decision) => void decideApproval(approval, decision)}
              showActivity={showActivity && !selectedClaude}
              onOpenFile={openLocalFile}
              onOpenMedia={openMedia}
            />
          </>
        )}

        {(provider === 'agy' || provider === 'codex') && activeTabKind === 'agent' && acpUsage ? (
          <div
            className="acp-usage"
            role="status"
            aria-label={
              provider === 'agy' ? t('console.acp.status') : t('console.acp.codexStatus')
            }
          >
            <SessionUsageMetrics usage={acpUsage} />
            {acpUsage.cost ? (
              <span className="acp-usage__metric">
                {t('console.acp.cost', {
                  amount: acpUsage.cost.amount,
                  currency: acpUsage.cost.currency,
                })}
              </span>
            ) : null}
            {provider === 'agy'
              ? acpConfigOptions
                  .filter(
                    (option) =>
                      option.type === 'select' &&
                      ['thought_level', 'model', 'speed', 'model_config'].includes(
                        option.category ?? '',
                      ),
                  )
                  .map((option) => (
                    <label className="acp-usage__config" key={option.id}>
                      <span>{option.name}</span>
                      <select
                        value={String(option.currentValue)}
                        disabled={acpConfigBusy}
                        onChange={(event) =>
                          void updateAcpConfig(option.id, event.target.value)
                        }
                      >
                        {(option.options ?? []).map((entry) => (
                          <option value={entry.value} key={entry.value}>
                            {entry.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))
              : null}
          </div>
        ) : null}

        {selectedClaude && activeTabKind === 'agent' ? (
          <div
            className={`composer-readonly${
              claudeReadiness && claudeReadiness.mode !== 'ready'
                ? ' composer-readonly--blocked'
                : ''
            }`}
          >
            {claudeReadiness ? (
              <>
                <span className="composer-readonly-headline">{claudeReadiness.headline}</span>
                <span className="composer-readonly-detail">{claudeReadiness.detail}</span>
                {claudeReadiness.mode === 'ready' ? (
                  <button
                    type="button"
                    className="button button--small composer-readonly-action"
                    onClick={openClaudeTerminal}
                  >
                    <SquareTerminal size={12} aria-hidden="true" />
                    {t('console.claude.openTerminal')}
                  </button>
                ) : null}
                {claudeReadiness.mode === 'needs_binary' ? (
                  <button
                    type="button"
                    className="button button--small composer-readonly-action"
                    onClick={() => {
                      if (selectedHost) setHostDialog({ host: selectedHost });
                    }}
                  >
                    <Settings size={12} aria-hidden="true" />
                    {t('console.claude.setPath')}
                  </button>
                ) : null}
                {claudeReadiness.mode === 'needs_workspace' ? (
                  <button
                    type="button"
                    className="button button--small composer-readonly-action"
                    disabled={claudeWorkspaceBusy}
                    onClick={() => void prepareClaudeWorkspace()}
                  >
                    {claudeWorkspaceBusy ? (
                      <Spinner />
                    ) : (
                      <Folder size={12} aria-hidden="true" />
                    )}
                    {claudeReadiness.action === 'verify'
                      ? t('console.claude.verifyWorkspace')
                      : t('console.claude.registerVerify')}
                  </button>
                ) : null}
                {claudeWorkspaceError ? (
                  <span className="field-error">{claudeWorkspaceError}</span>
                ) : null}
              </>
            ) : (
              <span className="composer-readonly-detail">
                {selectedClaude && !sessionLoading
                  ? t('console.claude.detailUnavailable')
                  : t('console.claude.checkingCapability')}
              </span>
            )}
          </div>
        ) : activeTabKind === 'agent' && selectedHostId && selectedSessionId ? (
          <Composer
            hostId={selectedHostId}
            sessionId={selectedSessionId}
            provider={provider === 'agy' ? 'agy' : 'codex'}
            agyConversationId={selectedAgyId}
            running={running}
            activeTurnId={activeTurn?.id ?? null}
            sessionModel={session?.model ?? null}
            sessionEffort={session?.reasoningEffort ?? null}
            cwd={session?.cwd ?? null}
            onNativeTerminalHandoff={handoffDraftToTerminal}
          />
        ) : null}
      </main>

      {artifactOpen &&
      (panelMode === 'preview' || panelMode === 'worker'
        ? true
        : session && (!selectedClaude || panelMode === 'terminal')) ? (
        <>
          <div
            className={`pane-splitter pane-splitter--artifact${
              resizing === 'artifact' ? ' pane-splitter--active' : ''
            }`}
            role="separator"
            aria-label={t('console.action.resizeArtifact')}
            onPointerDown={(event) => startResize('artifact', event)}
          />
          {panelMode === 'worker' ? (
            <CodexWorkerPanel
              onClose={() => setArtifactOpen(false)}
              activeHostId={selectedHostId}
              activeSessionId={selectedSessionId}
            />
          ) : panelMode === 'preview' ? (
            <ServicePanel
              services={services}
              hosts={hosts}
              activeServiceId={activeTab?.kind === 'service' ? activeTab.serviceId : null}
              onOpenService={openServiceTab}
              onClose={() => setArtifactOpen(false)}
            />
          ) : panelMode === 'terminal' ? (
            <TerminalPanel
              hostId={selectedHostId}
              sessionId={selectedSessionId}
              cwd={session?.cwd ?? null}
              hostKind={selectedHost?.kind ?? null}
              provider={selectedClaude ? 'claude-code' : 'codex'}
              handoff={
                terminalHandoff?.hostId === selectedHostId &&
                terminalHandoff.sessionId === selectedSessionId
                  ? terminalHandoff
                  : null
              }
              onHandoffPasted={() => setTerminalHandoff(null)}
              onClose={() => setArtifactOpen(false)}
            />
          ) : session ? (
            <ArtifactPanel
              session={session}
              hostId={selectedHostId}
              preview={preview}
              onClearPreview={() => setPreview(null)}
              onOpenMedia={openMedia}
              structure={structure}
              store={store}
              approvals={approvals}
              approvalBusyId={approvalBusyId}
              onApprovalDecision={(approval, decision) => void decideApproval(approval, decision)}
              onClose={() => setArtifactOpen(false)}
            />
          ) : null}
        </>
      ) : null}

      {hostDialog ? (
        <LazyPanel
          label={t('common.action.hostSettings')}
          onClose={() => setHostDialog(null)}
          load={() =>
            import('./HostDialog').then((module) => ({
              default: module.HostDialog,
            }))
          }
          render={(HostDialog) => (
            <HostDialog
              host={hostDialog.host}
              initialImportOpen={hostDialog.importOpen === true}
              onClose={() => setHostDialog(null)}
              onSaved={(saved: Host) => {
                setHosts((current) => {
                  const exists = current.some((entry) => entry.id === saved.id);
                  return exists
                    ? current.map((entry) => (entry.id === saved.id ? saved : entry))
                    : [...current, saved];
                });
                // A Claude CLI path change must re-read the descriptor; otherwise
                // the blocked notice keeps the old capability claim.
                if (saved.id === selectedHostId && selectedClaude) {
                  setClaudeCapabilityReload((key) => key + 1);
                }
              }}
              onDeleted={(id: string) => {
                setHosts((current) => current.filter((entry) => entry.id !== id));
                if (selectedHostId === id) {
                  setSelectedHostId(null);
                  setSelectedSessionId(null);
                }
              }}
            />
          )}
        />
      ) : null}

      {newSessionOpen ? (
        <LazyPanel
          label={t('common.action.newSession')}
          onClose={() => {
            setNewSessionOpen(false);
            setNewSessionProjectId(null);
          }}
          load={() =>
            import('./NewSessionDialog').then((module) => ({
              default: module.NewSessionDialog,
            }))
          }
          render={(NewSessionDialog) => (
            <NewSessionDialog
              hosts={hosts}
              projects={logicalProjects}
              initialHostId={selectedHostId}
              initialProjectId={newSessionProjectId}
              initialProvider={provider === 'agy' ? 'agy' : 'codex'}
              initialCwd={session?.cwd ?? null}
              onClose={() => {
                setNewSessionOpen(false);
                setNewSessionProjectId(null);
              }}
              onCreated={(hostId: string, result: NewSessionResult) => {
                setProvider(result.provider);
                setHostFilter(hostId);
                setSelectedHostId(hostId);
                setSelectedSessionId(result.sessionId);
                const createdSession: SessionSummary = {
                  ...result.session,
                  provider: result.provider,
                  nativeId:
                    result.provider === 'agy'
                      ? result.session.conversationId ??
                        result.session.id.replace(/^agy:/, '')
                      : result.session.id,
                };
                setSession(createdSession);
                setNewSessionOpen(false);
                setNewSessionProjectId(null);
                setDrawerOpen(false);
                setError('');
                setSessionsByHost((current) => {
                  const next = new Map(current);
                  const existing = next.get(hostId) ?? [];
                  next.set(hostId, [
                    createdSession,
                    ...existing.filter((entry) => entry.id !== createdSession.id),
                  ]);
                  return next;
                });
                workspaceTabs.openAgent(hostId, createdSession.id);
                markIndexedSessionRead(hostId, createdSession);
              }}
            />
          )}
        />
      ) : null}

      {settingsOpen ? (
        <SettingsDrawer
          user={user}
          hosts={hosts}
          logicalProjects={logicalProjects}
          onLogicalProjectsChange={(projects) => setLogicalProjects(projects)}
          onProjectsImported={refreshAfterProjectImport}
          onSetHostEnabled={setHostEnabled}
          onAddHost={() => {
            setSettingsOpen(false);
            setHostDialog({ host: null });
          }}
          onImportSshConfig={() => {
            setSettingsOpen(false);
            setHostDialog({ host: null, importOpen: true });
          }}
          onEditHost={(host) => {
            setSettingsOpen(false);
            setHostDialog({ host });
          }}
          onClose={() => setSettingsOpen(false)}
          onAttentionMutedChange={(muted) => {
            void desktopBridge.setAttentionMuted(muted);
          }}
          onNewSession={(projectId) => openNewSession(projectId)}
          onSignedOut={onSignedOut}
          onDelegateTask={() => {
            setDelegationComposeOpen(true);
          }}
        />
      ) : null}

      {projectImportOpen ? (
        <LazyPanel
          label={t('common.action.importProjects')}
          onClose={() => setProjectImportOpen(false)}
          load={() =>
            import('./ProjectImportDialog').then((module) => ({
              default: module.ProjectImportDialog,
            }))
          }
          render={(ProjectImportDialog) => (
            <ProjectImportDialog
              hosts={hosts}
              logicalProjects={logicalProjects}
              onClose={() => setProjectImportOpen(false)}
              onImported={refreshAfterProjectImport}
            />
          )}
        />
      ) : null}

      {inboxOpen ? (
        <LazyPanel
          label={t('common.label.approvalInbox')}
          onClose={() => setInboxOpen(false)}
          load={() =>
            import('./ApprovalInboxDialog').then((module) => ({
              default: module.ApprovalInboxDialog,
            }))
          }
          render={(ApprovalInboxDialog) => (
            <ApprovalInboxDialog
              hosts={hosts}
              attention={attention}
              onClose={() => setInboxOpen(false)}
              onOpenSession={(hostId: string, threadId: string) => {
                setInboxOpen(false);
                // Activity rows are read-only; Open reuses normal session selection,
                // including the existing read watermark for indexed sessions.
                selectSession(hostId, threadId);
              }}
              onReviewDelegation={(delegationId: string) => {
                setInboxOpen(false);
                setDelegationReview({ initialId: delegationId });
              }}
              onHostRecovered={retrySessions}
              onAcknowledgeCompletions={
                desktopBridge.hasNativeShell
                  ? async () => {
                      const snapshot =
                        await desktopBridge.acknowledgeAttentionCompletions();
                      if (snapshot) setAttention(snapshot);
                    }
                  : undefined
              }
            />
          )}
        />
      ) : null}

      {tasksOpen ? (
        <LazyPanel
          label={t('dialog.tasks.title')}
          onClose={() => setTasksOpen(false)}
          load={() =>
            import('./TasksDialog').then((module) => ({
              default: module.TasksDialog,
            }))
          }
          render={(TasksDialog) => (
            <TasksDialog
              hosts={hosts}
              onClose={() => setTasksOpen(false)}
              onOpenApprovalInbox={() => {
                setTasksOpen(false);
                setInboxOpen(true);
              }}
            />
          )}
        />
      ) : null}

      {delegationReview ? (
        <LazyPanel
          label={t('common.action.review')}
          onClose={() => setDelegationReview(null)}
          load={() =>
            import('./DelegationReviewDialog').then((module) => ({
              default: module.DelegationReviewDialog,
            }))
          }
          render={(DelegationReviewDialog) => (
            <DelegationReviewDialog
              hosts={hosts}
              initialDelegationId={delegationReview.initialId}
              onClose={() => setDelegationReview(null)}
            />
          )}
        />
      ) : null}

      {delegationComposeOpen ? (
        <LazyPanel
          label={t('settings.security.delegateTask')}
          onClose={() => setDelegationComposeOpen(false)}
          load={() =>
            import('./DelegationComposeDialog').then((module) => ({
              default: module.DelegationComposeDialog,
            }))
          }
          render={(DelegationComposeDialog) => (
            <DelegationComposeDialog
              hosts={hosts}
              workspaces={workspaces}
              sessionHostId={selectedHostId}
              sessionProviderId={session?.provider ?? provider}
              sessionId={selectedSessionId}
              onClose={() => setDelegationComposeOpen(false)}
              onCreated={(delegationId: string) => {
                setDelegationComposeOpen(false);
                setDelegationReview({ initialId: delegationId });
              }}
            />
          )}
        />
      ) : null}

      {servicesOpen ? (
        <LazyPanel
          label={t('settings.section.webServices')}
          onClose={() => setServicesOpen(false)}
          load={() =>
            import('./ServicesDialog').then((module) => ({
              default: module.ServicesDialog,
            }))
          }
          render={(ServicesDialog) => (
            <ServicesDialog
              hosts={hosts}
              initialHostId={selectedHostId}
              onClose={() => setServicesOpen(false)}
            />
          )}
        />
      ) : null}

      {forkDialog?.kind === 'create' ? (
        <LazyPanel
          label={t('console.action.forkConversation')}
          onClose={() => setForkDialog(null)}
          load={() =>
            import('./ForkDialogs').then((module) => ({
              default: module.ForkSessionDialog,
            }))
          }
          render={(ForkSessionDialog) => (
            <ForkSessionDialog
              source={forkDialog.source}
              sourceHostId={forkDialog.hostId}
              hosts={hosts}
              onClose={() => setForkDialog(null)}
              onCreated={handleForkCreated}
              onOpenSource={() => {
                const source = sourceIdentityForDialog(
                  forkDialog.source,
                  forkDialog.hostId,
                );
                if (source) selectForkSource(source);
              }}
            />
          )}
        />
      ) : forkDialog?.kind === 'details' ? (
        <LazyPanel
          label={t('console.action.forkDetails')}
          onClose={() => setForkDialog(null)}
          load={() =>
            import('./ForkDialogs').then((module) => ({
              default: module.ForkDetailsDialog,
            }))
          }
          render={(ForkDetailsDialog) => (
            <ForkDetailsDialog
              forkId={forkDialog.forkId}
              onClose={() => setForkDialog(null)}
              onOpenSource={() => {
                if (selectedForkOrigin) selectForkSource(selectedForkOrigin);
              }}
            />
          )}
        />
      ) : null}
    </div>
  );
}

function sourceIdentityForDialog(
  source: SessionSummary,
  hostId: string,
): { sourceProviderId: 'codex' | 'agy'; sourceHostId: string; sourceNativeId: string } | null {
  const providerId = source.provider;
  if (providerId !== 'codex' && providerId !== 'agy') return null;
  const nativeId =
    source.nativeId ??
    source.conversationId ??
    (providerId === 'agy' ? source.id.replace(/^agy:/, '') : source.id);
  return nativeId
    ? { sourceProviderId: providerId, sourceHostId: hostId, sourceNativeId: nativeId }
    : null;
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
