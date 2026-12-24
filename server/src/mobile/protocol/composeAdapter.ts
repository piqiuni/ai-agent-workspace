import type { JsonObject, JsonValue } from "@sovrel/mobile-contracts";
import {
  MOBILE_COMPOSE_CAPABILITY,
  MOBILE_COMPOSE_CREATE_GRANT,
  MOBILE_COMPOSE_CREATE_METHOD,
  MOBILE_COMPOSE_MAX_CONTROL_BYTES,
  MOBILE_COMPOSE_MAX_MODEL_ID_LENGTH,
  MOBILE_COMPOSE_MAX_PROMPT_LENGTH,
  MOBILE_COMPOSE_PROVIDERS,
  MOBILE_COMPOSE_READ_GRANT,
  MOBILE_COMPOSE_TARGETS_METHOD,
  composeTargetsEnvelopeBytes,
  hasLoneSurrogate,
  isSafeOpaqueId,
  type MobileComposeCreateInput,
  type MobileComposeModel,
  type MobileComposeProviderId,
} from "../compose/index.js";
import type { MobileProtocolRegistry } from "./capabilities.js";
import { MobileProtocolError, protocolErrorFor } from "./errors.js";

const PROMPT_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const MODEL_ID_CONTROL_RE = /[\p{C}\p{Zl}\p{Zp}]/u;
const URL_IN_ID_RE = /:\/\//;

export function registerMobileComposeProtocol(
  registry: MobileProtocolRegistry,
  model: MobileComposeModel,
): void {
  registry
    .declareCapability({
      id: MOBILE_COMPOSE_CAPABILITY,
      revision: 1,
      support: "supported",
    })
    .registerMethod({
      capabilityId: MOBILE_COMPOSE_CAPABILITY,
      name: MOBILE_COMPOSE_TARGETS_METHOD,
      revision: 1,
      safety: "read",
      requiredGrant: MOBILE_COMPOSE_READ_GRANT,
      timeoutMs: 15_000,
      validateParams: validateComposeTargetsParams,
      handler: async (_params, context) => {
        context.signal.throwIfAborted();
        try {
          const result = await model.listTargets(
            context.auth,
            context.signal,
            context.requestId,
          );
          context.signal.throwIfAborted();
          if (
            composeTargetsEnvelopeBytes(result, context.requestId) >
            MOBILE_COMPOSE_MAX_CONTROL_BYTES
          ) {
            throw composeUnavailable();
          }
          return result as unknown as JsonValue;
        } catch (error) {
          if (error instanceof MobileProtocolError) throw error;
          if (context.signal.aborted) {
            if (context.signal.reason instanceof MobileProtocolError) {
              throw context.signal.reason;
            }
            throw protocolErrorFor("deadline_exceeded", {
              safeToRetrySameOperation: true,
            });
          }
          throw composeUnavailable();
        }
      },
    })
    .registerMethod({
      capabilityId: MOBILE_COMPOSE_CAPABILITY,
      name: MOBILE_COMPOSE_CREATE_METHOD,
      revision: 1,
      safety: "operation",
      requiredGrant: MOBILE_COMPOSE_CREATE_GRANT,
      validateParams: validateSessionsCreateParams,
      handler: async (params, context) => {
        const input = parseSessionsCreateInput(params);
        return model.createSession(input, context);
      },
    });
}

function validateComposeTargetsParams(params: JsonObject): void {
  if (Object.keys(params).length > 0) {
    throw invalidParams("mobile.error.compose_invalid_params");
  }
}

function validateSessionsCreateParams(params: JsonObject): void {
  parseSessionsCreateInput(params);
}

function parseSessionsCreateInput(params: JsonObject): MobileComposeCreateInput {
  if (params.mode === "cli") {
    assertExactAllowedKeys(
      params,
      ["mode", "hostId", "workspaceId", "provider"],
      ["modelId", "initialPrompt"],
    );
    const hostId = requireSafeId(params.hostId);
    const workspaceId = requireSafeId(params.workspaceId);
    if (
      typeof params.provider !== "string" ||
      !(MOBILE_COMPOSE_PROVIDERS as readonly string[]).includes(params.provider)
    ) {
      throw invalidParams("mobile.error.compose_invalid_params");
    }
    const modelId = optionalModelId(params.modelId);
    const initialPrompt = optionalInitialPrompt(params.initialPrompt);
    return {
      mode: "cli",
      hostId,
      workspaceId,
      provider: params.provider as MobileComposeProviderId,
      ...(modelId === undefined ? {} : { modelId }),
      ...(initialPrompt === undefined ? {} : { initialPrompt }),
    };
  }
  if (params.mode === "assistant") {
    assertExactAllowedKeys(
      params,
      ["mode", "assistantId"],
      ["endpointId", "modelId", "initialPrompt"],
    );
    const assistantId = requireSafeId(params.assistantId);
    const endpointId =
      params.endpointId === undefined ? undefined : requireSafeId(params.endpointId);
    const modelId = optionalModelId(params.modelId);
    const initialPrompt = optionalInitialPrompt(params.initialPrompt);
    return {
      mode: "assistant",
      assistantId,
      ...(endpointId === undefined ? {} : { endpointId }),
      ...(modelId === undefined ? {} : { modelId }),
      ...(initialPrompt === undefined ? {} : { initialPrompt }),
    };
  }
  throw invalidParams("mobile.error.compose_invalid_params");
}

function assertExactAllowedKeys(
  params: JsonObject,
  required: readonly string[],
  optional: readonly string[],
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) {
      throw invalidParams("mobile.error.compose_invalid_params");
    }
  }
  for (const key of Object.keys(params)) {
    if (!allowed.has(key)) {
      throw invalidParams("mobile.error.compose_invalid_params");
    }
  }
}

function requireSafeId(value: unknown): string {
  if (!isSafeOpaqueId(value) || URL_IN_ID_RE.test(value)) {
    throw invalidParams("mobile.error.compose_invalid_params");
  }
  return value;
}

function optionalModelId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MOBILE_COMPOSE_MAX_MODEL_ID_LENGTH ||
    value.trim() !== value ||
    MODEL_ID_CONTROL_RE.test(value) ||
    hasLoneSurrogate(value) ||
    URL_IN_ID_RE.test(value)
  ) {
    throw invalidParams("mobile.error.compose_invalid_params");
  }
  return value;
}

function optionalInitialPrompt(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MOBILE_COMPOSE_MAX_PROMPT_LENGTH ||
    value.trim().length === 0 ||
    PROMPT_CONTROL_RE.test(value) ||
    hasLoneSurrogate(value)
  ) {
    throw invalidParams("mobile.error.compose_invalid_params");
  }
  return value;
}

function invalidParams(messageKey: string): MobileProtocolError {
  return new MobileProtocolError({
    code: "invalid_params",
    messageKey,
    safeToRetrySameOperation: true,
  });
}

function composeUnavailable(): MobileProtocolError {
  return new MobileProtocolError({
    code: "internal_error",
    messageKey: "mobile.error.compose_unavailable",
    safeToRetrySameOperation: false,
  });
}
