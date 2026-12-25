export const PLUGIN_SCHEMA_V1 = 'sovrel-plugin-v1' as const;
export const PLUGIN_SCHEMA_V2 = 'sovrel-plugin-v2' as const;
export const PLUGIN_SCHEMA_V3 = 'sovrel-plugin-v3' as const;
export const SUPPORTED_PLUGIN_SCHEMAS = [
  PLUGIN_SCHEMA_V1,
  PLUGIN_SCHEMA_V2,
  PLUGIN_SCHEMA_V3,
] as const;

export type PluginSchemaVersion = (typeof SUPPORTED_PLUGIN_SCHEMAS)[number];

export type PluginEntrySlot = 'extensions' | 'collab';

export type PluginCapability =
  | 'readonly-panel'
  | 'external-link'
  | 'quick-action'
  | 'prompt-templates'
  | 'workflow-presets'
  | 'status-widgets'
  | 'links-group'
  | 'project-pages'
  | 'task-fields'
  | 'artifact-types'
  | 'project-quick-actions';

export type PluginQuickAction =
  | 'open-sessions'
  | 'open-orchestrate'
  | 'open-nodes'
  | 'open-collab'
  | 'open-workers'
  | 'open-inbox'
  | 'open-settings'
  | 'open-meetings';

export type PluginTargetProvider = 'any' | 'codex' | 'claude' | 'agy';

export type PluginStatusWidgetSource =
  | 'host-health'
  | 'swarm-summary'
  | 'pending-approvals'
  | 'recent-delegations'
  | 'usage-summary';

export interface PluginPromptTemplate {
  id: string;
  title: string;
  description?: string | null;
  category?: string | null;
  prompt: string;
  targetProvider: PluginTargetProvider;
}

export interface PluginWorkflowPreset {
  id: string;
  title: string;
  description?: string | null;
  role: string;
  instructions: string;
  suggestedChecks: string[];
}

export interface PluginStatusWidget {
  id: string;
  title: string;
  source: PluginStatusWidgetSource;
  subtitle?: string | null;
}

export interface PluginLinkItem {
  label: string;
  url: string;
  description?: string | null;
}

export type PluginDiagnosticCode =
  | 'plugins_root_invalid'
  | 'directory_limit_exceeded'
  | 'invalid_directory_name'
  | 'symlink_escape'
  | 'not_regular_file'
  | 'manifest_missing'
  | 'manifest_too_large'
  | 'manifest_read_error'
  | 'invalid_json'
  | 'unknown_field'
  | 'invalid_schema_version'
  | 'invalid_id'
  | 'reserved_id'
  | 'duplicate_id'
  | 'invalid_version'
  | 'invalid_display_name'
  | 'invalid_description'
  | 'invalid_entry_slot'
  | 'unknown_capability'
  | 'invalid_capabilities'
  | 'invalid_external_url'
  | 'invalid_quick_action'
  | 'invalid_optional_field'
  | 'v2_feature_requires_v2_schema'
  | 'invalid_prompt_templates'
  | 'invalid_workflow_presets'
  | 'invalid_status_widgets'
  | 'invalid_links_group'
  | import('../../../../../server/src/plugins/types').PluginDiagnosticCode;

export interface PluginManifestSummary {
  namespace?: string;
  requires?: import('../../../../../server/src/plugins/types').PluginVersionRequirements | null;
  permissions?: import('../../../../../server/src/plugins/types').PluginProjectPermission[];
  projectPages?: import('../../../../../server/src/plugins/types').PluginProjectPage[];
  taskFields?: import('../../../../../server/src/plugins/types').PluginTaskField[];
  artifactTypes?: import('../../../../../server/src/plugins/types').PluginArtifactType[];
  projectQuickActions?: import('../../../../../server/src/plugins/types').PluginProjectQuickActionItem[];
  schemaVersion: PluginSchemaVersion;
  id: string;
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
  promptTemplates?: PluginPromptTemplate[];
  workflowPresets?: PluginWorkflowPreset[];
  statusWidgets?: PluginStatusWidget[];
  links?: PluginLinkItem[];
  dirName: string;
}

