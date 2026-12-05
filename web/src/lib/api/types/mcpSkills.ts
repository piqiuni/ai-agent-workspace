export type McpSource = 'codex' | 'claude';
export type McpSourceLabel = 'codex-global' | 'claude-global';
export type McpTransport = 'stdio' | 'http' | 'sse';

export interface McpMaskedKeyEntry {
  key: string;
  masked: '••••';
}

export interface McpServerView {
  id: string;
  name: string;
  source: McpSource;
  sourceLabel: McpSourceLabel;
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  enabled: boolean;
  envKeys: McpMaskedKeyEntry[];
  headerKeys: McpMaskedKeyEntry[];
}

export interface McpSourceSummary {
  source: McpSource;
  sourceLabel: McpSourceLabel;
  exists: boolean;
  count: number;
}

export interface McpListResponse {
  servers: McpServerView[];
  sources: McpSourceSummary[];
}

export interface UpsertMcpServerInput {
  transport?: McpTransport;
  command?: string | null;
  args?: string[];
  url?: string | null;
  enabled?: boolean;
  env?: Record<string, string>;
  keepEnvKeys?: string[];
  removeEnvKeys?: string[];
  headers?: Record<string, string>;
  keepHeaderKeys?: string[];
  removeHeaderKeys?: string[];
}

export interface DeleteMcpServerResponse {
  deleted: true;
  source: McpSource;
  name: string;
}

export type SkillScope = 'global' | 'project';
export type SkillSource = 'agents' | 'codex' | 'claude';

export interface VerifiedLocalWorkspaceSummary {
  id: string;
  projectId: string | null;
  projectName: string | null;
  label: string;
}

export interface SkillSummary {
  id: string;
  scope: SkillScope;
  source: SkillSource;
  sourceLabel: string;
  workspaceId: string | null;
  name: string;
  description: string;
  enabled: boolean;
  bytes: number;
  preview: string;
  updatedAt: number;
}

export interface SkillDetail extends SkillSummary {
  content: string;
}

export interface SkillsListResponse {
  skills: SkillSummary[];
  workspaces: VerifiedLocalWorkspaceSummary[];
  activeWorkspaceId: string | null;
  warnings: string[];
}

export interface SkillScopeTarget {
  workspaceId?: string;
  workspacePath?: string;
}

export interface UpsertSkillInput extends SkillScopeTarget {
  content?: string;
  enabled?: boolean;
}

export interface DeleteSkillResponse {
  deleted: true;
  scope: SkillScope;
  source: SkillSource;
  id: string;
}
