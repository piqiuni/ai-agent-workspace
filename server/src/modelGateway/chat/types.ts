import type { ModelAttemptEvent } from "./events.js";

export const ASSISTANT_SCHEMA_VERSION = "model-assistant-v1" as const;
export const DIRECT_CHAT_SCHEMA_VERSION = "direct-chat-v1" as const;
export const MODEL_ATTEMPT_SCHEMA_VERSION = "model-attempt-v1" as const;

export const ASSISTANT_ID_RE =
  /^as:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const CHAT_ID_RE =
  /^chat:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const MESSAGE_ID_RE =
  /^msg:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const ATTEMPT_ID_RE =
  /^ma:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const OPERATION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type ModelAttemptState =
  | "queued"
  | "in_flight"
  | "completed"
  | "failed_before_dispatch"
  | "failed_upstream"
  | "canceled"
  | "outcome_unknown";

export type ModelFinishReason =
  | "stop"
  | "length"
  | "tool_calls"
  | "content_filter"
  | "unknown";

export interface ModelAttemptUsage {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
}

export interface AssistantProfileRecord {
  userId: string;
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

export interface AssistantProfileView {
  schemaVersion: typeof ASSISTANT_SCHEMA_VERSION;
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

export interface AssistantPublicProjection {
  id: string;
  displayName: string;
  defaultModelId: string | null;
  available: boolean;
}

export interface AssistantProfileSnapshot {
  assistantId: string | null;
  revision: number | null;
  displayName: string | null;
  systemPrompt: string;
  temperature: number | null;
  maxOutputTokens: number | null;
}

export interface DirectChatRecord {
  userId: string;
  id: string;
  title: string;
  assistantId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface DirectChatView {
  schemaVersion: typeof DIRECT_CHAT_SCHEMA_VERSION;
  id: string;
  title: string;
  assistantId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface DirectChatSummary extends DirectChatView {
  preview: string;
  activeAttemptId: string | null;
}

export interface ModelChatMessage {
  id: string;
  chatId: string;
  role: "user" | "assistant";
  content: string;
  attemptId: string | null;
  operationId: string | null;
  createdAt: number;
}

export interface ModelAttemptRecord {
  userId: string;
  id: string;
  chatId: string;
  userMessageId: string;
  assistantMessageId: string;
  operationId: string;
  requestHash: string;
  assistant: AssistantProfileSnapshot;
  endpointId: string;
  modelId: string;
  endpointRevision: number;
  credentialRevision: number | null;
  state: ModelAttemptState;
  finishReason: ModelFinishReason | null;
  errorCode: string | null;
  errorPhase: string | null;
  usage: ModelAttemptUsage | null;
  cancelRequested: boolean;
  createdAt: number;
  startedAt: number | null;
  settledAt: number | null;
}

export interface ModelAttemptView {
  schemaVersion: typeof MODEL_ATTEMPT_SCHEMA_VERSION;
  id: string;
  chatId: string;
  userMessageId: string;
  assistantMessageId: string;
  operationId: string;
  endpointId: string;
  modelId: string;
  state: ModelAttemptState;
  finishReason: ModelFinishReason | null;
  errorCode: string | null;
  errorPhase: string | null;
  usage: ModelAttemptUsage | null;
  cancelRequested: boolean;
  createdAt: number;
  startedAt: number | null;
  settledAt: number | null;
}

export interface DirectChatSnapshot {
  chat: DirectChatView;
  messages: ModelChatMessage[];
  attempts: ModelAttemptView[];
}

export interface CreateAssistantInput {
  displayName: string;
  defaultEndpointId?: string | null;
  defaultModelId?: string | null;
  systemPrompt?: string | null;
  temperature?: number | null;
  maxOutputTokens?: number | null;
}

export interface UpdateAssistantInput extends Partial<CreateAssistantInput> {
  expectedRevision: number;
}

export interface CreateChatInput {
  title?: string | null;
  assistantId?: string | null;
}

export interface SendMessageInput {
  operationId: string;
  content: string;
  endpointId: string;
  modelId: string;
  assistantId?: string | null;
  citationSnapshotIds?: string[] | null;
}

export interface SendMessageResult {
  deduplicated: boolean;
  userMessage: ModelChatMessage;
  assistantMessage: ModelChatMessage;
  attempt: ModelAttemptView;
}

export interface ModelChatServiceOptions {
  store: import("./sqliteStore.js").SqliteModelChatStore;
  endpointRepository: import("../../db/modelGatewayRepository.js").SqliteModelEndpointRepository;
  endpointService: import("../service.js").ModelEndpointService;
  adapter: import("./modelAdapter.js").DirectModelAdapter;
  now?: () => number;
  newId?: (kind: "assistant" | "chat" | "message" | "attempt") => string;
  eventHub?: import("./eventHub.js").ModelChatEventHub;
  resolveCitationContext?: (
    userId: string,
    snapshotIds: readonly string[],
  ) => { text: string };
}

export type ModelChatEventListener = (event: ModelAttemptEvent) => void;
