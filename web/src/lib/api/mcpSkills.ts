import { request } from './core';
import type {
  DeleteMcpServerResponse,
  DeleteSkillResponse,
  McpListResponse,
  McpServerView,
  McpSource,
  SkillDetail,
  SkillScope,
  SkillScopeTarget,
  SkillSource,
  SkillsListResponse,
  UpsertMcpServerInput,
  UpsertSkillInput,
} from './types/mcpSkills';

function scopeQuery(target?: SkillScopeTarget): string {
  if (!target) return '';
  const params = new URLSearchParams();
  if (target.workspaceId) params.set('workspaceId', target.workspaceId);
  if (target.workspacePath) params.set('workspacePath', target.workspacePath);
  const encoded = params.toString();
  return encoded ? `?${encoded}` : '';
}

export const mcpSkillsApi = {
  mcpServers: (target?: SkillScopeTarget) =>
    request<McpListResponse>(`/mcp-skills/mcp${scopeQuery(target)}`),

  upsertMcpServer: (source: McpSource, name: string, input: UpsertMcpServerInput) =>
    request<{ server: McpServerView }>(
      `/mcp-skills/mcp/${encodeURIComponent(source)}/${encodeURIComponent(name)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    ),

  deleteMcpServer: (source: McpSource, name: string) =>
    request<DeleteMcpServerResponse>(
      `/mcp-skills/mcp/${encodeURIComponent(source)}/${encodeURIComponent(name)}`,
      { method: 'DELETE' },
    ),

  skills: (target?: SkillScopeTarget) =>
    request<SkillsListResponse>(`/mcp-skills/skills${scopeQuery(target)}`),

  skill: (
    scope: SkillScope,
    source: SkillSource,
    id: string,
    target?: SkillScopeTarget,
  ) =>
    request<{ skill: SkillDetail }>(
      `/mcp-skills/skills/${encodeURIComponent(scope)}/${encodeURIComponent(source)}/${encodeURIComponent(id)}${scopeQuery(target)}`,
    ),

  upsertSkill: (
    scope: SkillScope,
    source: SkillSource,
    id: string,
    input: UpsertSkillInput,
  ) =>
    request<{ skill: SkillDetail }>(
      `/mcp-skills/skills/${encodeURIComponent(scope)}/${encodeURIComponent(source)}/${encodeURIComponent(id)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    ),

  deleteSkill: (
    scope: SkillScope,
    source: SkillSource,
    id: string,
    target?: SkillScopeTarget,
  ) =>
    request<DeleteSkillResponse>(
      `/mcp-skills/skills/${encodeURIComponent(scope)}/${encodeURIComponent(source)}/${encodeURIComponent(id)}${scopeQuery(target)}`,
      { method: 'DELETE' },
    ),
};
