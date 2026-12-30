import type { TaskWorkspace } from '../../lib/api';
import type { PaseoHostNode, PaseoWorkspaceNode } from '../../lib/projectGroups';

export function workspaceMatchesQuery(
  node: PaseoWorkspaceNode,
  hostName: string,
  needle: string,
): boolean {
  if ([node.name, node.cwd ?? '', node.branch ?? '', hostName].join(' ').toLowerCase().includes(needle)) {
    return true;
  }
  return node.sessions.some(
    (s) =>
      s.archived !== true &&
      [s.customTitle ?? '', s.title ?? '', s.preview ?? ''].join(' ').toLowerCase().includes(needle),
  );
}

export function taskWorkspaceMatchesQuery(
  tw: TaskWorkspace,
  hostName: string,
  needle: string,
): boolean {
  const haystack = [
    tw.title,
    tw.projectCwd,
    tw.worktreePath ?? '',
    tw.branchName ?? '',
    tw.tags.join(' '),
    hostName,
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(needle);
}

/**
 * Pure keyword filter over Host -> Workspace nodes. Matches workspace display
 * name, directory path, git branch, host name, or active session titles.
 */
export function filterWorkspaceHostNodes(
  hostNodes: readonly PaseoHostNode[],
  query: string,
): PaseoHostNode[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...hostNodes];

  const filtered: PaseoHostNode[] = [];
  for (const hostNode of hostNodes) {
    const hostName = hostNode.host.name;
    if (hostName.toLowerCase().includes(needle)) {
      filtered.push(hostNode);
      continue;
    }
    const workspaces = hostNode.workspaces.filter((ws) =>
      workspaceMatchesQuery(ws, hostName, needle),
    );
    const unmanaged = hostNode.unmanaged.filter((ws) =>
      workspaceMatchesQuery(ws, hostName, needle),
    );
    if (workspaces.length > 0 || unmanaged.length > 0) {
      filtered.push({ ...hostNode, workspaces, unmanaged });
    }
  }
  return filtered;
}

export function projectFolderLabel(cwd: string): string {
  const cleaned = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  return cleaned.split('/').filter(Boolean).at(-1) || cleaned || 'Workspace';
}
