import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { desktopBridge, type KeyValueStore } from '../../lib/desktop';

export const SPLIT_PANE_DEFAULT_RATIO = 0.5;
export const SPLIT_PANE_MIN_RATIO = 0.25;
export const SPLIT_PANE_MAX_RATIO = 0.75;
export const SPLIT_PANE_RATIO_STEP = 0.05;
export const SPLIT_PANE_RATIO_FINE_STEP = 0.02;
export const SPLIT_PANE_MIN_WIDTH_PX = 1100;
export const SPLIT_PANE_STORAGE_PREFIX = 'codex.prefs.splitStage.v1';

export type SplitPaneRole = 'primary' | 'secondary';
export type SplitPaneShortcutAction = 'toggle-split';

export interface SplitPaneState {
  primaryTabId: string | null;
  secondaryTabId: string | null;
  focusedPane: SplitPaneRole;
  ratio: number;
  workspaceKey: string | null;
}

export interface SplitPanePersistedRecord {
  ratio: number;
  secondaryTabId: string | null;
  focusedPane: SplitPaneRole;
}

export interface SplitPaneShortcutInput {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  modalOpen?: boolean;
}

export interface SplitViewportResolution {
  canSplit: boolean;
  isSplitRequested: boolean;
  isSplit: boolean;
  degraded: boolean;
  focusedTabId: string | null;
  visiblePane: SplitPaneRole | 'both';
}

export type SplitPaneAction =
  | { type: 'setPrimary'; tabId: string | null }
  | { type: 'openSecondary'; tabId: string }
  | { type: 'toggleSplit'; tabId?: string | null; availableTabIds?: readonly string[] }
  | { type: 'closeSecondary' }
  | { type: 'focusPane'; pane: SplitPaneRole }
  | { type: 'selectTab'; tabId: string }
  | { type: 'swapPanes' }
  | { type: 'setRatio'; ratio: number }
  | { type: 'nudgeRatio'; delta: number }
  | { type: 'resetRatio' }
  | { type: 'handleTabClosed'; tabId: string; fallbackPrimaryTabId?: string | null }
  | { type: 'pruneTabs'; validTabIds: readonly string[] }
  | {
      type: 'restoreWorkspace';
      workspaceKey: string | null;
      primaryTabId: string | null;
      record: SplitPanePersistedRecord | null;
      fallbackRatio?: number;
      availableTabIds?: readonly string[];
    };

function normalizeNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Clamp split ratio to [0.25, 0.75] and guard against NaN / Infinity. */
export function clampSplitRatio(value: number): number {
  if (!Number.isFinite(value)) return SPLIT_PANE_DEFAULT_RATIO;
  const clamped = Math.min(SPLIT_PANE_MAX_RATIO, Math.max(SPLIT_PANE_MIN_RATIO, value));
  return Math.round(clamped * 10000) / 10000;
}

/** Compute next ratio from splitter keyboard navigation (ArrowLeft/Right/Home/0). */
export function computeKeyboardRatio(
  currentRatio: number,
  key: string,
  shiftKey = false,
): number | null {
  const step = shiftKey ? SPLIT_PANE_RATIO_FINE_STEP : SPLIT_PANE_RATIO_STEP;
  if (key === 'ArrowLeft') return clampSplitRatio(currentRatio - step);
  if (key === 'ArrowRight') return clampSplitRatio(currentRatio + step);
  if (key === 'Home' || key === '0' || key === 'Enter') return SPLIT_PANE_DEFAULT_RATIO;
  return null;
}

