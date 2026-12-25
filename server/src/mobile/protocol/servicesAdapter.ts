import type { JsonObject, JsonValue } from "@sovrel/mobile-contracts";
import {
  MOBILE_SERVICES_MAX_CONTROL_BYTES,
  type MobileServicesReadModel,
} from "../services/types.js";
import type { MobileProtocolRegistry } from "./capabilities.js";
import { MobileProtocolError, protocolErrorFor } from "./errors.js";

export const MOBILE_SERVICES_CAPABILITY = "core.services" as const;
export const MOBILE_SERVICES_LIST_METHOD = "services.list" as const;
export const MOBILE_SERVICES_READ_GRANT = "services.read" as const;

export function registerMobileServicesProtocol(
  registry: MobileProtocolRegistry,
  model: MobileServicesReadModel,
): void {
  registry
    .declareCapability({
      id: MOBILE_SERVICES_CAPABILITY,
      revision: 1,
      support: "supported",
    })
    .registerMethod({
      capabilityId: MOBILE_SERVICES_CAPABILITY,
      name: MOBILE_SERVICES_LIST_METHOD,
      revision: 1,
      safety: "read",
      requiredGrant: MOBILE_SERVICES_READ_GRANT,
      timeoutMs: 15_000,
      validateParams: validateServicesListParams,
      handler: async (_params, context) => {
        context.signal.throwIfAborted();
        try {
          const result = await model.listServices(context.auth, context.signal);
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
          if (responseBytes > MOBILE_SERVICES_MAX_CONTROL_BYTES) {
            throw servicesUnavailable();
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
          throw servicesUnavailable();
        }
      },
    });
}

function validateServicesListParams(params: JsonObject): void {
  if (Object.keys(params).length > 0) {
    throw new MobileProtocolError({
      code: "invalid_params",
      messageKey: "mobile.error.services_invalid_params",
      safeToRetrySameOperation: true,
    });
  }
}

function servicesUnavailable(): MobileProtocolError {
  return new MobileProtocolError({
    code: "internal_error",
    messageKey: "mobile.error.services_unavailable",
    safeToRetrySameOperation: false,
  });
}
