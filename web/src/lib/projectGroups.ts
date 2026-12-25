import type {
  Host,
  LogicalProject,
  ProjectInfo,
  SessionSummary,
  Workspace,
  WorkspaceKind,
} from './api';
import {
  normalizeWorkspacePath,
  resolveWorkspaceKeyForSession,
  workspaceKeyFor,
} from './workspaceTabs';
import {
  isSessionActivelyRunning,
  isSessionWaitingApproval,
} from './sessionStatus';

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

export interface WorkspaceStatusSummary {
  runningCount: number;
  waitingCount: number;
  approvalCount: number;
  unreadCount: number;
  sessionCount: number;
  heartbeatActive: boolean;
  latestUpdatedAt: number;
}

export interface PaseoWorkspaceNode {
  workspaceKey: string;
  hostId: string;
  cwd: string | null;
  name: string;
  workspaceId: string | null;
  logicalProjectId: string | null;
  kind: WorkspaceKind | null;
  branch: string | null;
  managed: boolean;
  pinned?: boolean;
  archived?: boolean;
  archivedAt?: number | null;
  verification?: {
    state: string;
    errorCode: string | null;
    error: string | null;
    context?: Workspace['verificationContext'];
  } | null;
  sessions: SessionSummary[];
  status: WorkspaceStatusSummary;
}

export interface PaseoHostNode {
  host: Host;
  workspaces: PaseoWorkspaceNode[];
  unmanaged: PaseoWorkspaceNode[];
  status: WorkspaceStatusSummary;
}

export interface GlobalSessionMatch {
  host: Host;
  session: SessionSummary;
  workspaceKey: string;
  workspaceName: string;
}

export interface HostWorkspacesOptions {
  workspaces?: readonly Workspace[];
  unread?: ReadonlySet<string>;
  approvalCounts?: ReadonlyMap<string, number>;
  ungroupedLabel?: string;
}

function matchingRoot(roots: readonly string[], cwd: string): string | null {
  const normalizedCwd = normalizeWorkspacePath(cwd);
  if (!normalizedCwd) return null;
  return (
    roots
      .map((root) => root.trim())
      .filter(Boolean)
      .filter((root) => {
        const normalizedRoot = normalizeWorkspacePath(root);
        if (!normalizedRoot) return false;
        return (
          normalizedCwd === normalizedRoot ||
          (normalizedRoot === '/'
            ? normalizedCwd.startsWith('/')
            : normalizedCwd.startsWith(`${normalizedRoot}/`))
        );
      })
      .sort((left, right) => right.length - left.length)[0] ?? null
  );
}

function rootOf(project: ProjectInfo, cwd: string): string | null {
  return matchingRoot(project.roots, cwd);
}

function folderName(path: string | null | undefined, fallback: string): string {
  if (!path) return fallback;
  const trimmed = path.replace(/[\\/]+$/, '');
  if (!trimmed) return path.startsWith('/') ? '/' : fallback;
  return trimmed.split(/[\\/]/).filter(Boolean).at(-1) ?? fallback;
}

export function summarizeWorkspaceStatus(
  hostId: string,
  sessions: readonly SessionSummary[],
  unread: ReadonlySet<string> = new Set(),
  approvalCounts: ReadonlyMap<string, number> = new Map(),
): WorkspaceStatusSummary {
  let runningCount = 0;
  let waitingCount = 0;
  let approvalCount = 0;
  let unreadCount = 0;
  let heartbeatActive = false;
  let latestUpdatedAt = 0;

  for (const session of sessions) {
    const key = `${hostId}:${session.id}`;
    if (isSessionActivelyRunning(session)) {
      runningCount += 1;
    }
    const explicitWaiting = Math.max(0, Math.trunc(session.waitingCount ?? 0));
    if (explicitWaiting > 0) {
      waitingCount += explicitWaiting;
    } else if (isSessionWaitingApproval(session)) {
      waitingCount += 1;
    }
    if (session.heartbeatActive === true) {
      heartbeatActive = true;
    }
    const explicitApprovals = approvalCounts.get(key) ?? 0;
    if (explicitApprovals > 0) {
      approvalCount += explicitApprovals;
    } else if (isSessionWaitingApproval(session)) {
      approvalCount += 1;
    }
    if (unread.has(key)) {
      unreadCount += 1;
    }
    const updatedAt = session.updatedAt ?? 0;
    if (updatedAt > latestUpdatedAt) latestUpdatedAt = updatedAt;
  }

  return {
    runningCount,
    waitingCount,
    approvalCount,
    unreadCount,
    sessionCount: sessions.length,
    heartbeatActive,
    latestUpdatedAt,
  };
}

