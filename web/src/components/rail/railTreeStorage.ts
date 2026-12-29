import { desktopBridge } from '../../lib/desktop';

export const COLLAPSED_HOSTS_KEY = 'codex.rail.collapsedHosts';
export const COLLAPSED_PROJECTS_KEY = 'sovrel.rail.collapsedProjects';
export const EXPANDED_WORKSPACES_KEY = 'codex.rail.expandedWorkspaces';
export const EXPANDED_UNMANAGED_KEY = 'codex.rail.expandedUnmanaged';
export const COLLAPSED_WS_CARDS_KEY = 'sovrel.workspaceMode.collapsedWorkspaces';

export function loadCollapsedSet(key: string): Set<string> {
  try {
    const raw = desktopBridge.storage.getItem(key);
    return raw ? new Set(JSON.parse(raw) as string[]) : new Set<string>();
  } catch {
    return new Set<string>();
  }
}

export function saveCollapsedSet(key: string, value: Set<string>): void {
  try {
    desktopBridge.storage.setItem(key, JSON.stringify([...value]));
  } catch {
    /* private mode */
  }
}

export function toggled(current: Set<string>, key: string): Set<string> {
  const next = new Set(current);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}
