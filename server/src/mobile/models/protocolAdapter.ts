import {
  UUID_PATTERN,
  validateSubscribeParams,
  type JsonObject,
  type JsonValue,
  type SubscribeParams,
} from "@sovrel/mobile-contracts";
import { createDirectModelChatService } from "../../modelGateway/chat/factory.js";
import type { ModelChatService } from "../../modelGateway/chat/service.js";
import { ModelChatError } from "../../modelGateway/chat/errors.js";
import { ModelGatewayError } from "../../modelGateway/errors.js";
import type { MobileResourceAuthorizer } from "../identity/repository.js";
import type { MobileProtocolRegistry } from "../protocol/capabilities.js";
import { MobileProtocolError } from "../protocol/errors.js";
import type { MobileOperationHandlerResult } from "../protocol/types.js";
import { MobileModelDomainError } from "./errors.js";
import {
  MOBILE_MODEL_CHUNK_CHARS,
  MOBILE_MODEL_PROMPT_MAX_CHUNKS,
} from "./limits.js";
import {
  createMobileModelReadModel,
} from "./readModel.js";
import {
  MOBILE_MODEL_ATTEMPT_TOPIC,
  MOBILE_MODEL_CONVERSATION_KIND,
  type MobileModelPromptChunkInput,
  type MobileModelReadModel,
  type MobileModelReadModelOptions,
} from "./types.js";

const ID_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const CONTENT_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export function registerMobileModelReadModel(
  registry: MobileProtocolRegistry,
  model: MobileModelReadModel,
): void {
  registry
    .declareCapability({ id: "core.models", revision: 1, support: "supported" })
    .registerMethod({
      capabilityId: "core.models",
      name: "models.catalog",
      revision: 2,
      safety: "read",
      requiredGrant: "models.read",
      timeoutMs: 10_000,
      validateParams: validateCatalogParams,
      handler: async (params, context) => {
        try {
          const page = await model.getCatalog(
            {
              ...(typeof params.pageToken === "string"
                ? { pageToken: params.pageToken }
                : {}),
            },
            context.auth,
            context.signal,
          );
          return page as unknown as JsonValue;
        } catch (error) {
          throw mobileError(error);
        }
      },
    })
    .declareCapability({ id: "core.direct-chat", revision: 1, support: "supported" })
    .registerMethod({
      capabilityId: "core.direct-chat",
      name: "models.chat.prompt",
      revision: 1,
      safety: "operation",
      requiredGrant: "models.chat",
      validateParams: validatePromptParams,
      handler: async (params, context) => {
        try {
          await model.appendPromptChunk(
            {
              promptId: requiredPromptId(params.promptId),
              index: Number(params.index),
              totalChunks: Number(params.totalChunks),
              content: requiredChunkContent(params.content),
            },
            context.auth,
            context.signal,
          );
          return operationReceipt(
            "completed",
            "model_prompt",
            requiredPromptId(params.promptId),
          );
        } catch (error) {
          throw mobileError(error);
        }
      },
    })
    .registerMethod({
      capabilityId: "core.direct-chat",
      name: "models.chat.create",
      revision: 1,
      safety: "operation",
      requiredGrant: "models.chat",
      validateParams: validateCreateChatParams,
      handler: async (params, context) => {
        try {
          const created = await model.createChat(
            { assistantId: nullableAssistantId(params.assistantId) },
            context.auth,
            context.signal,
          );
          return operationReceipt("completed", "model_chat", created.chatId);
        } catch (error) {
          throw mobileError(error);
        }
      },
    })
    .registerMethod({
      capabilityId: "core.direct-chat",
      name: "models.chat.send",
      revision: 2,
      safety: "operation",
      requiredGrant: "models.chat",
      validateParams: validateSendParams,
      handler: async (params, context) => {
        try {
          const sent = await model.send(
            {
              operationId: context.operationId,
              chatId: requiredSafeId(params.chatId, "chatId"),
              endpointId: requiredSafeId(params.endpointId, "endpointId"),
              modelId: requiredSafeId(params.modelId, "modelId"),
              assistantId: nullableAssistantId(params.assistantId),
              promptId: requiredPromptId(params.promptId),
            },
            context.auth,
            context.signal,
          );
          return operationReceipt("accepted", "model_attempt", sent.attemptId);
        } catch (error) {
          throw mobileError(error);
        }
      },
    })
    .registerMethod({
      capabilityId: "core.direct-chat",
      name: "models.chat.cancel",
      revision: 1,
      safety: "operation",
      requiredGrant: "models.chat",
      validateParams: validateAttemptParams,
      handler: async (params, context) => {
        const chatId = requiredSafeId(params.chatId, "chatId");
        const attemptId = requiredSafeId(params.attemptId, "attemptId");
        try {
          await model.cancel({ chatId, attemptId }, context.auth, context.signal);
          return operationReceipt("completed", "model_attempt", attemptId);
        } catch (error) {
          throw mobileError(error);
        }
      },
    })
    .registerMethod({
      capabilityId: "core.direct-chat",
      name: "models.chat.recover",
      revision: 2,
      safety: "read",
      requiredGrant: "models.chat",
      timeoutMs: 10_000,
      validateParams: validateRecoverParams,
      handler: async (params, context) => {
        try {
          const page = await model.recover(
            {
              chatId: requiredSafeId(params.chatId, "chatId"),
              attemptId: requiredSafeId(params.attemptId, "attemptId"),
              ...(typeof params.pageToken === "string"
                ? { pageToken: params.pageToken }
                : {}),
            },
            context.auth,
            context.signal,
          );
          return page as unknown as JsonValue;
        } catch (error) {
          throw mobileError(error);
        }
      },
    })
    .registerMethod({
      capabilityId: "core.direct-chat",
      name: "models.chat.follow",
      revision: 1,
      safety: "stream",
      requiredGrant: "models.chat",
      validateParams: validateFollowParams,
      handler: async (params, context) => {
        try {
          return await model.openStream(
            params as unknown as SubscribeParams,
            context.auth,
            context.signal,
          );
        } catch (error) {
          throw mobileError(error);
        }
      },
    });
}

