import type {
  AgyConversation,
  AgySendOptions,
  AgySwarmQueryOptions,
  AgySwarmResponse,
  AcpConfigOption,
  ApprovalDecision,
  AutoNameApplyResponse,
  AutoNamePreviewResponse,
  ConversationArchiveAncestor,
  ConversationForkRecord,
  ConversationNamingRule,
  ConversationNamingSettings,
  ConversationSideChatRecord,
  CreateSideChatInput,
  ForkPreview,
  ForkRequestInput,
  MentionCitation,
  MentionIndexResponse,
  MentionProviderId,
  MentionResolveInput,
  MediaRef,
  ModelInfo,
  NamingPresetMeta,
  NewSessionInput,
  NewSessionResult,
  ProviderId,
  RequestsResponse,
  SafeDirectModelExecutor,
  SendMessageInput,
  SendMessageResult,
  SessionActivityResponse,
  SessionDeepSearchResponse,
  SessionFailuresResponse,
  SessionIndexResponse,
  SessionResponse,
  SessionStateInput,
  SessionStatus,
  SessionSummary,
  SessionsResponse,
  SideChatDirectModelSelection,
  Turn,
  UserInputRequestsResponse,
  UserInputResponse,
} from './types';
import { request, requestWithTimeout, jsonBody } from './core';
import {
  beginSessionDispatch,
  cancelSessionDispatch,
} from '../sessionDispatch';

export function messageAttachments(images: MediaRef[] | undefined): unknown[] {
  if (!images) return [];
  return images.map((image) =>
    image.media
      ? { type: 'localImage', media: image.media }
      : image.path
      ? {
          type: 'localImage',
          path: image.path,
          workspaceId: image.workspaceId ?? undefined,
        }
      : { type: 'image', url: image.url },
  );
}

export function sideChatStreamPath(
  parentConversationId: string,
  relationId: string,
): string {
  return `/conversations/${encodeURIComponent(parentConversationId)}/side/${encodeURIComponent(relationId)}/stream`;
}

