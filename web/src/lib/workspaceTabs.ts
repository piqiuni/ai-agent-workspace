import type { Host, ServiceInfo, SessionSummary, Workspace } from './api';

export const WORKSPACE_TABS_V1_VERSION = 1;
export const WORKSPACE_TABS_VERSION = 2;
export const WORKSPACE_TABS_V1_STORAGE_PREFIX = 'codex.prefs.workspaceTabs.v1';
export const WORKSPACE_TABS_STORAGE_PREFIX = 'codex.prefs.workspaceTabs.v2';
export const WORKSPACE_TABS_SAVE_DEBOUNCE_MS = 150;
export const WORKSPACE_TABS_MAX_BUCKETS = 64;
export const WORKSPACE_TABS_MAX_TOTAL = 36;
export const WORKSPACE_TABS_MAX_AGENT = 24;
export const WORKSPACE_TABS_MAX_TERMINAL = 6;
export const WORKSPACE_TABS_MAX_SERVICE = 6;
export const WORKSPACE_TABS_MAX_CLOSED = 12;
export const WORKSPACE_TABS_MAX_ID_CHARS = 512;
export const WORKSPACE_TABS_MAX_PART_CHARS = 160;
export const UNGROUPED_WORKSPACE_CWD = '__ungrouped__';
export const DEFAULT_WORKSPACE_KEY = '__default__';

export type WorkspaceTabKind = 'agent' | 'terminal' | 'service';

interface WorkspaceTabBase {
  id: string;
  kind: WorkspaceTabKind;
  hostId: string;
  /** Monotonic user-touch timestamp used only for active fallback. */
  lastActiveAt: number;
}

export interface AgentWorkspaceTab extends WorkspaceTabBase {
  kind: 'agent';
  sessionId: string;
}

export interface TerminalWorkspaceTab extends WorkspaceTabBase {
  kind: 'terminal';
  sessionId: string;
}

export interface ServiceWorkspaceTab extends WorkspaceTabBase {
  kind: 'service';
  serviceId: string;
}

export type WorkspaceTab = AgentWorkspaceTab | TerminalWorkspaceTab | ServiceWorkspaceTab;

export interface WorkspaceTabsState {
  /** Open tabs in stable presentation order, oldest first. */
  tabs: WorkspaceTab[];
  activeId: string | null;
  /** Recently closed tabs, oldest first. Limited to WORKSPACE_TABS_MAX_CLOSED. */
  closed: WorkspaceTab[];
}

export interface WorkspaceTabsStoreState {
  /** Currently selected Paseo workspace key (`${hostId}::${normalizedCwd}`). */
  activeWorkspaceKey: string | null;
  /** Per-workspace isolated tab buckets. */
  buckets: Record<string, WorkspaceTabsState>;
}

export type WorkspaceTabsAction =
  | {
      type: 'openAgent';
      hostId: string;
      sessionId: string;
      at?: number;
    }
  | {
      type: 'rebindAgent';
      hostId: string;
      fromSessionId: string;
      toSessionId: string;
      at?: number;
    }
  | {
      type: 'openTerminal';
      hostId: string;
      sessionId: string;
      at?: number;
    }
  | {
      type: 'openService';
      hostId: string;
      serviceId: string;
      at?: number;
    }
  | { type: 'select'; id: string }
  | { type: 'close'; id?: string }
  | { type: 'cycle'; direction: 1 | -1; at?: number }
  | { type: 'reopen'; id?: string; at?: number }
  | { type: 'touch'; id: string; at?: number }
  | { type: 'deactivate' };

export type WorkspaceTabsStoreAction =
  | {
      type: 'selectWorkspace';
      workspaceKey: string | null;
      autoOpenAgent?: { hostId: string; sessionId: string; at?: number } | null;
    }
  | {
      type: 'openAgent';
      workspaceKey: string;
      hostId: string;
      sessionId: string;
      at?: number;
    }
  | {
      type: 'rebindAgent';
      workspaceKey?: string | null;
      hostId: string;
      fromSessionId: string;
      toSessionId: string;
      at?: number;
    }
  | {
      type: 'openTerminal';
      workspaceKey: string;
      hostId: string;
      sessionId: string;
      at?: number;
    }
  | {
      type: 'openService';
      workspaceKey: string;
      hostId: string;
      serviceId: string;
      at?: number;
    }
  | {
      type: 'bucket';
      workspaceKey?: string | null;
      action: WorkspaceTabsAction;
    };

