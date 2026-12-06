import { desktopBridge } from './desktop';
import {
  DEFAULT_WORKSPACE_KEY,
  WORKSPACE_TABS_MAX_BUCKETS,
  WORKSPACE_TABS_MAX_CLOSED,
  WORKSPACE_TABS_MAX_TOTAL,
  WORKSPACE_TABS_V1_VERSION,
  WORKSPACE_TABS_VERSION,
  bucketOfWorkspace,
  canAppendTab,
  emptyWorkspaceTabsState,
  emptyWorkspaceTabsStore,
  kindCapacity,
  makeAgentTab,
  makeServiceTab,
  makeTerminalTab,
  pushClosed,
  recentLiveTab,
  validWorkspaceKey,
  workspaceKeyFor,
  workspaceTabsStorageKey,
  workspaceTabsV1StorageKey,
  type WorkspaceTab,
  type WorkspaceTabKind,
  type WorkspaceTabsState,
  type WorkspaceTabsStoreState,
} from './workspaceTabs';

function normalizeTab(tab: WorkspaceTab): WorkspaceTab | null {
  const lastActiveAt =
    Number.isFinite(tab.lastActiveAt) && tab.lastActiveAt >= 0 ? tab.lastActiveAt : 0;
  if (tab.kind === 'agent') return makeAgentTab(tab.hostId, tab.sessionId, lastActiveAt);
  if (tab.kind === 'terminal') return makeTerminalTab(tab.hostId, tab.sessionId, lastActiveAt);
  return makeServiceTab(tab.hostId, tab.serviceId, lastActiveAt);
}

function trimOpenTabs(tabs: readonly WorkspaceTab[]): WorkspaceTab[] {
  const counts: Record<WorkspaceTabKind, number> = { agent: 0, terminal: 0, service: 0 };
  const keep = new Set<string>();
  let total = 0;
  for (let index = tabs.length - 1; index >= 0; index -= 1) {
    const tab = tabs[index];
    if (!tab) continue;
    if (total >= WORKSPACE_TABS_MAX_TOTAL) break;
    if (counts[tab.kind] >= kindCapacity(tab.kind)) continue;
    counts[tab.kind] += 1;
    total += 1;
    keep.add(tab.id);
  }
  return tabs.filter((tab) => keep.has(tab.id));
}

function normalizeTabs(
  values: readonly WorkspaceTab[],
  excludedIds: ReadonlySet<string> = new Set(),
): WorkspaceTab[] {
  const seen = new Set<string>();
  const normalized: WorkspaceTab[] = [];
  for (const value of values) {
    const tab = normalizeTab(value);
    if (!tab || excludedIds.has(tab.id) || seen.has(tab.id)) continue;
    seen.add(tab.id);
    normalized.push(tab);
  }
  return normalized;
}

function persistedTab(tab: WorkspaceTab): Record<string, unknown> {
  if (tab.kind === 'agent') {
    return {
      id: tab.id,
      kind: tab.kind,
      hostId: tab.hostId,
      sessionId: tab.sessionId,
      lastActiveAt: tab.lastActiveAt,
    };
  }
  if (tab.kind === 'terminal') {
    return {
      id: tab.id,
      kind: tab.kind,
      hostId: tab.hostId,
      sessionId: tab.sessionId,
      lastActiveAt: tab.lastActiveAt,
    };
  }
  return {
    id: tab.id,
    kind: tab.kind,
    hostId: tab.hostId,
    serviceId: tab.serviceId,
    lastActiveAt: tab.lastActiveAt,
  };
}

