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
import type { MobileAuthContext, PersistentReplayStream } from "../protocol/types.js";
import { MobileModelAuthorizer } from "./authorization.js";
import { MobileModelDomainError } from "./errors.js";
import { splitModelText } from "./limits.js";
import {
  pageCatalog,
  pageRecovery,
  recoverySnapshotIdFromToken,
} from "./paging.js";
import {
  InMemoryMobileModelPromptStore,
} from "./promptStore.js";
import { ModelAttemptRelay } from "./streamRelay.js";
import {
  MOBILE_MODEL_ATTEMPT_TOPIC,
  MOBILE_MODEL_CONVERSATION_KIND,
  type MobileModelAttemptState,
  type MobileModelAttemptView,
  type MobileModelCatalogPage,
  type MobileModelCursor,
  type MobileModelMessage,
  type MobileModelPromptChunkInput,
  type MobileModelPromptStore,
  type MobileModelReadModel,
  type MobileModelReadModelOptions,
  type MobileModelRecoveryPage,
  type MobileModelRecoverySnapshot,
  type MobileModelSendInput,
  type MobileModelUsage,
  type MobilePublicAssistantOption,
  type MobilePublicCapabilityState,
  type MobilePublicModelOption,
} from "./types.js";

const MAX_PROJECTED_MESSAGES = 2_000;
const MAX_MOBILE_MESSAGE_CHARS = 2_000_000;
const MAX_MOBILE_ERROR_CODE_CHARS = 64;
const SAFE_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const DEFAULT_MAX_TRACKED_STREAMS = 64;
const DEFAULT_MAX_SUBSCRIBERS_PER_STREAM = 4;
const DEFAULT_REPLAY_EVENTS = 200;
const DEFAULT_REPLAY_BYTES = 1024 * 1024;
const DEFAULT_SNAPSHOT_BYTES = 64 * 1024;
const MAX_RECOVERY_SNAPSHOTS = 4;
const RECOVERY_SNAPSHOT_TTL_MS = 60 * 1000;
const MAX_RECOVERY_SNAPSHOT_CHARS = 8_000_000;

interface AttemptRelayState {
  readonly key: string;
  readonly userId: string;
  readonly chatId: string;
  readonly attemptId: string;
  readonly relay: ModelAttemptRelay;
  unsubscribe: (() => void) | null;
}

interface CachedRecoverySnapshot {
  readonly userId: string;
  readonly chatId: string;
  readonly attemptId: string;
  readonly snapshot: MobileModelRecoverySnapshot;
  readonly createdAt: number;
  readonly chars: number;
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

function cursorFromRelay(relay: ModelAttemptRelay): MobileModelCursor {
  const cursor = relay.stream.currentCursor();
  return { epoch: cursor.epoch, sequence: cursor.seq };
}

function streamKey(userId: string, chatId: string, attemptId: string): string {
  return `${userId}\u0000${chatId}\u0000${attemptId}`;
}

export class MobileModelReadModelAdapter implements MobileModelReadModel {
  private readonly service: ModelChatService;
  private readonly authorizer: MobileModelAuthorizer;
  private readonly newEpoch: () => string;
  private readonly maxTrackedStreams: number;
  private readonly maxSubscribersPerStream: number;
  private readonly streamLimits: {
    readonly maxReplayEvents: number;
    readonly maxReplayBytes: number;
    readonly maxSnapshotPageBytes: number;
  };
  private readonly promptStore: MobileModelPromptStore;
  private readonly ownsPromptStore: boolean;
  private readonly now: () => number;
  private readonly streams = new Map<string, AttemptRelayState>();
  private readonly recoverySnapshots = new Map<string, CachedRecoverySnapshot>();
  private recoverySnapshotCounter = 0;