export type WorkspaceTabValidity =
  | 'live'
  | 'archived'
  | 'missing'
  | 'host_disabled'
  | 'service_missing';

export type WorkspaceTabValidityMap = Readonly<Record<string, WorkspaceTabValidity>>;

export interface WorkspaceTabView {
  tab: WorkspaceTab;
  validity: WorkspaceTabValidity;
  dormant: boolean;
}

export interface WorkspaceTabValiditySources {
  /** Omit while Hosts are loading; omitted inventory means "not yet known". */
  hosts?: readonly Host[];
  /** Either a flat index or the ConsoleView host-keyed index. */
  sessions?: readonly SessionSummary[] | ReadonlyMap<string, readonly SessionSummary[]>;
  services?: readonly ServiceInfo[];
}

export interface ParsedWorkspaceKey {
  hostId: string;
  normalizedCwd: string | null;
}

/**
 * Normalizes local and remote filesystem paths for stable workspace bucketing:
 * backslashes become forward slashes, trailing slashes are stripped (except
 * POSIX root `/`), and Windows drive / UNC paths are lowercased.
 */
export function normalizeWorkspacePath(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return '';
  const slashed = trimmed.replace(/\\/g, '/');
  if (/^\/+$/.test(slashed)) return '/';
  const prefix = slashed.startsWith('//') ? '//' : slashed.startsWith('/') ? '/' : '';
  const rest = slashed.slice(prefix.length).replace(/\/+/g, '/').replace(/\/+$/, '');
  const collapsed = `${prefix}${rest}`;
  if (!collapsed) return prefix === '/' ? '/' : '';
  return /^[A-Za-z]:(?:\/|$)/.test(collapsed) || collapsed.startsWith('//')
    ? collapsed.toLowerCase()
    : collapsed;
}

export function workspaceKeyFor(
  hostId: string | null | undefined,
  cwd?: string | null,
): string {
  const cleanHost = (hostId ?? '').trim();
  if (!cleanHost) return DEFAULT_WORKSPACE_KEY;
  const normalized = normalizeWorkspacePath(cwd);
  return `${cleanHost}::${normalized || UNGROUPED_WORKSPACE_CWD}`;
}

export function parseWorkspaceKey(key: string | null | undefined): ParsedWorkspaceKey | null {
  if (!key || key === DEFAULT_WORKSPACE_KEY) return null;
  const separator = key.indexOf('::');
  if (separator <= 0 || separator >= key.length - 2) return null;
  const hostId = key.slice(0, separator);
  const rawCwd = key.slice(separator + 2);
  if (!validTabPart(hostId) || !rawCwd) return null;
  return {
    hostId,
    normalizedCwd: rawCwd === UNGROUPED_WORKSPACE_CWD ? null : rawCwd,
  };
}

/**
 * Resolves the canonical workspaceKey for a session on a Host. When the session
 * lives inside (or matches) a managed Workspace on that Host, it maps to that
 * Workspace's root key (longest matching root wins, distinguishing Git
 * worktrees cleanly). Otherwise it falls back to the session's own normalized
 * cwd or `${hostId}::__ungrouped__`.
 */
export function resolveWorkspaceKeyForSession(
  hostId: string,
  cwd: string | null | undefined,
  managedWorkspaces: readonly Pick<Workspace, 'id' | 'hostId' | 'cwd'>[] = [],
  sessionWorkspaceId?: string | null,
): string {
  if (sessionWorkspaceId) {
    const byId = managedWorkspaces.find(
      (workspace) => workspace.hostId === hostId && workspace.id === sessionWorkspaceId,
    );
    if (byId) return workspaceKeyFor(hostId, byId.cwd);
  }
  const normalizedCwd = normalizeWorkspacePath(cwd);
  if (!normalizedCwd) return workspaceKeyFor(hostId, null);

  let bestRoot: string | null = null;
  for (const workspace of managedWorkspaces) {
    if (workspace.hostId !== hostId) continue;
    const normalizedRoot = normalizeWorkspacePath(workspace.cwd);
    if (!normalizedRoot) continue;
    const matches =
      normalizedCwd === normalizedRoot ||
      (normalizedRoot === '/'
        ? normalizedCwd.startsWith('/')
        : normalizedCwd.startsWith(`${normalizedRoot}/`));
    if (matches && (!bestRoot || normalizedRoot.length > bestRoot.length)) {
      bestRoot = normalizedRoot;
    }
  }
  return workspaceKeyFor(hostId, bestRoot ?? normalizedCwd);
}

