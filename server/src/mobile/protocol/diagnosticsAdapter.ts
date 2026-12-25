import type { JsonObject, JsonValue } from "@sovrel/mobile-contracts";
import {
  MOBILE_DIAGNOSTICS_MAX_CONTROL_BYTES,
  type MobileDiagnosticsReadModel,
} from "../diagnostics/types.js";
import type { MobileProtocolRegistry } from "./capabilities.js";
import { MobileProtocolError, protocolErrorFor } from "./errors.js";

export const MOBILE_DIAGNOSTICS_CAPABILITY = "core.diagnostics" as const;
export const MOBILE_DIAGNOSTICS_SNAPSHOT_METHOD = "diagnostics.snapshot" as const;
export const MOBILE_DIAGNOSTICS_READ_GRANT = "gateway.status.read" as const;

export function registerMobileDiagnosticsProtocol(
  registry: MobileProtocolRegistry,
  model: MobileDiagnosticsReadModel,
): void {
  registry
    .declareCapability({
      id: MOBILE_DIAGNOSTICS_CAPABILITY,
      revision: 1,
      support: "supported",
    })
    .registerMethod({
      capabilityId: MOBILE_DIAGNOSTICS_CAPABILITY,
      name: MOBILE_DIAGNOSTICS_SNAPSHOT_METHOD,
      revision: 1,
      safety: "read",
      requiredGrant: MOBILE_DIAGNOSTICS_READ_GRANT,
      timeoutMs: 15_000,
      validateParams: validateDiagnosticsSnapshotParams,
      handler: async (_params, context) => {
        context.signal.throwIfAborted();
        try {
          const result = await model.readSnapshot(context.auth, context.signal);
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
          if (responseBytes > MOBILE_DIAGNOSTICS_MAX_CONTROL_BYTES) {
            throw diagnosticsUnavailable();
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
          throw diagnosticsUnavailable();
        }
      },
    });
}

function validateDiagnosticsSnapshotParams(params: JsonObject): void {
  if (Object.keys(params).length > 0) {
    throw new MobileProtocolError({
      code: "invalid_params",
      messageKey: "mobile.error.diagnostics_invalid_params",
      safeToRetrySameOperation: true,
    });
  }
}

function diagnosticsUnavailable(): MobileProtocolError {
  return new MobileProtocolError({
    code: "internal_error",
    messageKey: "mobile.error.diagnostics_unavailable",
    safeToRetrySameOperation: false,
  });
}
