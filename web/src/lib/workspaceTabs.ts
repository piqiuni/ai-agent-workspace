import type { Host, ServiceInfo, SessionSummary } from './api';
import { desktopBridge } from './desktop';

export const WORKSPACE_TABS_VERSION = 1;
export const WORKSPACE_TABS_STORAGE_PREFIX = 'codex.prefs.workspaceTabs.v1';
export const WORKSPACE_TABS_SAVE_DEBOUNCE_MS = 150;
export const WORKSPACE_TABS_MAX_TOTAL = 24;
export const WORKSPACE_TABS_MAX_AGENT = 12;
export const WORKSPACE_TABS_MAX_TERMINAL = 6;
export const WORKSPACE_TABS_MAX_SERVICE = 6;
export const WORKSPACE_TABS_MAX_CLOSED = 12;
export const WORKSPACE_TABS_MAX_ID_CHARS = 512;
export const WORKSPACE_TABS_MAX_PART_CHARS = 160;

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

export type WorkspaceTabsAction =
  | {
      type: 'openAgent';
      hostId: string;
      sessionId: string;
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

export function emptyWorkspaceTabsState(): WorkspaceTabsState {
  return { tabs: [], activeId: null, closed: [] };
}

export function workspaceTabsStorageKey(userId: string): string {
  return `${WORKSPACE_TABS_STORAGE_PREFIX}.${userId}`;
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

function actionTime(at: number | undefined): number {
  return typeof at === 'number' && Number.isFinite(at) && at >= 0 ? at : Date.now();
}

function makeAgentTab(hostId: string, sessionId: string, lastActiveAt: number): AgentWorkspaceTab | null {
  if (!validTabPart(hostId) || !validTabPart(sessionId)) return null;
  const id = canonicalAgentTabId(hostId, sessionId);
  if (id.length > WORKSPACE_TABS_MAX_ID_CHARS) return null;
  return { id, kind: 'agent', hostId, sessionId, lastActiveAt };
}

function makeTerminalTab(
  hostId: string,
  sessionId: string,
  lastActiveAt: number,
): TerminalWorkspaceTab | null {
  if (!validTabPart(hostId) || !validTabPart(sessionId)) return null;
  const id = canonicalTerminalTabId(hostId, sessionId);
  if (id.length > WORKSPACE_TABS_MAX_ID_CHARS) return null;
  return { id, kind: 'terminal', hostId, sessionId, lastActiveAt };
}

function makeServiceTab(
  hostId: string,
  serviceId: string,
  lastActiveAt: number,
): ServiceWorkspaceTab | null {
  if (!validTabPart(hostId) || !validTabPart(serviceId)) return null;
  const id = canonicalServiceTabId(hostId, serviceId);
  if (id.length > WORKSPACE_TABS_MAX_ID_CHARS) return null;
  return { id, kind: 'service', hostId, serviceId, lastActiveAt };
}

function kindCapacity(kind: WorkspaceTabKind): number {
  if (kind === 'agent') return WORKSPACE_TABS_MAX_AGENT;
  if (kind === 'terminal') return WORKSPACE_TABS_MAX_TERMINAL;
  return WORKSPACE_TABS_MAX_SERVICE;
}

function canAppendTab(tabs: readonly WorkspaceTab[], tab: WorkspaceTab): boolean {
  if (tabs.length >= WORKSPACE_TABS_MAX_TOTAL) return false;
  const count = tabs.filter((entry) => entry.kind === tab.kind).length;
  return count < kindCapacity(tab.kind);
}

function withoutId(tabs: readonly WorkspaceTab[], id: string): WorkspaceTab[] {
  return tabs.filter((tab) => tab.id !== id);
}

function pushClosed(closed: readonly WorkspaceTab[], tab: WorkspaceTab): WorkspaceTab[] {
  return [...withoutId(closed, tab.id), tab].slice(-WORKSPACE_TABS_MAX_CLOSED);
}

function isLive(tab: WorkspaceTab, validity: WorkspaceTabValidityMap): boolean {
  return (validity[tab.id] ?? 'live') === 'live';
}

function recentLiveTab(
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
): string | null {
  if (!state.activeId) return null;
  const active = state.tabs.find((tab) => tab.id === state.activeId);
  if (active && isLive(active, validity)) return active.id;
  return recentLiveTab(state.tabs, validity)?.id ?? null;
}

function openTab(state: WorkspaceTabsState, tab: WorkspaceTab | null): WorkspaceTabsState {
  if (!tab) return state;
  const existing = state.tabs.find((entry) => entry.id === tab.id);
  if (existing) {
    return {
      ...state,
      tabs: state.tabs.map((entry) =>
        entry.id === tab.id ? { ...entry, lastActiveAt: tab.lastActiveAt } : entry,
      ),
      activeId: tab.id,
      closed: withoutId(state.closed, tab.id),
    };
  }
  if (!canAppendTab(state.tabs, tab)) return state;
  return {
    ...state,
    tabs: [...state.tabs, tab],
    activeId: tab.id,
    closed: withoutId(state.closed, tab.id),
  };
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

/**
 * Persist only tab identity and touch recency. Terminal runtime IDs, preview
 * URLs, tokens, cwd/model values, drafts, and scroll positions are never part
 * of this schema.
 */
export function serializeWorkspaceTabs(state: WorkspaceTabsState, userId: string): string {
  const tabs = trimOpenTabs(normalizeTabs(state.tabs));
  const openIds = new Set(tabs.map((tab) => tab.id));
  const closed = normalizeTabs(state.closed, openIds).slice(-WORKSPACE_TABS_MAX_CLOSED);
  const requestedActive =
    state.activeId && tabs.some((tab) => tab.id === state.activeId) ? state.activeId : null;
  const activeId = requestedActive ?? recentLiveTab(tabs, {})?.id ?? null;
  return JSON.stringify({
    version: WORKSPACE_TABS_VERSION,
    userId,
    activeId,
    tabs: tabs.map(persistedTab),
    closed: closed.map(persistedTab),
  });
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
  const tab = kind === 'agent'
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

/**
 * Parse a v1 payload. Unknown fields are ignored, the userId must match, and
 * malformed, duplicate, oversized, or over-capacity entries are discarded.
 */
export function parseWorkspaceTabs(raw: string | null, userId: string): WorkspaceTabsState {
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
    record.version !== WORKSPACE_TABS_VERSION ||
    record.userId !== userId ||
    !Array.isArray(record.tabs)
  ) {
    return emptyWorkspaceTabsState();
  }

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
    for (const value of Array.isArray(record.closed) ? record.closed : []) {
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

export function loadWorkspaceTabs(userId: string): WorkspaceTabsState {
  if (!userId) return emptyWorkspaceTabsState();
  try {
    return parseWorkspaceTabs(
      desktopBridge.storage.getItem(workspaceTabsStorageKey(userId)),
      userId,
    );
  } catch {
    return emptyWorkspaceTabsState();
  }
}

export function saveWorkspaceTabs(userId: string, state: WorkspaceTabsState): void {
  if (!userId) return;
  try {
    desktopBridge.storage.setItem(
      workspaceTabsStorageKey(userId),
      serializeWorkspaceTabs(state, userId),
    );
  } catch {
    /* Private mode must not break the console. */
  }
}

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