export function emptyWorkspaceTabsState(): WorkspaceTabsState {
  return { tabs: [], activeId: null, closed: [] };
}

export function emptyWorkspaceTabsStore(): WorkspaceTabsStoreState {
  return { activeWorkspaceKey: null, buckets: {} };
}

export function workspaceTabsStorageKey(userId: string): string {
  return `${WORKSPACE_TABS_STORAGE_PREFIX}.${userId}`;
}

export function workspaceTabsV1StorageKey(userId: string): string {
  return `${WORKSPACE_TABS_V1_STORAGE_PREFIX}.${userId}`;
}

export function canonicalAgentTabId(hostId: string, sessionId: string): string {
  return `agent:${encodeURIComponent(hostId)}:${encodeURIComponent(sessionId)}`;
}

export function canonicalTerminalTabId(hostId: string, sessionId: string): string {
  return `terminal:${encodeURIComponent(hostId)}:${encodeURIComponent(sessionId)}`;
}

export function canonicalServiceTabId(hostId: string, serviceId: string): string {
  return `service:${encodeURIComponent(hostId)}:${encodeURIComponent(serviceId)}`;
}

export interface ParsedWorkspaceTabId {
  kind: WorkspaceTabKind;
  hostId: string;
  entityId: string;
}

/** Parse only canonical IDs produced by the helpers above. */
export function parseWorkspaceTabId(id: string): ParsedWorkspaceTabId | null {
  const first = id.indexOf(':');
  const second = id.indexOf(':', first + 1);
  if (first < 1 || second <= first + 1 || second >= id.length - 1) return null;
  const kind = id.slice(0, first);
  if (kind !== 'agent' && kind !== 'terminal' && kind !== 'service') return null;
  try {
    const hostId = decodeURIComponent(id.slice(first + 1, second));
    const entityId = decodeURIComponent(id.slice(second + 1));
    if (!validTabPart(hostId) || !validTabPart(entityId)) return null;
    const canonical =
      kind === 'service'
        ? canonicalServiceTabId(hostId, entityId)
        : kind === 'terminal'
          ? canonicalTerminalTabId(hostId, entityId)
          : canonicalAgentTabId(hostId, entityId);
    if (canonical !== id || canonical.length > WORKSPACE_TABS_MAX_ID_CHARS) return null;
    return { kind, hostId, entityId };
  } catch {
    return null;
  }
}

function validTabPart(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= WORKSPACE_TABS_MAX_PART_CHARS &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

export function validWorkspaceKey(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > WORKSPACE_TABS_MAX_ID_CHARS ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return false;
  }
  return value === DEFAULT_WORKSPACE_KEY || parseWorkspaceKey(value) !== null;
}

function actionTime(at: number | undefined): number {
  return typeof at === 'number' && Number.isFinite(at) && at >= 0 ? at : Date.now();
}

export function makeAgentTab(hostId: string, sessionId: string, lastActiveAt: number): AgentWorkspaceTab | null {
  if (!validTabPart(hostId) || !validTabPart(sessionId)) return null;
  const id = canonicalAgentTabId(hostId, sessionId);
  if (id.length > WORKSPACE_TABS_MAX_ID_CHARS) return null;
  return { id, kind: 'agent', hostId, sessionId, lastActiveAt };
}

export function makeTerminalTab(
  hostId: string,
  sessionId: string,
  lastActiveAt: number,
): TerminalWorkspaceTab | null {
  if (!validTabPart(hostId) || !validTabPart(sessionId)) return null;
  const id = canonicalTerminalTabId(hostId, sessionId);
  if (id.length > WORKSPACE_TABS_MAX_ID_CHARS) return null;
  return { id, kind: 'terminal', hostId, sessionId, lastActiveAt };
}

