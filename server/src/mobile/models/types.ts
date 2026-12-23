import type { SubscribeParams } from "@sovrel/mobile-contracts";
import type { ModelAttemptState } from "../../modelGateway/chat/types.js";
import type { MobileResourceAuthorizer } from "../identity/repository.js";
import type { PersistentReplayStream } from "../protocol/types.js";

export const MOBILE_MODEL_ATTEMPT_TOPIC = "model.attempt";
export const MOBILE_MODEL_CONVERSATION_KIND = "model.conversation";

export type MobilePublicCapabilityState = "supported" | "unsupported" | "unknown";
export type MobilePublicModelProtocol =
  | "openai-compatible-chat"
  | "openai-responses"
  | "anthropic-messages"
  | "gemini-generate-content";

export interface MobilePublicModelOption {
  readonly key: string;
  readonly endpointId: string;
  readonly modelId: string;
  readonly displayName: string;
  readonly protocol: MobilePublicModelProtocol;
  readonly available: boolean;
  readonly streaming: MobilePublicCapabilityState;
  readonly toolCalling: MobilePublicCapabilityState;
  readonly imageInput: MobilePublicCapabilityState;
}

export interface MobilePublicAssistantOption {
  readonly id: string;
  readonly displayName: string;
  readonly defaultModelKey: string | null;
  readonly defaultModelLabel: string | null;
}

export interface MobileModelCatalog {
  readonly models: readonly MobilePublicModelOption[];
  readonly assistants: readonly MobilePublicAssistantOption[];
}

export interface MobileModelCatalogPage {
  readonly models: readonly MobilePublicModelOption[];
  readonly assistants: readonly MobilePublicAssistantOption[];
  readonly nextPageToken: string | null;
}

export interface MobileModelMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly reasoning: string;
  readonly attemptId: string | null;
  readonly createdAt: number;
}

export type MobileModelAttemptState = ModelAttemptState;

export interface MobileModelUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
}

export interface MobileModelCursor {
  readonly epoch: string;
  readonly sequence: number;
}

export interface MobileModelAttemptView {
  readonly attemptId: string;
  readonly state: MobileModelAttemptState;
  readonly cursor: MobileModelCursor;
  readonly cancelRequested: boolean;
  readonly usage: MobileModelUsage | null;
  readonly errorCode: string | null;
}

export interface MobileModelRecoverySnapshot {
  readonly chatId: string;
  readonly messages: readonly MobileModelMessage[];
  readonly attempt: MobileModelAttemptView;
}

export interface MobileModelRecoveryPart {
  readonly messageId: string;
  readonly role: "user" | "assistant";
  readonly attemptId: string | null;
  readonly createdAt: number;
  readonly field: "content" | "reasoning";
  readonly index: number;
  readonly final: boolean;
  readonly text: string;
}

export interface MobileModelRecoveryPage {
  readonly chatId: string;
  readonly attempt: MobileModelAttemptView;
  readonly parts: readonly MobileModelRecoveryPart[];
  readonly nextPageToken: string | null;
}

export interface MobileModelPromptChunkInput {
  readonly promptId: string;
  readonly index: number;
  readonly totalChunks: number;
  readonly content: string;
}

export interface MobileModelPromptStore {
  append(userId: string, input: MobileModelPromptChunkInput): void;
  assemble(userId: string, promptId: string): string;
  remove(userId: string, promptId: string): void;
  dispose?(): void;
}

export interface MobileModelSendInput {
  readonly operationId: string;
  readonly chatId: string;
  readonly endpointId: string;
  readonly modelId: string;
  readonly assistantId: string | null;
  readonly promptId: string;
}

export interface MobileModelReadModel {
  getCatalog(
    input: { readonly pageToken?: string },
    auth: import("../protocol/types.js").MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileModelCatalogPage>;
  appendPromptChunk(
    input: MobileModelPromptChunkInput,
    auth: import("../protocol/types.js").MobileAuthContext,
    signal: AbortSignal,
  ): Promise<void>;
  createChat(
    input: { readonly assistantId: string | null },
    auth: import("../protocol/types.js").MobileAuthContext,
    signal: AbortSignal,
  ): Promise<{ readonly chatId: string }>;
  send(
    input: MobileModelSendInput,
    auth: import("../protocol/types.js").MobileAuthContext,
    signal: AbortSignal,
  ): Promise<{ readonly chatId: string; readonly attemptId: string }>;
  cancel(
    input: { readonly chatId: string; readonly attemptId: string },
    auth: import("../protocol/types.js").MobileAuthContext,
    signal: AbortSignal,
  ): Promise<void>;
  recover(
    input: {
      readonly chatId: string;
      readonly attemptId: string;
      readonly pageToken?: string;
    },
    auth: import("../protocol/types.js").MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileModelRecoveryPage>;
  openStream(
    params: SubscribeParams,
    auth: import("../protocol/types.js").MobileAuthContext,
    signal: AbortSignal,
  ): Promise<PersistentReplayStream>;
  dispose?(): void;
}

export interface MobileStreamReplayLimits {
  readonly maxReplayEvents?: number;
  readonly maxReplayBytes?: number;
  readonly maxSnapshotPageBytes?: number;
}

export interface MobileModelReadModelOptions {
  readonly gatewayId?: string;
  readonly resourceAuthorizer?: MobileResourceAuthorizer | null;
  readonly randomUUID?: () => string;
  readonly now?: () => number;
  readonly maxTrackedStreams?: number;
  readonly maxSubscribersPerStream?: number;
  readonly streamLimits?: MobileStreamReplayLimits;
  readonly promptStore?: MobileModelPromptStore;
  readonly maxPromptsPerUser?: number;
  readonly promptTtlMs?: number;
}