/** Enforce 2-pane invariants: no duplicate tab across panes and valid focus. */
export function normalizeSplitPaneState(state: SplitPaneState): SplitPaneState {
  let primaryTabId = normalizeNonEmpty(state.primaryTabId);
  let secondaryTabId = normalizeNonEmpty(state.secondaryTabId);

  if (primaryTabId === null && secondaryTabId !== null) {
    primaryTabId = secondaryTabId;
    secondaryTabId = null;
  }
  if (primaryTabId !== null && secondaryTabId === primaryTabId) {
    secondaryTabId = null;
  }

  const focusedPane: SplitPaneRole =
    secondaryTabId !== null && state.focusedPane === 'secondary' ? 'secondary' : 'primary';
  const ratio = clampSplitRatio(state.ratio);
  const workspaceKey = normalizeNonEmpty(state.workspaceKey);

  if (
    primaryTabId === state.primaryTabId &&
    secondaryTabId === state.secondaryTabId &&
    focusedPane === state.focusedPane &&
    ratio === state.ratio &&
    workspaceKey === state.workspaceKey
  ) {
    return state;
  }
  return { primaryTabId, secondaryTabId, focusedPane, ratio, workspaceKey };
}

export function createSplitPaneState(initial?: Partial<SplitPaneState>): SplitPaneState {
  return normalizeSplitPaneState({
    primaryTabId: initial?.primaryTabId ?? null,
    secondaryTabId: initial?.secondaryTabId ?? null,
    focusedPane: initial?.focusedPane ?? 'primary',
    ratio: initial?.ratio ?? SPLIT_PANE_DEFAULT_RATIO,
    workspaceKey: initial?.workspaceKey ?? null,
  });
}

/** Resolve the currently focused tab id so the right Inspector follows focus. */
export function resolveFocusedTabId(state: SplitPaneState): string | null {
  return state.secondaryTabId !== null && state.focusedPane === 'secondary'
    ? state.secondaryTabId
    : state.primaryTabId;
}

/** Resolve effective split visibility for the current viewport or container width. */
export function resolveSplitViewport(
  state: SplitPaneState,
  availableWidth: number,
  minWidth = SPLIT_PANE_MIN_WIDTH_PX,
): SplitViewportResolution {
  const canSplit = Number.isFinite(availableWidth) ? availableWidth >= minWidth : true;
  const isSplitRequested =
    state.primaryTabId !== null &&
    state.secondaryTabId !== null &&
    state.secondaryTabId !== state.primaryTabId;
  const isSplit = canSplit && isSplitRequested;
  const degraded = isSplitRequested && !canSplit;
  const focusedTabId = resolveFocusedTabId(state);
  const visiblePane: SplitPaneRole | 'both' = isSplit
    ? 'both'
    : degraded && state.focusedPane === 'secondary'
      ? 'secondary'
      : 'primary';
  return { canSplit, isSplitRequested, isSplit, degraded, focusedTabId, visiblePane };
}

/** Global Ctrl+\ (and macOS Cmd+\) shortcut matcher; suppressed when a modal is open. */
export function splitPaneShortcut(input: SplitPaneShortcutInput): SplitPaneShortcutAction | null {
  if (input.modalOpen || input.altKey === true || input.shiftKey === true) return null;
  if (input.ctrlKey !== true && input.metaKey !== true) return null;
  return input.key === '\\' || input.code === 'Backslash' ? 'toggle-split' : null;
}

function pickSecondaryCandidate(
  primaryTabId: string | null,
  availableTabIds?: readonly string[],
): string | null {
  if (!primaryTabId || !availableTabIds?.length) return null;
  for (const candidate of availableTabIds) {
    const normalized = normalizeNonEmpty(candidate);
    if (normalized && normalized !== primaryTabId) return normalized;
  }
  return null;
}

function closeSecondaryState(state: SplitPaneState): SplitPaneState {
  if (state.secondaryTabId === null && state.focusedPane === 'primary') return state;
  return { ...state, secondaryTabId: null, focusedPane: 'primary' };
}