export function makeServiceTab(
  hostId: string,
  serviceId: string,
  lastActiveAt: number,
): ServiceWorkspaceTab | null {
  if (!validTabPart(hostId) || !validTabPart(serviceId)) return null;
  const id = canonicalServiceTabId(hostId, serviceId);
  if (id.length > WORKSPACE_TABS_MAX_ID_CHARS) return null;
  return { id, kind: 'service', hostId, serviceId, lastActiveAt };
}

export function kindCapacity(kind: WorkspaceTabKind): number {
  if (kind === 'agent') return WORKSPACE_TABS_MAX_AGENT;
  if (kind === 'terminal') return WORKSPACE_TABS_MAX_TERMINAL;
  return WORKSPACE_TABS_MAX_SERVICE;
}

export function canAppendTab(tabs: readonly WorkspaceTab[], tab: WorkspaceTab): boolean {
  if (tabs.length >= WORKSPACE_TABS_MAX_TOTAL) return false;
  const count = tabs.filter((entry) => entry.kind === tab.kind).length;
  return count < kindCapacity(tab.kind);
}

function withoutId(tabs: readonly WorkspaceTab[], id: string): WorkspaceTab[] {
  return tabs.filter((tab) => tab.id !== id);
}

export function pushClosed(closed: readonly WorkspaceTab[], tab: WorkspaceTab): WorkspaceTab[] {
  return [...withoutId(closed, tab.id), tab].slice(-WORKSPACE_TABS_MAX_CLOSED);
}

function isLive(tab: WorkspaceTab, validity: WorkspaceTabValidityMap): boolean {
  return (validity[tab.id] ?? 'live') === 'live';
}

export function recentLiveTab(
  tabs: readonly WorkspaceTab[],
  validity: WorkspaceTabValidityMap,
): WorkspaceTab | null {
  let recent: WorkspaceTab | null = null;
  for (const tab of tabs) {
    if (!isLive(tab, validity)) continue;
    if (!recent || tab.lastActiveAt >= recent.lastActiveAt) recent = tab;
  }
  return recent;
}

/**
 * Active validity is deliberately presented separately from the requested
 * activeId. A selected tab that later becomes archived/missing remains in
 * history, while the UI falls back to the most recently touched live tab.
 */
export function activeWorkspaceTabId(
  state: WorkspaceTabsState,
  validity: WorkspaceTabValidityMap = {},
  allowDormantTabIds?: ReadonlySet<string>,
): string | null {
  if (!state.activeId) return null;
  const active = state.tabs.find((tab) => tab.id === state.activeId);
  if (
    active &&
    (isLive(active, validity) ||
      (allowDormantTabIds?.has(active.id) === true && validity[active.id] !== 'host_disabled'))
  ) {
    return active.id;
  }
  return recentLiveTab(state.tabs, validity)?.id ?? null;
}

function openTab(state: WorkspaceTabsState, tab: WorkspaceTab | null): WorkspaceTabsState {
  if (!tab) return state;
  const closed = withoutId(state.closed, tab.id);
  if (state.tabs.some((entry) => entry.id === tab.id)) {
    return { ...state, tabs: state.tabs.map((e) => (e.id === tab.id ? { ...e, lastActiveAt: tab.lastActiveAt } : e)), activeId: tab.id, closed };
  }
  let nextTabs = state.tabs;
  let nextClosed = closed;
  while (!canAppendTab(nextTabs, tab)) {
    const sameKind = nextTabs.filter((e) => e.kind === tab.kind && e.id !== state.activeId);
    const kindFull = nextTabs.filter((e) => e.kind === tab.kind).length >= kindCapacity(tab.kind);
    const pool = kindFull ? sameKind : (sameKind.length > 0 ? sameKind : nextTabs.filter((e) => e.id !== state.activeId));
    if (pool.length === 0) return state;
    const victim = pool.reduce((old, cur) => (cur.lastActiveAt < old.lastActiveAt ? cur : old));
    nextTabs = withoutId(nextTabs, victim.id);
    nextClosed = pushClosed(nextClosed, victim);
  }
  return { ...state, tabs: [...nextTabs, tab], activeId: tab.id, closed: nextClosed };
}

