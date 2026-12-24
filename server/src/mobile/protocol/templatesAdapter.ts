import type { JsonObject, JsonValue } from "@sovrel/mobile-contracts";
import {
  MOBILE_TEMPLATES_MAX_CONTROL_BYTES,
  type MobileTemplatesReadModel,
} from "../templates/types.js";
import type { MobileProtocolRegistry } from "./capabilities.js";
import { MobileProtocolError, protocolErrorFor } from "./errors.js";

export const MOBILE_TEMPLATES_CAPABILITY = "core.templates" as const;
export const MOBILE_TEMPLATES_LIST_METHOD = "templates.list" as const;
export const MOBILE_TEMPLATES_READ_GRANT = "templates.read" as const;

export function registerMobileTemplatesProtocol(
  registry: MobileProtocolRegistry,
  model: MobileTemplatesReadModel,
): void {
  registry
    .declareCapability({
      id: MOBILE_TEMPLATES_CAPABILITY,
      revision: 1,
      support: "supported",
    })
    .registerMethod({
      capabilityId: MOBILE_TEMPLATES_CAPABILITY,
      name: MOBILE_TEMPLATES_LIST_METHOD,
      revision: 1,
      safety: "read",
      requiredGrant: MOBILE_TEMPLATES_READ_GRANT,
      timeoutMs: 15_000,
      validateParams: validateTemplatesListParams,
      handler: async (_params, context) => {
        context.signal.throwIfAborted();
        try {
          const result = await model.listTemplates(context.auth, context.signal);
          context.signal.throwIfAborted();
          const responseBytes = Buffer.byteLength(
            JSON.stringify({
              v: 1,
              type: "response",
              replyTo: context.requestId,
              ok: true,
              result,
            }),
            "utf8",
          );
          if (responseBytes > MOBILE_TEMPLATES_MAX_CONTROL_BYTES) {
            throw templatesUnavailable();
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
          throw templatesUnavailable();
        }
      },
    });
}

function validateTemplatesListParams(params: JsonObject): void {
  if (Object.keys(params).length > 0) {
    throw new MobileProtocolError({
      code: "invalid_params",
      messageKey: "mobile.error.templates_invalid_params",
      safeToRetrySameOperation: true,
    });
  }
}

function templatesUnavailable(): MobileProtocolError {
  return new MobileProtocolError({
    code: "internal_error",
    messageKey: "mobile.error.templates_unavailable",
    safeToRetrySameOperation: false,
  });
}
