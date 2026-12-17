import { desktopBridge } from './desktop';

const STORAGE_KEY = 'codex.rail.ignoredWorkspaceWarnings';
export const WORKSPACE_WARNING_PREFS_EVENT = 'sovrel:workspace-warning-prefs-changed';

type PrefStore = Pick<
  typeof desktopBridge.storage,
  'getItem' | 'setItem' | 'removeItem'
>;

function boundedPart(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 200 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

/**
 * Ignore state is scoped to the immutable Host + Workspace identity, not to
 * the display name or path, so renaming a project cannot leak an ignore
 * decision onto a different checkout.
 */
export function workspaceWarningKey(
  hostId: string | null | undefined,
  workspaceId: string | null | undefined,
): string | null {
  const host = String(hostId ?? '').trim();
  const workspace = String(workspaceId ?? '').trim();
  if (!boundedPart(host) || !boundedPart(workspace)) return null;
  return JSON.stringify([host, workspace]);
}

export function loadIgnoredWorkspaceWarnings(
  store: PrefStore = desktopBridge.storage,
): Set<string> {
  try {
    const raw = store.getItem(STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter(
        (entry): entry is string =>
          typeof entry === 'string' && entry.length > 2 && entry.length <= 500,
      ),
    );
  } catch {
    return new Set();
  }
}

function notifyPreferenceChange(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(WORKSPACE_WARNING_PREFS_EVENT));
}

export function saveIgnoredWorkspaceWarnings(
  value: ReadonlySet<string>,
  store: PrefStore = desktopBridge.storage,
): void {
  try {
    const bounded = [...value]
      .filter((entry) => entry.length > 2 && entry.length <= 500)
      .sort();
    if (bounded.length === 0) store.removeItem(STORAGE_KEY);
    else store.setItem(STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    /* private mode: keep the UI usable without persistence */
  }
  notifyPreferenceChange();
}

export function isWorkspaceWarningIgnored(
  hostId: string | null | undefined,
  workspaceId: string | null | undefined,
  store: PrefStore = desktopBridge.storage,
): boolean {
  const key = workspaceWarningKey(hostId, workspaceId);
  return key !== null && loadIgnoredWorkspaceWarnings(store).has(key);
}

export function setWorkspaceWarningIgnored(
  hostId: string | null | undefined,
  workspaceId: string | null | undefined,
  ignored: boolean,
  store: PrefStore = desktopBridge.storage,
): Set<string> {
  const key = workspaceWarningKey(hostId, workspaceId);
  const current = loadIgnoredWorkspaceWarnings(store);
  if (!key) return current;
  if (ignored) current.add(key);
  else current.delete(key);
  saveIgnoredWorkspaceWarnings(current, store);
  return current;
}