export interface MobileModelGatewayRegistrationOptions
  extends MobileModelReadModelOptions {
  readonly database?: import("node:sqlite").DatabaseSync;
  readonly chatService?: ModelChatService;
}

export interface MobileModelGatewayRuntimeTarget {
  readonly registry: MobileProtocolRegistry;
  readonly gateway?: { readonly gatewayId?: string };
  readonly resourceAuthorizer?: MobileResourceAuthorizer | null;
  registerDisposer(dispose: () => void): void;
  attachModelChatService?(service: ModelChatService): void;
}

/**
 * Dedicated composition hook for Gateway startup. The #409-owned startup files
 * call this after creating the mobile runtime and reuse the returned service.
 */
export function registerMobileModelGateway(
  runtime: MobileModelGatewayRuntimeTarget,
  options: MobileModelGatewayRegistrationOptions,
): ModelChatService {
  if (!options.chatService && !options.database) {
    throw new TypeError("registerMobileModelGateway requires chatService or database");
  }
  const service =
    options.chatService ??
    createDirectModelChatService({ database: options.database!, now: options.now });
  const readModelOptions: MobileModelReadModelOptions = {
    ...options,
    gatewayId: runtime.gateway?.gatewayId ?? options.gatewayId,
    resourceAuthorizer: runtime.resourceAuthorizer ?? options.resourceAuthorizer,
  };
  const readModel = createMobileModelReadModel(service, readModelOptions);
  try {
    runtime.registerDisposer(() => readModel.dispose?.());
  } catch (error) {
    readModel.dispose?.();
    throw error;
  }
  registerMobileModelReadModel(runtime.registry, readModel);
  runtime.attachModelChatService?.(service);
  return service;
}

function operationReceipt(
  state: "accepted" | "completed",
  kind: string,
  id: string,
): MobileOperationHandlerResult {
  return { state, resultRef: { kind, id } };
}

function validateCatalogParams(params: JsonObject): void {
  rejectUnknownKeys(params, ["pageToken"]);
  validateOptionalPageToken(params.pageToken);
}

function validatePromptParams(params: JsonObject): void {
  rejectUnknownKeys(params, ["promptId", "index", "totalChunks", "content"]);
  requiredPromptId(params.promptId);
  const index = safeInteger(params.index, "index");
  const totalChunks = safeInteger(params.totalChunks, "totalChunks");
  if (
    totalChunks < 1 ||
    totalChunks > MOBILE_MODEL_PROMPT_MAX_CHUNKS ||
    index < 0 ||
    index >= totalChunks
  ) {
    invalidParams("mobile.error.invalid_model_prompt_chunk");
  }
  requiredChunkContent(params.content);
}

function validateCreateChatParams(params: JsonObject): void {
  rejectUnknownKeys(params, ["assistantId"]);
  validateNullableAssistantId(params.assistantId);
}

function validateSendParams(params: JsonObject): void {
  rejectUnknownKeys(params, [
    "chatId",
    "endpointId",
    "modelId",
    "assistantId",
    "promptId",
  ]);
  requiredSafeId(params.chatId, "chatId");
  requiredSafeId(params.endpointId, "endpointId");
  requiredSafeId(params.modelId, "modelId");
  validateNullableAssistantId(params.assistantId);
  requiredPromptId(params.promptId);
}

