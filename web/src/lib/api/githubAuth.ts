import type {
  GitHubAuthConfigUpdateRequest,
  GitHubAuthConfigUpdateResponse,
  GitHubAuthStatusResponse,
  GitHubCliStatusResponse,
  GitHubDeviceFlowMode,
  GitHubDevicePollResponse,
  GitHubDeviceStartResponse,
  GitHubLinkedAccount,
  GitHubOAuthStartResponse,
} from './types';
import { jsonBody, request } from './core';

export interface SovrelRelayConfigResponse {
  configured: boolean;
  serverUrl: string;
  routeId: string;
  tokenConfigured: boolean;
  maskedToken: string;
  updatedAt: number | null;
}

export interface SovrelRelayConfigUpdateInput {
  serverUrl: string;
  routeId?: string;
  token?: string;
  clearToken?: boolean;
}

export interface SovrelRelayTestResponse {
  ok: boolean;
  status: number | null;
  latencyMs: number;
  error: string | null;
}

export const githubAuthApi = {
  async githubAuthStatus(): Promise<GitHubAuthStatusResponse> {
    return request<GitHubAuthStatusResponse>('/auth/github/status');
  },

  async githubCliStatus(): Promise<GitHubCliStatusResponse> {
    return request<GitHubCliStatusResponse>('/auth/github/cli-status');
  },

  async updateGitHubAuthConfig(
    payload: GitHubAuthConfigUpdateRequest,
  ): Promise<GitHubAuthConfigUpdateResponse> {
    return request<GitHubAuthConfigUpdateResponse>('/auth/github/config', {
      ...jsonBody(payload),
      method: 'PUT',
    });
  },

  async startGitHubDeviceFlow(): Promise<GitHubDeviceStartResponse> {
    return request<GitHubDeviceStartResponse>('/auth/github/device/start', {
      method: 'POST',
    });
  },

  async pollGitHubDeviceFlow(
    flowId: string,
    mode: GitHubDeviceFlowMode,
  ): Promise<GitHubDevicePollResponse> {
    return request<GitHubDevicePollResponse>(
      '/auth/github/device/poll',
      jsonBody({ flowId, mode }),
    );
  },

  async unlinkGitHubAccount(): Promise<{ ok: boolean; unlinked: boolean }> {
    return request<{ ok: boolean; unlinked: boolean }>('/auth/github/link', {
      method: 'DELETE',
    });
  },

  async startGitHubOAuth(mode: GitHubDeviceFlowMode): Promise<GitHubOAuthStartResponse> {
    return request<GitHubOAuthStartResponse>(
      '/auth/github/oauth/start',
      jsonBody({ mode }),
    );
  },

  async changeOwnPassword(
    currentPassword: string,
    newPassword: string,
  ): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      '/auth/password',
      jsonBody({ currentPassword, newPassword }),
    );
  },

  async linkGitHubWithToken(
    token: string,
  ): Promise<{ status: 'linked'; linkedAccount: GitHubLinkedAccount }> {
    return request<{ status: 'linked'; linkedAccount: GitHubLinkedAccount }>(
      '/auth/github/token-link',
      jsonBody({ token }),
    );
  },

  async linkGitHubFromCli(): Promise<{
    status: 'linked';
    linkedAccount: GitHubLinkedAccount;
  }> {
    return request<{ status: 'linked'; linkedAccount: GitHubLinkedAccount }>(
      '/auth/github/cli-link',
      jsonBody({}),
    );
  },

  async getSovrelRelayConfig(): Promise<SovrelRelayConfigResponse> {
    return request<SovrelRelayConfigResponse>('/auth/relay-config');
  },

  async updateSovrelRelayConfig(
    input: SovrelRelayConfigUpdateInput,
  ): Promise<SovrelRelayConfigResponse> {
    return request<SovrelRelayConfigResponse>('/auth/relay-config', {
      ...jsonBody(input),
      method: 'PUT',
    });
  },

  async testSovrelRelayConfig(
    serverUrl?: string,
  ): Promise<SovrelRelayTestResponse> {
    return request<SovrelRelayTestResponse>(
      '/auth/relay-config/test',
      jsonBody(serverUrl ? { serverUrl } : {}),
    );
  },
};