export function reduceSplitPane(current: SplitPaneState, action: SplitPaneAction): SplitPaneState {
  const state = normalizeSplitPaneState(current);

  switch (action.type) {
    case 'setPrimary': {
      const nextPrimary = normalizeNonEmpty(action.tabId);
      if (nextPrimary === state.primaryTabId) return state;
      if (nextPrimary === null) {
        return {
          ...state,
          primaryTabId: state.secondaryTabId,
          secondaryTabId: null,
          focusedPane: 'primary',
        };
      }
      if (nextPrimary === state.secondaryTabId) {
        // Deduplicate: never allow the same tab in both primary and secondary.
        return { ...state, primaryTabId: nextPrimary, secondaryTabId: null, focusedPane: 'primary' };
      }
      return { ...state, primaryTabId: nextPrimary };
    }

    case 'openSecondary': {
      const target = normalizeNonEmpty(action.tabId);
      if (!target) return state;
      if (state.primaryTabId === null) {
        return { ...state, primaryTabId: target, secondaryTabId: null, focusedPane: 'primary' };
      }
      if (target === state.primaryTabId) {
        return state.focusedPane === 'primary' ? state : { ...state, focusedPane: 'primary' };
      }
      if (state.secondaryTabId === target && state.focusedPane === 'secondary') return state;
      return { ...state, secondaryTabId: target, focusedPane: 'secondary' };
    }

    case 'toggleSplit': {
      const target = normalizeNonEmpty(action.tabId);
      if (target !== null) {
        if (state.secondaryTabId === target) return closeSecondaryState(state);
        if (target === state.primaryTabId) {
          if (state.secondaryTabId !== null) return closeSecondaryState(state);
          const candidate = pickSecondaryCandidate(state.primaryTabId, action.availableTabIds);
          return candidate ? { ...state, secondaryTabId: candidate, focusedPane: 'secondary' } : state;
        }
        if (state.primaryTabId === null) {
          return { ...state, primaryTabId: target, secondaryTabId: null, focusedPane: 'primary' };
        }
        return { ...state, secondaryTabId: target, focusedPane: 'secondary' };
      }
      if (state.secondaryTabId !== null) return closeSecondaryState(state);
      const candidate = pickSecondaryCandidate(state.primaryTabId, action.availableTabIds);
      return candidate ? { ...state, secondaryTabId: candidate, focusedPane: 'secondary' } : state;
    }

    case 'closeSecondary':
      return closeSecondaryState(state);

    case 'focusPane': {
      if (action.pane === 'secondary' && state.secondaryTabId === null) {
        return state.focusedPane === 'primary' ? state : { ...state, focusedPane: 'primary' };
      }
      return state.focusedPane === action.pane ? state : { ...state, focusedPane: action.pane };
    }

    case 'selectTab': {
      const target = normalizeNonEmpty(action.tabId);
      if (!target) return state;
      if (target === state.primaryTabId) {
        return state.focusedPane === 'primary' ? state : { ...state, focusedPane: 'primary' };
      }
      if (target === state.secondaryTabId) {
        return state.focusedPane === 'secondary' ? state : { ...state, focusedPane: 'secondary' };
      }
      if (state.secondaryTabId !== null && state.focusedPane === 'secondary') {
        return { ...state, secondaryTabId: target, focusedPane: 'secondary' };
      }
      return { ...state, primaryTabId: target, focusedPane: 'primary' };
    }

    case 'swapPanes': {
      if (state.primaryTabId === null || state.secondaryTabId === null) return state;
      return {
        ...state,
        primaryTabId: state.secondaryTabId,
        secondaryTabId: state.primaryTabId,
        focusedPane: state.focusedPane === 'primary' ? 'secondary' : 'primary',
      };
    }

    case 'setRatio': {
      const nextRatio = clampSplitRatio(action.ratio);
      return nextRatio === state.ratio ? state : { ...state, ratio: nextRatio };
    }

    case 'nudgeRatio': {
      const nextRatio = clampSplitRatio(state.ratio + action.delta);
      return nextRatio === state.ratio ? state : { ...state, ratio: nextRatio };
    }

    case 'resetRatio':
      return state.ratio === SPLIT_PANE_DEFAULT_RATIO
        ? state
        : { ...state, ratio: SPLIT_PANE_DEFAULT_RATIO };

    case 'handleTabClosed': {
      const closedId = normalizeNonEmpty(action.tabId);
      if (!closedId) return state;
      if (closedId === state.primaryTabId) {
        if (state.secondaryTabId !== null) {
          return { ...state, primaryTabId: state.secondaryTabId, secondaryTabId: null, focusedPane: 'primary' };
        }
        const fallback = normalizeNonEmpty(action.fallbackPrimaryTabId);
        return {
          ...state,
          primaryTabId: fallback && fallback !== closedId ? fallback : null,
          secondaryTabId: null,
          focusedPane: 'primary',
        };
      }
      return closedId === state.secondaryTabId ? closeSecondaryState(state) : state;
    }

    case 'pruneTabs': {
      const validIds = action.validTabIds
        .map(normalizeNonEmpty)
        .filter((id): id is string => id !== null);
      const valid = new Set(validIds);
      const primaryValid = state.primaryTabId !== null && valid.has(state.primaryTabId);
      const secondaryValid = state.secondaryTabId !== null && valid.has(state.secondaryTabId);
      if (primaryValid && (state.secondaryTabId === null || secondaryValid)) return state;
      if (!primaryValid && secondaryValid && state.secondaryTabId !== null) {
        return { ...state, primaryTabId: state.secondaryTabId, secondaryTabId: null, focusedPane: 'primary' };
      }
      if (primaryValid && !secondaryValid) return closeSecondaryState(state);
      return { ...state, primaryTabId: validIds[0] ?? null, secondaryTabId: null, focusedPane: 'primary' };
    }

    case 'restoreWorkspace': {
      const nextWorkspaceKey = normalizeNonEmpty(action.workspaceKey);
      const nextPrimary = normalizeNonEmpty(action.primaryTabId);
      const availableSet = action.availableTabIds
        ? new Set(action.availableTabIds.map(normalizeNonEmpty).filter((id): id is string => id !== null))
        : null;
      let nextSecondary: string | null = null;
      if (nextPrimary !== null && action.record?.secondaryTabId) {
        const candidate = normalizeNonEmpty(action.record.secondaryTabId);
        const allowed = availableSet === null || (candidate !== null && availableSet.has(candidate));
        if (candidate && candidate !== nextPrimary && allowed) nextSecondary = candidate;
      }
      const nextRatio = clampSplitRatio(
        action.record?.ratio ?? action.fallbackRatio ?? SPLIT_PANE_DEFAULT_RATIO,
      );
      const nextFocused: SplitPaneRole =
        nextSecondary !== null && action.record?.focusedPane === 'secondary' ? 'secondary' : 'primary';
      return normalizeSplitPaneState({
        primaryTabId: nextPrimary,
        secondaryTabId: nextSecondary,
        focusedPane: nextFocused,
        ratio: nextRatio,
        workspaceKey: nextWorkspaceKey,
      });
    }
  }
}

