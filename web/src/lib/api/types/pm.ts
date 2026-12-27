import type { ProviderId } from './contracts';

export type PmMode = 'markdown' | 'github';
export type WorkItemStatus =
  | 'backlog'
  | 'ready'
  | 'in_progress'
  | 'review'
  | 'blocked'
  | 'done'
  | 'inbox'
  | 'cancelled';
export type WorkItemType = 'epic' | 'feature' | 'bug' | 'chore' | 'doc' | 'task';
export type WorkItemPriority = 'p0' | 'p1' | 'p2' | 'p3';
export type BindingRole = 'intake' | 'primary' | 'worktree';

export interface DodItem {
  text: string;
  checked: boolean;
}

export interface WorkItemRuntimeBindingSummary {
  id: string;
  role: BindingRole;
  taskWorkspaceId: string | null;
  hostId: string | null;
  sessionId: string | null;
  provider: ProviderId | null;
  branch: string | null;
}

export interface WorkItemDiagnostic {
  code: 'unknown_status' | 'unknown_type' | 'malformed_frontmatter';
  field: 'status' | 'type' | 'frontmatter';
  value: string | null;
  message: string;
}

export interface WorkItem {
  id: string;
  ref: string;
  title: string;
  type: WorkItemType;
  phase: string | null;
  status: WorkItemStatus;
  priority: WorkItemPriority;
  ownerFiles: string[];
  dependsOn: string[];
  parentRef: string | null;
  githubIssue: string | null;
  dod: DodItem[];
  body: string;
  milestoneRef?: string | null;
  keyResultRefs?: string[];
  startDate?: string | null;
  dueDate?: string | null;
  estimateMinutes?: number | null;
  sourcePath?: string | null;
  externalUrl?: string | null;
  labels?: string[];
  bindings?: WorkItemRuntimeBindingSummary[];
  diagnostics?: WorkItemDiagnostic[] | null;
  contentDigest?: string | null;
  updatedAt: number;
}

export interface WorkItemFilter {
  status?: WorkItemStatus;
  phase?: string;
  type?: WorkItemType;
  search?: string;
}

export interface WorkItemInput {
  title: string;
  type?: WorkItemType;
  phase?: string | null;
  status?: WorkItemStatus;
  priority?: WorkItemPriority;
  ownerFiles?: string[];
  dependsOn?: string[];
  parentRef?: string | null;
  githubIssue?: string | null;
  dod?: DodItem[];
  body?: string;
  milestoneRef?: string | null;
  keyResultRefs?: string[];
  startDate?: string | null;
  dueDate?: string | null;
  estimateMinutes?: number | null;
  labels?: string[];
  intakeBindingId?: string;
}

export interface WorkItemPatch {
  title?: string;
  type?: WorkItemType;
  phase?: string | null;
  status?: WorkItemStatus;
  priority?: WorkItemPriority;
  ownerFiles?: string[];
  dependsOn?: string[];
  parentRef?: string | null;
  githubIssue?: string | null;
  dod?: DodItem[];
  dodIndex?: number;
  dodChecked?: boolean;
  body?: string;
  milestoneRef?: string | null;
  keyResultRefs?: string[];
  startDate?: string | null;
  dueDate?: string | null;
  estimateMinutes?: number | null;
  labels?: string[];
  expectedDigest?: string | null;
  expectedUpdatedAt?: number | null;
}

export interface PhaseSummary {
  id: string;
  title: string;
  milestoneNumber?: number | null;
  total: number;
  done: number;
  inProgress: number;
  ready: number;
  blocked: number;
  items: WorkItem[];
}

export interface ProjectPmConfig {
  userId: string;
  projectId: string;
  mode: PmMode;
  mdRoot: string;
  roadmapPath: string;
  githubRepo: string | null;
  githubProjectNumber: number | null;
  syncGitHubBoard?: boolean;
  branchTemplate: string;
  worktreeRoot: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectPmConfigPatch {
  mode?: PmMode;
  mdRoot?: string;
  roadmapPath?: string;
  githubRepo?: string | null;
  githubProjectNumber?: number | null;
  syncGitHubBoard?: boolean;
  branchTemplate?: string;
  worktreeRoot?: string | null;
}

export interface WorkItemBinding {
  id: string;
  userId: string;
  projectId: string;
  workItemRef: string;
  role: BindingRole;
  taskWorkspaceId: string | null;
  hostId: string | null;
  sessionId: string | null;
  provider: ProviderId | null;
  externalRef: string | null;
  branch: string | null;
  worktreePath: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface OwnerFileConflict {
  leftRef: string;
  leftTitle: string;
  rightRef: string;
  rightTitle: string;
  leftPattern: string;
  rightPattern: string;
  reason: 'exact' | 'prefix' | 'glob';
}

export interface PmDocEntry {
  path: string;
  title: string;
  category: 'roadmap' | 'spec' | 'adr' | 'issue' | 'progress';
  updatedAt: number;
}

export interface GitHubCapabilityReport {
  available: boolean;
  version: string | null;
  supportsSubIssues: boolean;
  authenticated: boolean;
  login: string | null;
  scopes: string[];
  missingScopes: string[];
  remediationCommand: string | null;
  warning: string | null;
}

export interface PmCapabilities {
  markdown: {
    available: boolean;
    mdRoot: string;
    hasRoadmap: boolean;
  };
  github: GitHubCapabilityReport;
}

export interface PmBootstrapFileEntry {
  path: string;
  action: 'created' | 'updated' | 'skipped_exists' | 'would_create';
  reason?: string;
}

export interface PmBootstrapResult {
  mode: PmMode;
  dryRun: boolean;
  files: PmBootstrapFileEntry[];
}

export interface PmStartWorkResult {
  item: WorkItem;
  binding: WorkItemBinding;
  taskWorkspace: {
    id: string;
    title: string;
    hostId: string;
    projectCwd: string;
    branchName: string | null;
    worktreePath: string | null;
  };
  conflicts: OwnerFileConflict[];
  composerDraft: string;
}

export interface PmPromoteItemPlan {
  ref: string;
  title: string;
  phase: string | null;
  action: 'would_create' | 'created' | 'skipped_mapped' | 'failed';
  githubIssue?: string | null;
  error?: string;
}

export interface PmPromoteResult {
  dryRun: boolean;
  githubRepo: string;
  phase: string | null;
  milestone: string | null;
  items: PmPromoteItemPlan[];
  createdCount: number;
  skippedCount: number;
  failedCount: number;
}

export interface PmSnapshotResult {
  dryRun: boolean;
  outputPath: string;
  markdown: string;
  written: boolean;
  totalItems: number;
  doneItems: number;
}
