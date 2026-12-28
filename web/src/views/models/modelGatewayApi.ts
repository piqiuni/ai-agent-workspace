import { ApiError, hubUrl, jsonBody, request } from '../../lib/api/core';

export const MODEL_PROTOCOLS = [
  'openai-compatible-chat',
  'openai-responses',
  'anthropic-messages',
  'gemini-generate-content',
] as const;
export type ModelProtocol = (typeof MODEL_PROTOCOLS)[number];
export type ModelNetworkClass = 'public-https' | 'owner-private' | 'loopback';
export type ModelAuthMode =
  | 'bearer'
  | 'anthropic-api-key'
  | 'gemini-api-key'
  | 'none';
export type ModelCapabilityState = 'supported' | 'unsupported' | 'unknown';

export interface ModelDescriptor {
  modelId: string;
  source: 'discovered' | 'manual';
  capabilities: Record<string, ModelCapabilityState>;
  observedAt: number | null;
  observedEndpointRevision: number | null;
}

export interface ModelEndpoint {
  id: string;
  displayName: string;
  protocol: ModelProtocol;
  baseUrl: string;
  networkClass: ModelNetworkClass;
  authMode: ModelAuthMode;
  credentialConfigured: boolean;
  credentialHint: string | null;
  credentialRevision: number | null;
  providerAccountId: string | null;
  revision: number;
  enabled: boolean;
  models: ModelDescriptor[];
  timeouts: Record<string, number>;
  createdAt: number;
  updatedAt: number;
}