function collectManagedWorkspacesForHost(
  hostId: string,
  logicalProjects: readonly LogicalProject[],
  workspaces: readonly Workspace[],
): Workspace[] {
  const byKey = new Map<string, Workspace>();
  for (const project of logicalProjects) {
    for (const workspace of project.workspaces) {
      if (workspace.hostId !== hostId) continue;
      const key = workspaceKeyFor(hostId, workspace.cwd);
      byKey.set(key, {
        ...workspace,
        projectId: workspace.projectId ?? project.id,
      });
    }
  }
  for (const workspace of workspaces) {
    if (workspace.hostId !== hostId) continue;
    const key = workspaceKeyFor(hostId, workspace.cwd);
    const existing = byKey.get(key);
    byKey.set(key, {
      ...existing,
      ...workspace,
      projectId: workspace.projectId ?? existing?.projectId ?? null,
    });
  }
  return [...byKey.values()];
}

function nativeProjectNameForSession(
  session: SessionSummary,
  nativeProjects: readonly ProjectInfo[],
): string | null {
  const nativeProjectId = session.nativeProjectId ?? session.projectId;
  if (nativeProjectId) {
    const byId = nativeProjects.find((project) => project.id === nativeProjectId);
    if (byId?.name) return byId.name;
  }
  if (!session.cwd) return null;
  const match = nativeProjects
    .map((project) => ({ project, root: rootOf(project, session.cwd!) }))
    .filter((entry): entry is { project: ProjectInfo; root: string } => entry.root !== null)
    .sort((left, right) => right.root.length - left.root.length)[0];
  return match?.project.name ?? null;
}

/**
 * Builds the Paseo two-level Host -> Workspace tree.
 * - Level 1: Hosts (preserving provided host order, with aggregated status)
 * - Level 2: Managed workspaces (checkouts and Git worktrees) on each Host
 * - Fallback group per Host: Unmanaged directories discovered from sessions
 */
