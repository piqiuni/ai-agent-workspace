/**
 * ADR 0025, ADR 0027, and ADR 0031: Shared declarative plugin contracts.
 *
 * Type-only module so `schema.ts` can use `import type` (fully erased by Node
 * native TypeScript execution for buildless `scripts/validate-plugin.mjs`).
 */

export type PluginSchemaVersion =
  | "sovrel-plugin-v1"
  | "sovrel-plugin-v2"
  | "sovrel-plugin-v3";

export type PluginEntrySlot = "extensions" | "collab";

export type PluginCapability =
  | "readonly-panel"
  | "external-link"
  | "quick-action"
  | "prompt-templates"
  | "workflow-presets"
  | "status-widgets"
  | "links-group"
  | "project-pages"
  | "task-fields"
  | "artifact-types"
  | "project-quick-actions";

export type PluginQuickAction =
  | "open-sessions"
  | "open-orchestrate"
  | "open-nodes"
  | "open-collab"
  | "open-workers"
  | "open-inbox"
  | "open-settings"
  | "open-meetings";

export type PluginTargetProvider = "any" | "codex" | "claude" | "agy";

export type PluginStatusWidgetSource =
  | "host-health"
  | "swarm-summary"
  | "pending-approvals"
  | "recent-delegations"
  | "usage-summary";

export type PluginDiagnosticCode =
  | "plugins_root_invalid"
  | "directory_limit_exceeded"
  | "invalid_directory_name"
  | "symlink_escape"
  | "not_regular_file"
  | "manifest_missing"
  | "manifest_too_large"
  | "manifest_read_error"
  | "invalid_json"
  | "unknown_field"
  | "invalid_schema_version"
  | "invalid_id"
  | "reserved_id"
  | "duplicate_id"
  | "invalid_version"
  | "invalid_display_name"
  | "invalid_description"
  | "invalid_entry_slot"
  | "unknown_capability"
  | "invalid_capabilities"
  | "invalid_external_url"
  | "invalid_quick_action"
  | "invalid_optional_field"
  | "v2_feature_requires_v2_schema"
  | "invalid_prompt_templates"
  | "invalid_workflow_presets"
  | "invalid_status_widgets"
  | "invalid_links_group"
  | "v3_feature_requires_v3_schema"
  | "invalid_permissions"
  | "invalid_requires"
  | "unknown_permission"
  | "missing_permission"
  | "unknown_contract"
  | "host_version_incompatible"
  | "contract_version_incompatible"
  | "invalid_project_pages"
  | "invalid_task_fields"
  | "invalid_artifact_types"
  | "invalid_project_quick_actions"
  | "duplicate_namespace"
  | "duplicate_contribution_id";

export type PluginProjectPermission =
  | "project.page.read"
  | "project.task-field.declare"
  | "project.artifact-type.declare"
  | "project.quick-action.invoke";

export type PluginProjectContributionKind =
  | "project-page"
  | "task-field"
  | "artifact-type"
  | "project-quick-action";

export type PluginContractId = "project-management" | "plugin-contributions";

export interface PluginVersionRequirements {
  minHostApiVersion: string;
  contracts: Partial<Record<PluginContractId, number>>;
}

export type PluginProjectPageSlot = "project-overview" | "task-detail" | "artifact-detail";

export interface PluginProjectPage {
  id: string;
  contributionId: string;
  title: string;
  description: string | null;
  slot: PluginProjectPageSlot;
  view?: { kind: "project-context"; query: string };
}

export type PluginTaskFieldValueType = "text" | "number" | "date" | "boolean" | "enum";

export interface PluginTaskField {
  id: string;
  contributionId: string;
  label: string;
  description: string | null;
  valueType: PluginTaskFieldValueType;
  enumOptions: string[];
}

export type PluginArtifactLocatorKind = "file" | "url" | "diff" | "report" | "note";

export interface PluginArtifactType {
  id: string;
  contributionId: string;
  title: string;
  description: string | null;
  acceptedLocatorKinds: PluginArtifactLocatorKind[];
}

export type PluginProjectQuickAction =
  | "open-project-overview"
  | "open-project-tasks"
  | "open-project-roadmap"
  | "open-project-okr"
  | "open-project-artifacts"
  | "open-project-settings";

export interface PluginProjectQuickActionItem {
  id: string;
  contributionId: string;
  label: string;
  action: PluginProjectQuickAction;
}

