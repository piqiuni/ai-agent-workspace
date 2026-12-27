import type { SessionSummary } from './api';
import { desktopBridge, type KeyValueStore } from './desktop';
import { canonicalAgentTabId, validWorkspaceKey } from './workspaceTabs';

export const WORKSPACE_MODE_TABS_VERSION = 1;
export const WORKSPACE_MODE_TABS_STORAGE_PREFIX = 'sovrel.workspaceModeTabs.v1';
export const WORKSPACE_MODE_DEFAULT_AUTO_SEED = 3;
export const WORKSPACE_MODE_MAX_TABS_PER_WORKSPACE = 24;
export const WORKSPACE_MODE_MAX_WORKSPACES = 64;

export interface WorkspaceModeTabEntry {
  hostId: string;
  sessionId: string;
  openedAt: number;
}

export interface WorkspaceModeBucket {
  /** Remembered open session tabs for this workspace, in presentation order. */
  tabs: WorkspaceModeTabEntry[];
  /** Currently active `${hostId}:${sessionId}` key within this workspace. */
  activeSessionKey: string | null;
  /** True once the user has entered or interacted with this workspace in Workspace Mode. */
  visited: boolean;
  /** Last touched timestamp for LRU bucket pruning. */
  updatedAt: number;
}

export interface WorkspaceModeTabsStore {
  activeWorkspaceKey: string | null;
  buckets: Record<string, WorkspaceModeBucket>;
}

export function workspaceModeSessionKey(hostId: string, sessionId: string): string {
  return `${hostId}:${sessionId}`;
}

export function workspaceModeTabId(hostId: string, sessionId: string): string {
  return canonicalAgentTabId(hostId, sessionId);
}

export function workspaceModeStorageKey(userId: string): string {
  return `${WORKSPACE_MODE_TABS_STORAGE_PREFIX}.${userId}`;
}

export function emptyWorkspaceModeBucket(): WorkspaceModeBucket {
  return {
    tabs: [],
    activeSessionKey: null,
    visited: false,
    updatedAt: 0,
  };
}

export function emptyWorkspaceModeStore(): WorkspaceModeTabsStore {
  return {
    activeWorkspaceKey: null,
    buckets: {},
  };
}

