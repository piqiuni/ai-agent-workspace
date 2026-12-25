import { desktopBridge, type KeyValueStore } from './desktop';
import { isImeComposing, isSensitiveInputTarget, type ShortcutKeyInput } from './shortcuts';
import type { WorkspaceTab } from './workspaceTabs';

export const RECENT_WORKSPACES_STORAGE_KEY = 'sovrel.recentWorkspaces.v1';
export const RECENT_WORKSPACES_MAX = 32;
export const CLOSED_TAB_UNDO_MAX = 20;

export interface RecentWorkspaceEntry {
  workspaceKey: string;
  hostId: string;
  label: string;
  hostName?: string | null;
  cwd?: string | null;
  kind?: 'checkout' | 'worktree' | 'task' | 'standalone' | null;
  pinned?: boolean;
  visitedAt: number;
}

export interface AvailableWorkspaceDescriptor {
  workspaceKey: string;
  hostId: string;
  label: string;
  hostName?: string | null;
  cwd?: string | null;
  kind?: RecentWorkspaceEntry['kind'];
  pinned?: boolean;
  archived?: boolean;
}

export interface ClosedTabUndoEntry {
  id: string;
  workspaceKey: string;
  tab: WorkspaceTab;
  title: string;
  closedAt: number;
}

function validString(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

function normalizeRecentEntry(raw: unknown): RecentWorkspaceEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const workspaceKey = validString(rec.workspaceKey, 512);
  const hostId = validString(rec.hostId, 160);
  const label = validString(rec.label, 160);
  const visitedAt = typeof rec.visitedAt === 'number' && Number.isFinite(rec.visitedAt) ? rec.visitedAt : 0;
  if (!workspaceKey || !hostId || !label || visitedAt < 0) return null;
  const kind =
    rec.kind === 'checkout' || rec.kind === 'worktree' || rec.kind === 'task' || rec.kind === 'standalone'
      ? rec.kind
      : null;
  return {
    workspaceKey,
    hostId,
    label,
    hostName: validString(rec.hostName, 120),
    cwd: validString(rec.cwd, 2048),
    kind,
    pinned: rec.pinned === true,
    visitedAt,
  };
}