function validateAttemptParams(params: JsonObject): void {
  rejectUnknownKeys(params, ["chatId", "attemptId"]);
  requiredSafeId(params.chatId, "chatId");
  requiredSafeId(params.attemptId, "attemptId");
}

function validateRecoverParams(params: JsonObject): void {
  rejectUnknownKeys(params, ["chatId", "attemptId", "pageToken"]);
  requiredSafeId(params.chatId, "chatId");
  requiredSafeId(params.attemptId, "attemptId");
  validateOptionalPageToken(params.pageToken);
}

function validateFollowParams(params: JsonObject): void {
  const checked = validateSubscribeParams(params);
  if (!checked.ok) invalidParams("mobile.error.invalid_subscribe_params");
  const subscribe = checked.value;
  if (
    subscribe.topic !== MOBILE_MODEL_ATTEMPT_TOPIC ||
    !subscribe.target ||
    subscribe.target.kind !== MOBILE_MODEL_CONVERSATION_KIND ||
    !subscribe.fromCursor ||
    subscribe.fromCursor.streamId.length === 0
  ) {
    invalidParams("mobile.error.invalid_model_stream");
  }
}

function validateNullableAssistantId(value: unknown): void {
  if (value === undefined || value === null) return;
  requiredSafeId(value, "assistantId");
}

function nullableAssistantId(value: unknown): string | null {
  return value === undefined || value === null ? null : requiredSafeId(value, "assistantId");
}

function requiredSafeId(value: unknown, name: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 256 ||
    ID_CONTROL_RE.test(value)
  ) {
    invalidParams("mobile.error.invalid_model_id");
  }
  return value;
}

function requiredPromptId(value: unknown): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    invalidParams("mobile.error.invalid_model_prompt_id");
  }
  return value;
}

function requiredChunkContent(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MOBILE_MODEL_CHUNK_CHARS ||
    CONTENT_CONTROL_RE.test(value)
  ) {
    invalidParams("mobile.error.invalid_model_content");
  }
  return value;
}

function validateOptionalPageToken(value: unknown): void {
  if (value === undefined) return;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 512 ||
    CONTROL_CHARS_RE.test(value)
  ) {
    invalidParams("mobile.error.model_page_token_invalid");
  }
}

function safeInteger(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    invalidParams(`mobile.error.invalid_model_${name}`);
  }
  return value;
}

function rejectUnknownKeys(params: JsonObject, allowed: readonly string[]): void {
  const accepted = new Set(allowed);
  if (Object.keys(params).some((key) => !accepted.has(key))) {
    invalidParams("mobile.error.unexpected_params");
  }
}

function invalidParams(messageKey: string): never {
  throw new MobileProtocolError({
    code: "invalid_params",
    messageKey,
    safeToRetrySameOperation: true,
  });
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function mobileError(error: unknown): MobileProtocolError {
  if (error instanceof MobileProtocolError) return error;
  if (error instanceof MobileModelDomainError) {
    switch (error.code) {
      case "stream_capacity":
      case "stream_listeners":
      case "prompt_capacity":
        return new MobileProtocolError({
          code: "busy",
          messageKey: error.messageKey,
          safeToRetrySameOperation: true,
        });
      case "prompt_conflict":
        return new MobileProtocolError({
          code: "conflict",
          messageKey: error.messageKey,
          safeToRetrySameOperation: true,
        });
      case "recovery_too_large":
        return new MobileProtocolError({
          code: "message_too_large",
          messageKey: error.messageKey,
          safeToRetrySameOperation: false,
        });
      case "prompt_invalid":
      case "prompt_missing":
      case "page_token_invalid":
        return new MobileProtocolError({
          code: "invalid_params",
          messageKey: error.messageKey,
          safeToRetrySameOperation: true,
        });
    }
  }
  if (error instanceof ModelChatError || error instanceof ModelGatewayError) {
    const deterministic =
      error.status === 400 ||
      error.status === 401 ||
      error.status === 403 ||
      error.status === 404 ||
      error.status === 409 ||
      error.status === 429;
    const code =
      error.status === 400
        ? "invalid_params"
        : error.status === 401
          ? "unauthenticated"
          : error.status === 403
            ? "forbidden"
            : error.status === 404
              ? "not_found"
              : error.status === 409
                ? "conflict"
                : error.status === 429
                  ? "rate_limited"
                  : error.status === 503
                    ? "transport_unavailable"
                    : "internal_error";
    return new MobileProtocolError({
      code,
      messageKey: "mobile.error.model_gateway_request_failed",
      safeToRetrySameOperation: deterministic,
    });
  }
  return new MobileProtocolError({
    code: "internal_error",
    messageKey: "mobile.error.model_gateway_request_failed",
    safeToRetrySameOperation: false,
  });
}
