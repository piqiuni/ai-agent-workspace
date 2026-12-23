import {
  validateSubscribeParams,
  type JsonObject,
  type JsonValue,
  type SubscribeParams,
} from "@sovrel/mobile-contracts";
import { createDirectModelChatService } from "../../modelGateway/chat/factory.js";
import type { ModelChatService } from "../../modelGateway/chat/service.js";
import { ModelChatError } from "../../modelGateway/chat/errors.js";
import { ModelGatewayError } from "../../modelGateway/errors.js";
import type { MobileProtocolRegistry } from "../protocol/capabilities.js";
import { MobileProtocolError } from "../protocol/errors.js";
import type {
  MobileAuthContext,
  MobileOperationCallContext,
  MobileOperationHandlerResult,
} from "../protocol/types.js";
import {
  createMobileModelReadModel,
  MOBILE_MODEL_ATTEMPT_TOPIC,
  MOBILE_MODEL_CONVERSATION_KIND,
  type MobileModelReadModel,
  type MobileModelReadModelOptions,
} from "./readModel.js";

const ID_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const CONTENT_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const MAX_CONTENT_CHARS = 64_000;

export function registerMobileModelReadModel(
  registry: MobileProtocolRegistry,
  model: MobileModelReadModel,
): void {
  registry
    .declareCapability({ id: "core.models", revision: 1, support: "supported" })
    .registerMethod({
      capabilityId: "core.models",
      name: "models.catalog",
      revision: 1,
      safety: "read",
      requiredGrant: "models.read",
      timeoutMs: 10_000,
      validateParams: validateCatalogParams,
      handler: async (params, context) => {
        rejectUnknownKeys(params, []);
        return (await model.getCatalog(context.auth, context.signal)) as unknown as JsonValue;
      },
    })
    .declareCapability({ id: "core.direct-chat", revision: 1, support: "supported" })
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
      revision: 1,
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
              content: requiredContent(params.content),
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
      revision: 1,
      safety: "read",
      requiredGrant: "models.chat",
      timeoutMs: 10_000,
      validateParams: validateAttemptParams,
      handler: async (params, context) => {
        try {
          const snapshot = await model.recover(
            {
              chatId: requiredSafeId(params.chatId, "chatId"),
              attemptId: requiredSafeId(params.attemptId, "attemptId"),
            },
            context.auth,
            context.signal,
          );
          return snapshot as unknown as JsonValue;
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
  readonly now?: () => number;
}

export interface MobileModelGatewayRuntimeTarget {
  readonly registry: MobileProtocolRegistry;
}

/**
 * Minimal composition hook for Gateway startup. Call this once after creating
 * the mobile runtime and reuse the returned service for the owner HTTP router.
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
  registerMobileModelReadModel(
    runtime.registry,
    createMobileModelReadModel(service, options),
  );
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
  rejectUnknownKeys(params, []);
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
    "content",
  ]);
  requiredSafeId(params.chatId, "chatId");
  requiredSafeId(params.endpointId, "endpointId");
  requiredSafeId(params.modelId, "modelId");
  validateNullableAssistantId(params.assistantId);
  requiredContent(params.content);
}

function validateAttemptParams(params: JsonObject): void {
  rejectUnknownKeys(params, ["chatId", "attemptId"]);
  requiredSafeId(params.chatId, "chatId");
  requiredSafeId(params.attemptId, "attemptId");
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

function requiredContent(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_CONTENT_CHARS ||
    CONTENT_CONTROL_RE.test(value)
  ) {
    invalidParams("mobile.error.invalid_model_content");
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

function mobileError(error: unknown): MobileProtocolError {
  if (error instanceof MobileProtocolError) return error;
  if (error instanceof ModelChatError || error instanceof ModelGatewayError) {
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
      safeToRetrySameOperation: false,
    });
  }
  return new MobileProtocolError({
    code: "internal_error",
    messageKey: "mobile.error.model_gateway_request_failed",
    safeToRetrySameOperation: false,
  });
}
