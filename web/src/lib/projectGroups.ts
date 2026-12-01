import type {
  Host,
  LogicalProject,
  ProjectInfo,
  SessionSummary,
} from './api';

export interface ProjectSessionEntry {
  host: Host;
  session: SessionSummary;
}

export interface ProjectSessionGroup {
  key: string;
  name: string;
  root: string | null;
  logicalProjectId: string | null;
  hosts: Host[];
  sessions: ProjectSessionEntry[];
  at: number;
}

function normalizePath(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(normalized) || normalized.startsWith('//')
    ? normalized.toLowerCase()
    : normalized;
}

function matchingRoot(roots: string[], cwd: string): string | null {
  const normalizedCwd = normalizePath(cwd);
  return roots
    .map((root) => root.trim())
    .filter(Boolean)
    .filter((root) => {
      const normalizedRoot = normalizePath(root);
      return (
        normalizedCwd === normalizedRoot ||
        normalizedCwd.startsWith(`${normalizedRoot}/`)
      );
    })
    .sort((left, right) => right.length - left.length)[0] ?? null;
}

function rootOf(project: ProjectInfo, cwd: string): string | null {
  return matchingRoot(project.roots, cwd);
}

function projectForSession(
  hostId: string,
  session: SessionSummary,
  projects: ProjectInfo[],
  logicalProjects: LogicalProject[],
): {
  projectName: string | null;
  scope: string | null;
  root: string | null;
  logicalProjectId: string | null;
} {
  const logicalMatches = logicalProjects
    .flatMap((project) =>
      project.workspaces
        .filter((workspace) => workspace.hostId === hostId)
        .map((workspace) => ({ project, root: matchingRoot([workspace.cwd], session.cwd ?? '') })),
    )
    .filter((entry): entry is { project: LogicalProject; root: string } => entry.root !== null)
    .sort((left, right) => right.root.length - left.root.length);
  const logical = logicalMatches[0];
  if (logical) {
    return {
      projectName: logical.project.name,
      scope: `logical:${logical.project.id}`,
      root: null,
      logicalProjectId: logical.project.id,
    };
  }

  const nativeProjectId = session.nativeProjectId ?? session.projectId;
  const byId = projects.find((project) => nativeProjectId && project.id === nativeProjectId);
  if (byId) {
    return {
      projectName: byId.name,
      scope: `native:${byId.id}`,
      root: byId.roots[0] ?? null,
      logicalProjectId: null,
    };
  }

  if (!session.cwd) {
    return {
      projectName: null,
      scope: nativeProjectId ? `native:${nativeProjectId}` : null,
      root: null,
      logicalProjectId: null,
    };
  }
  const matches = projects
    .map((project) => ({ project, root: rootOf(project, session.cwd!) }))
    .filter((entry): entry is { project: ProjectInfo; root: string } => entry.root !== null)
    .sort((left, right) => right.root.length - left.root.length);
  const match = matches[0];
  return match
    ? {
        projectName: match.project.name,
        scope: `native:${match.project.id}`,
        root: match.root,
        logicalProjectId: null,
      }
    : { projectName: null, scope: null, root: null, logicalProjectId: null };
}

function folderName(path: string | null, fallback: string): string {
  if (!path) return fallback;
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1) ?? fallback;
}

export function groupProjectSessions(
  hosts: Host[],
  sessionsByHost: Map<string, SessionSummary[]>,
  projectsByHost: Map<string, ProjectInfo[]>,
  logicalProjects: LogicalProject[] = [],
): ProjectSessionGroup[] {
  const groups = new Map<string, ProjectSessionGroup>();

  for (const host of hosts) {
    for (const session of sessionsByHost.get(host.id) ?? []) {
      const nativeProjects = projectsByHost.get(host.id) ?? [];
      const match = projectForSession(host.id, session, nativeProjects, logicalProjects);
      const scope =
        match.scope ??
        (session.cwd ? `cwd:${normalizePath(session.cwd)}` : 'unassigned');
      const key = match.scope?.startsWith('logical:')
        ? JSON.stringify([scope])
        : JSON.stringify([host.id, scope]);
      const group = groups.get(key) ?? {
        key,
        name: match.projectName || folderName(match.root ?? session.cwd, 'Chats'),
        root: match.scope?.startsWith('logical:') ? null : match.root ?? session.cwd,
        logicalProjectId: match.logicalProjectId,
        hosts: [],
        sessions: [],
        at: 0,
      };
      if (!group.hosts.some((entry) => entry.id === host.id)) group.hosts.push(host);
      group.sessions.push({ host, session });
      group.at = Math.max(group.at, session.updatedAt ?? 0);
      groups.set(key, group);
    }
  }

  return [...groups.values()]
    .map((group) => ({
      ...group,
      hosts: group.hosts.slice().sort((left, right) => left.name.localeCompare(right.name)),
      sessions: group.sessions
        .slice()
        .sort((left, right) => (right.session.updatedAt ?? 0) - (left.session.updatedAt ?? 0)),
    }))
    .sort((left, right) => right.at - left.at || left.name.localeCompare(right.name));
}
