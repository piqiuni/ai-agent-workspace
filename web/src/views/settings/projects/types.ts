import type { Host, Workspace, WorkspaceKind } from '../../../lib/api';

export interface WorkspaceDraft {
  projectId: string;
  branch: string;
  kind: WorkspaceKind;
  parentWorkspaceId: string;
}

export interface NewWorkspaceDraft {
  projectId: string;
  hostId: string;
  cwd: string;
  branch: string;
  kind: WorkspaceKind;
  parentWorkspaceId: string;
}

export function draftOf(workspace: Workspace): WorkspaceDraft {
  return {
    projectId: workspace.projectId ?? '',
    branch: workspace.branch ?? '',
    kind: workspace.kind,
    parentWorkspaceId: workspace.parentWorkspaceId ?? '',
  };
}

export function hostKindName(kind: Host['kind']): string {
  if (kind === 'ssh') return 'SSH';
  if (kind === 'ws') return 'WS';
  if (kind === 'agent') return 'Agent';
  return 'Local';
}