function safeTimestamp(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function validPart(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 200 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function normalizeEntries(entries: readonly WorkspaceModeTabEntry[]): WorkspaceModeTabEntry[] {
  const seen = new Set<string>();
  const normalized: WorkspaceModeTabEntry[] = [];
  for (const entry of entries) {
    if (!validPart(entry.hostId) || !validPart(entry.sessionId)) continue;
    const key = workspaceModeSessionKey(entry.hostId, entry.sessionId);
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push({
      hostId: entry.hostId,
      sessionId: entry.sessionId,
      openedAt: safeTimestamp(entry.openedAt, 0),
    });
  }
  return normalized.slice(-WORKSPACE_MODE_MAX_TABS_PER_WORKSPACE);
}

function resolveActiveKey(
  tabs: readonly WorkspaceModeTabEntry[],
  requested: string | null,
): string | null {
  if (tabs.length === 0) return null;
  if (
    requested &&
    tabs.some((entry) => workspaceModeSessionKey(entry.hostId, entry.sessionId) === requested)
  ) {
    return requested;
  }
  let best = tabs[0];
  if (!best) return null;
  for (const entry of tabs) {
    if (entry.openedAt >= best.openedAt) best = entry;
  }
  return workspaceModeSessionKey(best.hostId, best.sessionId);
}

export function serializeWorkspaceModeStore(
  store: WorkspaceModeTabsStore,
  userId: string,
): string {
  const entries = Object.entries(store.buckets)
    .filter(([key]) => validWorkspaceKey(key))
    .map(([key, bucket]) => {
      const tabs = normalizeEntries(bucket.tabs);
      const activeSessionKey = resolveActiveKey(tabs, bucket.activeSessionKey);
      const updatedAt = Math.max(
        safeTimestamp(bucket.updatedAt, 0),
        ...tabs.map((item) => item.openedAt),
      );
      return [
        key,
        {
          tabs,
          activeSessionKey,
          visited: Boolean(bucket.visited || tabs.length > 0),
          updatedAt,
        },
      ] as const;
    })
    .filter(([, bucket]) => bucket.visited || bucket.tabs.length > 0)
    .sort((left, right) => right[1].updatedAt - left[1].updatedAt)
    .slice(0, WORKSPACE_MODE_MAX_WORKSPACES);

  const buckets: Record<string, WorkspaceModeBucket> = {};
  for (const [key, bucket] of entries) {
    buckets[key] = bucket;
  }

  return JSON.stringify({
    version: WORKSPACE_MODE_TABS_VERSION,
    userId,
    activeWorkspaceKey:
      store.activeWorkspaceKey && validWorkspaceKey(store.activeWorkspaceKey)
        ? store.activeWorkspaceKey
        : null,
    buckets,
  });
}

export function parseWorkspaceModeStore(
  raw: string | null,
  userId: string,
): WorkspaceModeTabsStore {
  if (!raw || !userId) return emptyWorkspaceModeStore();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyWorkspaceModeStore();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return emptyWorkspaceModeStore();
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.version !== WORKSPACE_MODE_TABS_VERSION ||
    record.userId !== userId ||
    !record.buckets ||
    typeof record.buckets !== 'object' ||
    Array.isArray(record.buckets)
  ) {
    return emptyWorkspaceModeStore();
  }

  const buckets: Record<string, WorkspaceModeBucket> = {};
  let count = 0;
  for (const [key, value] of Object.entries(record.buckets as Record<string, unknown>)) {
    if (count >= WORKSPACE_MODE_MAX_WORKSPACES) break;
    if (!validWorkspaceKey(key)) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const rawBucket = value as Record<string, unknown>;
    const rawTabs = Array.isArray(rawBucket.tabs) ? rawBucket.tabs : [];
    const parsedTabs: WorkspaceModeTabEntry[] = [];
    for (const item of rawTabs) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const tabRec = item as Record<string, unknown>;
      if (!validPart(tabRec.hostId) || !validPart(tabRec.sessionId)) continue;
      parsedTabs.push({
        hostId: tabRec.hostId,
        sessionId: tabRec.sessionId,
        openedAt: safeTimestamp(tabRec.openedAt, 0),
      });
    }
    const tabs = normalizeEntries(parsedTabs);
    const activeSessionKey = resolveActiveKey(
      tabs,
      typeof rawBucket.activeSessionKey === 'string' ? rawBucket.activeSessionKey : null,
    );
    const visited = rawBucket.visited === true || tabs.length > 0;
    if (!visited && tabs.length === 0) continue;
    buckets[key] = {
      tabs,
      activeSessionKey,
      visited,
      updatedAt: safeTimestamp(rawBucket.updatedAt, 0),
    };
    count += 1;
  }

  const requestedActive =
    typeof record.activeWorkspaceKey === 'string' && validWorkspaceKey(record.activeWorkspaceKey)
      ? record.activeWorkspaceKey
      : null;

  return {
    activeWorkspaceKey: requestedActive,
    buckets,
  };
}

export function loadWorkspaceModeStore(
  userId: string,
  storage: KeyValueStore = desktopBridge.storage,
): WorkspaceModeTabsStore {
  if (!userId) return emptyWorkspaceModeStore();
  try {
    return parseWorkspaceModeStore(storage.getItem(workspaceModeStorageKey(userId)), userId);
  } catch {
    return emptyWorkspaceModeStore();
  }
}

export function saveWorkspaceModeStore(
  userId: string,
  store: WorkspaceModeTabsStore,
  storage: KeyValueStore = desktopBridge.storage,
): void {
  if (!userId) return;
  try {
    storage.setItem(workspaceModeStorageKey(userId), serializeWorkspaceModeStore(store, userId));
  } catch {
    /* ignore storage quota / private mode errors */
  }
}

export interface WorkspaceModeSeedCandidate {
  hostId: string;
  session: SessionSummary;
}