export interface PluginDiagnostic {
  dirName: string;
  code: PluginDiagnosticCode;
  detail: string;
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
  schemaVersion: PluginSchemaVersion;
  supportedSchemas?: readonly PluginSchemaVersion[];
  plugins: PluginManifestSummary[];
  diagnostics: PluginDiagnostic[];
  catalog?: PluginCatalogEntry[];
  scannedAt: number;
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

export type PluginInstallRequest =
  | { catalogId: string; overwrite?: boolean }
  | { manifest: unknown; overwrite?: boolean };

export interface PluginInstallResponse {
  plugin: PluginManifestSummary;
  overwritten: boolean;
}

export interface PluginDeleteResponse {
  deleted: true;
  id: string;
}

export interface PluginCapabilityDescriptor {
  id: PluginCapability;
  manifestField: string;
  schema: PluginSchemaVersion;
  permission: string | null;
  contributionKind: string | null;
  projectScoped: boolean;
}

export interface PluginContributionCounts {
  promptTemplates: number;
  workflowPresets: number;
  statusWidgets: number;
  links: number;
  projectPages: number;
  taskFields: number;
  artifactTypes: number;
  projectQuickActions: number;
}

export interface PluginControlInstalledSummary {
  id: string;
  namespace: string;
  schemaVersion: PluginSchemaVersion;
  version: string;
  displayName: string;
  entrySlot: PluginEntrySlot;
  capabilities: PluginCapability[];
  permissions: import('../../../../../server/src/plugins/types').PluginProjectPermission[];
  requiredProjectPermissions: import('../../../../../server/src/plugins/types').PluginProjectPermission[];
  enabled: boolean;
  manifestDigest: string;
  contributionCounts: PluginContributionCounts;
}

export interface PluginControlGrantSummary {
  grantId: string;
  pluginId: string;
  namespace: string;
  permissions: import('../../../../../server/src/plugins/types').PluginProjectPermission[];
  status: 'active' | 'revoked';
  grantedAt: number;
  revokedAt: number | null;
  revision: number;
}

export interface PluginControlResponse {
  schemaVersion: 'sovrel-plugin-control-v1';
  supportedSchemas: PluginSchemaVersion[];
  slots: { id: PluginEntrySlot; description: string }[];
  capabilities: PluginCapabilityDescriptor[];
  installed: PluginControlInstalledSummary[];
  authorization: {
    mode: 'project-grant';
    projectId: string | null;
    grants: PluginControlGrantSummary[];
  };
  conflicts: {
    namespaceConflicts: import('../../../../../server/src/plugins/projectAccess').PluginNamespaceConflict[];
    contributionConflicts: import('../../../../../server/src/plugins/projectAccess').PluginContributionConflict[];
  };
  diagnostics: PluginDiagnostic[];
  scannedAt: number;
}

export interface PluginEnablementResponse {
  schemaVersion: 'sovrel-plugin-control-v1';
  preferences: Record<string, boolean>;
  pluginId?: string;
  enabled?: boolean;
}

export interface PluginInstallPreview {
  schemaVersion: 'sovrel-plugin-install-preview-v1';
  valid: boolean;
  canInstall: boolean;
  requiresOverwrite: boolean;
  code: PluginDiagnosticCode | 'invalid_manifest' | 'plugin_already_exists' | null;
  digest: string | null;
  plugin: PluginManifestSummary | null;
  validation: PluginValidateResponse;
  conflicts: PluginControlResponse['conflicts'];
  existingPluginId: string | null;
}

export interface PluginInstallFromControlRequest {
  manifest: unknown;
  expectedDigest: string;
  confirmed: true;
  overwrite?: boolean;
}

export interface PluginCreationPromptResponse {
  schemaVersion: 'sovrel-plugin-creation-prompt-v1';
  prompt: string;
  sampleManifest: Record<string, unknown>;
  sampleValidation: {
    valid: boolean;
    errors: string[];
  };
  supportedSchemas: PluginSchemaVersion[];
}

export type CollabTimelineSource = 'agy-swarm' | 'codex-worker' | 'delegation';
export type CollabTimelineSourceFilter = 'all' | CollabTimelineSource;
export type CollabTimelineOrder = 'desc' | 'asc';

export interface CollabTimelineEntry {
  id: string;
  source: CollabTimelineSource;
  timestamp: number;
  hostId: string | null;
  hostName: string | null;
  sessionId: string | null;
  actor: string;
  title: string;
  summary: string;
  status: string;
  seq: number | null;
  mentions: string[];
  changedFilesCount: number | null;
  tokensUsed: number | null;
  delegationId: string | null;
  executionId: string | null;
  truncated: boolean;
}

export interface CollabTimelineCounts {
  all: number;
  'agy-swarm': number;
  'codex-worker': number;
  delegation: number;
}

export interface CollabTimelineResponse {
  schemaVersion: 'sovrel-collab-timeline-v1';
  readOnly: true;
  order: CollabTimelineOrder;
  limit: number;
  totalMatched: number;
  truncated: boolean;
  counts: CollabTimelineCounts;
  items: CollabTimelineEntry[];
  generatedAt: number;
}

export interface CollabTimelineQueryParams {
  source?: CollabTimelineSourceFilter;
  hostId?: string;
  order?: CollabTimelineOrder;
  limit?: number;
}
