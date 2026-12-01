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
  Globe,
  GitBranch,
  GitFork,
  Inbox,
  ListFilter,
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
  type ApprovalDecision,
  type ApprovalEvent,
  type Host,
  type Item,
  type LogicalProject,
  type MediaRef,
  type NewSessionResult,
  type ProjectInfo,
  type ProviderId,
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
  sessionFitsArchiveView,
  unarchiveBlockedReason,
} from '../lib/sessionArchive';
import {
  capabilityBoundToHost,
  type BoundCapabilityDescriptor,
} from '../lib/providerCapability';
import {
  claudeDetailFor,
  claudeSetupFor,
  claudeTerminalReadiness,
  type ClaudeSetupState,
  type ClaudeTranscriptDetail,
} from '../lib/claudeTerminalReadiness';
import {
  mergePartialSessionIndex,
  summarizeSessionIndexWarnings,
  type SessionIndexWarning,
} from '../lib/sessionIndexWarnings';
import { ArtifactPanel } from '../components/ArtifactPanel';
import { Composer } from '../components/Composer';
import { Rail } from '../components/Rail';
import { Transcript } from '../components/Transcript';
import { TerminalPanel } from '../components/TerminalPanel';
import { CodexObserverPanel } from '../components/CodexObserverPanel';
import { IconButton, Spinner, StatusDot } from '../components/ui';
import { HostDialog } from './HostDialog';
import { ApprovalInboxDialog } from './ApprovalInboxDialog';
import { DelegationComposeDialog } from './DelegationComposeDialog';
import { DelegationReviewDialog } from './DelegationReviewDialog';
import { SettingsDrawer } from './SettingsDrawer';
import { ServicesDialog } from './ServicesDialog';
import { NewSessionDialog } from './NewSessionDialog';
import { ForkDetailsDialog, ForkSessionDialog } from './ForkDialogs';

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

