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

export interface WorkspaceReferenceCount {
  table: string;
  column: string;
  count: number;
}

export interface WorkspaceReferenceSnapshot {
  revision: 'workspace-reference-snapshot-v1';
  workspaceId: string;
  fingerprint: string;
  totalReferences: number;
  references: WorkspaceReferenceCount[];
  childWorkspaceIds: string[];
  requiresResolution: boolean;
  allowedResolution: 'explicit_reparent';
}

export interface WorkspaceDeleteImpact extends WorkspaceReferenceSnapshot {
  reparentTargets: Workspace[];
}

export interface WorkspaceDeletionRequest {
  confirm: true;
  expectedFingerprint: string;
  reparentToWorkspaceId: string;
}

export interface WorkspaceDeletionReceipt {
  reparented: boolean;
  targetWorkspaceId?: string;
  snapshot: WorkspaceReferenceSnapshot;
}

export interface WorkspaceDeletionResponse {
  ok: true;
  deletion: WorkspaceDeletionReceipt;
}

export type ArchivePreflightTargetType = 'workspace' | 'project' | 'task-workspace';

export interface ArchivePreflightWarning {
  code: 'uncommitted_changes' | 'active_agents' | 'git_status_unknown' | 'worktree_bound';
  message: string;
  count?: number;
  workspaceId?: string;
}

export interface ArchivePreflightGitSummary {
  status: 'clean' | 'dirty' | 'not_git_repo' | 'unknown';
  isGitRepo: boolean;
  dirty: boolean;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  totalChanged: number;
  branch: string | null;
  error: string | null;
}

export interface ArchivePreflightActiveAgent {
  source: 'turn_activity' | 'turn_lease' | 'delegation';
  hostId: string;
  sessionId: string;
  status: string;
  workspaceId: string | null;
}

export interface ArchivePreflightResult {
  targetType: ArchivePreflightTargetType;
  targetId: string;
  safeToArchive: boolean;
  requiresConfirm: boolean;
  warnings: ArchivePreflightWarning[];
  git: ArchivePreflightGitSummary;
  activeAgents: ArchivePreflightActiveAgent[];
  workspacesChecked: number;
  checkedAt: number;
}