export function loadRecentWorkspaces(
  storage: KeyValueStore = desktopBridge.storage,
): RecentWorkspaceEntry[] {
  try {
    const raw = storage.getItem(RECENT_WORKSPACES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: RecentWorkspaceEntry[] = [];
    for (const item of parsed) {
      const entry = normalizeRecentEntry(item);
      if (!entry || seen.has(entry.workspaceKey)) continue;
      seen.add(entry.workspaceKey);
      out.push(entry);
      if (out.length >= RECENT_WORKSPACES_MAX) break;
    }
    return out.sort((a, b) => b.visitedAt - a.visitedAt);
  } catch {
    return [];
  }
}

export function saveRecentWorkspaces(
  entries: readonly RecentWorkspaceEntry[],
  storage: KeyValueStore = desktopBridge.storage,
): void {
  try {
    storage.setItem(
      RECENT_WORKSPACES_STORAGE_KEY,
      JSON.stringify(entries.slice(0, RECENT_WORKSPACES_MAX)),
    );
  } catch {
    /* private mode / quota */
  }
}

/**
 * Records a workspace visit on the current device, placing it at the front of
 * the MRU list (deduplicated and bounded to RECENT_WORKSPACES_MAX entries).
 */
export function recordWorkspaceVisit(
  input: Omit<RecentWorkspaceEntry, 'visitedAt'>,
  storage: KeyValueStore = desktopBridge.storage,
  at = Date.now(),
): RecentWorkspaceEntry[] {
  const normalized = normalizeRecentEntry({ ...input, visitedAt: at });
  if (!normalized) return loadRecentWorkspaces(storage);
  const current = loadRecentWorkspaces(storage);
  const next = [
    normalized,
    ...current.filter((entry) => entry.workspaceKey !== normalized.workspaceKey),
  ].slice(0, RECENT_WORKSPACES_MAX);
  saveRecentWorkspaces(next, storage);
  return next;
}

export function removeRecentWorkspace(
  workspaceKey: string,
  storage: KeyValueStore = desktopBridge.storage,
): RecentWorkspaceEntry[] {
  const next = loadRecentWorkspaces(storage).filter((entry) => entry.workspaceKey !== workspaceKey);
  saveRecentWorkspaces(next, storage);
  return next;
}

/**
 * Merges MRU history with currently available (non-archived) workspaces so
 * Arc-style switcher entries stay fresh, ordered by most-recent visit first,
 * and fall back cleanly to live workspaces not yet visited on this device.
 */
export function buildWorkspaceSwitcherItems(
  recent: readonly RecentWorkspaceEntry[],
  available: readonly AvailableWorkspaceDescriptor[],
): RecentWorkspaceEntry[] {
  const byKey = new Map<string, AvailableWorkspaceDescriptor>();
  for (const item of available) {
    if (item.archived) continue;
    byKey.set(item.workspaceKey, item);
  }

  const out: RecentWorkspaceEntry[] = [];
  const seen = new Set<string>();
  const orderedRecent = recent.slice().sort((a, b) => b.visitedAt - a.visitedAt);

  for (const entry of orderedRecent) {
    const live = byKey.get(entry.workspaceKey);
    if (!live || seen.has(entry.workspaceKey)) continue;
    seen.add(entry.workspaceKey);
    out.push({
      workspaceKey: live.workspaceKey,
      hostId: live.hostId,
      label: live.label,
      hostName: live.hostName ?? entry.hostName ?? null,
      cwd: live.cwd ?? entry.cwd ?? null,
      kind: live.kind ?? entry.kind ?? null,
      pinned: live.pinned === true,
      visitedAt: entry.visitedAt,
    });
  }

  for (const live of byKey.values()) {
    if (seen.has(live.workspaceKey)) continue;
    seen.add(live.workspaceKey);
    out.push({
      workspaceKey: live.workspaceKey,
      hostId: live.hostId,
      label: live.label,
      hostName: live.hostName ?? null,
      cwd: live.cwd ?? null,
      kind: live.kind ?? null,
      pinned: live.pinned === true,
      visitedAt: 0,
    });
  }

  return out;
}

export type WorkspaceSwitcherShortcutAction = 'next' | 'prev' | null;

/**
 * Arc-style recent-workspace switcher trigger:
 * - `Ctrl+Tab` / `Ctrl+Shift+Tab` (desktop / non-reserved hosts)
 * - `Alt+\`` / `Alt+Shift+\`` (web-safe fallback)
 */
export function resolveWorkspaceSwitcherShortcut(
  event: ShortcutKeyInput,
  options: { modalOpen?: boolean } = {},
): WorkspaceSwitcherShortcutAction {
  if (event.defaultPrevented || isImeComposing(event)) return null;
  if (options.modalOpen || isSensitiveInputTarget(event.target)) return null;
  const ctrlOnly = event.ctrlKey === true && event.altKey !== true && event.metaKey !== true;
  if (ctrlOnly && event.key === 'Tab') {
    return event.shiftKey ? 'prev' : 'next';
  }
  const altOnly = event.altKey === true && event.ctrlKey !== true && event.metaKey !== true;
  if (altOnly && (event.key === '`' || event.key === '~' || event.code === 'Backquote')) {
    return event.shiftKey ? 'prev' : 'next';
  }
  return null;
}

export function pushClosedTabUndo(
  stack: readonly ClosedTabUndoEntry[],
  entry: ClosedTabUndoEntry,
): ClosedTabUndoEntry[] {
  const deduped = stack.filter(
    (item) => !(item.workspaceKey === entry.workspaceKey && item.tab.id === entry.tab.id),
  );
  return [...deduped, entry].slice(-CLOSED_TAB_UNDO_MAX);
}

export function popClosedTabUndo(
  stack: readonly ClosedTabUndoEntry[],
  entryId?: string,
): { entry: ClosedTabUndoEntry | null; nextStack: ClosedTabUndoEntry[] } {
  if (stack.length === 0) return { entry: null, nextStack: [] };
  if (entryId) {
    const idx = stack.findIndex((item) => item.id === entryId);
    if (idx < 0) return { entry: null, nextStack: [...stack] };
    const entry = stack[idx]!;
    return { entry, nextStack: [...stack.slice(0, idx), ...stack.slice(idx + 1)] };
  }
  const entry = stack[stack.length - 1]!;
  return { entry, nextStack: stack.slice(0, -1) };
}