function userSegment(userId?: string | null): string {
  const normalized = normalizeNonEmpty(userId);
  return normalized ? encodeURIComponent(normalized) : 'anon';
}

export function splitPaneStorageKey(
  workspaceKey: string | null | undefined,
  userId?: string | null,
): string {
  const scope = normalizeNonEmpty(workspaceKey) ?? '__global__';
  return `${SPLIT_PANE_STORAGE_PREFIX}.${userSegment(userId)}.${encodeURIComponent(scope)}`;
}

export function splitPaneGlobalRatioKey(userId?: string | null): string {
  return `${SPLIT_PANE_STORAGE_PREFIX}.${userSegment(userId)}.__ratio__`;
}

export function loadSplitPaneRecord(
  workspaceKey: string | null | undefined,
  options?: { userId?: string | null; storage?: KeyValueStore },
): SplitPanePersistedRecord | null {
  const storage = options?.storage ?? desktopBridge.storage;
  try {
    const raw = storage.getItem(splitPaneStorageKey(workspaceKey, options?.userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SplitPanePersistedRecord> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      ratio: clampSplitRatio(typeof parsed.ratio === 'number' ? parsed.ratio : SPLIT_PANE_DEFAULT_RATIO),
      secondaryTabId: normalizeNonEmpty(parsed.secondaryTabId),
      focusedPane: parsed.focusedPane === 'secondary' ? 'secondary' : 'primary',
    };
  } catch {
    return null;
  }
}

export function loadSplitPaneGlobalRatio(options?: {
  userId?: string | null;
  storage?: KeyValueStore;
}): number {
  const storage = options?.storage ?? desktopBridge.storage;
  try {
    const raw = storage.getItem(splitPaneGlobalRatioKey(options?.userId));
    return raw ? clampSplitRatio(Number(raw)) : SPLIT_PANE_DEFAULT_RATIO;
  } catch {
    return SPLIT_PANE_DEFAULT_RATIO;
  }
}

export function saveSplitPaneRecord(
  workspaceKey: string | null | undefined,
  record: SplitPanePersistedRecord,
  options?: { userId?: string | null; storage?: KeyValueStore },
): void {
  const storage = options?.storage ?? desktopBridge.storage;
  const sanitized: SplitPanePersistedRecord = {
    ratio: clampSplitRatio(record.ratio),
    secondaryTabId: normalizeNonEmpty(record.secondaryTabId),
    focusedPane: record.secondaryTabId && record.focusedPane === 'secondary' ? 'secondary' : 'primary',
  };
  try {
    storage.setItem(splitPaneStorageKey(workspaceKey, options?.userId), JSON.stringify(sanitized));
    storage.setItem(splitPaneGlobalRatioKey(options?.userId), String(sanitized.ratio));
  } catch {
    /* private mode / quota */
  }
}

export interface UseConsoleSplitPaneOptions {
  userId?: string | null;
  workspaceKey?: string | null;
  primaryTabId?: string | null;
  availableTabIds?: readonly string[];
  modalOpen?: boolean;
  shortcuts?: boolean;
  minSplitWidth?: number;
  containerWidth?: number | null;
  storage?: KeyValueStore;
  onFocusTabChange?: (tabId: string | null, pane: SplitPaneRole) => void;
}

export interface ConsoleSplitPaneController {
  state: SplitPaneState;
  primaryTabId: string | null;
  secondaryTabId: string | null;
  focusedPane: SplitPaneRole;
  focusedTabId: string | null;
  ratio: number;
  canSplit: boolean;
  isSplitRequested: boolean;
  isSplit: boolean;
  degraded: boolean;
  visiblePane: SplitPaneRole | 'both';
  openSecondary: (tabId: string) => void;
  toggleSplit: (tabId?: string | null) => void;
  closeSecondary: () => void;
  focusPane: (pane: SplitPaneRole) => void;
  selectTab: (tabId: string) => void;
  swapPanes: () => void;
  setRatio: (ratio: number) => void;
  nudgeRatio: (delta: number) => void;
  resetRatio: () => void;
  handleTabClosed: (tabId: string, fallbackPrimaryTabId?: string | null) => void;
  handleWorkspaceChange: (
    nextWorkspaceKey: string | null,
    nextPrimaryTabId?: string | null,
    nextAvailableTabIds?: readonly string[],
  ) => void;
}

function readViewportAllowsSplit(minWidth: number): boolean {
  if (typeof window === 'undefined') return true;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(`(min-width: ${minWidth}px)`).matches;
  }
  return typeof window.innerWidth === 'number' ? window.innerWidth >= minWidth : true;
}

