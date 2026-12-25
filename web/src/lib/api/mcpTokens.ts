import { request } from './core';

export type ExternalMcpScope =
  | 'hosts:read'
  | 'workspaces:read'
  | 'sessions:read'
  | 'sessions:write'
  | 'approvals:read';

export type ExternalMcpTokenStatus = 'active' | 'expired' | 'revoked';

export interface ExternalMcpTokenView {
  id: string;
  name: string;
  prefix: string;
  scopes: ExternalMcpScope[];
  status: ExternalMcpTokenStatus;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
}

export interface ExternalMcpTokensListResponse {
  enabled: boolean;
  endpointPath: string;
  availableScopes: ExternalMcpScope[];
  tokens: ExternalMcpTokenView[];
}

export interface CreateExternalMcpTokenInput {
  name: string;
  scopes: ExternalMcpScope[];
  expiresInDays?: number | null;
}

export interface CreateExternalMcpTokenResponse {
  token: ExternalMcpTokenView;
  plaintextToken: string;
}

export interface UpdateExternalMcpTokenInput {
  name?: string;
  scopes?: ExternalMcpScope[];
}

function jsonRequest(method: 'POST' | 'PATCH', body: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export const mcpTokensApi = {
  listMcpTokens(): Promise<ExternalMcpTokensListResponse> {
    return request<ExternalMcpTokensListResponse>('/mcp/tokens');
  },

  createMcpToken(input: CreateExternalMcpTokenInput): Promise<CreateExternalMcpTokenResponse> {
    return request<CreateExternalMcpTokenResponse>('/mcp/tokens', jsonRequest('POST', input));
  },

  updateMcpToken(id: string, input: UpdateExternalMcpTokenInput): Promise<{ token: ExternalMcpTokenView }> {
    return request<{ token: ExternalMcpTokenView }>(
      `/mcp/tokens/${encodeURIComponent(id)}`,
      jsonRequest('PATCH', input),
    );
  },

  revokeMcpToken(id: string): Promise<{ token: ExternalMcpTokenView }> {
    return request<{ token: ExternalMcpTokenView }>(
      `/mcp/tokens/${encodeURIComponent(id)}/revoke`,
      { method: 'POST' },
    );
  },

  deleteMcpToken(id: string): Promise<{ ok: boolean; id: string }> {
    return request<{ ok: boolean; id: string }>(
      `/mcp/tokens/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
  },
};
