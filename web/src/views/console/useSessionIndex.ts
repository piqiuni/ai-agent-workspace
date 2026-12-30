import { useEffect, useState } from 'react';
import {
  api,
  ApiError,
  type Host,
  type LogicalProject,
  type ProjectInfo,
  type ProviderId,
  type SessionIndexResponse,
  type SessionStatus,
  type SessionSummary,
  type Workspace,
} from '../../lib/api';
import { normalizeTimestamp } from '../../lib/format';
import { hasFreshExternalActivity, normalizeSessionOwnership } from '../../lib/readonlySession';
import {
  mergePartialSessionIndex,
  type SessionIndexWarning,
} from '../../lib/sessionIndexWarnings';
import {
  readSessionIndexCache,
  writeSessionIndexCache,
} from '../../lib/sessionIndexCache';
import { recordSessionNavigation } from '../../lib/sessionNavigationPerf';
import { refreshWorkspaceState } from '../../lib/workspaceState';
import { startVisibilityInterval } from '../../lib/visibilityInterval';

import type { ArchiveFilterMode } from '../../lib/sessionSearch';
export type { ArchiveFilterMode };

export interface SessionIndexFilters {
  hostFilter: string;
  search: string;
  archivedView: boolean;
  archiveFilter?: ArchiveFilterMode;
  providerFilter: ProviderId | 'all';
  statusFilter: SessionStatus | 'all';
  projectFilter: string;
}

interface SessionIndexRequest {
  hostFilter: string;
  search: string;
  archivedView: boolean;
  archiveFilter?: ArchiveFilterMode;
  providerFilter: ProviderId | 'all';
  statusFilter: SessionStatus | 'all';
  projectFilter: string;
  onSessionsMerged?: (sessions: Map<string, SessionSummary[]>) => void;
  onWorkspacesLoaded?: (workspaces: Workspace[]) => void;
  userId?: string;
}

/**
 * Owns the console's session index, project-name index, and logical-project
 * list. Transport calls stay identical to the previous in-view effects.
 */