/**
 * Owns lightweight 2-pane focus split state for the ConsoleView main stage (ADR 0023 §5).
 */
export function useConsoleSplitPane(
  options: UseConsoleSplitPaneOptions = {},
): ConsoleSplitPaneController {
  const {
    userId = null,
    workspaceKey = null,
    primaryTabId = null,
    availableTabIds,
    modalOpen = false,
    shortcuts = true,
    minSplitWidth = SPLIT_PANE_MIN_WIDTH_PX,
    containerWidth = null,
    storage = desktopBridge.storage,
    onFocusTabChange,
  } = options;

  const [state, setState] = useState<SplitPaneState>(() => {
    const saved = loadSplitPaneRecord(workspaceKey, { userId, storage });
    const fallbackRatio = loadSplitPaneGlobalRatio({ userId, storage });
    return reduceSplitPane(
      createSplitPaneState({ workspaceKey, primaryTabId, ratio: fallbackRatio }),
      { type: 'restoreWorkspace', workspaceKey, primaryTabId, record: saved, fallbackRatio, availableTabIds },
    );
  });

  const [mediaAllowsSplit, setMediaAllowsSplit] = useState<boolean>(() =>
    readViewportAllowsSplit(minSplitWidth),
  );

  const availableRef = useRef(availableTabIds);
  availableRef.current = availableTabIds;
  const workspaceRef = useRef(normalizeNonEmpty(workspaceKey));
  const stateRef = useRef(state);
  stateRef.current = state;
  const onFocusTabChangeRef = useRef(onFocusTabChange);
  onFocusTabChangeRef.current = onFocusTabChange;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(`(min-width: ${minSplitWidth}px)`);
    const sync = () => setMediaAllowsSplit(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, [minSplitWidth]);

  useEffect(() => {
    if (workspaceRef.current !== normalizeNonEmpty(workspaceKey)) return;
    setState((current) => reduceSplitPane(current, { type: 'setPrimary', tabId: primaryTabId }));
  }, [primaryTabId, workspaceKey]);

  useEffect(() => {
    if (!availableTabIds || workspaceRef.current !== normalizeNonEmpty(workspaceKey)) return;
    setState((current) => {
      if (current.secondaryTabId === null) return current;
      if (availableTabIds.includes(current.secondaryTabId)) return current;
      return reduceSplitPane(current, { type: 'pruneTabs', validTabIds: availableTabIds });
    });
  }, [availableTabIds, workspaceKey]);

  const handleWorkspaceChange = useCallback(
    (
      nextWorkspaceKey: string | null,
      nextPrimaryTabId?: string | null,
      nextAvailableTabIds?: readonly string[],
    ) => {
      const normalizedNext = normalizeNonEmpty(nextWorkspaceKey);
      const current = stateRef.current;
      saveSplitPaneRecord(
        current.workspaceKey,
        { ratio: current.ratio, secondaryTabId: current.secondaryTabId, focusedPane: current.focusedPane },
        { userId, storage },
      );
      workspaceRef.current = normalizedNext;
      const saved = loadSplitPaneRecord(normalizedNext, { userId, storage });
      const fallbackRatio = loadSplitPaneGlobalRatio({ userId, storage });
      setState((prev) =>
        reduceSplitPane(prev, {
          type: 'restoreWorkspace',
          workspaceKey: normalizedNext,
          primaryTabId: nextPrimaryTabId !== undefined ? nextPrimaryTabId : prev.primaryTabId,
          record: saved,
          fallbackRatio,
          availableTabIds: nextAvailableTabIds ?? availableRef.current,
        }),
      );
    },
    [storage, userId],
  );

  useEffect(() => {
    const normalized = normalizeNonEmpty(workspaceKey);
    if (workspaceRef.current === normalized) return;
    handleWorkspaceChange(normalized, primaryTabId, availableTabIds);
  }, [availableTabIds, handleWorkspaceChange, primaryTabId, workspaceKey]);

  useEffect(() => {
    saveSplitPaneRecord(
      state.workspaceKey,
      { ratio: state.ratio, secondaryTabId: state.secondaryTabId, focusedPane: state.focusedPane },
      { userId, storage },
    );
  }, [state.workspaceKey, state.ratio, state.secondaryTabId, state.focusedPane, storage, userId]);

  const openSecondary = useCallback(
    (tabId: string) => setState((c) => reduceSplitPane(c, { type: 'openSecondary', tabId })),
    [],
  );
  const toggleSplit = useCallback(
    (tabId?: string | null) =>
      setState((c) => reduceSplitPane(c, { type: 'toggleSplit', tabId, availableTabIds: availableRef.current })),
    [],
  );
  const closeSecondary = useCallback(
    () => setState((c) => reduceSplitPane(c, { type: 'closeSecondary' })),
    [],
  );
  const focusPane = useCallback(
    (pane: SplitPaneRole) => setState((c) => reduceSplitPane(c, { type: 'focusPane', pane })),
    [],
  );
  const selectTab = useCallback(
    (tabId: string) => setState((c) => reduceSplitPane(c, { type: 'selectTab', tabId })),
    [],
  );
  const swapPanes = useCallback(
    () => setState((c) => reduceSplitPane(c, { type: 'swapPanes' })),
    [],
  );
  const setRatio = useCallback(
    (ratio: number) => setState((c) => reduceSplitPane(c, { type: 'setRatio', ratio })),
    [],
  );
  const nudgeRatio = useCallback(
    (delta: number) => setState((c) => reduceSplitPane(c, { type: 'nudgeRatio', delta })),
    [],
  );
  const resetRatio = useCallback(
    () => setState((c) => reduceSplitPane(c, { type: 'resetRatio' })),
    [],
  );
  const handleTabClosed = useCallback(
    (tabId: string, fallbackPrimaryTabId?: string | null) =>
      setState((c) => reduceSplitPane(c, { type: 'handleTabClosed', tabId, fallbackPrimaryTabId })),
    [],
  );

  useEffect(() => {
    if (!shortcuts || typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      const action = splitPaneShortcut({
        key: event.key,
        code: event.code,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        modalOpen,
      });
      if (!action) return;
      event.preventDefault();
      toggleSplit();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modalOpen, shortcuts, toggleSplit]);

  const effectiveWidth =
    typeof containerWidth === 'number' && Number.isFinite(containerWidth)
      ? containerWidth
      : mediaAllowsSplit
        ? minSplitWidth
        : minSplitWidth - 1;

  const viewport = useMemo(
    () => resolveSplitViewport(state, effectiveWidth, minSplitWidth),
    [effectiveWidth, minSplitWidth, state],
  );

  const lastFocusNotify = useRef<{ tabId: string | null; pane: SplitPaneRole }>({
    tabId: viewport.focusedTabId,
    pane: state.focusedPane,
  });

  useEffect(() => {
    if (
      lastFocusNotify.current.tabId === viewport.focusedTabId &&
      lastFocusNotify.current.pane === state.focusedPane
    ) {
      return;
    }
    lastFocusNotify.current = { tabId: viewport.focusedTabId, pane: state.focusedPane };
    onFocusTabChangeRef.current?.(viewport.focusedTabId, state.focusedPane);
  }, [state.focusedPane, viewport.focusedTabId]);

  return {
    state,
    primaryTabId: state.primaryTabId,
    secondaryTabId: state.secondaryTabId,
    focusedPane: state.focusedPane,
    focusedTabId: viewport.focusedTabId,
    ratio: state.ratio,
    canSplit: viewport.canSplit,
    isSplitRequested: viewport.isSplitRequested,
    isSplit: viewport.isSplit,
    degraded: viewport.degraded,
    visiblePane: viewport.visiblePane,
    openSecondary,
    toggleSplit,
    closeSecondary,
    focusPane,
    selectTab,
    swapPanes,
    setRatio,
    nudgeRatio,
    resetRatio,
    handleTabClosed,
    handleWorkspaceChange,
  };
}