export function reduceWorkspaceTabs(
  state: WorkspaceTabsState,
  action: WorkspaceTabsAction,
  validity: WorkspaceTabValidityMap = {},
): WorkspaceTabsState {
  const at = actionTime('at' in action ? action.at : undefined);
  switch (action.type) {
    case 'openAgent':
      return openTab(state, makeAgentTab(action.hostId, action.sessionId, at));
    case 'rebindAgent': {
      const nextTab = makeAgentTab(action.hostId, action.toSessionId, at);
      if (!nextTab) return state;
      const fromId = canonicalAgentTabId(action.hostId, action.fromSessionId);
      const hadFrom = state.tabs.some((tab) => tab.id === fromId);
      if (!hadFrom) return openTab(state, nextTab);
      const hasTo = state.tabs.some((tab) => tab.id === nextTab.id && tab.id !== fromId);
      const nextTabs = hasTo
        ? state.tabs.filter((t) => t.id !== fromId).map((t) => (t.id === nextTab.id ? nextTab : t))
        : state.tabs.map((tab) => (tab.id === fromId ? nextTab : tab));
      return {
        ...state,
        tabs: nextTabs,
        activeId: state.activeId === fromId || state.activeId === nextTab.id ? nextTab.id : state.activeId,
        closed: withoutId(withoutId(state.closed, fromId), nextTab.id),
      };
    }
    case 'openTerminal':
      return openTab(state, makeTerminalTab(action.hostId, action.sessionId, at));
    case 'openService':
      return openTab(state, makeServiceTab(action.hostId, action.serviceId, at));
    case 'select':
      return state.tabs.some((tab) => tab.id === action.id)
        ? { ...state, activeId: action.id }
        : state;
    case 'close': {
      const id = action.id ?? state.activeId;
      if (!id) return state;
      const tab = state.tabs.find((entry) => entry.id === id);
      if (!tab) return state;
      const tabs = withoutId(state.tabs, id);
      const next: WorkspaceTabsState = {
        ...state,
        tabs,
        closed: pushClosed(state.closed, tab),
      };
      if (state.activeId !== id) return next;
      next.activeId = recentLiveTab(tabs, validity)?.id ?? null;
      return next;
    }
    case 'cycle': {
      const live = state.tabs.filter((tab) => isLive(tab, validity));
      if (live.length === 0) return { ...state, activeId: null };
      const currentId = activeWorkspaceTabId(state, validity);
      const currentIndex = live.findIndex((tab) => tab.id === currentId);
      const direction = action.direction < 0 ? -1 : 1;
      const index =
        currentIndex < 0
          ? direction > 0
            ? 0
            : live.length - 1
          : (currentIndex + direction + live.length) % live.length;
      const selected = live[index];
      if (!selected) return state;
      return {
        ...state,
        tabs: state.tabs.map((tab) =>
          tab.id === selected.id ? { ...tab, lastActiveAt: at } : tab,
        ),
        activeId: selected.id,
      };
    }
    case 'reopen': {
      const id = action.id ?? state.closed.at(-1)?.id;
      if (!id) return state;
      const tab = state.closed.find((entry) => entry.id === id);
      if (!tab || !canAppendTab(state.tabs, tab)) return state;
      return {
        ...state,
        tabs: [...withoutId(state.tabs, tab.id), { ...tab, lastActiveAt: at }],
        activeId: id,
        closed: withoutId(state.closed, id),
      };
    }
    case 'touch':
      return state.tabs.some((tab) => tab.id === action.id)
        ? {
            ...state,
            tabs: state.tabs.map((tab) =>
              tab.id === action.id ? { ...tab, lastActiveAt: at } : tab,
            ),
          }
        : state;
    case 'deactivate':
      return { ...state, activeId: null };
  }
}

export function bucketOfWorkspace(
  store: WorkspaceTabsStoreState,
  workspaceKey: string | null,
): WorkspaceTabsState {
  if (!workspaceKey) return emptyWorkspaceTabsState();
  return store.buckets[workspaceKey] ?? emptyWorkspaceTabsState();
}

