import type { Host, ProjectInfo, SessionSummary } from './api';

export interface ProjectSessionGroup {
  key: string;
  name: string;
  root: string | null;
  host: Host;
  sessions: SessionSummary[];
  at: number;
}

function normalizePath(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(normalized) || normalized.startsWith('//')
    ? normalized.toLowerCase()
    : normalized;
}

function rootOf(project: ProjectInfo, cwd: string): string | null {
  return project.roots
    .map((root) => root.trim())
    .filter(Boolean)
    .filter((root) => {
      const normalizedRoot = normalizePath(root);
      const normalizedCwd = normalizePath(cwd);
      return (
        normalizedCwd === normalizedRoot ||
        normalizedCwd.startsWith(`${normalizedRoot}/`)
      );
    })
    .sort((left, right) => right.length - left.length)[0] ?? null;
}

function projectForSession(
  session: SessionSummary,
  projects: ProjectInfo[],
): { project: ProjectInfo | null; root: string | null } {
  const nativeProjectId = session.nativeProjectId ?? session.projectId;
  const byId = projects.find((project) => nativeProjectId && project.id === nativeProjectId);
  if (byId) return { project: byId, root: byId.roots[0] ?? null };

  if (!session.cwd) return { project: null, root: null };
  const matches = projects
    .map((project) => ({ project, root: rootOf(project, session.cwd!) }))
    .filter((entry): entry is { project: ProjectInfo; root: string } => entry.root !== null)
    .sort((left, right) => right.root.length - left.root.length);
  return matches[0] ?? { project: null, root: null };
}

function folderName(path: string | null, fallback: string): string {
  if (!path) return fallback;
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1) ?? fallback;
}

export function groupProjectSessions(
  hosts: Host[],
  sessionsByHost: Map<string, SessionSummary[]>,
  projectsByHost: Map<string, ProjectInfo[]>,
): ProjectSessionGroup[] {
  const groups = new Map<string, ProjectSessionGroup>();

  for (const host of hosts) {
    for (const session of sessionsByHost.get(host.id) ?? []) {
      const projects = projectsByHost.get(host.id) ?? [];
      const match = projectForSession(session, projects);
      const nativeProjectId = session.nativeProjectId ?? session.projectId;
      const scope = match.project
        ? `project:${match.project.id}`
        : nativeProjectId
          ? `native:${nativeProjectId}`
        : match.root
          ? `root:${normalizePath(match.root)}`
          : session.cwd
            ? `cwd:${normalizePath(session.cwd)}`
            : 'unassigned';
      const key = JSON.stringify([host.id, scope]);
      const group = groups.get(key) ?? {
        key,
        name: match.project?.name || folderName(match.root ?? session.cwd, 'Chats'),
        root: match.root ?? session.cwd,
        host,
        sessions: [],
        at: 0,
      };
      group.sessions.push(session);
      group.at = Math.max(group.at, session.updatedAt ?? 0);
      groups.set(key, group);
    }
  }

  return [...groups.values()]
    .map((group) => ({
      ...group,
      sessions: group.sessions
        .slice()
        .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0)),
    }))
    .sort((left, right) => right.at - left.at || left.name.localeCompare(right.name));
}