export const sessionsApi = {
  async sessionFailures(limit = 50): Promise<SessionFailuresResponse> {
    return request<SessionFailuresResponse>(`/sessions/failures?limit=${limit}`);
  },

  async sessionActivity(limit = 50): Promise<SessionActivityResponse> {
    return request<SessionActivityResponse>(`/sessions/activity?limit=${limit}`);
  },

  async sessions(
    hostId: string,
    options: { limit?: number; cursor?: string | null; search?: string; live?: boolean },
  ): Promise<SessionsResponse> {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    if (options.cursor) query.set('cursor', options.cursor);
    if (options.search?.trim()) query.set('search', options.search.trim());
    if (options.live) query.set('live', '1');
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    return request<SessionsResponse>(
      `/hosts/${encodeURIComponent(hostId)}/sessions${suffix}`,
    );
  },

  async indexedSessions(options: {
    host?: string;
    project?: string;
    provider?: ProviderId;
    status?: SessionStatus;
    search?: string;
    archived?: '0' | '1' | 'all';
    ephemeral?: 'exclude' | 'only' | 'include';
    limit?: number;
    fresh?: boolean;
  } = {}): Promise<SessionIndexResponse> {
    const query = new URLSearchParams();
    if (options.host) query.set('host', options.host);
    if (options.project) query.set('project', options.project);
    if (options.provider) query.set('provider', options.provider);
    if (options.status) query.set('status', options.status);
    if (options.search?.trim()) query.set('q', options.search.trim());
    if (options.archived) query.set('archived', options.archived);
    if (options.ephemeral) query.set('ephemeral', options.ephemeral);
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    if (options.fresh) query.set('fresh', '1');
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    return request<SessionIndexResponse>(`/sessions${suffix}`);
  },

  async mentionIndex(options: {
    host?: string;
    project?: string;
    provider?: MentionProviderId;
    status?: SessionStatus;
    search?: string;
    archived?: '0' | '1' | 'all';
    limit?: number;
  } = {}): Promise<MentionIndexResponse> {
    const query = new URLSearchParams();
    if (options.host) query.set('host', options.host);
    if (options.project) query.set('project', options.project);
    if (options.provider) query.set('provider', options.provider);
    if (options.status) query.set('status', options.status);
    if (options.search?.trim()) query.set('q', options.search.trim());
    if (options.archived) query.set('archived', options.archived);
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    return request<MentionIndexResponse>(`/sessions/mentions${suffix}`);
  },

  async resolveMention(input: MentionResolveInput): Promise<{ citation: MentionCitation }> {
    return request('/sessions/mentions/resolve', {
      method: 'POST',
      ...jsonBody(input),
    });
  },

  async updateSessionState(input: SessionStateInput): Promise<{
    archived: boolean;
    archivedBy: ConversationArchiveAncestor[];
    archivedByUnresolved: boolean;
    lastReadAt: number;
    customTitle: string | null;
    markedUnread: boolean;
    pinned?: boolean;
    tags: string[];
    identityKey: string;
  }> {
    return request('/sessions/state', {
      ...jsonBody(input),
      method: 'PATCH',
    });
  },

  async agyConversations(
    hostId: string,
    options: { search?: string; refresh?: boolean } = {},
  ): Promise<{ conversations: AgyConversation[]; warning?: string | null }> {
    const query = new URLSearchParams();
    if (options.search?.trim()) query.set('search', options.search.trim());
    if (options.refresh) query.set('refresh', '1');
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    return request<{ conversations: AgyConversation[]; warning?: string | null }>(
      `/hosts/${encodeURIComponent(hostId)}/agy/conversations${suffix}`,
    );
  },

  async agySession(
    hostId: string,
    sessionId: string,
  ): Promise<{ session: SessionSummary; turns: Turn[]; provider: 'agy' }> {
    return request<{ session: SessionSummary; turns: Turn[]; provider: 'agy' }>(
      `/hosts/${encodeURIComponent(hostId)}/agy/conversations/${encodeURIComponent(sessionId)}`,
    );
  },

  async agySend(
    hostId: string,
    sessionId: string,
    text: string,
    options?: AgySendOptions,
  ): Promise<{ ok: boolean; mode: string }> {
    const payload: Record<string, unknown> = {
      text,
      attachments: messageAttachments(options?.images),
    };
    if (options?.model) payload.model = options.model;
    if (options?.effort) payload.effort = options.effort;
    if (options?.mode) payload.mode = options.mode;
    if (options?.cwd) payload.cwd = options.cwd;
    if (options?.context) payload.context = options.context;
    return request<{ ok: boolean; mode: string }>(
      `/hosts/${encodeURIComponent(hostId)}/agy/conversations/${encodeURIComponent(sessionId)}/messages`,
      jsonBody(payload),
    );
  },

  async agyInterrupt(hostId: string, sessionId: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/agy/conversations/${encodeURIComponent(sessionId)}/interrupt`,
      { method: 'POST' },
    );
  },

  async agySetConfig(
    hostId: string,
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<{ configOptions: AcpConfigOption[] }> {
    const cid = sessionId.replace(/^agy:/, '');
    return request<{ configOptions: AcpConfigOption[] }>(
      `/hosts/${encodeURIComponent(hostId)}/agy/conversations/${encodeURIComponent(cid)}/config`,
      jsonBody({ configId, value }),
    );
  },

  async getAgySwarm(
    hostId: string,
    conversationId: string,
    options: AgySwarmQueryOptions = {},
  ): Promise<AgySwarmResponse> {
    const cid = conversationId.replace(/^agy:/, '');
    const query = new URLSearchParams();
    if (options.sinceSeq !== undefined) query.set('sinceSeq', String(options.sinceSeq));
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    if (options.includePlan !== undefined) {
      query.set('includePlan', options.includePlan ? '1' : '0');
    }
    if (options.refresh) query.set('refresh', '1');
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    return request<AgySwarmResponse>(
      `/hosts/${encodeURIComponent(hostId)}/agy/conversations/${encodeURIComponent(cid)}/swarm${suffix}`,
    );
  },

  async session(
    hostId: string,
    sessionId: string,
    options: { turns?: number; all?: boolean; fresh?: boolean; timeoutMs?: number } = {},
  ): Promise<SessionResponse> {
    const query = new URLSearchParams();
    if (options.turns !== undefined) query.set('turns', String(options.turns));
    if (options.all) query.set('all', '1');
    if (options.fresh) query.set('fresh', '1');
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    return requestWithTimeout<SessionResponse>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}${suffix}`,
      {},
      options.timeoutMs ?? 15_000,
    );
  },

  async models(hostId: string): Promise<{
    models: ModelInfo[];
    modelsByProvider?: Partial<Record<ProviderId, ModelInfo[]>>;
    warning?: string | null;
  }> {
    return request<{
      models: ModelInfo[];
      modelsByProvider?: Partial<Record<ProviderId, ModelInfo[]>>;
      warning?: string | null;
    }>(
      `/hosts/${encodeURIComponent(hostId)}/models`,
    );
  },

  async createSession(hostId: string, input: NewSessionInput): Promise<NewSessionResult> {
    return request<NewSessionResult>(
      `/hosts/${encodeURIComponent(hostId)}/sessions`,
      jsonBody(input),
    );
  },

  async forkPreview(input: ForkRequestInput): Promise<{ preview: ForkPreview }> {
    const query = new URLSearchParams({
      sourceProviderId: input.source.providerId,
      sourceHostId: input.source.hostId,
      sourceNativeId: input.source.nativeId,
      targetProviderId: input.target.providerId,
      targetHostId: input.target.hostId,
      turns: String(input.turns ?? 6),
    });
    if (input.target.workspaceId) query.set('targetWorkspaceId', input.target.workspaceId);
    if (input.kind) query.set('kind', input.kind);
    return request<{ preview: ForkPreview }>(`/sessions/forks/preview?${query.toString()}`);
  },

  async createConversationFork(
    input: ForkRequestInput & { previewHash?: string | null },
  ): Promise<{ fork: ConversationForkRecord; session: SessionSummary }> {
    return request<{ fork: ConversationForkRecord; session: SessionSummary }>(
      '/sessions/forks',
      jsonBody({
        source: input.source,
        target: input.target,
        turns: input.turns ?? 6,
        previewHash: input.previewHash ?? null,
        kind: input.kind,
      }),
    );
  },

  async conversationFork(id: string): Promise<{ fork: ConversationForkRecord }> {
    return request<{ fork: ConversationForkRecord }>(
      `/sessions/forks/${encodeURIComponent(id)}`,
    );
  },

  async conversationSideChats(
    parentConversationId: string,
  ): Promise<{ sideChats: ConversationSideChatRecord[] }> {
    return request<{ sideChats: ConversationSideChatRecord[] }>(
      `/conversations/${encodeURIComponent(parentConversationId)}/side`,
    );
  },

  async createConversationSideChat(
    input: CreateSideChatInput,
  ): Promise<{ sideChat: ConversationSideChatRecord; session: SessionSummary }> {
    return request<{ sideChat: ConversationSideChatRecord; session: SessionSummary }>(
      `/conversations/${encodeURIComponent(input.parentConversationId)}/side`,
      jsonBody(input),
    );
  },

  async closeConversationSideChat(
    parentConversationId: string,
    relationId: string,
  ): Promise<{ sideChat: ConversationSideChatRecord }> {
    return request<{ sideChat: ConversationSideChatRecord }>(
      `/conversations/${encodeURIComponent(parentConversationId)}/side/${encodeURIComponent(relationId)}`,
      { method: 'DELETE' },
    );
  },

  async reopenConversationSideChat(
    parentConversationId: string,
    relationId: string,
  ): Promise<{ sideChat: ConversationSideChatRecord }> {
    return request<{ sideChat: ConversationSideChatRecord }>(
      `/conversations/${encodeURIComponent(parentConversationId)}/side/${encodeURIComponent(relationId)}/reopen`,
      jsonBody({}),
    );
  },

  async saveConversationSideChat(
    parentConversationId: string,
    relationId: string,
  ): Promise<{ sideChat: ConversationSideChatRecord }> {
    return request<{ sideChat: ConversationSideChatRecord }>(
      `/conversations/${encodeURIComponent(parentConversationId)}/side/${encodeURIComponent(relationId)}/save`,
      jsonBody({}),
    );
  },

  async sideChatExecutors(): Promise<{ endpoints: SafeDirectModelExecutor[] }> {
    return request<{ endpoints: SafeDirectModelExecutor[] }>(
      '/conversations/side/executors',
    );
  },

  async sendSideChatMessage(
    parentConversationId: string,
    relationId: string,
    text: string,
    options?: { directModel?: SideChatDirectModelSelection | null },
  ): Promise<{ ok: boolean; messageId: string; sideChat: ConversationSideChatRecord }> {
    return request<{ ok: boolean; messageId: string; sideChat: ConversationSideChatRecord }>(
      `/conversations/${encodeURIComponent(parentConversationId)}/side/${encodeURIComponent(relationId)}/messages`,
      jsonBody({
        text,
        ...(options?.directModel ? { directModel: options.directModel } : {}),
      }),
    );
  },

  async interruptSideChat(
    parentConversationId: string,
    relationId: string,
  ): Promise<{ ok: boolean; sideChat: ConversationSideChatRecord }> {
    return request<{ ok: boolean; sideChat: ConversationSideChatRecord }>(
      `/conversations/${encodeURIComponent(parentConversationId)}/side/${encodeURIComponent(relationId)}/interrupt`,
      jsonBody({}),
    );
  },

  async sendMessage(
    hostId: string,
    sessionId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResult> {
    const dispatch = beginSessionDispatch(hostId, sessionId);
    try {
      return await request<SendMessageResult>(
        `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/messages`,
        jsonBody({
          text: input.text,
          mode: input.mode ?? 'auto',
          attachments: messageAttachments(input.images),
          model: input.model,
          effort: input.effort,
          permission: input.permission,
          ...(input.context ? { context: input.context } : {}),
        }),
      );
    } catch (error) {
      cancelSessionDispatch(dispatch);
      throw error;
    }
  },

  async interrupt(
    hostId: string,
    sessionId: string,
    turnId?: string,
  ): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/interrupt`,
      jsonBody({ turnId }),
    );
  },

  async decideApproval(
    hostId: string,
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision,
  ): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
      jsonBody({ decision }),
    );
  },

  async requests(hostId: string): Promise<RequestsResponse> {
    return request<RequestsResponse>(
      `/hosts/${encodeURIComponent(hostId)}/requests`,
    );
  },

  async userInputRequests(
    hostId: string,
    sessionId: string,
  ): Promise<UserInputRequestsResponse> {
    return request<UserInputRequestsResponse>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/user-input`,
    );
  },

  async respondUserInput(
    hostId: string,
    sessionId: string,
    response: UserInputResponse,
  ): Promise<{ ok: boolean; requestId: string; decision: string }> {
    return request<{ ok: boolean; requestId: string; decision: string }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/user-input/${encodeURIComponent(response.requestId)}`,
      jsonBody(response),
    );
  },

  async getNamingSettings(): Promise<{
    settings: ConversationNamingSettings;
    presets: NamingPresetMeta[];
  }> {
    return request('/sessions/naming/settings');
  },

  async saveNamingSettings(
    settings: ConversationNamingSettings,
  ): Promise<{ settings: ConversationNamingSettings }> {
    return request('/sessions/naming/settings', {
      method: 'PUT',
      ...jsonBody({ settings }),
    });
  },

  async previewAutoName(input: {
    prompt: string;
    projectId?: string | null;
    hostId?: string | null;
    cwd?: string | null;
    provider?: ProviderId | null;
    rule?: ConversationNamingRule;
  }): Promise<AutoNamePreviewResponse> {
    return request('/sessions/naming/preview', jsonBody(input));
  },

  async applyAutoName(input: {
    provider: ProviderId;
    hostId: string;
    nativeId: string;
    prompt: string;
    projectId?: string | null;
    cwd?: string | null;
    force?: boolean;
  }): Promise<AutoNameApplyResponse> {
    return request('/sessions/naming/apply', jsonBody(input));
  },

  async searchSessions(options: {
    q: string;
    host?: string;
    project?: string;
    provider?: ProviderId;
    status?: string;
    archived?: '0' | '1' | 'all';
    includeContent?: boolean;
    limit?: number;
  }): Promise<SessionDeepSearchResponse> {
    const query = new URLSearchParams();
    query.set('q', options.q);
    if (options.host) query.set('host', options.host);
    if (options.project) query.set('project', options.project);
    if (options.provider) query.set('provider', options.provider);
    if (options.status) query.set('status', options.status);
    if (options.archived) query.set('archived', options.archived);
    if (options.includeContent) query.set('includeContent', '1');
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    return request<SessionDeepSearchResponse>(`/sessions/search?${query.toString()}`);
  },
};
