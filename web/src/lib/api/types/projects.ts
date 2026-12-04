import type { Project, Workspace, WorkspaceKind } from '../../../../../server/src/contracts.js';

export interface ProjectInfo {
  id: string;
  name: string;
  roots: string[];
}

export interface LogicalProject extends Project {
  workspaces: Workspace[];
}

export interface WorkspaceInput {
  projectId?: string | null;
  hostId: string;
  cwd: string;
  branch?: string | null;
  kind?: WorkspaceKind;
  parentWorkspaceId?: string | null;
}
