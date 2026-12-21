import type { JsonObject, JsonValue } from "@sovrel/mobile-contracts";

import {
  MobileRelayCredentialError,
  type MobileRelayCredentialService,
} from "../relay/credentialService.js";
import { MobileProtocolError } from "./errors.js";
import type {
  MobileMethodCallContext,
  MobileOperationCallContext,
} from "./types.js";

export interface MobileRelayCredentialProtocolAdapter {
  refresh(
    params: JsonObject,
    context: MobileOperationCallContext,
  ): Promise<{ readonly operationId: string }>;
  get(
    params: JsonObject,
    context: MobileMethodCallContext,
  ): Promise<JsonValue>;
}

export class DatabaseMobileRelayCredentialAdapter
  implements MobileRelayCredentialProtocolAdapter
{
  readonly #credentials: MobileRelayCredentialService;

  constructor(credentials: MobileRelayCredentialService) {
    this.#credentials = credentials;
  }

  async refresh(
    params: JsonObject,
    context: MobileOperationCallContext,
  ): Promise<{ readonly operationId: string }> {
    const routeId = stringField(params, "routeId");
    const knownEpoch = integerField(params, "knownEpoch");
    try {
      await this.#credentials.issueRefresh({
        userId: context.auth.userId,
        deviceId: context.auth.deviceId,
        routeId,
        knownEpoch,
        operationId: context.operationId,
      });
    } catch (error) {
      throw relayError(error);
    }
    return { operationId: context.operationId };
  }

  async get(
    params: JsonObject,
    context: MobileMethodCallContext,
  ): Promise<JsonValue> {
    const routeId = stringField(params, "routeId");
    const operationId = stringField(params, "operationId");
    try {
      const result = this.#credentials.getRefreshOperation({
        userId: context.auth.userId,
        deviceId: context.auth.deviceId,
        routeId,
        operationId,
      });
      return JSON.parse(JSON.stringify(result)) as JsonValue;
    } catch (error) {
      throw relayError(error);
    }
  }
}

export function registerMobileRelayCredentialProtocol(
  registry: import("./capabilities.js").MobileProtocolRegistry,
  adapter: MobileRelayCredentialProtocolAdapter,
): import("./capabilities.js").MobileProtocolRegistry {
  registry
    .declareCapability({
      id: "mobile.relay",
      revision: 1,
      support: "supported",
    })
    .registerMethod({
      capabilityId: "mobile.relay",
      name: "relay.credential.refresh",
      revision: 1,
      safety: "operation",
      handler: async (params, context) => {
        const result = await adapter.refresh(params, context);
        return {
          state: "completed",
          resultRef: {
            kind: "mobile-relay-credential-refresh",
            id: result.operationId,
          },
        };
      },
    })
    .registerMethod({
      capabilityId: "mobile.relay",
      name: "relay.credential.get",
      revision: 1,
      safety: "read",
      timeoutMs: 10_000,
      handler: (params, context) => adapter.get(params, context),
    });
  return registry;
}

function stringField(params: JsonObject, name: string): string {
  const value = params[name];
  if (typeof value !== "string") {
    throw new MobileProtocolError({
      code: "invalid_params",
      safeToRetrySameOperation: true,
    });
  }
  return value;
}

function integerField(params: JsonObject, name: string): number {
  const value = params[name];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new MobileProtocolError({
      code: "invalid_params",
      safeToRetrySameOperation: true,
    });
  }
  return value;
}

function relayError(error: unknown): MobileProtocolError {
  if (!(error instanceof MobileRelayCredentialError)) {
    return new MobileProtocolError({
      code: "internal_error",
      safeToRetrySameOperation: false,
    });
  }
  switch (error.code) {
    case "invalid_request":
      return new MobileProtocolError({
        code: "invalid_params",
        safeToRetrySameOperation: true,
      });
    case "authorization_denied":
      return new MobileProtocolError({
        code: "authorization_revoked",
        safeToRetrySameOperation: false,
      });
    case "not_found":
      return new MobileProtocolError({
        code: "not_found",
        safeToRetrySameOperation: false,
      });
    case "conflict":
      return new MobileProtocolError({
        code: "conflict",
        safeToRetrySameOperation: false,
      });
    case "credential_unavailable":
      return new MobileProtocolError({
        code: "upstream_failed",
        safeToRetrySameOperation: false,
      });
  }
}
