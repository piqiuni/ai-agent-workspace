import type {
  ClaudeModeSettingsResponse,
  ClaudeResumeMode,
  ProviderCapabilitiesResponse,
  ProviderId,
  ProviderProbe,
} from './types';
import { request } from './core';

export type SlashCommandSource = 'builtin' | 'acp' | 'skill' | 'mcp';

export interface SlashCommandItem {
  id: string;
  name: string;
  label: string;
  description: string;
  source: SlashCommandSource;
  provider: ProviderId | 'all';
  insertText: string;
  argumentHint?: string | null;
  scope?: 'global' | 'project' | 'session' | null;
}

export interface DiscoveredSkillEntry {
  id: string;
  name: string;
  description: string;
  source: string;
  scope: string;
}

export interface DiscoveredMcpEntry {
  name: string;
  source: string;
  transport: string;
  enabled: boolean;
}

export interface HostSlashCommandsResponse {
  hostId: string;
  provider: ProviderId;
  commands: SlashCommandItem[];
  skills: DiscoveredSkillEntry[];
  mcpServers: DiscoveredMcpEntry[];
  warnings: string[];
}

export const providersApi = {
  async providerCapabilities(
    hostId?: string,
    sessionId?: string | null,
  ): Promise<ProviderCapabilitiesResponse> {
    const params = new URLSearchParams();
    if (hostId) params.set('hostId', hostId);
    if (hostId && sessionId) params.set('sessionId', sessionId);
    const query = params.size > 0 ? `?${params.toString()}` : '';
    return request<ProviderCapabilitiesResponse>(`/providers${query}`);
  },

  async probeProvider(
    hostId: string,
    provider: ProviderId,
    options: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<ProviderProbe> {
    return request<ProviderProbe>(
      `/hosts/${encodeURIComponent(hostId)}/providers/${encodeURIComponent(provider)}/probe`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: options.force ?? true }),
        signal: options.signal,
      },
    );
  },

  async claudeModeSettings(): Promise<ClaudeModeSettingsResponse> {
    return request<ClaudeModeSettingsResponse>('/settings/claude-mode');
  },

  async updateClaudeModeSettings(
    mode: ClaudeResumeMode,
  ): Promise<ClaudeModeSettingsResponse> {
    return request<ClaudeModeSettingsResponse>('/settings/claude-mode', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    });
  },

  async slashCommands(
    hostId: string,
    options: { provider?: ProviderId; sessionId?: string | null; cwd?: string | null } = {},
  ): Promise<HostSlashCommandsResponse> {
    const params = new URLSearchParams();
    if (options.provider) params.set('provider', options.provider);
    if (options.sessionId) params.set('sessionId', options.sessionId);
    if (options.cwd) params.set('cwd', options.cwd);
    const suffix = params.size > 0 ? `?${params.toString()}` : '';
    return request<HostSlashCommandsResponse>(
      `/hosts/${encodeURIComponent(hostId)}/slash-commands${suffix}`,
    );
  },
};