export function useSessionIndex({
  hostFilter,
  search,
  archivedView,
  archiveFilter,
  providerFilter,
  statusFilter,
  projectFilter,
  onSessionsMerged,
  onWorkspacesLoaded,
  hosts,
  userId = '',
}: SessionIndexRequest & { hosts: readonly Host[] }) {
  const [sessionsByHost, setSessionsByHost] = useState<Map<string, SessionSummary[]>>(new Map());
  /**
   * Union of every index row seen for the active Hosts. Search, status, and
   * provider filters legitimately hide rows; tab identity must not be rebuilt
   * from a filtered response, or a metadata refresh looks like a lost session.
   */
  const [knownSessionsByHost, setKnownSessionsByHost] = useState<
    Map<string, SessionSummary[]>
  >(new Map());
  const [projectsByHost, setProjectsByHost] = useState<Map<string, ProjectInfo[]>>(new Map());
  const [logicalProjects, setLogicalProjects] = useState<LogicalProject[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [sessionsLoadError, setSessionsLoadError] = useState('');
  const [sessionsReloadKey, setSessionsReloadKey] = useState(0);
  const [silentRefreshKey, setSilentRefreshKey] = useState(0);
  const [indexFilterKey, setIndexFilterKey] = useState('');
  const [indexUserId, setIndexUserId] = useState(userId);
  const [indexWarnings, setIndexWarnings] = useState<SessionIndexWarning[]>([]);
  const [sessionsSnapshotAt, setSessionsSnapshotAt] = useState<number | null>(null);
  const [sessionsStale, setSessionsStale] = useState(false);
  const [sessionsRefreshing, setSessionsRefreshing] = useState(false);

  const retrySessions = () => setSessionsReloadKey((key) => key + 1);

  // Silent auto-refresh (#6): catch external new/updated conversations (e.g.
  // ZGCA AGY/Codex sessions) on window focus / visibility return and every 45s
  // while visible, without clearing rows or flashing loading states.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined' || hosts.length === 0) return;
    let lastRefreshAt = Date.now();
    const triggerSilent = (minGapMs: number) => {
      if (document.hidden) return;
      const now = Date.now();
      if (now - lastRefreshAt < minGapMs) return;
      lastRefreshAt = now;
      setSilentRefreshKey((key) => key + 1);
    };
    const onFocus = () => triggerSilent(15_000);
    const onVisibility = () => {
      if (!document.hidden) triggerSilent(15_000);
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    const stopInterval = startVisibilityInterval(() => triggerSilent(40_000), 45_000, {
      pauseOnBlur: false,
      immediate: false,
    });
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      stopInterval();
    };
  }, [hosts.length]);

  // One timer for both trees. No SSE event is guaranteed when an external process exits.
  useEffect(() => {
    const now = Date.now();
    const deadline = nextOwnershipExpiry([sessionsByHost, knownSessionsByHost], now);
    if (deadline === null) return;
    const timer = window.setTimeout(() => {
      const expiredAt = Date.now();
      setSessionsByHost((rows) => expireOwnership(rows, expiredAt));
      setKnownSessionsByHost((rows) => expireOwnership(rows, expiredAt));
    }, Math.max(0, deadline - now));
    return () => window.clearTimeout(timer);
  }, [sessionsByHost, knownSessionsByHost]);

  // Project metadata and the shared Workspace snapshot refresh independently.
  // A Workspace failure must not erase a newer verified snapshot.
  useEffect(() => {
    let active = true;
    void api.logicalProjects()
      .then((projects) => {
        if (!active) return;
        setLogicalProjects(projects.projects);
      })
      .catch(() => {
        if (active) setLogicalProjects([]);
      });
    void refreshWorkspaceState()
      .then((workspaceResult) => {
        if (active && workspaceResult.published) {
          onWorkspacesLoaded?.(workspaceResult.workspaces);
        }
      })
      .catch(() => {
        /* preserve the last accepted Workspace snapshot */
      });
    return () => {
      active = false;
    };
  }, [onWorkspacesLoaded, userId]);

  // The fast list paints the rail immediately. Statuses for the visible head of
  // each host are enriched right after, so a spinner or red dot appears as soon
  // as the agent answers instead of delaying the whole list.
  const refreshLiveStatus = async (
    hostIds: string[],
    snapshot: ReadonlyMap<string, SessionSummary[]>,
    knownSnapshot: ReadonlyMap<string, SessionSummary[]>,
    isActive: () => boolean,
  ) => {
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
    if (!isActive()) return;
    setSessionsByHost((rows) => applyLiveStatus(rows, snapshot, updates));
    setKnownSessionsByHost((rows) => applyLiveStatus(rows, knownSnapshot, updates));
  };

  // Persist SSE patches and live status without extending the original discovery TTL.
  useEffect(() => {
    if (!sessionsSnapshotAt || !indexFilterKey || indexUserId !== userId || !hosts.length) return;
    writeSessionIndexCache(userId, indexFilterKey, {
      sessionsByHost, knownSessionsByHost, warnings: indexWarnings,
    }, sessionsSnapshotAt);
  }, [sessionsByHost, knownSessionsByHost, sessionsSnapshotAt, indexFilterKey, indexWarnings, indexUserId, userId, hosts]);

  useEffect(() => {
    if (hosts.length === 0) {
      setSessionsByHost(new Map());
      setKnownSessionsByHost(new Map());
      setProjectsByHost(new Map());
      setIndexWarnings([]);
      setSessionsLoadError('');
      return;
    }
    const activeHosts = hosts.filter((host) => host.enabled !== false);
    if (activeHosts.length === 0) {
      setSessionsByHost(new Map());
      setKnownSessionsByHost(new Map());
      setProjectsByHost(new Map());
      setIndexWarnings([]);
      setSessionsLoadError('');
      return;
    }
    let active = true;
    const previousSessions = indexUserId === userId ? sessionsByHost : new Map<string, SessionSummary[]>();
    if (indexUserId !== userId) {
      setSessionsByHost(new Map());
      setKnownSessionsByHost(new Map());
      setSessionsSnapshotAt(null);
    }
    const filters: SessionIndexFilters = {
      hostFilter,
      search,
      archivedView,
      archiveFilter,
      providerFilter,
      statusFilter,
      projectFilter,
    };
    const filterKey = sessionIndexFilterKey(filters);
    const retainPrevious = indexFilterKey !== '' && indexFilterKey === filterKey;
    const cached = readSessionIndexCache(userId, filterKey);
    const effectStartedAt = performance.now();
    if (cached) {
      setIndexUserId(userId);
      setSessionsLoadError('');
      setIndexFilterKey(filterKey);
      setSessionsByHost(cached.sessionsByHost);
      setKnownSessionsByHost(cached.knownSessionsByHost);
      setIndexWarnings(cached.warnings);
      setSessionsSnapshotAt(cached.fetchedAt);
      setSessionsStale(cached.stale);
      setSessionsLoaded(true);
      onSessionsMerged?.(cached.sessionsByHost);
      recordSessionNavigation(
        cached.stale ? 'stale' : 'hot',
        performance.now() - effectStartedAt,
      );
    }
    const canReuseFreshSnapshot =
      cached !== null && !cached.stale && sessionsReloadKey === 0 && silentRefreshKey === 0;
    setSessionsLoading(!cached && silentRefreshKey === 0);
    setSessionsRefreshing(Boolean(cached) && !canReuseFreshSnapshot);
    if (canReuseFreshSnapshot) {
      // Paint the cached tree first. Only the bounded live-status head refresh
      // runs in the background, never the whole Host/Provider discovery pass.
      if (!search) {
        void refreshLiveStatus(
          activeHosts.map((host) => host.id),
          cached.sessionsByHost,
          cached.knownSessionsByHost,
          () => active,
        );
      }
      return () => { active = false; };
    }
    const timer = window.setTimeout(() => {
      void api
        .indexedSessions({
          ...sessionIndexQuery(filters),
          fresh: sessionsReloadKey > 0,
        })
        .then((result) => {
          if (!active) return;
          setSessionsLoadError('');
          const { sessionsByHost: mergedSessions, warnings } = buildSessionIndex(
            activeHosts,
            previousSessions,
            result,
            retainPrevious,
          );
          setIndexWarnings(warnings);
          setIndexUserId(userId);
          setIndexFilterKey(filterKey);
          setSessionsByHost(mergedSessions);
          const mergedKnown = mergeKnownSessionIndex(
            indexUserId === userId ? knownSessionsByHost : new Map(),
            mergedSessions,
            activeHosts.map((host) => host.id),
          );
          setKnownSessionsByHost(mergedKnown);
          setSessionsLoading(false);
          setSessionsRefreshing(false);
          setSessionsLoaded(true);
          setSessionsSnapshotAt(Date.now());
          setSessionsStale(false);
          recordSessionNavigation('cold', performance.now() - effectStartedAt);
          onSessionsMerged?.(mergedSessions);
          if (!search) {
            void refreshLiveStatus(
              activeHosts.map((host) => host.id),
              mergedSessions,
              mergedKnown,
              () => active,
            );
          }
        })
        .catch((cause: unknown) => {
          if (!active) return;
          setSessionsLoading(false);
          setSessionsRefreshing(false);
          setSessionsLoaded(true);
          if (!cached) setIndexWarnings([]);
          setSessionsStale(Boolean(cached));
          setSessionsLoadError(sessionIndexLoadErrorMessage(cause, 'Could not load sessions'));
        });
    }, sessionIndexDebounceMs(search));

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [
    hosts,
    hostFilter,
    search,
    archivedView,
    archiveFilter,
    providerFilter,
    statusFilter,
    projectFilter,
    sessionsReloadKey,
    silentRefreshKey,
    userId,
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

  return {
    sessionsByHost,
    knownSessionsByHost,
    setSessionsByHost,
    setKnownSessionsByHost,
    projectsByHost,
    logicalProjects,
    setLogicalProjects,
    sessionsLoading,
    sessionsLoaded,
    sessionsLoadError,
    indexWarnings,
    sessionsSnapshotAt,
    sessionsStale,
    sessionsRefreshing,
    retrySessions,
  };
}

type SessionMap = Map<string, SessionSummary[]>;

export function applyLiveStatus(
  current: SessionMap,
  snapshot: ReadonlyMap<string, SessionSummary[]>,
  updates: { hostId: string; sessions: SessionSummary[] }[],
): SessionMap {
  let next = current;
  for (const { hostId, sessions } of updates) {
    const list = current.get(hostId);
    if (!list || !sessions.length) continue;
    const baseline = new Set(snapshot.get(hostId));
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const rows = list.map((entry) => {
      // A completion or other stream patch replaced this row while the request was in flight.
      if (!baseline.has(entry) || (entry.provider && entry.provider !== 'codex')) return entry;
      const live = byId.get(entry.id);
      if (!live || (live.provider && live.provider !== 'codex')) return entry;
      const activity = normalizeTimestamp(live.updatedAt) ?? 0;
      const indexed = normalizeTimestamp(entry.updatedAt) ?? 0;
      if (activity && activity < indexed && live.status === 'running' && entry.status !== 'running') {
        return entry;
      }
      return normalizeSessionOwnership({
        ...entry,
        status: live.status,
        lastTurnStatus: live.lastTurnStatus ?? null,
        liveOwner: live.liveOwner,
        externalBusy: live.externalBusy,
        externalActivity: live.externalActivity,
        updatedAt: Math.max(indexed, activity) || entry.updatedAt,
      });
    });
    if (next === current) next = new Map(current);
    next.set(hostId, rows);
  }
  return next;
}

export function nextOwnershipExpiry(indexes: SessionMap[], now: number): number | null {
  let next = Infinity;
  for (const index of indexes) {
    for (const rows of index.values()) {
      for (const row of rows) {
        if (!row.externalActivity && !row.externalBusy && row.liveOwner !== 'external') continue;
        if (!hasFreshExternalActivity(row, now)) return now;
        next = Math.min(next, row.externalActivity!.expiresAt);
      }
    }
  }
  return Number.isFinite(next) ? next : null;
}

export function expireOwnership(index: SessionMap, now: number): SessionMap {
  let next = index;
  for (const [hostId, rows] of index) {
    const expired = (row: SessionSummary) =>
      (row.externalActivity || row.externalBusy || row.liveOwner === 'external') &&
      !hasFreshExternalActivity(row, now);
    if (!rows.some(expired)) continue;
    if (next === index) next = new Map(index);
    next.set(hostId, rows.map((row) => expired(row) ? normalizeSessionOwnership(row, now) : row));
  }
  return next;
}

export function sessionIndexFilterKey(filters: SessionIndexFilters): string {
  const effectiveArchive: ArchiveFilterMode =
    filters.archiveFilter ?? (filters.archivedView ? 'archived' : 'active');
  const archiveKey: boolean | 'all' =
    effectiveArchive === 'all' ? 'all' : effectiveArchive === 'archived';
  return JSON.stringify([
    filters.hostFilter,
    filters.search,
    archiveKey,
    filters.providerFilter,
    filters.statusFilter,
    filters.projectFilter,
  ]);
}

/**
 * Keeps a Host-scoped identity registry across filtered index responses.
 * Incoming rows win for the same `${hostId}:${sessionId}` key, retained rows
 * fill the gaps left by search/status/provider filters, and Hosts that left
 * the active set are dropped.
 */
export const SESSION_PREVIEW_MAX_CHARS = 240;
export const KNOWN_SESSIONS_PER_HOST_MAX = 1500;

/** Bounds the in-memory preview; returns the same reference when unchanged. */
export function trimSessionSummary(row: SessionSummary): SessionSummary {
  const preview = row.preview;
  if (typeof preview !== 'string' || preview.length <= SESSION_PREVIEW_MAX_CHARS) return row;
  return { ...row, preview: preview.slice(0, SESSION_PREVIEW_MAX_CHARS) };
}

function sameSummary(a: SessionSummary, b: SessionSummary): boolean {
  if (a === b) return true;
  const ak = Object.keys(a) as (keyof SessionSummary)[];
  if (ak.length !== Object.keys(b).length) return false;
  for (const key of ak) {
    const x = a[key];
    const y = b[key];
    if (x === y) continue;
    if (typeof x !== 'object' || typeof y !== 'object' || !x || !y) return false;
    if (JSON.stringify(x) !== JSON.stringify(y)) return false;
  }
  return true;
}

/**
 * Trims previews and reuses previous row objects whose content is unchanged
 * (structural sharing), so repeated index polls do not churn duplicate objects.
 */
export function shareSessionRows(
  previous: readonly SessionSummary[] | undefined,
  next: readonly SessionSummary[],
): SessionSummary[] {
  const old = new Map<string, SessionSummary>();
  for (const row of previous ?? []) old.set(row.id, row);
  return next.map((raw) => {
    const row = trimSessionSummary(raw);
    const prior = old.get(row.id);
    return prior && sameSummary(prior, row) ? prior : row;
  });
}

/** Per-host structural sharing for a whole index map. */
export function shareSessionIndex(
  previous: ReadonlyMap<string, SessionSummary[]>,
  next: Map<string, SessionSummary[]>,
): Map<string, SessionSummary[]> {
  const out = new Map<string, SessionSummary[]>();
  for (const [hostId, rows] of next) out.set(hostId, shareSessionRows(previous.get(hostId), rows));
  return out;
}

/**
 * Keeps a Host-scoped identity registry across filtered index responses.
 * Incoming rows win for the same `${hostId}:${sessionId}` key, retained rows
 * fill the gaps left by search/status/provider filters, and Hosts that left
 * the active set are dropped. Retained-only rows are capped per Host (newest
 * first); incoming and `pinnedIds` rows are never dropped.
 */
export function mergeKnownSessionIndex(
  previous: ReadonlyMap<string, SessionSummary[]>,
  incoming: ReadonlyMap<string, SessionSummary[]>,
  hostIds: readonly string[],
  options: { maxPerHost?: number; pinnedIds?: ReadonlySet<string> } = {},
): Map<string, SessionSummary[]> {
  const max = options.maxPerHost ?? KNOWN_SESSIONS_PER_HOST_MAX;
  const merged = new Map<string, SessionSummary[]>();
  for (const hostId of hostIds) {
    const inc = incoming.get(hostId) ?? [];
    const incIds = new Set(inc.map((row) => row.id));
    let kept = (previous.get(hostId) ?? []).filter((row) => !incIds.has(row.id));
    const budget = Math.max(0, max - inc.length);
    if (kept.length > budget) {
      const pinned = kept.filter((row) => options.pinnedIds?.has(row.id));
      const rest = kept
        .filter((row) => !options.pinnedIds?.has(row.id))
        .sort((a, b) => (normalizeTimestamp(b.updatedAt) ?? 0) - (normalizeTimestamp(a.updatedAt) ?? 0));
      kept = [...pinned, ...rest.slice(0, Math.max(0, budget - pinned.length))];
    }
    const rows = [...kept, ...inc];
    if (rows.length > 0) merged.set(hostId, rows);
  }
  return merged;
}
/** Search keeps the 220ms typing debounce; other filter changes repaint at once. */
export function sessionIndexDebounceMs(search: string): number {
  return search ? 220 : 0;
}

export function sessionIndexQuery(filters: SessionIndexFilters): {
  host?: string;
  search: string;
  provider?: ProviderId;
  status?: SessionStatus;
  project?: string;
  archived: '0' | '1' | 'all';
  limit: number;
} {
  const effectiveArchive: ArchiveFilterMode =
    filters.archiveFilter ?? (filters.archivedView ? 'archived' : 'active');
  return {
    host: filters.hostFilter === 'all' ? undefined : filters.hostFilter,
    search: filters.search,
    provider: filters.providerFilter === 'all' ? undefined : filters.providerFilter,
    status: filters.statusFilter === 'all' ? undefined : filters.statusFilter,
    project: filters.projectFilter === 'all' ? undefined : filters.projectFilter,
    archived: effectiveArchive === 'archived' ? '1' : effectiveArchive === 'all' ? 'all' : '0',
    limit: 500,
  };
}

/**
 * Groups an index response by active Host and keeps the last known rows for a
 * Provider that reported a partial failure without a filter change.
 */
export function buildSessionIndex(
  activeHosts: readonly Host[],
  previousSessions: ReadonlyMap<string, SessionSummary[]>,
  result: SessionIndexResponse,
  retainPrevious: boolean,
): { sessionsByHost: Map<string, SessionSummary[]>; warnings: SessionIndexWarning[] } {
  const warnings = result.warnings ?? [];
  const next = new Map<string, SessionSummary[]>(activeHosts.map((host) => [host.id, []]));
  for (const item of result.sessions) {
    const list = next.get(item.hostId ?? '');
    if (list) list.push(item);
  }
  return {
    sessionsByHost: shareSessionIndex(
      previousSessions,
      mergePartialSessionIndex(previousSessions, next, warnings, retainPrevious),
    ),
    warnings,
  };
}

export function sessionIndexLoadErrorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
