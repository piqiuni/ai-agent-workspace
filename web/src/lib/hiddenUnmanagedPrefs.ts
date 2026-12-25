import { desktopBridge } from './desktop';
import { workspaceKeyFor } from './workspaceTabs';

export const HIDDEN_UNMANAGED_DIRS_STORAGE_KEY = 'sovrel.rail.hiddenUnmanagedDirs';
export const HIDDEN_UNMANAGED_DIRS_EVENT = 'sovrel:hidden-unmanaged-dirs-changed';

export function hiddenUnmanagedKey(
  hostId: string,
  cwd: string | null | undefined,
): string {
  return workspaceKeyFor(hostId, cwd);
}

export function loadHiddenUnmanagedDirs(): Set<string> {
  try {
    const raw = desktopBridge.storage.getItem(HIDDEN_UNMANAGED_DIRS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0),
    );
  } catch {
    return new Set();
  }
}

function saveHiddenUnmanagedDirs(keys: Set<string>): void {
  try {
    desktopBridge.storage.setItem(
      HIDDEN_UNMANAGED_DIRS_STORAGE_KEY,
      JSON.stringify([...keys]),
    );
  } catch {
    /* private mode or storage unavailable */
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(HIDDEN_UNMANAGED_DIRS_EVENT));
  }
}

export function hideUnmanagedDir(
  hostId: string,
  cwd: string | null | undefined,
): Set<string> {
  const next = loadHiddenUnmanagedDirs();
  next.add(hiddenUnmanagedKey(hostId, cwd));
  saveHiddenUnmanagedDirs(next);
  return next;
}

export function unhideUnmanagedDir(
  hostId: string,
  cwd: string | null | undefined,
): Set<string> {
  const next = loadHiddenUnmanagedDirs();
  next.delete(hiddenUnmanagedKey(hostId, cwd));
  saveHiddenUnmanagedDirs(next);
  return next;
}

export function restoreHiddenUnmanagedDirs(hostId?: string): Set<string> {
  const current = loadHiddenUnmanagedDirs();
  if (!hostId) {
    const empty = new Set<string>();
    saveHiddenUnmanagedDirs(empty);
    return empty;
  }
  const prefix = `${hostId}::`;
  const next = new Set([...current].filter((key) => !key.startsWith(prefix)));
  saveHiddenUnmanagedDirs(next);
  return next;
}

export function isUnmanagedDirHidden(
  hidden: ReadonlySet<string>,
  hostId: string,
  cwd: string | null | undefined,
): boolean {
  return hidden.has(hiddenUnmanagedKey(hostId, cwd));
}