export interface SelectWorkspaceModeOptions {
  maxAutoSeed?: number;
  now?: number;
  /** Optional existing open sessions in this workspace to preserve on first entry. */
  existingOpen?: readonly { hostId: string; sessionId: string }[];
  /** False while initial session index is loading so empty buckets are not locked as visited. */
  sessionsLoaded?: boolean;
}

/**
 * Selects a workspace in Workspace Chat mode.
 * - If this workspace was visited before (or already has saved tabs), restores
 *   its exact remembered tabs and active tab untouched.
 * - On first entry with no remembered tabs, seeds up to `maxAutoSeed` (default 3)
 *   most recently updated active (non-archived) conversations for that workspace,
 *   or leaves an empty bucket if the workspace has no active conversations.
 */
export function selectWorkspaceInMode(
  store: WorkspaceModeTabsStore,
  workspaceKey: string,
  workspaceSessions: readonly WorkspaceModeSeedCandidate[],
  options: SelectWorkspaceModeOptions = {},
): WorkspaceModeTabsStore {
  if (!validWorkspaceKey(workspaceKey)) return store;
  const now = safeTimestamp(options.now, Date.now());
  const existing = store.buckets[workspaceKey];

  if (existing && (existing.visited || existing.tabs.length > 0)) {
    const activeSessionKey = resolveActiveKey(existing.tabs, existing.activeSessionKey);
    return {
      activeWorkspaceKey: workspaceKey,
      buckets: {
        ...store.buckets,
        [workspaceKey]: {
          ...existing,
          activeSessionKey,
          visited: true,
          updatedAt: now,
        },
      },
    };
  }

  const maxAutoSeed = Math.max(
    0,
    Math.min(
      WORKSPACE_MODE_MAX_TABS_PER_WORKSPACE,
      options.maxAutoSeed ?? WORKSPACE_MODE_DEFAULT_AUTO_SEED,
    ),
  );

  const seedEntries: WorkspaceModeTabEntry[] = [];
  const seen = new Set<string>();

  if (options.existingOpen) {
    for (const item of options.existingOpen) {
      if (!validPart(item.hostId) || !validPart(item.sessionId)) continue;
      const key = workspaceModeSessionKey(item.hostId, item.sessionId);
      if (seen.has(key)) continue;
      seen.add(key);
      seedEntries.push({
        hostId: item.hostId,
        sessionId: item.sessionId,
        openedAt: now,
      });
    }
  }

  if (seedEntries.length === 0 && maxAutoSeed > 0) {
    const candidates = workspaceSessions
      .filter((item) => item.session.archived !== true && validPart(item.hostId) && validPart(item.session.id))
      .slice()
      .sort((left, right) => (right.session.updatedAt ?? 0) - (left.session.updatedAt ?? 0))
      .slice(0, maxAutoSeed);

    candidates.forEach((item, index) => {
      const key = workspaceModeSessionKey(item.hostId, item.session.id);
      if (seen.has(key)) return;
      seen.add(key);
      seedEntries.push({
        hostId: item.hostId,
        sessionId: item.session.id,
        // Give the newest session the highest openedAt so it becomes active by default.
        openedAt: now - index,
      });
    });
  }

  const tabs = normalizeEntries(seedEntries);
  const firstTab = tabs[0];
  const activeSessionKey = firstTab
    ? workspaceModeSessionKey(firstTab.hostId, firstTab.sessionId)
    : null;
  const visited = tabs.length > 0 || options.sessionsLoaded !== false;

  return {
    activeWorkspaceKey: workspaceKey,
    buckets: {
      ...store.buckets,
      [workspaceKey]: {
        tabs,
        activeSessionKey,
        visited,
        updatedAt: now,
      },
    },
  };
}

/**
 * Opens (or focuses if already open) a session tab inside the given workspace's
 * remembered tab bucket, switching activeWorkspaceKey to that workspace.
 */
