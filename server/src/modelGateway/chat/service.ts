import type { SqliteModelEndpointRepository } from "../../db/modelGatewayRepository.js";
import { MentionRequestError } from "../../mentions.js";
import {
  prependCitationContext,
  resolveCitationContextBlock,
} from "../../mentions/injectContext.js";
import { DIRECT_MODEL_HOST_ID, recordSovrelSessionTouch } from "../../sessions/provenance.js";
import type { ModelEndpointService } from "../service.js";
import { executeModelChatAttempt } from "./attemptExecutor.js";
import { ModelChatError } from "./errors.js";
import { ModelChatEventHub } from "./eventHub.js";
import type { ModelAttemptEvent } from "./events.js";
import type { DirectModelAdapter } from "./modelAdapter.js";
import type { SqliteModelChatStore } from "./sqliteStore.js";
import {
  defaultModelChatId,
  isTerminalAttempt,
  requestFingerprint,
  toAssistantView,
  toAttemptView,
  toChatView,
} from "./serviceHelpers.js";
import {
  type AssistantProfileRecord,
  type AssistantProfileSnapshot,
  type AssistantProfileView,
  type AssistantPublicProjection,
  type DirectChatRecord,
  type DirectChatSnapshot,
  type DirectChatSummary,
  type DirectChatView,
  type ModelAttemptRecord,
  type ModelAttemptView,
  type ModelChatEventListener,
  type ModelChatMessage,
  type ModelChatServiceOptions,
  type SendMessageInput,
  type SendMessageResult,
} from "./types.js";
import {
  normalizeAssistantId,
  normalizeAttemptId,
  normalizeChatId,
  normalizeLimit,
  normalizeUserId,
  validateCreateAssistantInput,
  validateCreateChatInput,
  validateSendMessageInput,
  validateUpdateAssistantInput,
} from "./validation.js";

const DEFAULT_CHAT_TITLE = "New chat";

function assistantNotFound(): never {
  throw new ModelChatError(404, "assistant_not_found", "Assistant was not found");
}

function chatNotFound(): never {
  throw new ModelChatError(404, "chat_not_found", "Chat was not found");
}

function attemptNotFound(): never {
  throw new ModelChatError(404, "attempt_not_found", "Model attempt was not found");
}

export class ModelChatService {
  private readonly store: SqliteModelChatStore;
  private readonly endpointRepository: SqliteModelEndpointRepository;
  private readonly endpointService: ModelEndpointService;
  private readonly adapter: DirectModelAdapter;
  private readonly now: () => number;
  private readonly newId: (kind: "assistant" | "chat" | "message" | "attempt") => string;
  private readonly eventHub: ModelChatEventHub;
  private readonly resolveCitationContext: (
    userId: string,
    snapshotIds: readonly string[],
  ) => { text: string };
  private readonly controllers = new Map<string, AbortController>();
  private readonly running = new Map<string, Promise<void>>();

  constructor(options: ModelChatServiceOptions) {
    this.store = options.store;
    this.endpointRepository = options.endpointRepository;
    this.endpointService = options.endpointService;
    this.adapter = options.adapter;
    this.now = options.now ?? (() => Date.now());
    this.newId = options.newId ?? defaultModelChatId;
    this.eventHub = options.eventHub ?? new ModelChatEventHub();
    this.resolveCitationContext = options.resolveCitationContext ?? resolveCitationContextBlock;
    this.recoverInterruptedAttempts();
  }

  listAssistants(userIdRaw: string): AssistantProfileView[] {
    const userId = normalizeUserId(userIdRaw);
    return this.store.listAssistants(userId).map(toAssistantView);
  }

  listEndpoints(userIdRaw: string): ReturnType<ModelEndpointService["listEndpoints"]> {
    return this.endpointService.listEndpoints(normalizeUserId(userIdRaw), { limit: 200 });
  }

  createEndpoint(
    userIdRaw: string,
    input: Parameters<ModelEndpointService["createEndpoint"]>[1],
  ): ReturnType<ModelEndpointService["createEndpoint"]> {
    return this.endpointService.createEndpoint(normalizeUserId(userIdRaw), input);
  }

