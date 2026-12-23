import type { JsonObject, JsonValue } from "@sovrel/mobile-contracts";
import type { MobileUsageReadModel } from "../usage/readModel.js";
import {
  MOBILE_USAGE_MAX_CONTROL_BYTES,
  MOBILE_USAGE_RANGES,
  type MobileUsageRange,
} from "../usage/types.js";
import type { MobileProtocolRegistry } from "./capabilities.js";
import { MobileProtocolError, protocolErrorFor } from "./errors.js";

export const MOBILE_USAGE_CAPABILITY = "core.usage" as const;
export const MOBILE_USAGE_READ_METHOD = "usage.overview" as const;
export const MOBILE_USAGE_READ_GRANT = "usage.read" as const;

export function registerMobileUsageProtocol(
  registry: MobileProtocolRegistry,
  model: MobileUsageReadModel,
): void {
  registry
    .declareCapability({ id: MOBILE_USAGE_CAPABILITY, revision: 1, support: "supported" })
    .registerMethod({
      capabilityId: MOBILE_USAGE_CAPABILITY,
      name: MOBILE_USAGE_READ_METHOD,
      revision: 1,
      safety: "read",
      requiredGrant: MOBILE_USAGE_READ_GRANT,
      timeoutMs: 15_000,
      validateParams: validateOverviewParams,
      handler: async (params, context) => {
        context.signal.throwIfAborted();
        try {
          const overview = await model.readOverview(
            context.auth,
            { range: params.range as MobileUsageRange },
            context.signal,
          );
          context.signal.throwIfAborted();
          const responseBytes = Buffer.byteLength(
            JSON.stringify({
              v: 1,
              type: "response",
              replyTo: context.requestId,
              ok: true,
              result: overview,
            }),
            "utf8",
          );
          if (responseBytes > MOBILE_USAGE_MAX_CONTROL_BYTES) {
            throw new MobileProtocolError({
              code: "internal_error",
              messageKey: "mobile.error.usage_unavailable",
              safeToRetrySameOperation: false,
            });
          }
          return overview as unknown as JsonValue;
        } catch (error) {
          if (error instanceof MobileProtocolError) throw error;
          if (context.signal.aborted) {
            throw protocolErrorFor("deadline_exceeded", { safeToRetrySameOperation: true });
          }
          throw new MobileProtocolError({
            code: "internal_error",
            messageKey: "mobile.error.usage_unavailable",
            safeToRetrySameOperation: false,
          });
        }
      },
    });
}

function validateOverviewParams(params: JsonObject): void {
  const keys = Object.keys(params);
  if (keys.some((key) => key !== "range")) {
    throw invalidParams();
  }
  if (
    typeof params.range !== "string" ||
    !(MOBILE_USAGE_RANGES as readonly string[]).includes(params.range)
  ) {
    throw invalidParams();
  }
}

function invalidParams(): MobileProtocolError {
  return new MobileProtocolError({
    code: "invalid_params",
    messageKey: "mobile.error.usage_invalid_params",
    safeToRetrySameOperation: true,
  });
}