export function reduceWorkspaceTabsStore(
  store: WorkspaceTabsStoreState,
  action: WorkspaceTabsStoreAction,
  validity: WorkspaceTabValidityMap = {},
): WorkspaceTabsStoreState {
  switch (action.type) {
    case 'selectWorkspace': {
      const key = action.workspaceKey;
      if (!key) {
        return { ...store, activeWorkspaceKey: null };
      }
      if (!validWorkspaceKey(key)) return store;
      const existing = store.buckets[key] ?? emptyWorkspaceTabsState();
      if (
        existing.tabs.length === 0 &&
        existing.closed.length === 0 &&
        action.autoOpenAgent
      ) {
        const nextBucket = reduceWorkspaceTabs(
          existing,
          {
            type: 'openAgent',
            hostId: action.autoOpenAgent.hostId,
            sessionId: action.autoOpenAgent.sessionId,
            at: action.autoOpenAgent.at,
          },
          validity,
        );
        return {
          activeWorkspaceKey: key,
          buckets: { ...store.buckets, [key]: nextBucket },
        };
      }
      return {
        ...store,
        activeWorkspaceKey: key,
      };
    }
    case 'openAgent': {
      const key = validWorkspaceKey(action.workspaceKey)
        ? action.workspaceKey
        : workspaceKeyFor(action.hostId, null);
      const bucket = store.buckets[key] ?? emptyWorkspaceTabsState();
      const nextBucket = reduceWorkspaceTabs(
        bucket,
        {
          type: 'openAgent',
          hostId: action.hostId,
          sessionId: action.sessionId,
          at: action.at,
        },
        validity,
      );
      return {
        activeWorkspaceKey: key,
        buckets: { ...store.buckets, [key]: nextBucket },
      };
    }
    case 'rebindAgent': {
      const key = validWorkspaceKey(action.workspaceKey)
        ? action.workspaceKey
        : store.activeWorkspaceKey && validWorkspaceKey(store.activeWorkspaceKey)
          ? store.activeWorkspaceKey
          : workspaceKeyFor(action.hostId, null);
      const bucket = store.buckets[key] ?? emptyWorkspaceTabsState();
      const nextBucket = reduceWorkspaceTabs(
        bucket,
        {
          type: 'rebindAgent',
          hostId: action.hostId,
          fromSessionId: action.fromSessionId,
          toSessionId: action.toSessionId,
          at: action.at,
        },
        validity,
      );
      return { activeWorkspaceKey: key, buckets: { ...store.buckets, [key]: nextBucket } };
    }
    case 'openTerminal': {
      const key = validWorkspaceKey(action.workspaceKey)
        ? action.workspaceKey
        : workspaceKeyFor(action.hostId, null);
      const bucket = store.buckets[key] ?? emptyWorkspaceTabsState();
      const nextBucket = reduceWorkspaceTabs(
        bucket,
        {
          type: 'openTerminal',
          hostId: action.hostId,
          sessionId: action.sessionId,
          at: action.at,
        },
        validity,
      );
      return {
        activeWorkspaceKey: key,
        buckets: { ...store.buckets, [key]: nextBucket },
      };
    }
    case 'openService': {
      const key = validWorkspaceKey(action.workspaceKey)
        ? action.workspaceKey
        : store.activeWorkspaceKey && validWorkspaceKey(store.activeWorkspaceKey)
          ? store.activeWorkspaceKey
          : workspaceKeyFor(action.hostId, null);
      const bucket = store.buckets[key] ?? emptyWorkspaceTabsState();
      const nextBucket = reduceWorkspaceTabs(
        bucket,
        {
          type: 'openService',
          hostId: action.hostId,
          serviceId: action.serviceId,
          at: action.at,
        },
        validity,
      );
      return {
        activeWorkspaceKey: key,
        buckets: { ...store.buckets, [key]: nextBucket },
      };
    }
    case 'bucket': {
      const key = action.workspaceKey ?? store.activeWorkspaceKey;
      if (!key || !validWorkspaceKey(key)) return store;
      const bucket = store.buckets[key] ?? emptyWorkspaceTabsState();
      const nextBucket = reduceWorkspaceTabs(bucket, action.action, validity);
      if (nextBucket === bucket) return store;
      return {
        ...store,
        buckets: { ...store.buckets, [key]: nextBucket },
      };
    }
  }
}