export interface PluginPromptTemplate {
  id: string;
  title: string;
  description: string | null;
  category: string | null;
  prompt: string;
  targetProvider: PluginTargetProvider;
}

export interface PluginWorkflowPreset {
  id: string;
  title: string;
  description: string | null;
  role: string;
  instructions: string;
  suggestedChecks: string[];
}

export interface PluginStatusWidget {
  id: string;
  title: string;
  source: PluginStatusWidgetSource;
  subtitle: string | null;
}

export interface PluginLinkItem {
  label: string;
  url: string;
  description: string | null;
}

export interface PluginManifestSummary {
  schemaVersion: PluginSchemaVersion;
  id: string;
  namespace: string;
  version: string;
  displayName: string;
  description: string;
  entrySlot: PluginEntrySlot;
  capabilities: PluginCapability[];
  panelSummary: string | null;
  externalUrl: string | null;
  externalLabel: string | null;
  quickAction: PluginQuickAction | null;
  quickActionLabel: string | null;
  promptTemplates: PluginPromptTemplate[];
  workflowPresets: PluginWorkflowPreset[];
  statusWidgets: PluginStatusWidget[];
  links: PluginLinkItem[];
  requires: PluginVersionRequirements | null;
  permissions: PluginProjectPermission[];
  projectPages: PluginProjectPage[];
  taskFields: PluginTaskField[];
  artifactTypes: PluginArtifactType[];
  projectQuickActions: PluginProjectQuickActionItem[];
  dirName: string;
}

export interface PluginDiagnostic {
  dirName: string;
  code: PluginDiagnosticCode;
  detail: string;
}

export interface PluginValidationIssue {
  path: string;
  code: PluginDiagnosticCode;
  message: string;
}

export interface PluginValidateResponse {
  valid: boolean;
  plugin?: PluginManifestSummary;
  errors: PluginValidationIssue[];
}

export interface PluginCatalogEntry {
  id: string;
  version: string;
  displayName: string;
  description: string;
  entrySlot: PluginEntrySlot;
  capabilities: PluginCapability[];
  installed: boolean;
  defaultEnabled?: boolean;
  manifest: Record<string, unknown>;
}

export interface PluginsDiscoveryResponse {
  schemaVersion: "sovrel-plugin-v3";
  supportedSchemas: readonly [
    "sovrel-plugin-v1",
    "sovrel-plugin-v2",
    "sovrel-plugin-v3",
  ];
  plugins: PluginManifestSummary[];
  diagnostics: PluginDiagnostic[];
  catalog: PluginCatalogEntry[];
  scannedAt: number;
}

export interface PluginInstallResponse {
  plugin: PluginManifestSummary;
  overwritten: boolean;
}

export interface PluginDeleteResponse {
  deleted: true;
  id: string;
}

export interface PluginTextSanitizer {
  redact(value: string): string;
  clip(value: string, maxChars: number): { text: string; truncated: boolean };
}

export interface ValidatePluginManifestOptions {
  dirName?: string;
  sanitizer?: PluginTextSanitizer;
  hostApiVersion?: string;
  contractVersions?: Partial<Record<PluginContractId, number>>;
}

export type PluginProjectGrantStatus = "active" | "revoked";

export interface PluginProjectGrant {
  grantId: string;
  projectId: string;
  pluginId: string;
  namespace: string;
  permissions: PluginProjectPermission[];
  status: PluginProjectGrantStatus;
  grantedAt: number;
  revokedAt: number | null;
  revision: number;
}

export interface PluginGlobalEnablement {
  pluginId: string;
  enabled: boolean;
  updatedAt: number;
}

export interface PluginCompatibilityResult {
  compatible: boolean;
  hostApiVersion: string;
  checkedContracts: Partial<Record<PluginContractId, number>>;
  issues: PluginValidationIssue[];
}

export type PluginProjectAccessReason =
  | "available"
  | "globally_disabled"
  | "project_grant_missing"
  | "project_grant_revoked"
  | "project_grant_conflict"
  | "permission_denied"
  | "incompatible";

export interface PluginProjectAccessDecision {
  available: boolean;
  projectId: string;
  pluginId: string;
  namespace: string;
  globalEnabled: boolean;
  projectAuthorized: boolean;
  grantId: string | null;
  reason: PluginProjectAccessReason;
  requiredPermissions: PluginProjectPermission[];
  missingPermissions: PluginProjectPermission[];
  compatibility: PluginCompatibilityResult;
}
