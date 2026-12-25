import type { LogicalProject, Workspace } from './api';
import { normalizeWorkspacePath } from './workspaceTabs';

/**
 * A Workspace row is identified by Host plus its canonical path and project
 * binding. Display names are deliberately not identities: identical folder
 * basenames can point at unrelated directories.
 */
export function canonicalWorkspacePath(cwd: string): string {
  return normalizeWorkspacePath(cwd) || '/';
}

export function workspaceEntityKey(workspace: Pick<Workspace, 'hostId' | 'cwd'>): string {
  return `${workspace.hostId}::${canonicalWorkspacePath(workspace.cwd)}`;
}

function mergeDuplicateWorkspace(existing: Workspace, incoming: Workspace): Workspace {
  if (existing.id === incoming.id) {
    return {
      ...existing,
      ...incoming,
      projectId: incoming.projectId ?? existing.projectId ?? null,
      verification:
        incoming.verification === undefined
          ? existing.verification
          : incoming.verification,
      verificationContext:
        incoming.verificationContext === undefined
          ? existing.verificationContext
          : incoming.verificationContext,
    };
  }
  const incomingVerified = incoming.verification?.state === 'verified';
  const existingVerified = existing.verification?.state === 'verified';
  if (incomingVerified && !existingVerified) {
    return {
      ...existing,
      ...incoming,
      projectId: incoming.projectId ?? existing.projectId ?? null,
      pinned: incoming.pinned ?? existing.pinned,
      archived: incoming.archived ?? existing.archived,
      archivedAt: incoming.archivedAt ?? existing.archivedAt,
    };
  }
  if (existingVerified && !incomingVerified) {
    return {
      ...incoming,
      ...existing,
      projectId: existing.projectId ?? incoming.projectId ?? null,
      pinned: existing.pinned ?? incoming.pinned,
      archived: existing.archived ?? incoming.archived,
      archivedAt: existing.archivedAt ?? incoming.archivedAt,
    };
  }
  return {
    ...existing,
    projectId: existing.projectId ?? incoming.projectId ?? null,
    pinned: existing.pinned === true || incoming.pinned === true ? true : existing.pinned,
    archived: existing.archived ?? incoming.archived,
    archivedAt: existing.archivedAt ?? incoming.archivedAt,
  };
}

/**
 * Remove duplicate entities that resolve to the same `(hostId, canonicalWorkspacePath)`.
 * Distinct directories that happen to share a name are preserved.
 */
export function dedupeWorkspaces(workspaces: readonly Workspace[]): Workspace[] {
  const indexByKey = new Map<string, number>();
  const rows: Workspace[] = [];
  for (const workspace of workspaces) {
    const key = workspaceEntityKey(workspace);
    const existingIndex = indexByKey.get(key);
    if (existingIndex !== undefined) {
      rows[existingIndex] = mergeDuplicateWorkspace(rows[existingIndex]!, workspace);
      continue;
    }
    indexByKey.set(key, rows.length);
    rows.push(workspace);
  }
  return rows;
}

/**
 * Merge workspaces from logical projects and standalone workspace records,
 * strictly deduplicating by `(hostId, canonicalWorkspacePath)`.
 */
export function mergeManagedWorkspaces(
  logicalProjects: readonly LogicalProject[],
  workspaces: readonly Workspace[],
  hostId?: string,
): Workspace[] {
  const combined: Workspace[] = [];
  for (const project of logicalProjects) {
    for (const workspace of project.workspaces) {
      if (hostId && workspace.hostId !== hostId) continue;
      combined.push({
        ...workspace,
        projectId: workspace.projectId ?? project.id,
      });
    }
  }
  for (const workspace of workspaces) {
    if (hostId && workspace.hostId !== hostId) continue;
    combined.push(workspace);
  }
  return dedupeWorkspaces(combined);
}

function baseNameOf(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts[parts.length - 1] || path || '/';
}

export function shortWorkspaceSuffix(cwd: string): string {
  const parts = canonicalWorkspacePath(cwd).split('/').filter(Boolean);
  if (parts.length === 0) return '/';
  return parts.slice(-2).join('/');
}

/**
 * Give duplicate row labels a short path suffix. Unduplicated labels remain
 * unchanged so ordinary project names stay quiet.
 */
export function disambiguatedWorkspaceNames(
  workspaces: readonly Workspace[],
  projects: readonly LogicalProject[],
): Map<string, string> {
  const projectById = new Map(projects.map((project) => [project.id, project]));
  const bases = workspaces.map((workspace) => {
    const project = workspace.projectId
      ? projectById.get(workspace.projectId)
      : undefined;
    return project?.name?.trim() || baseNameOf(canonicalWorkspacePath(workspace.cwd));
  });
  const counts = new Map<string, number>();
  for (const base of bases) counts.set(base, (counts.get(base) ?? 0) + 1);

  const paths = workspaces.map(({ cwd }) => cwd.trim().replace(/\\/g, '/').split('/').filter(Boolean));
  const candidates = new Map<string, number[]>();
  for (const [index, base] of bases.entries()) {
    if ((counts.get(base) ?? 0) < 2) continue;
    const key = JSON.stringify([base, shortWorkspaceSuffix(workspaces[index]!.cwd)]);
    const group = candidates.get(key) ?? [];
    group.push(index);
    candidates.set(key, group);
  }
  const labels = [...bases];
  for (const group of candidates.values()) {
    // Include just enough parent folders to distinguish matching tails, independent of row order.
    const depth = Math.max(...group.map((index) => paths[index]!.length));
    let length = 2;
    while (length < depth) {
      const tails = new Set(group.map((index) => paths[index]!.slice(-length).join('/')));
      if (tails.size === group.length) break;
      length++;
    }
    for (const index of group) {
      const suffix = paths[index]!.slice(-length).join('/') || '/';
      labels[index] = `${bases[index]} · ${suffix}`;
    }
  }

  const repeated = new Set<string>();
  const seen = new Set<string>();
  for (const label of labels) {
    if (seen.has(label)) repeated.add(label);
    seen.add(label);
  }
  const names = new Map<string, string>();
  for (const [index, workspace] of workspaces.entries()) {
    const label = labels[index]!;
    names.set(workspace.id, repeated.has(label) ? `${label} · ${workspace.id}` : label);
  }
  return names;
}
