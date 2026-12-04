export type PluginEntrySlot = 'extensions' | 'collab';

export type PluginCapability =
  | 'readonly-panel'
  | 'external-link'
  | 'quick-action';

export type PluginQuickAction =
  | 'open-sessions'
  | 'open-orchestrate'
  | 'open-nodes'
  | 'open-collab'
  | 'open-workers'
  | 'open-inbox'
  | 'open-settings';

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
  | 'invalid_optional_field';

export interface PluginManifestSummary {
  schemaVersion: 'sovrel-plugin-v1';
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
  dirName: string;
}

export interface PluginDiagnostic {
  dirName: string;
  code: PluginDiagnosticCode;
  detail: string;
}

export interface PluginsDiscoveryResponse {
  schemaVersion: 'sovrel-plugin-v1';
  plugins: PluginManifestSummary[];
  diagnostics: PluginDiagnostic[];
  scannedAt: number;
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