function persistedBucket(state: WorkspaceTabsState): {
  activeId: string | null;
  tabs: Record<string, unknown>[];
  closed: Record<string, unknown>[];
} {
  const tabs = trimOpenTabs(normalizeTabs(state.tabs));
  const openIds = new Set(tabs.map((tab) => tab.id));
  const closed = normalizeTabs(state.closed, openIds).slice(-WORKSPACE_TABS_MAX_CLOSED);
  const requestedActive =
    state.activeId && tabs.some((tab) => tab.id === state.activeId) ? state.activeId : null;
  const activeId = requestedActive ?? recentLiveTab(tabs, {})?.id ?? null;
  return {
    activeId,
    tabs: tabs.map(persistedTab),
    closed: closed.map(persistedTab),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readPersistedTab(value: unknown): WorkspaceTab | null {
  const record = asRecord(value);
  if (!record) return null;
  const kind = record.kind;
  if (kind !== 'agent' && kind !== 'terminal' && kind !== 'service') return null;
  const hostId = record.hostId;
  const touch = record.lastActiveAt;
  const lastActiveAt =
    typeof touch === 'number' && Number.isFinite(touch) && touch >= 0 ? touch : 0;
  if (kind === 'service') {
    const tab = makeServiceTab(
      typeof hostId === 'string' ? hostId : '',
      typeof record.serviceId === 'string' ? record.serviceId : '',
      lastActiveAt,
    );
    return tab && record.id === tab.id ? tab : null;
  }
  const tab =
    kind === 'agent'
      ? makeAgentTab(
          typeof hostId === 'string' ? hostId : '',
          typeof record.sessionId === 'string' ? record.sessionId : '',
          lastActiveAt,
        )
      : makeTerminalTab(
          typeof hostId === 'string' ? hostId : '',
          typeof record.sessionId === 'string' ? record.sessionId : '',
          lastActiveAt,
        );
  return tab && record.id === tab.id ? tab : null;
}

function readPersistedBucket(record: Record<string, unknown>): WorkspaceTabsState | null {
  if (!Array.isArray(record.tabs)) return null;
  const seen = new Set<string>();
  const parsedTabs: WorkspaceTab[] = [];
  for (const value of record.tabs) {
    const tab = readPersistedTab(value);
    if (!tab || seen.has(tab.id)) continue;
    seen.add(tab.id);
    parsedTabs.push(tab);
  }
  const tabs = trimOpenTabs(parsedTabs);
  const openIds = new Set(tabs.map((tab) => tab.id));

  const seenClosed = new Set<string>();
  const parsedClosed: WorkspaceTab[] = [];
  if (Array.isArray(record.closed)) {
    for (const value of record.closed) {
      const tab = readPersistedTab(value);
      if (!tab || openIds.has(tab.id) || seenClosed.has(tab.id)) continue;
      seenClosed.add(tab.id);
      parsedClosed.push(tab);
    }
  }
  const closed = parsedClosed.slice(-WORKSPACE_TABS_MAX_CLOSED);
  const requestedActive =
    typeof record.activeId === 'string' && tabs.some((tab) => tab.id === record.activeId)
      ? record.activeId
      : null;
  const activeId = requestedActive ?? recentLiveTab(tabs, {})?.id ?? null;
  return { tabs, activeId, closed };
}

function bucketRecency(bucket: WorkspaceTabsState): number {
  let max = -1;
  for (const tab of bucket.tabs) {
    if (tab.lastActiveAt > max) max = tab.lastActiveAt;
  }
  for (const tab of bucket.closed) {
    if (tab.lastActiveAt > max) max = tab.lastActiveAt;
  }
  return max;
}

/**
 * Persist only tab identity and touch recency grouped by workspaceKey.
 * Terminal runtime IDs, preview URLs, tokens, model values, drafts, and scroll
 * positions are never part of this schema.
 */
export function serializeWorkspaceTabsStore(
  store: WorkspaceTabsStoreState,
  userId: string,
): string {
  const entries = Object.entries(store.buckets)
    .filter(([key]) => validWorkspaceKey(key))
    .map(([key, state]) => [key, persistedBucket(state), bucketRecency(state)] as const)
    .filter(([, bucket]) => bucket.tabs.length > 0 || bucket.closed.length > 0);

  entries.sort((left, right) => right[2] - left[2]);
  const kept = entries.slice(0, WORKSPACE_TABS_MAX_BUCKETS);
  const buckets: Record<string, ReturnType<typeof persistedBucket>> = {};
  for (const [key, bucket] of kept) {
    buckets[key] = bucket;
  }
  const activeWorkspaceKey =
    store.activeWorkspaceKey && validWorkspaceKey(store.activeWorkspaceKey)
      ? store.activeWorkspaceKey
      : null;

  return JSON.stringify({
    version: WORKSPACE_TABS_VERSION,
    userId,
    activeWorkspaceKey,
    buckets,
  });
}

/**
 * Parse a v2 bucketed payload. Unknown fields are ignored, the userId must
 * match, and malformed, duplicate, oversized, or over-capacity entries are
 * discarded.
 */
export function parseWorkspaceTabsStore(
  raw: string | null,
  userId: string,
): WorkspaceTabsStoreState {
  if (!raw) return emptyWorkspaceTabsStore();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyWorkspaceTabsStore();
  }
  const record = asRecord(parsed);
  if (
    !record ||
    record.version !== WORKSPACE_TABS_VERSION ||
    record.userId !== userId
  ) {
    return emptyWorkspaceTabsStore();
  }
  const rawBuckets = asRecord(record.buckets);
  if (!rawBuckets) return emptyWorkspaceTabsStore();

  const buckets: Record<string, WorkspaceTabsState> = {};
  let count = 0;
  for (const [key, value] of Object.entries(rawBuckets)) {
    if (count >= WORKSPACE_TABS_MAX_BUCKETS) break;
    if (!validWorkspaceKey(key)) continue;
    const bucketRecord = asRecord(value);
    if (!bucketRecord) continue;
    const bucket = readPersistedBucket(bucketRecord);
    if (!bucket || (bucket.tabs.length === 0 && bucket.closed.length === 0)) continue;
    buckets[key] = bucket;
    count += 1;
  }

  const requestedWorkspace =
    typeof record.activeWorkspaceKey === 'string' &&
    validWorkspaceKey(record.activeWorkspaceKey)
      ? record.activeWorkspaceKey
      : null;

  const requestedHasOpenTabs =
    requestedWorkspace !== null && (buckets[requestedWorkspace]?.tabs.length ?? 0) > 0;
  let activeWorkspaceKey = requestedWorkspace;
  if (!requestedHasOpenTabs) {
    let bestKey: string | null = null;
    let bestRecency = -1;
    for (const [key, bucket] of Object.entries(buckets)) {
      if (bucket.tabs.length === 0) continue;
      const recency = bucketRecency(bucket);
      if (recency >= bestRecency) {
        bestRecency = recency;
        bestKey = key;
      }
    }
    if (bestKey) activeWorkspaceKey = bestKey;
  }

  return {
    activeWorkspaceKey,
    buckets,
  };
}

/**
 * Parse a legacy v1 flat payload. Used for lossless v1 -> v2 migration.
 */
export function parseWorkspaceTabsV1(raw: string | null, userId: string): WorkspaceTabsState {
  if (!raw) return emptyWorkspaceTabsState();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyWorkspaceTabsState();
  }
  const record = asRecord(parsed);
  if (
    !record ||
    record.version !== WORKSPACE_TABS_V1_VERSION ||
    record.userId !== userId
  ) {
    return emptyWorkspaceTabsState();
  }
  return readPersistedBucket(record) ?? emptyWorkspaceTabsState();
}

