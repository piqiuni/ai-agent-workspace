import type { ConversationForkKind, ProviderId } from '../../../../../server/src/contracts.js';
import type { SessionStatus, SessionSummary } from './sessions';

export type MentionProviderId = ProviderId | 'paseo' | 'direct-model';

export interface ConversationForkRecord {
  id: string;
  sourceConversationId: string;
  sourceProviderId: ProviderId;
  sourceProviderInstanceId: string | null;
  sourceHostId: string;
  sourceNativeId: string;
  sourceTitle: string;
  targetProviderId: ProviderId;
  targetProviderInstanceId: string | null;
  targetHostId: string;
  targetWorkspaceId: string | null;
  kind: ConversationForkKind;
  state: 'creating' | 'ready' | 'failed';
  targetConversationId: string | null;
  targetNativeId: string | null;
  transferredContent: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ForkPreview {
  kind: ConversationForkKind;
  sourceConversationId: string;
  sourceProviderId: ProviderId;
  sourceHostId: string;
  sourceNativeId: string;
  sourceTitle: string;
  targetProviderId: ProviderId;
  targetHostId: string;
  targetWorkspaceId: string | null;
  targetWorkspaceRoot: string | null;
  content: string | null;
  contextHash: string | null;
  includedMessages: number;
  omittedItems: number;
  omittedMessages: number;
}

export interface ForkRequestInput {
  source: {
    providerId: ProviderId;
    hostId: string;
    nativeId: string;
  };
  target: {
    providerId: ProviderId;
    hostId: string;
    workspaceId?: string | null;
  };
  turns?: number;
  kind?: 'auto' | 'native' | 'context';
}

export type SideChatStorage = 'ephemeral' | 'persistent';
export type SideChatStatus = 'creating' | 'ready' | 'failed' | 'closed';
export type SideChatExecutionMode = 'native' | 'context_direct_model' | 'context_cli';
export type SideChatModeRequest = 'native' | 'auto';

export interface SideChatDirectModelSelection {
  endpointId: string;
  modelId: string;
}

export interface SideChatStreamMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: number;
  status: 'streaming' | 'done' | 'error' | 'interrupted';
}

export interface SafeDirectModelExecutor {
  id: string;
  displayName: string;
  protocol: string;
  networkClass: string;
  authMode: string;
  enabled: boolean;
  credentialConfigured: boolean;
  available: boolean;
  models: Array<{
    modelId: string;
    source: 'discovered' | 'manual';
    streaming: 'supported' | 'unsupported' | 'unknown';
  }>;
}

export interface ConversationSideChatRecord {
  id: string;
  parentConversationId: string;
  childConversationId: string | null;
  providerId: ProviderId;
  hostId: string;
  workspaceId: string | null;
  forkKind: 'native' | 'context';
  executionMode?: SideChatExecutionMode;
  fallbackReason?: string | null;
  canKeepPersistent?: boolean;
  storage: SideChatStorage;
  requestedStorage: SideChatStorage;
  storageDowngraded: boolean;
  boundary: {
    at: number;
    sourceTurnId: string | null;
    sourceItems: number;
    digest: string;
    executionMode?: SideChatExecutionMode;
    fallbackReason?: string | null;
    parentProvider?: string | null;
    directModel?: SideChatDirectModelSelection | null;
    contextTurns?: number;
  };
  status: SideChatStatus;
  model: string | null;
  reasoningEffort: string | null;
  permission: 'readonly' | 'workspace-write';
  parentStatus: string | null;
  childStatus: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
}

export interface CreateSideChatInput {
  parentConversationId: string;
  workspaceId?: string | null;
  storage?: SideChatStorage;
  mode?: SideChatModeRequest;
  hostId?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  initialMessage?: string | null;
  directModel?: SideChatDirectModelSelection | null;
  permission?: 'readonly' | 'workspace-write';
}

export interface AgyConversation extends SessionSummary {
  provider: 'agy';
  conversationId: string;
  workspace: string | null;
  numSteps: number;
  internal: boolean;
  archived: boolean;
  dbBytes: number;
}

export interface MentionHit {
  id: string;
  title: string;
  provider: MentionProviderId;
  hostId: string;
  hostName: string | null;
  nativeId: string;
  identityKey: string;
  workspaceId: string | null;
  logicalProjectId: string | null;
  cwd: string | null;
  status: SessionStatus;
  updatedAt: number | null;
  archived: boolean;
}

export interface MentionIndexResponse {
  mentions: MentionHit[];
  warnings: Array<{ hostId: string; provider: MentionProviderId; message: string }>;
}

export interface MentionTextItem {
  turnId: string;
  itemId: string;
  type: 'userMessage' | 'agentMessage';
  text: string;
}

export interface MentionCitation {
  snapshotId: string;
  readOnly: true;
  snapshotState: 'live' | 'frozen';
  capturedAt: number;
  frozenAt: number | null;
  identity: {
    providerId: MentionProviderId;
    hostId: string;
    nativeId: string;
  };
  identityKey: string;
  source: {
    providerId: MentionProviderId;
    hostId: string;
    hostName?: string | null;
    nativeId: string;
    href: string;
  };
  summary: {
    title: string;
    preview: string | null;
    workspaceId: string | null;
    updatedAt: number | null;
    status: string;
  };
  turns: Array<{
    id: string;
    status: string;
    startedAt: number | null;
    completedAt: number | null;
  }>;
  items: MentionTextItem[];
  text: string;
  truncated: boolean;
  omittedItemIds: string[];
}

export interface MentionResolveInput {
  provider: MentionProviderId;
  hostId: string;
  nativeId: string;
  identityKey?: string;
  turns?: number;
  itemIds?: string[];
}
