export type McpSource = 'codex' | 'claude' | 'agy';
export type McpScope = 'global' | 'project';
export type McpClient = 'codex' | 'claude' | 'agy';
export type McpSourceLabel =
  | 'codex-global'
  | 'claude-global'
  | 'agy-global'
  | 'codex-project'
  | 'claude-project';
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
  scope?: McpScope;
  workspaceId?: string | null;
  workspaceName?: string | null;
  clients?: McpClient[];
  origin?: string;
  readOnly?: boolean;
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
export type SkillSource = 'agents' | 'codex' | 'claude' | 'agy';
export type SkillClient = 'codex' | 'claude' | 'agy';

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
  workspaceName?: string | null;
  clients?: SkillClient[];
  origin?: string;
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
