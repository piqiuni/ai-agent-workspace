import { randomUUID } from "node:crypto";
import type { JsonValue, SubscribeParams } from "@sovrel/mobile-contracts";
import type { ModelAttemptEvent } from "../../modelGateway/chat/events.js";
import type { ModelChatService } from "../../modelGateway/chat/service.js";
import type {
  AssistantProfileView,
  ModelAttemptState,
  ModelAttemptUsage,
  ModelAttemptView,
  ModelChatMessage,
} from "../../modelGateway/chat/types.js";
import { BoundedReplayStream, type ReplayStreamOptions } from "../protocol/streams.js";
import type {
  MobileAuthContext,
  PersistentReplayStream,
} from "../protocol/types.js";

export const MOBILE_MODEL_ATTEMPT_TOPIC = "model.attempt";
export const MOBILE_MODEL_CONVERSATION_KIND = "model.conversation";

const MAX_PROJECTED_MESSAGES = 2_000;
const MAX_MOBILE_MESSAGE_CHARS = 2_000_000;
const MAX_MOBILE_ERROR_CODE_CHARS = 64;
const SAFE_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const DEFAULT_MAX_TRACKED_STREAMS = 64;
const DEFAULT_REPLAY_EVENTS = 200;
const DEFAULT_REPLAY_BYTES = 1024 * 1024;
const DEFAULT_SNAPSHOT_BYTES = 64 * 1024;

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

export interface MobileModelSendInput {
  readonly operationId: string;
  readonly chatId: string;
  readonly endpointId: string;
  readonly modelId: string;
  readonly assistantId: string | null;
  readonly content: string;
}