  updateEndpoint(
    userIdRaw: string,
    endpointId: string,
    input: Parameters<ModelEndpointService["updateEndpoint"]>[2],
  ): ReturnType<ModelEndpointService["updateEndpoint"]> {
    return this.endpointService.updateEndpoint(normalizeUserId(userIdRaw), endpointId, input);
  }

  setEndpointCredential(
    userIdRaw: string,
    endpointId: string,
    input: Parameters<ModelEndpointService["setCredential"]>[2],
  ): ReturnType<ModelEndpointService["setCredential"]> {
    return this.endpointService.setCredential(normalizeUserId(userIdRaw), endpointId, input);
  }

  clearEndpointCredential(
    userIdRaw: string,
    endpointId: string,
    input: Parameters<ModelEndpointService["clearCredential"]>[2],
  ): ReturnType<ModelEndpointService["clearCredential"]> {
    return this.endpointService.clearCredential(normalizeUserId(userIdRaw), endpointId, input);
  }

  deleteEndpoint(
    userIdRaw: string,
    endpointId: string,
    input: Parameters<ModelEndpointService["deleteEndpoint"]>[2],
  ): void {
    this.endpointService.deleteEndpoint(normalizeUserId(userIdRaw), endpointId, input);
  }

  createAssistant(userIdRaw: string, rawInput: unknown): AssistantProfileView {
    const userId = normalizeUserId(userIdRaw);
    const input = validateCreateAssistantInput(rawInput);
    this.validateAssistantDefaults(userId, input.defaultEndpointId, input.defaultModelId);
    const now = this.clock();
    const record: AssistantProfileRecord = {
      userId,
      id: this.newId("assistant"),
      displayName: input.displayName,
      defaultEndpointId: input.defaultEndpointId ?? null,
      defaultModelId: input.defaultModelId ?? null,
      systemPrompt: input.systemPrompt ?? "",
      temperature: input.temperature ?? null,
      maxOutputTokens: input.maxOutputTokens ?? null,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.store.insertAssistant(record);
    return toAssistantView(record);
  }

  updateAssistant(userIdRaw: string, assistantIdRaw: string, rawInput: unknown): AssistantProfileView {
    const userId = normalizeUserId(userIdRaw);
    const assistantId = normalizeAssistantId(assistantIdRaw);
    const patch = validateUpdateAssistantInput(rawInput);
    return this.store.transaction(() => {
      const current = this.store.getAssistant(userId, assistantId);
      if (!current) assistantNotFound();
      if (current.revision !== patch.expectedRevision) {
        throw new ModelChatError(
          409,
          "assistant_revision_conflict",
          "Assistant was changed by another operation",
        );
      }
      const nextEndpoint =
        patch.defaultEndpointId !== undefined
          ? patch.defaultEndpointId
          : current.defaultEndpointId;
      const nextModel =
        patch.defaultModelId !== undefined ? patch.defaultModelId : current.defaultModelId;
      this.validateAssistantDefaults(userId, nextEndpoint, nextModel);
      const next: AssistantProfileRecord = {
        ...current,
        displayName: patch.displayName ?? current.displayName,
        defaultEndpointId: nextEndpoint,
        defaultModelId: nextModel,
        systemPrompt: patch.systemPrompt ?? current.systemPrompt,
        temperature:
          patch.temperature !== undefined ? patch.temperature : current.temperature,
        maxOutputTokens:
          patch.maxOutputTokens !== undefined
            ? patch.maxOutputTokens
            : current.maxOutputTokens,
        revision: current.revision + 1,
        updatedAt: this.clock(),
      };
      if (!this.store.replaceAssistant(next, current.revision)) {
        throw new ModelChatError(
          409,
          "assistant_revision_conflict",
          "Assistant was changed by another operation",
        );
      }
      return toAssistantView(next);
    });
  }

  deleteAssistant(userIdRaw: string, assistantIdRaw: string, expectedRevisionRaw: unknown): void {
    const userId = normalizeUserId(userIdRaw);
    const assistantId = normalizeAssistantId(assistantIdRaw);
    if (
      typeof expectedRevisionRaw !== "number" ||
      !Number.isSafeInteger(expectedRevisionRaw) ||
      expectedRevisionRaw < 1
    ) {
      throw new ModelChatError(400, "invalid_request", "expectedRevision must be a positive integer");
    }
    this.store.transaction(() => {
      const current = this.store.getAssistant(userId, assistantId);
      if (!current) assistantNotFound();
      if (!this.store.deleteAssistant(userId, assistantId, expectedRevisionRaw)) {
        throw new ModelChatError(
          409,
          "assistant_revision_conflict",
          "Assistant was changed by another operation",
        );
      }
    });
  }

  listChats(userIdRaw: string, limitRaw?: unknown): DirectChatSummary[] {
    return this.store.listChats(normalizeUserId(userIdRaw), normalizeLimit(limitRaw));
  }

  createChat(userIdRaw: string, rawInput: unknown): DirectChatView {
    const userId = normalizeUserId(userIdRaw);
    const input = validateCreateChatInput(rawInput);
    let assistantId = input.assistantId ?? null;
    if (assistantId && !this.store.getAssistant(userId, assistantId)) assistantNotFound();
    const now = this.clock();
    const record: DirectChatRecord = {
      userId,
      id: this.newId("chat"),
      title: input.title?.trim() || DEFAULT_CHAT_TITLE,
      assistantId,
      createdAt: now,
      updatedAt: now,
    };
    this.store.insertChat(record);
    try { recordSovrelSessionTouch({ userId, hostId: DIRECT_MODEL_HOST_ID, provider: "direct-model", nativeId: record.id, sourceKind: "direct-model", at: now }); } catch { /* ignore */ }
    return toChatView(record);
  }

  getChat(userIdRaw: string, chatIdRaw: string): DirectChatSnapshot {
    const userId = normalizeUserId(userIdRaw);
    const chatId = normalizeChatId(chatIdRaw);
    const chat = this.store.getChat(userId, chatId);
    if (!chat) chatNotFound();
    return {
      chat: toChatView(chat),
      messages: this.store.listMessages(userId, chatId),
      attempts: this.store.listAttempts(userId, chatId).map(toAttemptView),
    };
  }

  deleteChat(userIdRaw: string, chatIdRaw: string, confirmRaw: unknown): void {
    const userId = normalizeUserId(userIdRaw);
    const chatId = normalizeChatId(chatIdRaw);
    if (confirmRaw !== true) {
      throw new ModelChatError(400, "invalid_request", "Deleting a chat requires confirm: true");
    }
    this.store.transaction(() => {
      const chat = this.store.getChat(userId, chatId);
      if (!chat) chatNotFound();
      if (this.store.listActiveAttempts(userId, chatId).length > 0) {
        throw new ModelChatError(
          409,
          "chat_has_active_attempt",
          "A running model attempt must settle before deleting the chat",
        );
      }
      this.store.deleteChat(userId, chatId);
    });
  }

  sendMessage(userIdRaw: string, chatIdRaw: string, rawInput: unknown): SendMessageResult {
    const userId = normalizeUserId(userIdRaw);
    const chatId = normalizeChatId(chatIdRaw);
    const input = validateSendMessageInput(rawInput);
    const chat = this.store.getChat(userId, chatId);
    if (!chat) chatNotFound();

    const requestHash = requestFingerprint([
      chatId,
      input.endpointId,
      input.modelId,
      input.assistantId ?? null,
      input.content,
      ...(input.citationSnapshotIds?.length ? [input.citationSnapshotIds] : []),
    ]);
    const prior = this.store.getAttemptByOperation(userId, input.operationId);
    if (prior) return this.deduplicatedResult(userId, prior, chatId, requestHash);
    if (this.store.listActiveAttempts(userId, chatId).length > 0) {
      throw new ModelChatError(409, "chat_busy", "This chat already has an active model attempt");
    }

    const endpoint = this.endpointRepository.getEndpoint(userId, input.endpointId);
    const assistantRecord =
      input.assistantId === null || input.assistantId === undefined
        ? null
        : this.store.getAssistant(userId, input.assistantId);
    if (input.assistantId && !assistantRecord) assistantNotFound();
    this.validateEndpointForMessage(endpoint, input.modelId);

    let deliveredContent = input.content;
    if (input.citationSnapshotIds?.length) {
      try {
        const resolved = this.resolveCitationContext(userId, input.citationSnapshotIds);
        deliveredContent = prependCitationContext(input.content, resolved.text);
      } catch (error) {
        if (error instanceof MentionRequestError) {
          throw new ModelChatError(
            error.status,
            error.status === 404 ? "citation_not_found" : "invalid_request",
            error.message,
          );
        }
        throw error;
      }
    }

    const assistant = this.assistantSnapshot(assistantRecord);
    const now = this.clock();
    const operationId = input.operationId;
    const attemptId = this.newId("attempt");
    const userMessageId = this.newId("message");
    const assistantMessageId = this.newId("message");
    const userMessage: ModelChatMessage = {
      id: userMessageId,
      chatId,
      role: "user",
      content: deliveredContent,
      attemptId,
      operationId,
      createdAt: now,
    };
    const assistantMessage: ModelChatMessage = {
      id: assistantMessageId,
      chatId,
      role: "assistant",
      content: "",
      attemptId,
      operationId,
      createdAt: now + 1,
    };
    const attempt: ModelAttemptRecord = {
      userId,
      id: attemptId,
      chatId,
      userMessageId,
      assistantMessageId,
      operationId,
      requestHash,
      assistant,
      endpointId: endpoint!.id,
      modelId: input.modelId,
      endpointRevision: endpoint!.revision,
      credentialRevision: endpoint!.credentialRevision,
      state: "queued",
      finishReason: null,
      errorCode: null,
      errorPhase: null,
      usage: null,
      cancelRequested: false,
      createdAt: now,
      startedAt: null,
      settledAt: null,
    };
    const nextChatTitle =
      chat.title === DEFAULT_CHAT_TITLE && input.content
        ? input.content.replace(/\s+/g, " ").trim().slice(0, 60)
        : null;
    try {
      this.store.createExchange({
        userId,
        chatId,
        userMessage,
        assistantMessage,
        attempt,
        nextChatTitle: nextChatTitle || null,
      });
      try { recordSovrelSessionTouch({ userId, hostId: DIRECT_MODEL_HOST_ID, provider: "direct-model", nativeId: chatId, sourceKind: "direct-model", at: now }); } catch { /* ignore */ }
    } catch (error) {
      const raced = this.store.getAttemptByOperation(userId, operationId);
      if (raced) return this.deduplicatedResult(userId, raced, chatId, requestHash);
      throw error;
    }

    const controller = new AbortController();
    const runKey = `${userId}\u0000${attemptId}`;
    this.controllers.set(runKey, controller);
    const running = executeModelChatAttempt(
      {
        store: this.store,
        adapter: this.adapter,
        eventHub: this.eventHub,
        clock: () => this.clock(),
      },
      userId,
      attemptId,
      controller,
    ).finally(() => {
      this.controllers.delete(runKey);
      this.running.delete(runKey);
    });
    this.running.set(runKey, running);
    const current = this.store.getAttempt(userId, attemptId) ?? attempt;
    return {
      deduplicated: false,
      userMessage,
      assistantMessage,
      attempt: toAttemptView(current),
    };
  }

  cancelAttempt(userIdRaw: string, chatIdRaw: string, attemptIdRaw: string): ModelAttemptView {
    const userId = normalizeUserId(userIdRaw);
    const chatId = normalizeChatId(chatIdRaw);
    const attemptId = normalizeAttemptId(attemptIdRaw);
    const attempt = this.store.getAttempt(userId, attemptId);
    if (!attempt || attempt.chatId !== chatId) attemptNotFound();
    if (isTerminalAttempt(attempt.state)) return toAttemptView(attempt);
    if (attempt.state === "queued") {
      const settled = this.settle(userId, attemptId, {
        state: "canceled",
        finishReason: null,
        errorCode: "canceled_before_dispatch",
        errorPhase: "resolve",
        usage: null,
        settledAt: this.clock(),
      });
      return toAttemptView(settled);
    }
    this.store.requestCancel(userId, attemptId);
    const controller = this.controllers.get(`${userId}\u0000${attemptId}`);
    if (controller) {
      controller.abort(new Error("user_cancel"));
    } else {
      this.settle(userId, attemptId, {
        state: "outcome_unknown",
        finishReason: null,
        errorCode: "cancel_unconfirmed",
        errorPhase: "stream",
        usage: attempt.usage,
        settledAt: this.clock(),
      });
    }
    return toAttemptView(this.store.getAttempt(userId, attemptId)!);
  }

  getAttempt(userIdRaw: string, chatIdRaw: string, attemptIdRaw: string): ModelAttemptView {
    const userId = normalizeUserId(userIdRaw);
    const chatId = normalizeChatId(chatIdRaw);
    const attemptId = normalizeAttemptId(attemptIdRaw);
    const attempt = this.store.getAttempt(userId, attemptId);
    if (!attempt || attempt.chatId !== chatId) attemptNotFound();
    return toAttemptView(attempt);
  }

  subscribeAttemptEvents(
    userIdRaw: string,
    chatIdRaw: string,
    attemptIdRaw: string,
    listener: ModelChatEventListener,
  ): () => void {
    const userId = normalizeUserId(userIdRaw);
    const chatId = normalizeChatId(chatIdRaw);
    const attemptId = normalizeAttemptId(attemptIdRaw);
    const attempt = this.store.getAttempt(userId, attemptId);
    if (!attempt || attempt.chatId !== chatId) attemptNotFound();
    return this.eventHub.subscribe(userId, attemptId, listener);
  }

  listEventsAfter(
    userIdRaw: string,
    chatIdRaw: string,
    attemptIdRaw: string,
    afterSeq: number,
  ): ModelAttemptEvent[] {
    const userId = normalizeUserId(userIdRaw);
    const chatId = normalizeChatId(chatIdRaw);
    const attemptId = normalizeAttemptId(attemptIdRaw);
    const attempt = this.store.getAttempt(userId, attemptId);
    if (!attempt || attempt.chatId !== chatId) attemptNotFound();
    return this.store.listEventsAfter(userId, attemptId, afterSeq);
  }

  latestAttemptIdForChat(userIdRaw: string, chatIdRaw: string): string | null {
    const userId = normalizeUserId(userIdRaw);
    const chatId = normalizeChatId(chatIdRaw);
    const attempts = this.store.listAttempts(userId, chatId);
    return attempts.at(-1)?.id ?? null;
  }

  async waitForAttempt(userIdRaw: string, attemptIdRaw: string): Promise<ModelAttemptView> {
    const userId = normalizeUserId(userIdRaw);
    const attemptId = normalizeAttemptId(attemptIdRaw);
    const running = this.running.get(`${userId}\u0000${attemptId}`);
    if (running) await running;
    const attempt = this.store.getAttempt(userId, attemptId);
    if (!attempt) attemptNotFound();
    return toAttemptView(attempt);
  }

  listPublicProjection(userIdRaw: string): {
    endpoints: ReturnType<ModelEndpointService["listPublicProjection"]>;
    assistants: AssistantPublicProjection[];
  } {
    const userId = normalizeUserId(userIdRaw);
    const endpoints = this.endpointService.listPublicProjection(userId);
    const available = new Map(
      endpoints.map((endpoint) => [
        endpoint.id,
        {
          available: endpoint.available,
          models: new Set(endpoint.models.map((model) => model.modelId)),
        },
      ]),
    );
    return {
      endpoints,
      assistants: this.store.listAssistants(userId).map((assistant) => {
        const endpoint = assistant.defaultEndpointId
          ? available.get(assistant.defaultEndpointId)
          : null;
        return {
          id: assistant.id,
          displayName: assistant.displayName,
          defaultModelId: assistant.defaultModelId,
          available:
            !assistant.defaultEndpointId ||
            Boolean(
              endpoint?.available &&
                assistant.defaultModelId &&
                endpoint.models.has(assistant.defaultModelId),
            ),
        };
      }),
    };
  }

  async discoverModels(userIdRaw: string, endpointIdRaw: string): Promise<{
    endpoint: ReturnType<ModelEndpointService["getEndpoint"]>;
    discovery: {
      source: "discovered" | "manual_fallback";
      warningCode: string | null;
      models: ReturnType<ModelEndpointService["getEndpoint"]>["models"];
      observedAt: number;
    };
  }> {
    const userId = normalizeUserId(userIdRaw);
    const endpointId = String(endpointIdRaw ?? "").trim();
    const current = this.endpointService.getEndpoint(userId, endpointId);
    if (!current.enabled) {
      throw new ModelChatError(
        409,
        "model_endpoint_unavailable",
        "Enable the model endpoint before discovering models",
      );
    }
    const result = await this.adapter.listModels({
      userId,
      endpointId,
      manualModels: current.models,
    });
    const updated = this.endpointService.updateEndpoint(userId, endpointId, {
      expectedRevision: current.revision,
      models: result.models,
    });
    return {
      endpoint: updated,
      discovery: {
        source: result.source,
        warningCode: result.warningCode,
        models: result.models,
        observedAt: result.observedAt,
      },
    };
  }

  private deduplicatedResult(
    userId: string,
    attempt: ModelAttemptRecord,
    chatId: string,
    requestHash: string,
  ): SendMessageResult {
    if (attempt.chatId !== chatId || attempt.requestHash !== requestHash) {
      throw new ModelChatError(
        409,
        "operation_payload_conflict",
        "The operationId was already used with a different request",
      );
    }
    const userMessage = this.store.getMessage(userId, attempt.userMessageId);
    const assistantMessage = this.store.getMessage(userId, attempt.assistantMessageId);
    if (!userMessage || !assistantMessage) {
      throw new ModelChatError(500, "internal_error", "Stored chat messages are missing");
    }
    return {
      deduplicated: true,
      userMessage,
      assistantMessage,
      attempt: toAttemptView(attempt),
    };
  }

  private assistantSnapshot(record: AssistantProfileRecord | null): AssistantProfileSnapshot {
    return record
      ? {
          assistantId: record.id,
          revision: record.revision,
          displayName: record.displayName,
          systemPrompt: record.systemPrompt,
          temperature: record.temperature,
          maxOutputTokens: record.maxOutputTokens,
        }
      : {
          assistantId: null,
          revision: null,
          displayName: null,
          systemPrompt: "",
          temperature: null,
          maxOutputTokens: null,
        };
  }

  private validateAssistantDefaults(
    userId: string,
    endpointId: string | null | undefined,
    modelId: string | null | undefined,
  ): void {
    if (!endpointId || !modelId) return;
    const endpoint = this.endpointRepository.getEndpoint(userId, endpointId);
    if (!endpoint || !endpoint.enabled) {
      throw new ModelChatError(
        409,
        "model_endpoint_unavailable",
        "Assistant default model endpoint is unavailable",
      );
    }
    if (!endpoint.models.some((model) => model.modelId === modelId)) {
      throw new ModelChatError(
        409,
        "model_not_available",
        "Assistant default model is not configured on the endpoint",
      );
    }
  }

  private validateEndpointForMessage(
    endpoint: ReturnType<SqliteModelEndpointRepository["getEndpoint"]>,
    modelId: string,
  ): void {
    if (!endpoint || !endpoint.enabled) {
      throw new ModelChatError(
        409,
        "model_endpoint_unavailable",
        "The selected model endpoint is unavailable",
      );
    }
    if (
      endpoint.protocol !== "openai-compatible-chat" &&
      endpoint.protocol !== "openai-responses" &&
      endpoint.protocol !== "anthropic-messages" &&
      endpoint.protocol !== "gemini-generate-content"
    ) {
      throw new ModelChatError(
        409,
        "model_protocol_unsupported",
        "This adapter supports only OpenAI-compatible chat endpoints",
      );
    }
    const model = endpoint.models.find((candidate) => candidate.modelId === modelId);
    if (!model) {
      throw new ModelChatError(
        409,
        "model_not_available",
        "The selected model is not configured on the endpoint",
      );
    }
    if (model.capabilities.streaming !== "supported") {
      throw new ModelChatError(
        409,
        "streaming_unsupported",
        "Enable streaming for this manually configured model before chat",
      );
    }
  }

  private settle(
    userId: string,
    attemptId: string,
    settlement: Parameters<SqliteModelChatStore["settleAttempt"]>[2],
  ): ModelAttemptRecord {
    const settled = this.store.settleAttempt(userId, attemptId, settlement);
    if (settled.event.seq > 0) {
      this.eventHub.publish(userId, attemptId, settled.event);
    }
    return settled.attempt;
  }

  private recoverInterruptedAttempts(): void {
    const now = this.clock();
    for (const attempt of this.store.listAllActiveAttempts()) {
      this.store.recoverInterrupted(attempt.userId, attempt.id, now);
    }
  }

  private clock(): number {
    const value = this.now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new ModelChatError(500, "internal_error", "Model chat clock is invalid");
    }
    return value;
  }
}
