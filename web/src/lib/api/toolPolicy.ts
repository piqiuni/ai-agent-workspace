import { jsonBody, request } from './core';

export interface ToolPreapprovalRule {
  id: string;
  hostId: string;
  toolPattern: string;
  commandPattern: string | null;
  label: string | null;
  enabled: boolean;
  createdAt: number;
}

export interface ToolPreapprovalPolicy {
  rules: ToolPreapprovalRule[];
  updatedAt: number;
}

export interface ProtectedBoundaryDescriptor {
  id: string;
  summary: string;
}

export interface ToolPolicyResponse {
  policy: ToolPreapprovalPolicy;
  protectedOperations: ProtectedBoundaryDescriptor[];
}

export interface ToolPolicyEvaluation {
  allowed: boolean;
  decision: 'preapproved' | 'require_approval' | 'blocked_boundary';
  matchedRuleId: string | null;
  reason: string;
}

export interface HostMetadataInstructions {
  hostId: string;
  language: string | null;
  tone: string | null;
  titleFormat: string | null;
  branchFormat: string | null;
  commitFormat: string | null;
  prSummaryFormat: string | null;
  extraInstructions: string | null;
  updatedAt: number;
}

export const toolPolicyApi = {
  async toolPolicies(): Promise<ToolPolicyResponse> {
    return request<ToolPolicyResponse>('/settings/tool-policies');
  },

  async saveToolPolicies(
    rules: readonly Partial<ToolPreapprovalRule>[],
  ): Promise<ToolPolicyResponse & { ok: boolean }> {
    return request<ToolPolicyResponse & { ok: boolean }>(
      '/settings/tool-policies',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rules }),
      },
    );
  },

  async evaluateToolPolicy(input: {
    hostId: string;
    toolName: string;
    command?: string | null;
  }): Promise<ToolPolicyEvaluation> {
    return request<ToolPolicyEvaluation>(
      '/settings/tool-policies/evaluate',
      jsonBody(input),
    );
  },

  async hostMetadataInstructions(
    hostId?: string,
  ): Promise<{ items: HostMetadataInstructions[]; resolved?: HostMetadataInstructions | null }> {
    const query = hostId ? `?hostId=${encodeURIComponent(hostId)}` : '';
    return request(`/settings/host-metadata-instructions${query}`);
  },

  async saveHostMetadataInstructions(
    input: Partial<HostMetadataInstructions> & { hostId: string },
  ): Promise<{ ok: boolean; item: HostMetadataInstructions; items: HostMetadataInstructions[] }> {
    return request(
      '/settings/host-metadata-instructions',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  },

  async deleteHostMetadataInstructions(
    hostId: string,
  ): Promise<{ ok: boolean; deleted: boolean; items: HostMetadataInstructions[] }> {
    return request(
      `/settings/host-metadata-instructions/${encodeURIComponent(hostId)}`,
      { method: 'DELETE' },
    );
  },
};