export function openSessionInWorkspaceMode(
  store: WorkspaceModeTabsStore,
  workspaceKey: string,
  hostId: string,
  sessionId: string,
  now = Date.now(),
): WorkspaceModeTabsStore {
  if (!validWorkspaceKey(workspaceKey) || !validPart(hostId) || !validPart(sessionId)) {
    return store;
  }
  const at = safeTimestamp(now, Date.now());
  const bucket = store.buckets[workspaceKey] ?? emptyWorkspaceModeBucket();
  const key = workspaceModeSessionKey(hostId, sessionId);
  const exists = bucket.tabs.some(
    (entry) => workspaceModeSessionKey(entry.hostId, entry.sessionId) === key,
  );
  const nextTabs = exists
    ? bucket.tabs.map((entry) =>
        workspaceModeSessionKey(entry.hostId, entry.sessionId) === key
          ? { ...entry, openedAt: at }
          : entry,
      )
    : normalizeEntries([...bucket.tabs, { hostId, sessionId, openedAt: at }]);

  return {
    activeWorkspaceKey: workspaceKey,
    buckets: {
      ...store.buckets,
      [workspaceKey]: {
        tabs: nextTabs,
        activeSessionKey: key,
        visited: true,
        updatedAt: at,
      },
    },
  };
}

/**
 * Closes a single session tab from a workspace bucket, falling back to an
 * adjacent or most recently active remaining tab.
 */
export function closeSessionInWorkspaceMode(
  store: WorkspaceModeTabsStore,
  workspaceKey: string,
  hostId: string,
  sessionId: string,
  now = Date.now(),
): WorkspaceModeTabsStore {
  if (!validWorkspaceKey(workspaceKey)) return store;
  const bucket = store.buckets[workspaceKey];
  if (!bucket) return store;
  const key = workspaceModeSessionKey(hostId, sessionId);
  const idx = bucket.tabs.findIndex(
    (entry) => workspaceModeSessionKey(entry.hostId, entry.sessionId) === key,
  );
  if (idx < 0) return store;

  const nextTabs = bucket.tabs.filter((_, index) => index !== idx);
  let nextActive = bucket.activeSessionKey;
  if (nextActive === key) {
    const neighbor = nextTabs[Math.min(idx, nextTabs.length - 1)] ?? null;
    nextActive = neighbor ? workspaceModeSessionKey(neighbor.hostId, neighbor.sessionId) : null;
  } else {
    nextActive = resolveActiveKey(nextTabs, nextActive);
  }

  return {
    ...store,
    buckets: {
      ...store.buckets,
      [workspaceKey]: {
        tabs: nextTabs,
        activeSessionKey: nextActive,
        visited: true,
        updatedAt: safeTimestamp(now, Date.now()),
      },
    },
  };
}

/**
 * Closes all session tabs in a workspace bucket except the kept session.
 */
export function closeOtherSessionsInWorkspaceMode(
  store: WorkspaceModeTabsStore,
  workspaceKey: string,
  keepHostId: string,
  keepSessionId: string,
  now = Date.now(),
): WorkspaceModeTabsStore {
  if (!validWorkspaceKey(workspaceKey)) return store;
  const bucket = store.buckets[workspaceKey];
  if (!bucket) return store;
  const keepKey = workspaceModeSessionKey(keepHostId, keepSessionId);
  const kept = bucket.tabs.filter(
    (entry) => workspaceModeSessionKey(entry.hostId, entry.sessionId) === keepKey,
  );
  if (kept.length === bucket.tabs.length) return store;

  return {
    ...store,
    buckets: {
      ...store.buckets,
      [workspaceKey]: {
        tabs: kept,
        activeSessionKey: kept.length > 0 ? keepKey : null,
        visited: true,
        updatedAt: safeTimestamp(now, Date.now()),
      },
    },
  };
}

/**
 * Returns the remembered open-tab count per workspaceKey (for badges in WorkspaceOnlyRail).
 */
export function openTabCountsByWorkspace(
  store: WorkspaceModeTabsStore,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const [key, bucket] of Object.entries(store.buckets)) {
    if (bucket.tabs.length > 0) {
      counts.set(key, bucket.tabs.length);
    }
  }
  return counts;
}
