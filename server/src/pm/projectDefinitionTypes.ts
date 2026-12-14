export const PROJECT_DEFINITION_SOURCES = [
  "project-v2",
  "legacy-pm-v1",
  "default",
] as const;
export type ProjectDefinitionSource = (typeof PROJECT_DEFINITION_SOURCES)[number];

export const PROJECT_DEFINITION_FRESHNESS = ["fresh", "stale", "unknown"] as const;
export type ProjectDefinitionFreshness =
  (typeof PROJECT_DEFINITION_FRESHNESS)[number];

export interface ProjectArea {
  name: string;
  owner: string | null;
}

export interface ProjectGoalObject {
  id: string | null;
  title: string;
}

export type ProjectGoal = string | ProjectGoalObject;

export interface ProjectDocumentPaths {
  project: string;
  roadmap: string;
  issues: string;
  okr: string;
  reviews: string;
  milestones: string;
  adr: string;
  agents: string;
  changelog: string;
}

export type ProjectDocumentPathsPatch = Partial<ProjectDocumentPaths>;

export interface ProjectDefinitionV2 {
  schemaVersion: 2;
  projectId: string;
  name: string;
  areas: ProjectArea[];
  goals: ProjectGoal[];
  scope: string | null;
  documentPaths: ProjectDocumentPaths;
}

export interface ProjectDefinitionConflict {
  code:
    | "project_id_mismatch"
    | "legacy_project_id_conflict"
    | "legacy_path_conflict";
  field: "projectId" | "documentPaths.roadmap" | "documentPaths.issues";
  message: string;
  projectYamlValue: string | null;
  hubOrLegacyValue: string | null;
}

export interface ProjectDefinitionDiagnostic {
  code: "unknown_yaml_key" | "legacy_name_ignored";
  field: string;
  message: string;
}

export interface ProjectDefinitionIdentity {
  hubProjectId: string;
  documentProjectId: string;
  matches: boolean;
}

export interface ProjectDefinitionReadModel {
  revision: "project-definition-read-v1";
  source: ProjectDefinitionSource;
  freshness: ProjectDefinitionFreshness;
  sampledAt: number | null;
  workspaceId: string;
  hostId: string;
  identity: ProjectDefinitionIdentity;
  definition: ProjectDefinitionV2;
  diagnostics: ProjectDefinitionDiagnostic[];
}

export interface ProjectDefinitionCandidate {
  workspaceId: string;
  hostId: string;
  kind: "checkout" | "worktree";
  branch: string | null;
  label: string;
  source: ProjectDefinitionSource | "unknown";
  available: boolean;
  freshness: ProjectDefinitionFreshness;
  sampledAt: number | null;
  hasProjectYaml: boolean;
  hasLegacyPmJson: boolean;
  conflictCodes: string[];
  diagnostics: ProjectDefinitionDiagnostic[];
}

export interface ProjectDefinitionSelection {
  revision: "project-definition-selection-v1";
  projectId: string;
  hubProjectId: string;
  bindingWorkspaceId: string | null;
  candidates: ProjectDefinitionCandidate[];
  selected: ProjectDefinitionReadModel | null;
  requiresWorkspaceSelection: boolean;
  archive: ProjectArchiveMetadata;
}

export interface ProjectDefinitionSourcePreview {
  revision: "project-definition-source-preview-v1";
  operationId: string;
  projectId: string;
  previewDigest: string;
  target: {
    projectId: string;
    workspaceId: string;
    hostId: string;
  };
  binding: {
    currentWorkspaceId: string | null;
    nextWorkspaceId: string;
    changed: boolean;
  };
  source: ProjectDefinitionSource | "unknown";
  conflicts: ProjectDefinitionConflict[];
  diagnostics: ProjectDefinitionDiagnostic[];
}

export interface ProjectDefinitionSourceConfirmResult {
  revision: "project-definition-source-confirm-v1";
  operationId: string;
  projectId: string;
  workspaceId: string;
  changed: boolean;
}

export interface ProjectInitializationFilePlan {
  path: string;
  action: "would_create" | "skipped_exists" | "conflict";
  bytes: number | null;
  content: string | null;
  digest: string | null;
  code: string | null;
  message: string | null;
}

export interface ProjectInitializationReference {
  path: string;
  purpose: "workspace-instructions" | "change-history";
  owner: "#251";
  createdByThisOperation: false;
}

export interface ProjectInitializationPreview {
  revision: "project-initialization-preview-v1";
  operationId: string;
  projectId: string;
  workspaceId: string;
  hostId: string;
  previewDigest: string;
  source: ProjectDefinitionSource;
  target: {
    projectId: string;
    workspaceId: string;
    hostId: string;
    rootKind: "verified-workspace";
  };
  mappedDefinition: ProjectDefinitionV2;
  files: ProjectInitializationFilePlan[];
  conflicts: ProjectInitializationFilePlan[];
  references: ProjectInitializationReference[];
  changed: boolean;
}

export interface ProjectInitializationFileResult {
  path: string;
  action: "created" | "skipped_exists" | "failed";
  bytes: number | null;
  code: string | null;
  message: string | null;
}

export interface ProjectInitializationConfirmResult {
  revision: "project-initialization-confirm-v1";
  operationId: string;
  projectId: string;
  workspaceId: string;
  changed: boolean;
  partial: boolean;
  files: ProjectInitializationFileResult[];
  references: ProjectInitializationReference[];
}

export interface ProjectArchiveMetadata {
  projectId: string;
  state: "active" | "archived";
  archivedAt: number | null;
  reason: string | null;
}

export interface ProjectArchiveMutationResult {
  revision: "project-archive-v1";
  operationId: string;
  archive: ProjectArchiveMetadata;
  changed: boolean;
  retained: readonly string[];
}

export interface ProjectInitializationInput {
  areas?: ProjectArea[];
  goals?: ProjectGoal[];
  scope?: string | null;
  documentPaths?: ProjectDocumentPathsPatch;
}

export class ProjectDefinitionError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    code: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ProjectDefinitionError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