  constructor(service: ModelChatService, options: MobileModelReadModelOptions = {}) {
    this.service = service;
    this.authorizer = new MobileModelAuthorizer(options);
    this.newEpoch = options.randomUUID ?? randomUUID;
    this.now = options.now ?? Date.now;
    this.maxTrackedStreams = positiveLimit(
      options.maxTrackedStreams ?? DEFAULT_MAX_TRACKED_STREAMS,
      "maxTrackedStreams",
    );
    this.maxSubscribersPerStream = positiveLimit(
      options.maxSubscribersPerStream ?? DEFAULT_MAX_SUBSCRIBERS_PER_STREAM,
      "maxSubscribersPerStream",
    );
    this.streamLimits = {
      maxReplayEvents: options.streamLimits?.maxReplayEvents ?? DEFAULT_REPLAY_EVENTS,
      maxReplayBytes: options.streamLimits?.maxReplayBytes ?? DEFAULT_REPLAY_BYTES,
      maxSnapshotPageBytes:
        options.streamLimits?.maxSnapshotPageBytes ?? DEFAULT_SNAPSHOT_BYTES,
    };
    this.ownsPromptStore = options.promptStore === undefined;
    this.promptStore =
      options.promptStore ??
      new InMemoryMobileModelPromptStore({
        now: options.now,
        maxPromptsPerUser: options.maxPromptsPerUser,
        ttlMs: options.promptTtlMs,
      });
  }

  get trackedStreamCount(): number {
    return this.streams.size;
  }

  get activeListenerCount(): number {
    let count = 0;
    for (const state of this.streams.values()) count += state.relay.listenerCount;
    return count;
  }

  get recoverySnapshotCount(): number {
    return this.recoverySnapshots.size;
  }

