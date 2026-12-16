import type { LogicalProject, Workspace } from './api';

/**
 * A Workspace row is identified by Host plus its canonical path and project
 * binding. Display names are deliberately not identities: identical folder
 * basenames can point at unrelated directories.
 */
export function canonicalWorkspacePath(cwd: string): string {
  const normalized = (cwd ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const path = normalized || '/';
  if (/^[A-Za-z]:\//.test(path) || path.startsWith('//')) return path.toLowerCase();
  return path;
}

export function workspaceEntityKey(workspace: Workspace): string {
  return [
    workspace.hostId,
    canonicalWorkspacePath(workspace.cwd),
    workspace.projectId ?? '',
    workspace.branch ?? '',
    workspace.kind ?? '',
  ].join('::');
}

/**
 * Remove only byte-for-byte duplicate entities. Distinct directories that
 * happen to share a name are preserved.
 */
export function dedupeWorkspaces(workspaces: readonly Workspace[]): Workspace[] {
  const seen = new Set<string>();
  const rows: Workspace[] = [];
  for (const workspace of workspaces) {
    const key = workspaceEntityKey(workspace);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(workspace);
  }
  return rows;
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

  const used = new Set<string>();
  const names = new Map<string, string>();
  for (const [index, workspace] of workspaces.entries()) {
    const base = bases[index] ?? baseNameOf(workspace.cwd);
    let label = base;
    if ((counts.get(base) ?? 0) > 1) {
      label = `${base} · ${shortWorkspaceSuffix(workspace.cwd)}`;
    }
    if (used.has(label)) {
      label = `${label} · ${workspace.id.slice(0, 8)}`;
    }
    used.add(label);
    names.set(workspace.id, label);
  }
  return names;
}