export {
  loadWorkspaceTabs,
  loadWorkspaceTabsStore,
  migrateV1WorkspaceTabs,
  parseWorkspaceTabs,
  parseWorkspaceTabsStore,
  parseWorkspaceTabsV1,
  saveWorkspaceTabs,
  saveWorkspaceTabsStore,
  serializeWorkspaceTabs,
  serializeWorkspaceTabsStore,
  type LoadedWorkspaceTabsStore,
} from './workspaceTabsPersistence';

function hostIsDisabled(host: Host): boolean {
  return host.enabled === false || host.status === 'disabled';
}

function sessionEntries(
  sessions: WorkspaceTabValiditySources['sessions'],
): Map<string, SessionSummary> {
  const entries = new Map<string, SessionSummary>();
  if (!sessions) return entries;
  if (!Array.isArray(sessions)) {
    for (const [hostId, list] of sessions as ReadonlyMap<string, readonly SessionSummary[]>) {
      for (const session of list) {
        entries.set(`${hostId}:${session.id}`, session);
      }
    }
    return entries;
  }
  for (const session of sessions as readonly SessionSummary[]) {
    if (session.hostId) entries.set(`${session.hostId}:${session.id}`, session);
  }
  return entries;
}

export function resolveWorkspaceTabValidity(
  tab: WorkspaceTab,
  sources: WorkspaceTabValiditySources,
): WorkspaceTabValidity {
  if (sources.hosts !== undefined) {
    const host = sources.hosts.find((entry) => entry.id === tab.hostId);
    if (!host || hostIsDisabled(host)) return 'host_disabled';
  }

  if (tab.kind === 'service') {
    if (sources.services !== undefined) {
      const exists = sources.services.some(
        (service) => service.hostId === tab.hostId && service.id === tab.serviceId,
      );
      if (!exists) return 'service_missing';
    }
    return 'live';
  }

  if (sources.sessions !== undefined) {
    const session = sessionEntries(sources.sessions).get(`${tab.hostId}:${tab.sessionId}`);
    if (!session) return 'missing';
    if (session.archived === true) return 'archived';
  }
  return 'live';
}

export function workspaceTabValidityMap(
  tabs: readonly WorkspaceTab[],
  sources: WorkspaceTabValiditySources,
): WorkspaceTabValidityMap {
  const validity: Record<string, WorkspaceTabValidity> = {};
  for (const tab of tabs) validity[tab.id] = resolveWorkspaceTabValidity(tab, sources);
  return validity;
}

export function workspaceTabViews(
  tabs: readonly WorkspaceTab[],
  validity: WorkspaceTabValidityMap = {},
): WorkspaceTabView[] {
  return tabs.map((tab) => {
    const status = validity[tab.id] ?? 'live';
    return { tab, validity: status, dormant: status !== 'live' };
  });
}

export type WorkspaceTabShortcutAction =
  | 'cycle-next'
  | 'cycle-prev'
  | 'close'
  | 'open-agent'
  | 'reopen';

export interface WorkspaceTabShortcutInput {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  modalOpen?: boolean;
}

/**
 * Browser-reserved Ctrl+W and Ctrl+T may never reach the page. The Alt
 * fallbacks are the reliable path for web builds; Tauri users can usually use
 * Ctrl+W/T when the WebView does not claim them first.
 */
export function workspaceTabShortcut(
  input: WorkspaceTabShortcutInput,
): WorkspaceTabShortcutAction | null {
  if (input.modalOpen) return null;
  const key = input.key.toLowerCase();
  const primary = input.ctrlKey === true || input.metaKey === true;

  if (primary && input.altKey !== true) {
    if (input.key === 'Tab') return input.shiftKey ? 'cycle-prev' : 'cycle-next';
    if (!input.shiftKey && key === 'w') return 'close';
    if (key === 't') return input.shiftKey ? 'reopen' : 'open-agent';
  }

  if (input.altKey === true && !primary) {
    if (!input.shiftKey && input.key === ']') return 'cycle-next';
    if (!input.shiftKey && input.key === '[') return 'cycle-prev';
    if (!input.shiftKey && key === 'w') return 'close';
    if (!input.shiftKey && key === 'n') return 'open-agent';
    if (input.shiftKey && key === 't') return 'reopen';
  }
  return null;
}