/**
 * Losslessly migrates a v1 flat WorkspaceTabsState into v2 workspace-scoped
 * buckets using each tab's resolved workspaceKey (falling back to
 * `${hostId}::__ungrouped__`, or `__default__` when hostId is absent).
 */
export function migrateV1WorkspaceTabs(
  v1State: WorkspaceTabsState,
  resolveKey?: (tab: WorkspaceTab) => string | null | undefined,
): WorkspaceTabsStoreState {
  if (v1State.tabs.length === 0 && v1State.closed.length === 0) {
    return emptyWorkspaceTabsStore();
  }
  const buckets: Record<string, WorkspaceTabsState> = {};
  let activeWorkspaceKey: string | null = null;
  let newestFallbackKey: string | null = null;
  let newestFallbackAt = -1;

  const targetKeyFor = (tab: WorkspaceTab): string => {
    const resolved = resolveKey?.(tab);
    if (resolved && validWorkspaceKey(resolved)) return resolved;
    return workspaceKeyFor(tab.hostId, null);
  };

  for (const rawTab of v1State.tabs) {
    const tab = normalizeTab(rawTab);
    if (!tab) continue;
    const key = targetKeyFor(tab);
    const current = buckets[key] ?? emptyWorkspaceTabsState();
    if (!current.tabs.some((entry) => entry.id === tab.id) && canAppendTab(current.tabs, tab)) {
      current.tabs = [...current.tabs, tab];
      if (v1State.activeId === tab.id) {
        current.activeId = tab.id;
        activeWorkspaceKey = key;
      }
      if (tab.lastActiveAt >= newestFallbackAt) {
        newestFallbackAt = tab.lastActiveAt;
        newestFallbackKey = key;
      }
      buckets[key] = current;
    }
  }

  for (const rawTab of v1State.closed) {
    const tab = normalizeTab(rawTab);
    if (!tab) continue;
    const key = targetKeyFor(tab);
    const current = buckets[key] ?? emptyWorkspaceTabsState();
    if (
      current.tabs.some((entry) => entry.id === tab.id) ||
      current.closed.some((entry) => entry.id === tab.id)
    ) {
      continue;
    }
    current.closed = pushClosed(current.closed, tab);
    buckets[key] = current;
  }

  for (const bucket of Object.values(buckets)) {
    if (!bucket.activeId || !bucket.tabs.some((tab) => tab.id === bucket.activeId)) {
      bucket.activeId = recentLiveTab(bucket.tabs, {})?.id ?? null;
    }
  }

  return {
    activeWorkspaceKey: activeWorkspaceKey ?? newestFallbackKey,
    buckets,
  };
}