export interface MobileModelReadModel {
  getCatalog(auth: MobileAuthContext, signal: AbortSignal): Promise<MobileModelCatalog>;
  createChat(
    input: { readonly assistantId: string | null },
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<{ readonly chatId: string }>;
  send(
    input: MobileModelSendInput,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<{ readonly chatId: string; readonly attemptId: string }>;
  cancel(
    input: { readonly chatId: string; readonly attemptId: string },
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<void>;
  recover(
    input: { readonly chatId: string; readonly attemptId: string },
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileModelRecoverySnapshot>;
  openStream(
    params: SubscribeParams,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<PersistentReplayStream>;
  dispose?(): void;
}

export interface MobileModelReadModelOptions {
  readonly randomUUID?: () => string;
  readonly maxTrackedStreams?: number;
  readonly streamLimits?: Pick<
    ReplayStreamOptions,
    "maxReplayEvents" | "maxReplayBytes" | "maxSnapshotPageBytes"
  >;
}

interface AttemptRelayStream {
  readonly key: string;
  readonly chatId: string;
  readonly attemptId: string;
  readonly stream: BoundedReplayStream;
  unsubscribe: (() => void) | null;
  terminal: boolean;
}

function publicCapability(
  capabilities: Readonly<Record<string, MobilePublicCapabilityState>>,
  name: string,
): MobilePublicCapabilityState {
  return capabilities[name] ?? "unknown";
}

function modelKey(endpointId: string, modelId: string): string {
  return `${endpointId}::${modelId}`;
}

function clipText(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function publicUsage(usage: ModelAttemptUsage | null | undefined): MobileModelUsage | null {
  if (!usage) return null;
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
  };
}

function safeErrorCode(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return SAFE_ERROR_CODE.test(trimmed)
    ? trimmed.slice(0, MAX_MOBILE_ERROR_CODE_CHARS)
    : "model_failed";
}

function terminalState(value: unknown): MobileModelAttemptState {
  if (
    value === "completed" ||
    value === "canceled" ||
    value === "failed_before_dispatch" ||
    value === "failed_upstream" ||
    value === "outcome_unknown"
  ) {
    return value;
  }
  return "outcome_unknown";
}

function isTerminalAttempt(state: ModelAttemptState): boolean {
  return state !== "queued" && state !== "in_flight";
}

function cursorFromStream(stream: BoundedReplayStream): MobileModelCursor {
  const cursor = stream.currentCursor();
  return { epoch: cursor.epoch, sequence: cursor.seq };
}

function streamKey(userId: string, chatId: string, attemptId: string): string {
  return `${userId}\u0000${chatId}\u0000${attemptId}`;
}

export class MobileModelReadModelAdapter implements MobileModelReadModel {
  private readonly service: ModelChatService;
  private readonly newEpoch: () => string;
  private readonly maxTrackedStreams: number;
  private readonly streamLimits: MobileModelReadModelOptions["streamLimits"];
  private readonly streams = new Map<string, AttemptRelayStream>();

  constructor(service: ModelChatService, options: MobileModelReadModelOptions = {}) {
    this.service = service;
    this.newEpoch = options.randomUUID ?? randomUUID;
    this.maxTrackedStreams = positiveLimit(
      options.maxTrackedStreams ?? DEFAULT_MAX_TRACKED_STREAMS,
      "maxTrackedStreams",
    );
    this.streamLimits = {
      maxReplayEvents: DEFAULT_REPLAY_EVENTS,
      maxReplayBytes: DEFAULT_REPLAY_BYTES,
      maxSnapshotPageBytes: DEFAULT_SNAPSHOT_BYTES,
      ...options.streamLimits,
    };
  }

  async getCatalog(
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileModelCatalog> {
    signal.throwIfAborted();
    const publicProjection = this.service.listPublicProjection(auth.userId);
    const models: MobilePublicModelOption[] = [];
    const modelLabels = new Map<string, string>();
    for (const endpoint of publicProjection.endpoints) {
      for (const model of endpoint.models) {
        const key = modelKey(endpoint.id, model.modelId);
        const displayName = clipText(`${endpoint.displayName} / ${model.modelId}`, 160);
        models.push(
          Object.freeze({
            key,
            endpointId: endpoint.id,
            modelId: model.modelId,
            displayName,
            protocol: endpoint.protocol,
            available: endpoint.available,
            streaming: publicCapability(model.capabilities, "streaming"),
            toolCalling: publicCapability(model.capabilities, "toolCalling"),
            imageInput: publicCapability(model.capabilities, "imageInput"),
          }),
        );
        modelLabels.set(key, displayName);
      }
    }

    const assistants = this.projectAssistants(
      this.service.listAssistants(auth.userId),
      modelLabels,
    );
    return Object.freeze({
      models: Object.freeze(models),
      assistants: Object.freeze(assistants),
    });
  }

  async createChat(
    input: { readonly assistantId: string | null },
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<{ readonly chatId: string }> {
    signal.throwIfAborted();
    const chat = this.service.createChat(auth.userId, {
      assistantId: input.assistantId,
    });
    return Object.freeze({ chatId: chat.id });
  }

  async send(
    input: MobileModelSendInput,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<{ readonly chatId: string; readonly attemptId: string }> {
    signal.throwIfAborted();
    const sent = this.service.sendMessage(auth.userId, input.chatId, {
      operationId: input.operationId,
      endpointId: input.endpointId,
      modelId: input.modelId,
      assistantId: input.assistantId,
      content: input.content,
    });
    this.ensureAttemptStream(auth.userId, input.chatId, sent.attempt.id);
    return Object.freeze({
      chatId: input.chatId,
      attemptId: sent.attempt.id,
    });
  }

  async cancel(
    input: { readonly chatId: string; readonly attemptId: string },
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    this.service.cancelAttempt(auth.userId, input.chatId, input.attemptId);
  }

  async recover(
    input: { readonly chatId: string; readonly attemptId: string },
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileModelRecoverySnapshot> {
    signal.throwIfAborted();
    const relay = this.ensureAttemptStream(auth.userId, input.chatId, input.attemptId);
    const attempt = this.service.getAttempt(auth.userId, input.chatId, input.attemptId);
    return this.snapshot(auth.userId, input.chatId, attempt, relay.stream);
  }

  async openStream(
    params: SubscribeParams,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<PersistentReplayStream> {
    signal.throwIfAborted();
    const target = params.target;
    const cursor = params.fromCursor;
    if (
      params.topic !== MOBILE_MODEL_ATTEMPT_TOPIC ||
      !target ||
      target.kind !== MOBILE_MODEL_CONVERSATION_KIND ||
      !cursor ||
      !cursor.streamId
    ) {
      throw new TypeError("model_stream_params_invalid");
    }
    const relay = this.ensureAttemptStream(auth.userId, target.id, cursor.streamId);
    if (relay.stream.topic !== params.topic) {
      throw new TypeError("model_stream_topic_mismatch");
    }
    return relay.stream;
  }

  dispose(): void {
    for (const relay of this.streams.values()) {
      relay.unsubscribe?.();
      relay.unsubscribe = null;
    }
    this.streams.clear();
  }

  private projectAssistants(
    assistants: readonly AssistantProfileView[],
    modelLabels: ReadonlyMap<string, string>,
  ): MobilePublicAssistantOption[] {
    return assistants.map((assistant) => {
      const key =
        assistant.defaultEndpointId && assistant.defaultModelId
          ? modelKey(assistant.defaultEndpointId, assistant.defaultModelId)
          : null;
      const resolved = key && modelLabels.has(key) ? key : null;
      return Object.freeze({
        id: assistant.id,
        displayName: clipText(assistant.displayName, 160),
        defaultModelKey: resolved,
        defaultModelLabel: resolved ? (modelLabels.get(resolved) ?? null) : null,
      });
    });
  }

  private snapshot(
    userId: string,
    chatId: string,
    attempt: ModelAttemptView,
    stream: BoundedReplayStream,
  ): MobileModelRecoverySnapshot {
    const detail = this.service.getChat(userId, chatId);
    const reasoning = new Map<string, string>();
    const messages = detail.messages.slice(-MAX_PROJECTED_MESSAGES).map((message) => {
      const reasoningText =
        message.role === "assistant" && message.attemptId
          ? (reasoning.get(message.attemptId) ??
            this.reasoningForAttempt(userId, chatId, message.attemptId, reasoning))
          : "";
      return this.projectMessage(message, reasoningText);
    });
    return Object.freeze({
      chatId,
      messages: Object.freeze(messages),
      attempt: Object.freeze({
        attemptId: attempt.id,
        state: attempt.state,
        cursor: Object.freeze(cursorFromStream(stream)),
        cancelRequested: attempt.cancelRequested,
        usage: publicUsage(attempt.usage),
        errorCode: safeErrorCode(attempt.errorCode),
      }),
    });
  }

  private projectMessage(
    message: ModelChatMessage,
    reasoning: string,
  ): MobileModelMessage {
    return Object.freeze({
      id: message.id,
      role: message.role,
      content: clipText(message.content, MAX_MOBILE_MESSAGE_CHARS),
      reasoning: clipText(reasoning, MAX_MOBILE_MESSAGE_CHARS),
      attemptId: message.role === "assistant" ? message.attemptId : null,
      createdAt: message.createdAt,
    });
  }

  private reasoningForAttempt(
    userId: string,
    chatId: string,
    attemptId: string,
    cache: Map<string, string>,
  ): string {
    const cached = cache.get(attemptId);
    if (cached !== undefined) return cached;
    let value = "";
    try {
      for (const event of this.service.listEventsAfter(userId, chatId, attemptId, 0)) {
        if (event.type === "reasoning_delta" && typeof event.data.delta === "string") {
          value += event.data.delta;
          if (value.length >= MAX_MOBILE_MESSAGE_CHARS) {
            value = value.slice(0, MAX_MOBILE_MESSAGE_CHARS);
            break;
          }
        }
      }
    } catch {
      value = "";
    }
    cache.set(attemptId, value);
    return value;
  }

  private ensureAttemptStream(
    userId: string,
    chatId: string,
    attemptId: string,
  ): AttemptRelayStream {
    const key = streamKey(userId, chatId, attemptId);
    const existing = this.streams.get(key);
    if (existing) return existing;
    this.service.getAttempt(userId, chatId, attemptId);

    const stream = new BoundedReplayStream({
      streamId: attemptId,
      topic: MOBILE_MODEL_ATTEMPT_TOPIC,
      target: { kind: MOBILE_MODEL_CONVERSATION_KIND, id: chatId },
      snapshotPages: [
        {
          schemaVersion: "model-attempt-stream-v1",
        } as unknown as JsonValue,
      ],
      epoch: this.newEpoch(),
      ...this.streamLimits,
    });
    const relay: AttemptRelayStream = {
      key,
      chatId,
      attemptId,
      stream,
      unsubscribe: null,
      terminal: false,
    };
    this.streams.set(key, relay);
    for (const event of this.service.listEventsAfter(userId, chatId, attemptId, 0)) {
      this.appendModelEvent(relay, event);
    }
    relay.terminal = isTerminalAttempt(
      this.service.getAttempt(userId, chatId, attemptId).state,
    );
    if (!relay.terminal) {
      relay.unsubscribe = this.service.subscribeAttemptEvents(
        userId,
        chatId,
        attemptId,
        (event) => this.appendModelEvent(relay, event),
      );
    }
    this.pruneStreams();
    return relay;
  }

  private appendModelEvent(relay: AttemptRelayStream, event: ModelAttemptEvent): void {
    if (event.type === "text_delta" && typeof event.data.delta === "string") {
      relay.stream.appendDelta({
        type: "text_delta",
        attemptId: relay.attemptId,
        delta: event.data.delta,
      });
      return;
    }
    if (event.type === "reasoning_delta" && typeof event.data.delta === "string") {
      relay.stream.appendDelta({
        type: "reasoning_delta",
        attemptId: relay.attemptId,
        delta: event.data.delta,
      });
      return;
    }
    if (event.type === "usage" && event.data.usage) {
      relay.stream.appendDelta(
        {
          type: "usage",
          attemptId: relay.attemptId,
          usage: publicUsage(event.data.usage),
        } as unknown as JsonValue,
      );
      return;
    }
    if (event.type === "attempt_end") {
      relay.stream.appendDelta(
        {
          type: "finish",
          attemptId: relay.attemptId,
          state: terminalState(event.data.state),
          usage: publicUsage(event.data.usage),
          errorCode: safeErrorCode(event.data.errorCode),
        } as unknown as JsonValue,
      );
      relay.terminal = true;
      relay.unsubscribe?.();
      relay.unsubscribe = null;
    }
  }

  private pruneStreams(): void {
    if (this.streams.size <= this.maxTrackedStreams) return;
    for (const [key, relay] of this.streams) {
      if (this.streams.size <= this.maxTrackedStreams) return;
      if (!relay.terminal) continue;
      relay.unsubscribe?.();
      relay.unsubscribe = null;
      this.streams.delete(key);
    }
  }
}

export function createMobileModelReadModel(
  service: ModelChatService,
  options?: MobileModelReadModelOptions,
): MobileModelReadModelAdapter {
  return new MobileModelReadModelAdapter(service, options);
}

function positiveLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}