function readSnapshot(data: unknown): { session: SessionSummary; turns: Turn[] } | null {
  const record = asRecord(data);
  if (!record) return null;
  const session = asRecord(record.session);
  if (!session || !Array.isArray(record.turns)) return null;
  return {
    session: session as unknown as SessionSummary,
    turns: record.turns.filter(isTurnRecord) as Turn[],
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
  if (method !== 'item/commandExecution/requestApproval' && method !== 'item/fileChange/requestApproval') {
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
  const store = useRef(new TranscriptStore()).current;
  const [structure, setStructure] = useState<TurnView[]>([]);
  const [hosts, setHosts] = useState<Host[]>([]);
  const [hostsLoading, setHostsLoading] = useState(true);
  const [hostsLoadError, setHostsLoadError] = useState('');
  const [sessionsByHost, setSessionsByHost] = useState<Map<string, SessionSummary[]>>(new Map());
  const [projectsByHost, setProjectsByHost] = useState<Map<string, ProjectInfo[]>>(new Map());
  const [logicalProjects, setLogicalProjects] = useState<LogicalProject[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsLoadError, setSessionsLoadError] = useState('');
  const [sessionsReloadKey, setSessionsReloadKey] = useState(0);
  const [indexFilterKey, setIndexFilterKey] = useState('');
  const [indexWarnings, setIndexWarnings] = useState<SessionIndexWarning[]>([]);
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
  const [approvals, setApprovals] = useState<ApprovalEvent[]>([]);
  const [showActivity, setShowActivity] = useState(false);
  const [approvalBusyId, setApprovalBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [localSetupBusy, setLocalSetupBusy] = useState(false);
  const [sessionActionsOpen, setSessionActionsOpen] = useState(false);
  const [hostDialog, setHostDialog] = useState<{ host: Host | null } | null>(null);
  const [forkDialog, setForkDialog] = useState<
    | { kind: 'create'; hostId: string; source: SessionSummary }
    | { kind: 'details'; forkId: string }
    | null
  >(null);
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [newSessionProjectId, setNewSessionProjectId] = useState<string | null>(null);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [delegationComposeOpen, setDelegationComposeOpen] = useState(false);
  const [attention, setAttention] = useState<AttentionSnapshot | null>(null);
  const [delegationReview, setDelegationReview] = useState<{ initialId: string | null } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [compactHeader, setCompactHeader] = useState(() =>
    window.matchMedia('(max-width: 639px)').matches,
  );
  const [focusDrawerSearch, setFocusDrawerSearch] = useState(false);
  const [artifactOpen, setArtifactOpen] = useState(false);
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
  const [panelMode, setPanelMode] = useState<'artifacts' | 'terminal'>('artifacts');
  const [servicesOpen, setServicesOpen] = useState(false);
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

  const selectedAgyId =
    selectedSessionId?.startsWith('agy:') ? selectedSessionId.slice(4) : null;
  const selectedClaude = selectedSessionId?.startsWith('claude:') ?? false;
  const claudeDescriptor = capabilityBoundToHost(claudeCapability, selectedHostId);
  const selectedIndexedSession =
    selectedHostId && selectedSessionId
      ? sessionsByHost.get(selectedHostId)?.find((entry) => entry.id === selectedSessionId) ?? null
      : null;
  const selectedForkOrigin = selectedIndexedSession?.forkOrigin ?? session?.forkOrigin ?? null;
  const indexWarning = sessionsLoadError
    ? {
        hosts: [],
        summary: 'Sessions could not be refreshed.',
        detail: sessionsLoadError,
      }
    : summarizeSessionIndexWarnings(indexWarnings, hosts);
  const attentionCount = attentionBadgeCount(attention);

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
    setPanelMode('terminal');
    setArtifactOpen(true);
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

  const loadHosts = async () => {
    setHostsLoading(true);
    setHostsLoadError('');
    try {
      const result = await api.hosts();
      setHosts(result.hosts);
    } catch (cause) {
      setHostsLoadError(messageOf(cause, 'Could not load hosts'));
    } finally {
      setHostsLoading(false);
    }
  };

  const setUpLocalHost = async () => {
    if (localSetupBusy) return;
    setLocalSetupBusy(true);
    setError('');
    try {
      const result = await api.ensureLocalHost();
      setHosts((current) =>
        current.some((entry) => entry.id === result.host.id)
          ? current.map((entry) => (entry.id === result.host.id ? result.host : entry))
          : [...current, result.host],
      );
    } catch (cause) {
      setError(messageOf(cause, 'Could not set up this computer'));
    } finally {
      setLocalSetupBusy(false);
    }
  };

  useEffect(() => {
    void loadHosts();
  }, []);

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

  useEffect(() => {
    let active = true;
    void Promise.all([api.logicalProjects(), api.workspaces()])
      .then(([projects, workspaceList]) => {
        if (!active) return;
        setLogicalProjects(projects.projects);
        setWorkspaces(workspaceList.workspaces);
      })
      .catch(() => {
        if (!active) return;
        setLogicalProjects([]);
        setWorkspaces([]);
      });
    return () => {
      active = false;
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

  // The fast list paints the rail immediately. Statuses for the visible head of
  // each host are enriched right after, so a spinner or red dot appears as soon
  // as the agent answers instead of delaying the whole list.
  const refreshLiveStatus = async (hostIds: string[]) => {
    const updates = await Promise.all(
      hostIds.map(async (hostId) => {
        try {
          const result = await api.sessions(hostId, { limit: 12, live: true });
          return { hostId, sessions: result.sessions };
        } catch {
          return { hostId, sessions: [] };
        }
      }),
    );
    setSessionsByHost((current) => {
      const next = new Map(current);
      for (const update of updates) {
        const list = next.get(update.hostId);
        if (!list || update.sessions.length === 0) continue;
        const liveById = new Map(update.sessions.map((entry) => [entry.id, entry]));
        next.set(
          update.hostId,
          list.map((entry) => {
              if (entry.provider && entry.provider !== 'codex') return entry;
            const live = liveById.get(entry.id);
            if (!live) return entry;
            return {
              ...entry,
              status: live.status,
              lastTurnStatus: live.lastTurnStatus ?? null,
              updatedAt: live.updatedAt ?? entry.updatedAt,
            };
          }),
        );
      }
      return next;
    });
  };

  useEffect(() => {
    if (hosts.length === 0) {
      setSessionsByHost(new Map());
      setProjectsByHost(new Map());
      setIndexWarnings([]);
      setSessionsLoadError('');
      return;
    }
    const activeHosts = hosts.filter((host) => host.enabled !== false);
    if (activeHosts.length === 0) {
      setSessionsByHost(new Map());
      setProjectsByHost(new Map());
      setIndexWarnings([]);
      setSessionsLoadError('');
      return;
    }
    let active = true;
    const previousSessions = sessionsByHost;
    const filterKey = JSON.stringify([
      hostFilter,
      search,
      archivedView,
      providerFilter,
      statusFilter,
      projectFilter,
    ]);
    const retainPrevious = indexFilterKey !== '' && indexFilterKey === filterKey;
    setSessionsLoading(true);
    const timer = window.setTimeout(() => {
      void api
        .indexedSessions({
          host: hostFilter === 'all' ? undefined : hostFilter,
          search,
          provider: providerFilter === 'all' ? undefined : providerFilter,
          status: statusFilter === 'all' ? undefined : statusFilter,
          project: projectFilter === 'all' ? undefined : projectFilter,
          archived: archivedView ? '1' : '0',
          limit: 500,
        })
        .then((result) => {
          if (!active) return;
          setSessionsLoadError('');
          const warnings = result.warnings ?? [];
          setIndexWarnings(warnings);
          const next = new Map<string, SessionSummary[]>(
            activeHosts.map((host) => [host.id, []]),
          );
          for (const item of result.sessions) {
            const list = next.get(item.hostId ?? '');
            if (list) list.push(item);
          }
          const mergedSessions = mergePartialSessionIndex(
            previousSessions,
            next,
            warnings,
            retainPrevious,
          );
          setIndexFilterKey(filterKey);
          setSessionsByHost(mergedSessions);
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
          setSessionsLoading(false);
          if (!search) void refreshLiveStatus(activeHosts.map((host) => host.id));
        })
        .catch((cause: unknown) => {
          if (!active) return;
          setSessionsLoading(false);
          setIndexWarnings([]);
          setSessionsLoadError(messageOf(cause, 'Could not load sessions'));
        });
    }, search ? 220 : 0);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [
    hosts,
    hostFilter,
    search,
    archivedView,
    providerFilter,
    statusFilter,
    projectFilter,
    sessionsReloadKey,
  ]);

  // Project names turn the rail from "last path segment" into the same folders
  // the app shows. The hub caches this for five minutes per host.
  useEffect(() => {
    if (hosts.length === 0) return;
    const activeHosts = hosts.filter((host) => host.enabled !== false);
    if (activeHosts.length === 0) {
      setProjectsByHost(new Map());
      return;
    }
    void Promise.all(
      activeHosts.map(async (host) => {
        try {
          const result = await api.projects(host.id);
          return { hostId: host.id, projects: result.projects };
        } catch {
          return { hostId: host.id, projects: [] };
        }
      }),
    ).then((groups) => {
      const next = new Map<string, ProjectInfo[]>();
      for (const group of groups) next.set(group.hostId, group.projects);
      setProjectsByHost(next);
    });
  }, [hosts]);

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

  useEffect(() => {
    if (!selectedHostId || !selectedSessionId) {
      setSession(null);
      setStructure([]);
      store.reset([]);
      setApprovals([]);
      setStreamPhase('stopped');
      setClaudeDetail(null);
      setClaudeSetup(null);
      return;
    }

    const key = sessionKey(selectedHostId, selectedSessionId);
    let active = true;
    let handle: StreamHandle | null = null;
    let delivered = false;
    store.reset([]);
    setApprovals([]);
    setError('');
    if (selectedClaude) {
      setSessionLoading(true);
      setStreamPhase('stopped');
      setClaudeDetail(null);
      void api
        .session(selectedHostId, selectedSessionId, { turns: 20 })
        .then((detail) => {
          if (!active) return;
          setSession(detail.session);
          setClaudeDetail({
            hostId: selectedHostId,
            sessionId: selectedSessionId,
            cwd: detail.session.cwd ?? null,
          });
          store.reset(detail.turns);
          delivered = true;
          markIndexedSessionRead(selectedHostId, {
            ...detail.session,
            provider: 'claude-code',
            nativeId: selectedSessionId.slice('claude:'.length),
          });
        })
        .catch((cause: unknown) => {
          if (active) setError(messageOf(cause, 'Could not open Claude session'));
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
            if (phase === 'retrying' && !selectedAgyId) setApprovals([]);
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
                provider: selectedAgyId ? 'agy' : 'codex',
                nativeId: selectedAgyId ?? selectedSessionId,
              } satisfies SessionSummary;
              setSession(metaSession);
              setSessionLoading(false);
              patchSessionSummary(selectedHostId, selectedSessionId, metaSession);
              return;
            }
            if (event === 'snapshot') {
              const snapshot = readSnapshot(data);
              if (!snapshot) return;
              delivered = true;
              setSessionLoading(false);
              const indexedSession = {
                ...snapshot.session,
                provider: selectedAgyId ? 'agy' : 'codex',
                nativeId: selectedAgyId ?? selectedSessionId,
              } satisfies SessionSummary;
              setSession(indexedSession);
              store.reset(snapshot.turns);
              markIndexedSessionRead(selectedHostId, indexedSession);
              patchSessionSummary(selectedHostId, selectedSessionId, {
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
                  provider: selectedAgyId ? 'agy' : 'codex',
                  nativeId: selectedAgyId ?? selectedSessionId,
                } satisfies SessionSummary;
                setSession(patchedSession);
                const patchedTurns =
                  record && Array.isArray(record.turns)
                    ? (record.turns as unknown[]).filter(isTurnRecord) as Turn[]
                    : [];
                patchSessionSummary(selectedHostId, selectedSessionId, {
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
              patchSessionStatus(selectedHostId, selectedSessionId, status.status);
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
              setError(message ?? 'The session stream reported an error');
              return;
            }
            if (event === 'warning') {
              const record = asRecord(data);
              const message = record ? readString(record, 'message') : null;
              if (message) setError(message);
            }
          },
        };
    handle = selectedAgyId
      ? connectAgyStream(selectedHostId, selectedAgyId, streamCallbacks)
      : connectSessionStream(selectedHostId, selectedSessionId, streamCallbacks);

    // The SSE stream sends header + snapshot itself. Reading the same thread a
    // second time here doubled the first-open latency, so only fall back when
    // the stream produced nothing at all.
    const fallback = selectedAgyId ? null : window.setTimeout(() => {
      if (!active || delivered) return;
      void api
        .session(selectedHostId, selectedSessionId, { turns: 8 })
        .then((detail) => {
          if (!active) return;
          setSession(detail.session);
          store.reset(detail.turns);
          markIndexedSessionRead(selectedHostId, {
            ...detail.session,
            provider: 'codex',
            nativeId: selectedSessionId,
          });
        })
        .catch((cause: unknown) => {
          if (active) setError(messageOf(cause, 'Could not open session'));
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
  }, [selectedHostId, selectedSessionId, selectedClaude, store]);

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
      sessionsByHost.get(hostId)?.find((entry) => entry.id === sessionId) ?? null;
    const providerId =
      indexed?.provider ?? (sessionId.startsWith('agy:') ? 'agy' : 'codex');
    setProvider(providerId);
    setSelectedHostId(hostId);
    setSelectedSessionId(sessionId);
    setSession(indexed);
    setPreview(null);
    setPanelMode('artifacts');
    setDrawerOpen(false);
    setArtifactOpen(false);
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
      setError(messageOf(cause, 'Could not submit approval'));
    } finally {
      setApprovalBusyId(null);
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
        error: messageOf(cause, 'Could not prepare this Claude Workspace'),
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
      ? 'All projects'
      : logicalProjects.find((project) => project.id === projectFilter)?.name ?? 'Selected project';
  const scopeHostName =
    hostFilter === 'all'
      ? 'All hosts'
      : hosts.find((host) => host.id === hostFilter)?.name ?? 'Unavailable host';
  const scopeLabel = `Projects · ${scopeProjectName} · ${
    visibleHosts.length === 0 ? 'No active hosts' : scopeHostName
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
  const loadedHostLabel = `${visibleHosts.length} loaded host${visibleHosts.length === 1 ? '' : 's'}`;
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
      setError('This file is outside a registered workspace');
      return;
    }
    setPanelMode('artifacts');
    setArtifactOpen(true);
    // Transcript paths are explicit user input, not batch-minted references.
    void api
      .mountMedia(selectedHostId, path, session?.cwd ?? null, workspaceId)
      .then((media) => setPreview(media))
      .catch((cause: unknown) => {
        setPreview(null);
        setError(messageOf(cause, 'Could not open file'));
      });
  };

  const openMedia = (media: MediaRef) => {
    setPreview(media);
    setPanelMode('artifacts');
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
    onSearch: setSearch,
    onRetrySessions: () => setSessionsReloadKey((key) => key + 1),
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
                ? 'The session is still archived. Refresh the session index and try again.'
                : unarchiveBlockedReason({
                    ...indexed,
                    archived: true,
                    archivedBy: result.archivedBy,
                    archivedByUnresolved: result.archivedByUnresolved,
                  }) ??
                  'This session could not be restored. Refresh the session index and try again.',
            );
          }
        })
        .catch((cause: unknown) => {
          setError(messageOf(cause, 'Could not update archive state'));
        });
    },
    onNewSession: openNewSession,
    onDelegateTask: () => {
      setDrawerOpen(false);
      setDelegationComposeOpen(true);
    },
    onOpenInbox: () => {
      setDrawerOpen(false);
      setInboxOpen(true);
    },
    inboxBadge: attentionCount,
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
  };

  return (
    <div
      className="console"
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
        aria-label="Resize session rail"
        onPointerDown={(event) => startResize('rail', event)}
      />

      <div className="rail-strip" aria-label="Session rail">
        <IconButton icon={Menu} label="Open session list" onClick={() => setDrawerOpen(true)} />
        <span
          className="strip-host"
          title={selectedHost?.name ?? hosts[0]?.name ?? 'No host'}
        >
          <StatusDot status={selectedHost?.status ?? hosts[0]?.status ?? 'unknown'} />
          <span className="strip-host-name">{selectedHost?.name ?? hosts[0]?.name ?? 'No host'}</span>
        </span>
        <IconButton icon={Plus} label="Add host" onClick={() => setHostDialog({ host: null })} />
        <IconButton
          icon={Inbox}
          label={attentionBadgeLabel(attentionCount)}
          badge={attentionCount}
          onClick={() => setInboxOpen(true)}
        />
        <IconButton icon={Settings} label="Settings" onClick={() => setSettingsOpen(true)} />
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
        <header className="workbench-head">
          <IconButton
            icon={Menu}
            label="Open session list"
            className="mobile-menu"
            onClick={() => setDrawerOpen(true)}
          />
          <div className="workbench-title">
            {session ? (
              <>
                <div className="workbench-title-line">
                  {provider !== 'codex' ? (
                    <span className="provider-badge">
                      {provider === 'agy' ? 'AGY' : 'Claude'}
                    </span>
                  ) : null}
                  <span className="workbench-title-text">{session.title || 'Untitled session'}</span>
                </div>
                <div className="workbench-meta">
                  {selectedHost ? <span>{selectedHost.name}</span> : null}
                  {session.model ? (
                    <>
                      <span className="workbench-meta-sep" aria-hidden="true">·</span>
                      <span>{session.model}</span>
                    </>
                  ) : null}
                  {session.cwd ? (
                    <>
                      <span className="workbench-meta-sep" aria-hidden="true">·</span>
                      <span title={session.cwd}>{session.cwd}</span>
                    </>
                  ) : null}
                </div>
              </>
            ) : (
              <>
                <div className="workbench-title-line">
                  <Folder size={14} aria-hidden="true" />
                  <span className="workbench-title-text">Projects</span>
                </div>
                <div className="workbench-meta">
                  {hostsLoading
                    ? 'Loading hosts'
                    : hostsLoadError && hosts.length === 0
                      ? 'Hosts unavailable'
                      : scopeLabel}
                </div>
              </>
            )}
          </div>
          <div className="workbench-actions">
            {streamPhase === 'retrying' || streamPhase === 'connecting' ? (
              <span className="stream-chip" title="Server event stream">
                <RefreshCw size={11} aria-hidden="true" className="stream-chip-icon" />
                {streamPhase === 'retrying'
                  ? `Reconnecting${streamAttempt > 0 ? ` (${streamAttempt})` : ''}`
                  : 'Connecting'}
              </span>
            ) : null}
            {session ? (
              <span
                className={`session-status session-status--${
                  running ? 'running' : session.status
                }`}
                title={running ? 'Turn running' : 'Session idle'}
              >
                <span className="session-status-dot" aria-hidden="true" />
                <span>
                  {running
                    ? `Running ${formatDuration(
                        Math.max(
                          0,
                          clock -
                            (normalizeTimestamp(
                              runningStarts.get(
                                sessionKey(selectedHostId ?? '', selectedSessionId ?? ''),
                              ),
                            ) ??
                              normalizeTimestamp(session.updatedAt) ??
                              clock),
                        ),
                      )}`
                    : session.status === 'waiting'
                      ? 'Waiting'
                      : session.status === 'error'
                        ? 'Error'
                        : session.status === 'unknown'
                          ? 'Unknown'
                          : 'Idle'}
                </span>
              </span>
            ) : null}
            {session ? (
              <>
                {selectedForkOrigin?.id ||
                provider === 'codex' ||
                provider === 'agy' ||
                !selectedClaude ? (
                  <div className="session-actions">
                    <IconButton
                      id="session-actions-trigger"
                      icon={MoreHorizontal}
                      label="More session actions"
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
                            <span>Fork details</span>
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
                            <span>Fork conversation</span>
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
                              <span>Web services</span>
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
                              <span>{showActivity ? 'Hide activity' : 'Show activity'}</span>
                            </button>
                            {compactHeader ? (
                              <>
                                <button
                                  type="button"
                                  className="session-actions__item"
                                  onClick={() => {
                                    setSessionActionsOpen(false);
                                    if (artifactOpen && panelMode === 'artifacts') {
                                      setArtifactOpen(false);
                                      return;
                                    }
                                    setPanelMode('artifacts');
                                    setArtifactOpen(true);
                                  }}
                                >
                                  {artifactOpen && panelMode === 'artifacts' ? (
                                    <PanelRightClose size={14} aria-hidden="true" />
                                  ) : (
                                    <PanelRight size={14} aria-hidden="true" />
                                  )}
                                  <span>
                                    {artifactOpen && panelMode === 'artifacts'
                                      ? 'Hide artifacts'
                                      : 'Show artifacts'}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  className="session-actions__item"
                                  onClick={() => {
                                    setSessionActionsOpen(false);
                                    if (artifactOpen && panelMode === 'terminal') {
                                      setArtifactOpen(false);
                                      return;
                                    }
                                    setPanelMode('terminal');
                                    setArtifactOpen(true);
                                  }}
                                >
                                  <SquareTerminal size={14} aria-hidden="true" />
                                  <span>
                                    {artifactOpen && panelMode === 'terminal'
                                      ? 'Hide terminal'
                                      : 'Show terminal'}
                                  </span>
                                </button>
                              </>
                            ) : null}
                          </>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {!selectedClaude ? (
                  <IconButton
                    icon={artifactOpen && panelMode === 'artifacts' ? PanelRightClose : PanelRight}
                    label={artifactOpen && panelMode === 'artifacts' ? 'Hide artifacts' : 'Show artifacts'}
                    variant={artifactOpen && panelMode === 'artifacts' ? 'solid' : 'ghost'}
                    className="workbench-action--secondary"
                    onClick={() => {
                      if (artifactOpen && panelMode === 'artifacts') {
                        setArtifactOpen(false);
                        return;
                      }
                      setPanelMode('artifacts');
                      setArtifactOpen(true);
                    }}
                  />
                ) : null}
                {!selectedClaude || claudeReadiness?.mode === 'ready' ? (
                  <IconButton
                    icon={SquareTerminal}
                    label={
                      artifactOpen && panelMode === 'terminal' ? 'Hide terminal' : 'Show terminal'
                    }
                    variant={artifactOpen && panelMode === 'terminal' ? 'solid' : 'ghost'}
                    className={!selectedClaude ? 'workbench-action--secondary' : undefined}
                    onClick={() => {
                      if (artifactOpen && panelMode === 'terminal') {
                        setArtifactOpen(false);
                        return;
                      }
                      setPanelMode('terminal');
                      setArtifactOpen(true);
                    }}
                  />
                ) : null}
              </>
            ) : null}
          </div>
        </header>

        {indexWarning && !sessionsLoading ? (
          <div className="workbench-index-warning" title={indexWarning.detail}>
            <span>{indexWarning.summary}</span>
            <button
              type="button"
              className="button button--small"
              onClick={() => setSessionsReloadKey((key) => key + 1)}
            >
              Retry
            </button>
          </div>
        ) : null}

        {error ? (
          <div className="console-error">
            <span>{error}</span>
            <IconButton icon={X} label="Dismiss error" onClick={() => setError('')} />
          </div>
        ) : null}

        {!selectedSessionId || !selectedHostId ? (
          <div className="workbench-empty">
            {hostsLoading ? (
              <span className="session-loading">
                <Spinner />
                Loading hosts
              </span>
            ) : hostsLoadError && hosts.length === 0 ? (
              <section className="workbench-start" aria-label="Hosts unavailable">
                <p className="workbench-start__scope">
                  <Folder size={13} aria-hidden="true" />
                  <span>Projects</span>
                  <span aria-hidden="true">·</span>
                  <Monitor size={13} aria-hidden="true" />
                  <span>Hosts unavailable</span>
                </p>
                <h1>Hosts unavailable</h1>
                <p className="workbench-start__detail">
                  The Host list could not be loaded. Retry before adding or setting up a Host.
                </p>
                <button
                  type="button"
                  className="button button--small button--accent"
                  onClick={() => void loadHosts()}
                >
                  Retry
                </button>
              </section>
            ) : hosts.length === 0 || visibleHosts.length === 0 ? (
              <section className="workbench-start" aria-label="Workspace overview">
                <p className="workbench-start__scope">
                  <Folder size={13} aria-hidden="true" />
                  <span>Projects</span>
                  <span aria-hidden="true">·</span>
                  <Monitor size={13} aria-hidden="true" />
                  <span>{visibleHosts.length === 0 ? 'No active host' : scopeHostName}</span>
                </p>
                <h1>{hosts.length === 0 ? 'No hosts configured' : 'No active hosts'}</h1>
                <p className="workbench-start__detail">
                  {hosts.length === 0
                    ? 'Set up this computer to use the local Codex runtime, or add a host from Projects.'
                    : 'Enable a host in Projects, or set up this computer to start a session.'}
                </p>
                <button
                  type="button"
                  className="button button--small button--accent"
                  disabled={localSetupBusy}
                  onClick={() => void setUpLocalHost()}
                >
                  {localSetupBusy ? <Spinner /> : null}
                  Set up this computer
                </button>
              </section>
            ) : (
              <section className="workbench-start" aria-label="Workspace overview">
                <p className="workbench-start__scope">
                  <Folder size={13} aria-hidden="true" />
                  <span>Projects</span>
                  <span aria-hidden="true">·</span>
                  <Monitor size={13} aria-hidden="true" />
                  <span>{scopeHostName}</span>
                </p>
                <h1>
                  {sessionsLoadError
                    ? 'Sessions unavailable'
                    : matchEmpty
                      ? 'No matching sessions'
                      : visibleSessionCount > 0
                        ? 'No session open'
                        : archivedView
                          ? 'No archived sessions'
                          : 'No sessions yet'}
                </h1>
                <p className="workbench-start__detail">
                  {sessionsLoadError
                    ? 'The session index could not be loaded. Retry to refresh the list.'
                    : matchEmpty
                      ? `${loadedSessionLabel} ${matchVerb} the current search and filters across ${loadedHostLabel}.`
                      : visibleSessionCount > 0
                        ? hasQuery
                          ? `${loadedSessionLabel} ${matchVerb} the current search and filters across ${loadedHostLabel}. Choose one in Projects.`
                          : `${loadedSessionLabel} loaded across ${loadedHostLabel}. Choose one in Projects.`
                        : archivedView
                          ? `0 archived sessions across ${loadedHostLabel}.`
                          : `0 sessions loaded from ${loadedHostLabel}. Start one in ${scopeHostName}.`}
                </p>
                {sessionsLoading ? (
                  <p className="workbench-start__loading">
                    <Spinner />
                    Loading sessions
                  </p>
                ) : null}
                {sessionsLoadError ? (
                  <button
                    type="button"
                    className="button button--small button--accent"
                    onClick={() => setSessionsReloadKey((key) => key + 1)}
                  >
                    Retry
                  </button>
                ) : hasSearch ? (
                  <button
                    type="button"
                    className="button button--small button--accent"
                    onClick={() => setSearch('')}
                  >
                    Clear search
                  </button>
                ) : filtersActive ? (
                  <button
                    type="button"
                    className="button button--small button--accent"
                    onClick={clearSessionFilters}
                  >
                    Clear filters
                  </button>
                ) : (
                  <button
                    type="button"
                    className="button button--small button--accent"
                    onClick={() => setNewSessionOpen(true)}
                  >
                    New session
                  </button>
                )}
              </section>
            )}
          </div>
        ) : sessionLoading && structure.length === 0 ? (
          <div className="workbench-empty">
            <span className="session-loading">
              <Spinner />
              Opening session
            </span>
          </div>
        ) : (
          <>
            {showActivity && !selectedClaude ? (
              <CodexObserverPanel
                hostId={selectedHostId}
                threadId={selectedSessionId}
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

        {selectedClaude ? (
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
                    Open Claude terminal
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
                    Set Claude CLI path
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
                      ? 'Verify workspace'
                      : 'Register & verify workspace'}
                  </button>
                ) : null}
                {claudeWorkspaceError ? (
                  <span className="field-error">{claudeWorkspaceError}</span>
                ) : null}
              </>
            ) : (
              <span className="composer-readonly-detail">
                {selectedClaude && !sessionLoading
                  ? 'Claude session detail is unavailable; the terminal stays closed.'
                  : 'Checking Claude terminal capability...'}
              </span>
            )}
          </div>
        ) : selectedHostId && selectedSessionId ? (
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
          />
        ) : null}
      </main>

      {artifactOpen && session && (!selectedClaude || panelMode === 'terminal') ? (
        <>
          <div
            className={`pane-splitter pane-splitter--artifact${
              resizing === 'artifact' ? ' pane-splitter--active' : ''
            }`}
            role="separator"
            aria-label="Resize artifacts panel"
            onPointerDown={(event) => startResize('artifact', event)}
          />
          {panelMode === 'terminal' ? (
            <TerminalPanel
              hostId={selectedHostId}
              sessionId={selectedSessionId}
              cwd={session.cwd}
              hostKind={selectedHost?.kind ?? null}
              provider={selectedClaude ? 'claude-code' : 'codex'}
              onClose={() => setArtifactOpen(false)}
            />
          ) : (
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
          )}
        </>
      ) : null}

      {hostDialog ? (
        <HostDialog
          host={hostDialog.host}
          onClose={() => setHostDialog(null)}
          onSaved={(saved) => {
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
          onDeleted={(id) => {
            setHosts((current) => current.filter((entry) => entry.id !== id));
            if (selectedHostId === id) {
              setSelectedHostId(null);
              setSelectedSessionId(null);
            }
          }}
        />
      ) : null}

      {newSessionOpen ? (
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
          onCreated={(hostId, result: NewSessionResult) => {
            setProvider(result.provider);
            setHostFilter(hostId);
            setSelectedHostId(hostId);
            setSelectedSessionId(result.sessionId);
            const createdSession: SessionSummary = {
              ...result.session,
              provider: result.provider,
              nativeId:
                result.provider === 'agy'
                  ? result.session.conversationId ?? result.session.id.replace(/^agy:/, '')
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
            markIndexedSessionRead(hostId, createdSession);
          }}
        />
      ) : null}

      {settingsOpen ? (
        <SettingsDrawer
          user={user}
          hosts={hosts}
          logicalProjects={logicalProjects}
          onLogicalProjectsChange={(projects) => setLogicalProjects(projects)}
          onSetHostEnabled={setHostEnabled}
          onAddHost={() => {
            setSettingsOpen(false);
            setHostDialog({ host: null });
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
        />
      ) : null}

      {inboxOpen ? (
        <ApprovalInboxDialog
          hosts={hosts}
          onClose={() => setInboxOpen(false)}
          onOpenSession={(hostId, threadId) => {
            setInboxOpen(false);
            // Activity rows are read-only; Open reuses normal session selection,
            // including the existing read watermark for indexed sessions.
            selectSession(hostId, threadId);
          }}
          onReviewDelegation={(delegationId) => {
            setInboxOpen(false);
            setDelegationReview({ initialId: delegationId });
          }}
          onHostRecovered={() => setSessionsReloadKey((key) => key + 1)}
        />
      ) : null}

      {delegationReview ? (
        <DelegationReviewDialog
          hosts={hosts}
          initialDelegationId={delegationReview.initialId}
          onClose={() => setDelegationReview(null)}
        />
      ) : null}

      {delegationComposeOpen ? (
        <DelegationComposeDialog
          hosts={hosts}
          workspaces={workspaces}
          sessionHostId={selectedHostId}
          sessionProviderId={session?.provider ?? provider}
          onClose={() => setDelegationComposeOpen(false)}
          onCreated={(delegationId) => {
            setDelegationComposeOpen(false);
            setDelegationReview({ initialId: delegationId });
          }}
        />
      ) : null}

      {servicesOpen ? (
        <ServicesDialog
          hosts={hosts}
          initialHostId={selectedHostId}
          onClose={() => setServicesOpen(false)}
        />
      ) : null}

      {forkDialog?.kind === 'create' ? (
        <ForkSessionDialog
          source={forkDialog.source}
          sourceHostId={forkDialog.hostId}
          hosts={hosts}
          onClose={() => setForkDialog(null)}
          onCreated={handleForkCreated}
          onOpenSource={() => {
            const source = sourceIdentityForDialog(forkDialog.source, forkDialog.hostId);
            if (source) selectForkSource(source);
          }}
        />
      ) : forkDialog?.kind === 'details' ? (
        <ForkDetailsDialog
          forkId={forkDialog.forkId}
          onClose={() => setForkDialog(null)}
          onOpenSource={() => {
            if (selectedForkOrigin) selectForkSource(selectedForkOrigin);
          }}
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
