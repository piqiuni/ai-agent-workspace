import type { Host, LogicalProject, Workspace } from './api';
import { dedupeWorkspaces } from './workspaceIdentity';

export interface NewSessionScope {
  project: LogicalProject | null;
  /** The caller asked for a specific project but it is not in the project list. */
  missingProject: boolean;
  hosts: Host[];
  workspaces: Workspace[];
}

/**
 * Project launches only offer Hosts and Workspaces registered on that project.
 * Until the workspace index has loaded, the project snapshot is the best
 * available source; once loaded, the live workspace records win.
 */
export function newSessionScope(
  projects: LogicalProject[],
  initialProjectId: string | null,
  hosts: Host[],
  allWorkspaces: Workspace[],
): NewSessionScope {
  const project =
    initialProjectId === null
      ? null
      : projects.find((entry) => entry.id === initialProjectId) ?? null;
  if (!project) {
    if (initialProjectId !== null) {
      return { project: null, missingProject: true, hosts: [], workspaces: [] };
    }
    return { project: null, missingProject: false, hosts, workspaces: dedupeWorkspaces(allWorkspaces) };
  }

  const snapshotIds = new Set(project.workspaces.map((workspace) => workspace.id));
  const loaded = allWorkspaces.filter(
    (workspace) =>
      workspace.projectId === project.id || snapshotIds.has(workspace.id),
  );
  const workspaces = dedupeWorkspaces(loaded.length > 0 ? loaded : project.workspaces);
  const hostIds = new Set(workspaces.map((workspace) => workspace.hostId));
  return {
    project,
    missingProject: false,
    hosts: hosts.filter((host) => hostIds.has(host.id)),
    workspaces,
  };
}

export interface ProjectLaunchGate {
  blocked: boolean;
  message: string | null;
}

/**
 * A project-scoped launch must name a workspace of that project. The workspace
 * select no longer offers "Provider default location" there, so an empty
 * workspaceId is a missing choice rather than a silent fall back to the CLI
 * default, which would create the task outside the project.
 */
export function projectLaunchGate(
  scope: NewSessionScope,
  workspaceId: string,
  hostId: string | null = null,
): ProjectLaunchGate {
  if (scope.missingProject) {
    return {
      blocked: true,
      message:
        'This project is no longer available. Close this dialog and open New session again.',
    };
  }
  if (!scope.project) return { blocked: false, message: null };
  if (scope.workspaces.length === 0) {
    return {
      blocked: true,
      message: 'This project has no workspaces yet. Add a workspace before creating a task.',
    };
  }
  if (!workspaceId) {
    return { blocked: true, message: 'Choose a workspace registered on this project.' };
  }
  const workspace = scope.workspaces.find((entry) => entry.id === workspaceId);
  if (!workspace) {
    return {
      blocked: true,
      message: 'The selected workspace is not part of this project.',
    };
  }
  if (hostId && workspace.hostId !== hostId) {
    return {
      blocked: true,
      message: 'The selected workspace is not registered on this Host.',
    };
  }
  return { blocked: false, message: null };
}