export function groupHostWorkspaces(
  hosts: readonly Host[],
  sessionsByHost: ReadonlyMap<string, readonly SessionSummary[]>,
  projectsByHost: ReadonlyMap<string, readonly ProjectInfo[]>,
  logicalProjects: readonly LogicalProject[] = [],
  options: HostWorkspacesOptions = {},
): PaseoHostNode[] {
  const allWorkspaces = options.workspaces ?? [];
  const unread = options.unread ?? new Set<string>();
  const approvalCounts = options.approvalCounts ?? new Map<string, number>();
  const ungroupedLabel = options.ungroupedLabel ?? 'Chats';
  const projectById = new Map(logicalProjects.map((project) => [project.id, project]));

  return hosts.map((host) => {
    const hostManaged = collectManagedWorkspacesForHost(
      host.id,
      logicalProjects,
      allWorkspaces,
    );
    const projectWorkspaceCounts = new Map<string, number>();
    for (const workspace of hostManaged) {
      if (!workspace.projectId) continue;
      projectWorkspaceCounts.set(
        workspace.projectId,
        (projectWorkspaceCounts.get(workspace.projectId) ?? 0) + 1,
      );
    }

    const managedMap = new Map<string, PaseoWorkspaceNode>();
    for (const workspace of hostManaged) {
      const key = workspaceKeyFor(host.id, workspace.cwd);
      const logical = workspace.projectId ? projectById.get(workspace.projectId) ?? null : null;
      const multipleInProject =
        workspace.projectId !== null &&
        (projectWorkspaceCounts.get(workspace.projectId) ?? 0) > 1;
      const displayName =
        workspace.kind === 'worktree' || multipleInProject
          ? folderName(workspace.cwd, logical?.name ?? ungroupedLabel)
          : logical?.name || folderName(workspace.cwd, ungroupedLabel);

      managedMap.set(key, {
        workspaceKey: key,
        hostId: host.id,
        cwd: workspace.cwd,
        name: displayName,
        workspaceId: workspace.id,
        logicalProjectId: workspace.projectId ?? null,
        kind: workspace.kind ?? null,
        branch: workspace.branch ?? null,
        managed: true,
        pinned: workspace.pinned === true,
        archived: workspace.archived === true,
        archivedAt: workspace.archivedAt ?? null,
        verification: workspace.verification
          ? {
              state: workspace.verification.state,
              errorCode: workspace.verification.errorCode,
              error: workspace.verification.error,
              context: workspace.verificationContext ?? null,
            }
          : workspace.verificationContext
            ? {
                state: workspace.verificationContext.state,
                errorCode: workspace.verificationContext.reasonCode,
                error: null,
                context: workspace.verificationContext,
              }
            : null,
        sessions: [],
        status: {
          runningCount: 0,
          waitingCount: 0,
          approvalCount: 0,
          unreadCount: 0,
          sessionCount: 0,
          heartbeatActive: false,
          latestUpdatedAt: 0,
        },
      });
    }

    const unmanagedMap = new Map<string, PaseoWorkspaceNode>();
    const nativeProjects = projectsByHost.get(host.id) ?? [];
    const hostSessions = sessionsByHost.get(host.id) ?? [];

    for (const session of hostSessions) {
      const resolvedKey = resolveWorkspaceKeyForSession(
        host.id,
        session.cwd,
        hostManaged,
        session.workspaceId,
      );
      const managedNode = managedMap.get(resolvedKey);
      if (managedNode) {
        managedNode.sessions.push(session);
        continue;
      }

      const existing = unmanagedMap.get(resolvedKey);
      if (existing) {
        existing.sessions.push(session);
        continue;
      }
      const nativeName = nativeProjectNameForSession(session, nativeProjects);
      unmanagedMap.set(resolvedKey, {
        workspaceKey: resolvedKey,
        hostId: host.id,
        cwd: session.cwd ?? null,
        name: nativeName || folderName(session.cwd, ungroupedLabel),
        workspaceId: null,
        logicalProjectId: null,
        kind: null,
        branch: null,
        managed: false,
        verification: null,
        sessions: [session],
        status: {
          runningCount: 0,
          waitingCount: 0,
          approvalCount: 0,
          unreadCount: 0,
          sessionCount: 0,
          heartbeatActive: false,
          latestUpdatedAt: 0,
        },
      });
    }

    const finalize = (nodes: Iterable<PaseoWorkspaceNode>): PaseoWorkspaceNode[] =>
      [...nodes]
        .map((node) => {
          const sortedSessions = node.sessions
            .slice()
            .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
          return {
            ...node,
            sessions: sortedSessions,
            status: summarizeWorkspaceStatus(host.id, sortedSessions, unread, approvalCounts),
          };
        })
        .sort(
          (left, right) =>
            (right.pinned ? 1 : 0) - (left.pinned ? 1 : 0) ||
            right.status.latestUpdatedAt - left.status.latestUpdatedAt ||
            left.name.localeCompare(right.name),
        );

    const managedNodes = finalize(managedMap.values());
    const unmanagedNodes = finalize(unmanagedMap.values());
    const hostStatus = summarizeWorkspaceStatus(host.id, hostSessions, unread, approvalCounts);

    return {
      host,
      workspaces: managedNodes,
      unmanaged: unmanagedNodes,
      status: hostStatus,
    };
  });
}

export function findWorkspaceNode(
  hostNodes: readonly PaseoHostNode[],
  workspaceKey: string | null,
): PaseoWorkspaceNode | null {
  if (!workspaceKey) return null;
  for (const hostNode of hostNodes) {
    const managed = hostNode.workspaces.find((node) => node.workspaceKey === workspaceKey);
    if (managed) return managed;
    const unmanaged = hostNode.unmanaged.find((node) => node.workspaceKey === workspaceKey);
    if (unmanaged) return unmanaged;
  }
  return null;
}

/**
 * Returns every session belonging to a given workspaceKey, sorted newest-first.
 */