export interface ModelAssistant {
  id: string;
  displayName: string;
  defaultEndpointId: string | null;
  defaultModelId: string | null;
  systemPrompt: string;
  temperature: number | null;
  maxOutputTokens: number | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface ChatSummary {
  id: string;
  title: string;
  assistantId: string | null;
  preview: string;
  activeAttemptId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ChatMessage {
  id: string;
  chatId: string;
  role: 'user' | 'assistant';
  content: string;
  attemptId: string | null;
  operationId: string | null;
  createdAt: number;
}

export type AttemptState =
  | 'queued'
  | 'in_flight'
  | 'completed'
  | 'failed_before_dispatch'
  | 'failed_upstream'
  | 'canceled'
  | 'outcome_unknown';

export interface ModelAttempt {
  id: string;
  chatId: string;
  userMessageId: string;
  assistantMessageId: string;
  operationId: string;
  endpointId: string;
  modelId: string;
  state: AttemptState;
  finishReason: string | null;
  errorCode: string | null;
  errorPhase: string | null;
  usage: Record<string, number | null> | null;
  cancelRequested: boolean;
  createdAt: number;
  startedAt: number | null;
  settledAt: number | null;
}

export interface ChatSnapshot {
  chat: Omit<ChatSummary, 'preview' | 'activeAttemptId'>;
  messages: ChatMessage[];
  attempts: ModelAttempt[];
}

export interface CreateEndpointInput {
  displayName: string;
  protocol: ModelProtocol;
  baseUrl: string;
  networkClass: ModelNetworkClass;
  authMode: ModelAuthMode;
  credential?: string;
  providerAccountId?: string | null;
  models: Array<{
    modelId: string;
    source: 'manual';
    capabilities: { streaming: 'supported'; toolCalling: 'unsupported' };
  }>;
}

export interface CreateAssistantInput {
  displayName: string;
  defaultEndpointId?: string | null;
  defaultModelId?: string | null;
  systemPrompt?: string;
  temperature?: number | null;
  maxOutputTokens?: number | null;
}

export interface SendMessageInput {
  operationId: string;
  content: string;
  endpointId: string;
  modelId: string;
  assistantId?: string | null;
}

function encoded(value: string): string {
  return encodeURIComponent(value);
}

export const modelGatewayApi = {
  async listEndpoints(): Promise<ModelEndpoint[]> {
    return (await request<{ endpoints: ModelEndpoint[] }>('model-gateway/endpoints')).endpoints;
  },

  async createEndpoint(input: CreateEndpointInput): Promise<ModelEndpoint> {
    return (
      await request<{ endpoint: ModelEndpoint }>(
        'model-gateway/endpoints',
        jsonBody(input),
      )
    ).endpoint;
  },

  async updateEndpoint(
    id: string,
    input: Record<string, unknown>,
  ): Promise<ModelEndpoint> {
    return (
      await request<{ endpoint: ModelEndpoint }>(`model-gateway/endpoints/${encoded(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      })
    ).endpoint;
  },

  async rotateCredential(
    id: string,
    expectedCredentialRevision: number | null,
    credential: string,
  ): Promise<ModelEndpoint> {
    return (
      await request<{ endpoint: ModelEndpoint }>(
        `model-gateway/endpoints/${encoded(id)}/credential`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedCredentialRevision, credential }),
        },
      )
    ).endpoint;
  },

  async clearCredential(
    id: string,
    expectedCredentialRevision: number,
  ): Promise<ModelEndpoint> {
    return (
      await request<{ endpoint: ModelEndpoint }>(
        `model-gateway/endpoints/${encoded(id)}/credential`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedCredentialRevision, confirm: true }),
        },
      )
    ).endpoint;
  },

  async deleteEndpoint(id: string, expectedRevision: number): Promise<void> {
    await request<{ ok: true }>(`model-gateway/endpoints/${encoded(id)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision }),
    });
  },

  async discoverModels(
    id: string,
  ): Promise<{ endpoint: ModelEndpoint; discovery: { source: string; warningCode: string | null } }> {
    return request(`model-gateway/endpoints/${encoded(id)}/models/discover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  },

  async listAssistants(): Promise<ModelAssistant[]> {
    return (
      await request<{ assistants: ModelAssistant[] }>('model-gateway/assistants')
    ).assistants;
  },

  async createAssistant(input: CreateAssistantInput): Promise<ModelAssistant> {
    return (
      await request<{ assistant: ModelAssistant }>(
        'model-gateway/assistants',
        jsonBody(input),
      )
    ).assistant;
  },

  async deleteAssistant(id: string, expectedRevision: number): Promise<void> {
    await request<{ ok: true }>(`model-gateway/assistants/${encoded(id)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision }),
    });
  },

  async listChats(): Promise<ChatSummary[]> {
    return (await request<{ chats: ChatSummary[] }>('model-gateway/chats?limit=100')).chats;
  },

  async createChat(assistantId: string | null = null): Promise<ChatSnapshot['chat']> {
    return (
      await request<{ chat: ChatSnapshot['chat'] }>('model-gateway/chats', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assistantId }),
      })
    ).chat;
  },

  async getChat(id: string): Promise<ChatSnapshot> {
    return request<ChatSnapshot>(`model-gateway/chats/${encoded(id)}`);
  },

  async deleteChat(id: string): Promise<void> {
    await request<{ ok: true }>(`model-gateway/chats/${encoded(id)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
  },

  async sendMessage(
    chatId: string,
    input: SendMessageInput,
  ): Promise<{
    deduplicated: boolean;
    userMessage: ChatMessage;
    assistantMessage: ChatMessage;
    attempt: ModelAttempt;
  }> {
    return request(`model-gateway/chats/${encoded(chatId)}/messages`, jsonBody(input));
  },

  async cancelAttempt(chatId: string, attemptId: string): Promise<ModelAttempt> {
    return (
      await request<{ attempt: ModelAttempt }>(
        `model-gateway/chats/${encoded(chatId)}/attempts/${encoded(attemptId)}/cancel`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      )
    ).attempt;
  },

  streamUrl(chatId: string, attemptId: string | null, after = 0): string {
    const query = new URLSearchParams({ after: String(after) });
    if (attemptId) query.set('attemptId', attemptId);
    return hubUrl(`model-gateway/chats/${encoded(chatId)}/stream?${query.toString()}`);
  },
};

export function modelGatewayErrorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.code ?? 'internal_error';
  if (error instanceof Error && error.name === 'AbortError') return 'request_aborted';
  return 'internal_error';
}
