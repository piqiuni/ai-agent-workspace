/**
 * ADR 0025 & ADR 0027: Shared declarative plugin TypeScript contracts.
 *
 * Type-only module so `schema.ts` can use `import type` (fully erased by Node
 * native TypeScript execution for buildless `scripts/validate-plugin.mjs`).
 */

export type PluginSchemaVersion = "sovrel-plugin-v1" | "sovrel-plugin-v2";

export type PluginEntrySlot = "extensions" | "collab";

export type PluginCapability =
  | "readonly-panel"
  | "external-link"
  | "quick-action"
  | "prompt-templates"
  | "workflow-presets"
  | "status-widgets"
  | "links-group";

export type PluginQuickAction =
  | "open-sessions"
  | "open-orchestrate"
  | "open-nodes"
  | "open-collab"
  | "open-workers"
  | "open-inbox"
  | "open-settings";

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
  | "invalid_links_group";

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
  manifest: Record<string, unknown>;
}

export interface PluginsDiscoveryResponse {
  schemaVersion: "sovrel-plugin-v2";
  supportedSchemas: readonly ["sovrel-plugin-v1", "sovrel-plugin-v2"];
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
}