export function sessionsForWorkspace(
  workspaceKey: string | null,
  sessionsByHost: ReadonlyMap<string, readonly SessionSummary[]>,
  managedWorkspaces: readonly Pick<Workspace, 'id' | 'hostId' | 'cwd'>[] = [],
): SessionSummary[] {
  if (!workspaceKey) return [];
  const results: SessionSummary[] = [];
  for (const [hostId, sessions] of sessionsByHost) {
    for (const session of sessions) {
      const resolved = resolveWorkspaceKeyForSession(
        hostId,
        session.cwd,
        managedWorkspaces,
        session.workspaceId,
      );
      if (resolved === workspaceKey) {
        results.push(session);
      }
    }
  }
  return results.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
}

/**
 * Global search across all sessions on all visible Hosts (managed and unmanaged).
 */
export function searchGlobalSessions(
  hosts: readonly Host[],
  sessionsByHost: ReadonlyMap<string, readonly SessionSummary[]>,
  query: string,
  managedWorkspaces: readonly Workspace[] = [],
  projectsByHost: ReadonlyMap<string, readonly ProjectInfo[]> = new Map(),
  logicalProjects: readonly LogicalProject[] = [],
  ungroupedLabel = 'Chats',
): GlobalSessionMatch[] {
  const needle = query.trim().toLowerCase();
  const hostNodes = groupHostWorkspaces(
    hosts,
    sessionsByHost,
    projectsByHost,
    logicalProjects,
    { workspaces: managedWorkspaces, ungroupedLabel },
  );
  const matches: GlobalSessionMatch[] = [];

  for (const hostNode of hostNodes) {
    const allNodes = [...hostNode.workspaces, ...hostNode.unmanaged];
    for (const wsNode of allNodes) {
      for (const session of wsNode.sessions) {
        if (needle) {
          const haystack = [
            session.title,
            session.id,
            session.cwd ?? '',
            session.preview ?? '',
            session.provider ?? '',
            wsNode.name,
            hostNode.host.name,
          ]
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(needle)) continue;
        }
        matches.push({
          host: hostNode.host,
          session,
          workspaceKey: wsNode.workspaceKey,
          workspaceName: wsNode.name,
        });
      }
    }
  }

  return matches.sort(
    (left, right) => (right.session.updatedAt ?? 0) - (left.session.updatedAt ?? 0),
  );
}

// Legacy helpers preserved for compatibility with existing callers/tests.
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
        (session.cwd ? `cwd:${normalizeWorkspacePath(session.cwd)}` : 'unassigned');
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

export function groupImportedProjects(
  hosts: Host[],
  sessionsByHost: Map<string, SessionSummary[]>,
  logicalProjects: LogicalProject[],
): ProjectSessionGroup[] {
  const visibleHosts = new Map(hosts.map((host) => [host.id, host]));
  const groups = new Map<string, ProjectSessionGroup>();

  for (const project of logicalProjects) {
    const projectHosts = project.workspaces
      .map((workspace) => visibleHosts.get(workspace.hostId))
      .filter((host): host is Host => host !== undefined)
      .filter(
        (host, index, entries) =>
          entries.findIndex((entry) => entry.id === host.id) === index,
      );
    if (projectHosts.length === 0) continue;
    groups.set(`logical:${project.id}`, {
      key: `logical:${project.id}`,
      name: project.name,
      root: null,
      logicalProjectId: project.id,
      hosts: projectHosts,
      sessions: [],
      at: 0,
    });
  }

  for (const host of hosts) {
    for (const session of sessionsByHost.get(host.id) ?? []) {
      const match = projectForSession(host.id, session, [], logicalProjects);
      if (!match.logicalProjectId) continue;
      const group = groups.get(`logical:${match.logicalProjectId}`);
      if (!group) continue;
      group.sessions.push({ host, session });
      group.at = Math.max(group.at, session.updatedAt ?? 0);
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

export function countUnimportedSessions(
  hosts: Host[],
  sessionsByHost: Map<string, SessionSummary[]>,
  projectsByHost: Map<string, ProjectInfo[]>,
  logicalProjects: LogicalProject[],
): number {
  let count = 0;
  for (const host of hosts) {
    const nativeProjects = projectsByHost.get(host.id) ?? [];
    for (const session of sessionsByHost.get(host.id) ?? []) {
      const match = projectForSession(host.id, session, nativeProjects, logicalProjects);
      if (!match.logicalProjectId) count += 1;
    }
  }
  return count;
}