export interface LoadedWorkspaceTabsStore {
  store: WorkspaceTabsStoreState;
  source: 'v2' | 'v1' | 'empty';
  rawV1: WorkspaceTabsState | null;
}

export function loadWorkspaceTabsStore(
  userId: string,
  resolveKey?: (tab: WorkspaceTab) => string | null | undefined,
): LoadedWorkspaceTabsStore {
  if (!userId) {
    return { store: emptyWorkspaceTabsStore(), source: 'empty', rawV1: null };
  }
  try {
    const rawV2 = desktopBridge.storage.getItem(workspaceTabsStorageKey(userId));
    if (rawV2 !== null) {
      return {
        store: parseWorkspaceTabsStore(rawV2, userId),
        source: 'v2',
        rawV1: null,
      };
    }
    const rawV1String = desktopBridge.storage.getItem(workspaceTabsV1StorageKey(userId));
    if (rawV1String !== null) {
      const parsedV1 = parseWorkspaceTabsV1(rawV1String, userId);
      if (parsedV1.tabs.length > 0 || parsedV1.closed.length > 0) {
        return {
          store: migrateV1WorkspaceTabs(parsedV1, resolveKey),
          source: 'v1',
          rawV1: parsedV1,
        };
      }
    }
    return { store: emptyWorkspaceTabsStore(), source: 'empty', rawV1: null };
  } catch {
    return { store: emptyWorkspaceTabsStore(), source: 'empty', rawV1: null };
  }
}

export function saveWorkspaceTabsStore(
  userId: string,
  store: WorkspaceTabsStoreState,
): void {
  if (!userId) return;
  try {
    desktopBridge.storage.setItem(
      workspaceTabsStorageKey(userId),
      serializeWorkspaceTabsStore(store, userId),
    );
  } catch {
    /* Private mode must not break the console. */
  }
}

/**
 * Single-bucket serialization helper retained for unit tests and targeted callers.
 * Emits a v2 store containing the default bucket.
 */
export function serializeWorkspaceTabs(state: WorkspaceTabsState, userId: string): string {
  return serializeWorkspaceTabsStore(
    {
      activeWorkspaceKey: DEFAULT_WORKSPACE_KEY,
      buckets: { [DEFAULT_WORKSPACE_KEY]: state },
    },
    userId,
  );
}

/**
 * Parses either a v2 payload (returning its active/default bucket) or a legacy
 * v1 flat payload.
 */
export function parseWorkspaceTabs(raw: string | null, userId: string): WorkspaceTabsState {
  if (!raw) return emptyWorkspaceTabsState();
  const store = parseWorkspaceTabsStore(raw, userId);
  const bucketKeys = Object.keys(store.buckets);
  if (bucketKeys.length > 0) {
    const key =
      (store.activeWorkspaceKey && store.buckets[store.activeWorkspaceKey]
        ? store.activeWorkspaceKey
        : null) ?? bucketKeys[0];
    return key ? store.buckets[key] ?? emptyWorkspaceTabsState() : emptyWorkspaceTabsState();
  }
  return parseWorkspaceTabsV1(raw, userId);
}

export function loadWorkspaceTabs(userId: string): WorkspaceTabsState {
  const loaded = loadWorkspaceTabsStore(userId);
  return bucketOfWorkspace(
    loaded.store,
    loaded.store.activeWorkspaceKey ?? Object.keys(loaded.store.buckets)[0] ?? null,
  );
}

export function saveWorkspaceTabs(userId: string, state: WorkspaceTabsState): void {
  saveWorkspaceTabsStore(userId, {
    activeWorkspaceKey: DEFAULT_WORKSPACE_KEY,
    buckets: { [DEFAULT_WORKSPACE_KEY]: state },
  });
}