  async getCatalog(
    input: { readonly pageToken?: string },
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileModelCatalogPage> {
    signal.throwIfAborted();
    const catalogScope = this.authorizer.catalogScope(auth, this.now());
    const publicProjection = this.service.listPublicProjection(auth.userId);
    const models: MobilePublicModelOption[] = [];
    const modelLabels = new Map<string, string>();
    for (const endpoint of publicProjection.endpoints) {
      for (const model of endpoint.models) {
        const key = modelKey(endpoint.id, model.modelId);
        if (!catalogScope.all && !catalogScope.modelKeys.has(key)) continue;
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
    return pageCatalog(models, assistants, input.pageToken);
  }

  async appendPromptChunk(
    input: MobileModelPromptChunkInput,
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    this.authorizer.requireAnyChatCapability(auth, this.now());
    this.promptStore.append(auth.userId, input);
  }

  async createChat(
    input: { readonly assistantId: string | null },
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<{ readonly chatId: string }> {
    signal.throwIfAborted();
    this.authorizer.requireGatewayChat(auth, this.now());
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
    const now = this.now();
    this.authorizer.authorizeSendTarget(auth, input, now);
    const detail = this.service.getChat(auth.userId, input.chatId);
    const duplicate = detail.attempts.some(
      (attempt) => attempt.operationId === input.operationId,
    );
    const active = detail.attempts.some(
      (attempt) => attempt.state === "queued" || attempt.state === "in_flight",
    );
    const capacityPrechecked = !duplicate && !active;
    if (capacityPrechecked) this.assertCanReserveStream(auth.userId);
    const content = this.promptStore.assemble(auth.userId, input.promptId);
    const sent = this.service.sendMessage(auth.userId, input.chatId, {
      operationId: input.operationId,
      endpointId: input.endpointId,
      modelId: input.modelId,
      assistantId: input.assistantId,
      content,
    });
    try {
      this.ensureAttemptStream(
        auth.userId,
        input.chatId,
        sent.attempt.id,
        capacityPrechecked,
      );
    } catch (error) {
      if (
        !duplicate ||
        !(error instanceof MobileModelDomainError) ||
        error.code !== "stream_capacity"
      ) {
        throw error;
      }
    }
    this.promptStore.remove(auth.userId, input.promptId);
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
    const now = this.now();
    this.authorizer.requireAnyChatCapability(auth, now);
    const attempt = this.service.getAttempt(auth.userId, input.chatId, input.attemptId);
    this.authorizer.authorizeAttempt(auth, input.chatId, attempt, now);
    this.service.cancelAttempt(auth.userId, input.chatId, input.attemptId);
  }

  async recover(
    input: {
      readonly chatId: string;
      readonly attemptId: string;
      readonly pageToken?: string;
    },
    auth: MobileAuthContext,
    signal: AbortSignal,
  ): Promise<MobileModelRecoveryPage> {
    signal.throwIfAborted();
    const now = this.now();
    this.authorizer.requireAnyChatCapability(auth, now);
    const attempt = this.service.getAttempt(auth.userId, input.chatId, input.attemptId);
    this.authorizer.authorizeAttempt(auth, input.chatId, attempt, now);
    this.pruneRecoverySnapshots(now, auth.userId);
    if (input.pageToken !== undefined) {
      const snapshotId = recoverySnapshotIdFromToken(
        input.pageToken,
        input.chatId,
        input.attemptId,
      );
      const cached = this.recoverySnapshots.get(snapshotId);
      if (
        !cached ||
        cached.userId !== auth.userId ||
        cached.chatId !== input.chatId ||
        cached.attemptId !== input.attemptId
      ) {
        throw new MobileModelDomainError(
          "page_token_invalid",
          "mobile.error.model_page_token_invalid",
        );
      }
      return pageRecovery(
        cached.chatId,
        cached.snapshot.attempt,
        cached.snapshot.messages,
        snapshotId,
        input.pageToken,
      );
    }
    const relay = this.ensureAttemptStream(auth.userId, input.chatId, input.attemptId);
    const snapshot = this.snapshot(auth.userId, input.chatId, attempt, relay.relay);
    let snapshotId = this.newEpoch();
    if (this.recoverySnapshots.has(snapshotId)) {
      snapshotId = `${snapshotId}-${++this.recoverySnapshotCounter}`;
    }
    const chars = snapshot.messages.reduce(
      (total, message) => total + message.content.length + message.reasoning.length,
      0,
    );
    this.recoverySnapshots.set(snapshotId, {
      userId: auth.userId,
      chatId: input.chatId,
      attemptId: input.attemptId,
      snapshot,
      createdAt: now,
      chars,
    });
    this.pruneRecoverySnapshots(now, auth.userId);
    return pageRecovery(
      input.chatId,
      snapshot.attempt,
      snapshot.messages,
      snapshotId,
      input.pageToken,
    );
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
    const now = this.now();
    this.authorizer.requireAnyChatCapability(auth, now);
    const attempt = this.service.getAttempt(auth.userId, target.id, cursor.streamId);
    this.authorizer.authorizeAttempt(auth, target.id, attempt, now);
    const relay = this.ensureAttemptStream(auth.userId, target.id, cursor.streamId);
    if (relay.relay.stream.topic !== params.topic) {
      throw new TypeError("model_stream_topic_mismatch");
    }
    return relay.relay.reserveSubscriber();
  }

  dispose(): void {
    for (const state of this.streams.values()) {
      state.unsubscribe?.();
      state.unsubscribe = null;
      state.relay.dispose();
    }
    this.streams.clear();
    this.recoverySnapshots.clear();
    if (this.ownsPromptStore) this.promptStore.dispose?.();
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
    relay: ModelAttemptRelay,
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
        cursor: Object.freeze(cursorFromRelay(relay)),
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
    capacityPrechecked = false,
  ): AttemptRelayState {
    const key = streamKey(userId, chatId, attemptId);
    const existing = this.streams.get(key);
    if (existing) return existing;
    this.service.getAttempt(userId, chatId, attemptId);
    if (!capacityPrechecked) this.assertCanReserveStream(userId);

    const relay = new ModelAttemptRelay({
      streamId: attemptId,
      topic: MOBILE_MODEL_ATTEMPT_TOPIC,
      target: { kind: MOBILE_MODEL_CONVERSATION_KIND, id: chatId },
      snapshotPages: [
        {
          schemaVersion: "model-attempt-stream-v1",
        } as unknown as JsonValue,
      ],
      epoch: this.newEpoch(),
      maxSubscribers: this.maxSubscribersPerStream,
      ...this.streamLimits,
    });
    const state: AttemptRelayState = {
      key,
      userId,
      chatId,
      attemptId,
      relay,
      unsubscribe: null,
    };
    this.streams.set(key, state);
    try {
      for (const event of this.service.listEventsAfter(userId, chatId, attemptId, 0)) {
        this.appendModelEvent(state, event);
      }
      relay.terminal = isTerminalAttempt(
        this.service.getAttempt(userId, chatId, attemptId).state,
      );
      if (!relay.terminal) {
        state.unsubscribe = this.service.subscribeAttemptEvents(
          userId,
          chatId,
          attemptId,
          (event) => this.appendModelEvent(state, event),
        );
      }
    } catch (error) {
      this.streams.delete(key);
      state.unsubscribe?.();
      relay.dispose();
      throw error;
    }
    return state;
  }

  private appendModelEvent(state: AttemptRelayState, event: ModelAttemptEvent): void {
    if (event.type === "text_delta" && typeof event.data.delta === "string") {
      for (const delta of splitModelText(event.data.delta)) {
        state.relay.append({
          type: "text_delta",
          attemptId: state.attemptId,
          delta,
        });
      }
      return;
    }
    if (event.type === "reasoning_delta" && typeof event.data.delta === "string") {
      for (const delta of splitModelText(event.data.delta)) {
        state.relay.append({
          type: "reasoning_delta",
          attemptId: state.attemptId,
          delta,
        });
      }
      return;
    }
    if (event.type === "usage" && event.data.usage) {
      state.relay.append(
        {
          type: "usage",
          attemptId: state.attemptId,
          usage: publicUsage(event.data.usage),
        } as unknown as JsonValue,
      );
      return;
    }
    if (event.type === "attempt_end") {
      state.relay.append(
        {
          type: "finish",
          attemptId: state.attemptId,
          state: terminalState(event.data.state),
          usage: publicUsage(event.data.usage),
          errorCode: safeErrorCode(event.data.errorCode),
        } as unknown as JsonValue,
      );
      state.relay.terminal = true;
      state.unsubscribe?.();
      state.unsubscribe = null;
    }
  }

  private assertCanReserveStream(userId: string): void {
    this.pruneTerminalStreams(userId, this.maxTrackedStreams - 1);
    let count = 0;
    for (const state of this.streams.values()) {
      if (state.userId === userId) count += 1;
    }
    if (count >= this.maxTrackedStreams) {
      throw new MobileModelDomainError(
        "stream_capacity",
        "mobile.error.model_stream_capacity",
      );
    }
  }

  private pruneTerminalStreams(userId: string, maxAllowed: number): void {
    let count = 0;
    for (const state of this.streams.values()) {
      if (state.userId === userId) count += 1;
    }
    if (count <= maxAllowed) return;
    for (const [key, state] of this.streams) {
      if (count <= maxAllowed) return;
      if (state.userId !== userId) continue;
      if (!state.relay.terminal || state.relay.listenerCount > 0) continue;
      state.unsubscribe?.();
      state.unsubscribe = null;
      state.relay.dispose();
      this.streams.delete(key);
      count -= 1;
    }
  }

  private pruneRecoverySnapshots(now: number, userId: string): void {
    for (const [snapshotId, cached] of this.recoverySnapshots) {
      if (now - cached.createdAt >= RECOVERY_SNAPSHOT_TTL_MS) {
        this.recoverySnapshots.delete(snapshotId);
      }
    }
    let count = 0;
    let chars = 0;
    for (const cached of this.recoverySnapshots.values()) {
      if (cached.userId !== userId) continue;
      count += 1;
      chars += cached.chars;
    }
    while (count > MAX_RECOVERY_SNAPSHOTS || chars > MAX_RECOVERY_SNAPSHOT_CHARS) {
      const first = [...this.recoverySnapshots.entries()].find(
        ([, cached]) => cached.userId === userId,
      );
      if (!first) break;
      this.recoverySnapshots.delete(first[0]);
      count -= 1;
      chars -= first[1].chars;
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
