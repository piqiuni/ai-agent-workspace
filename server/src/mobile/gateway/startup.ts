import { GatewayMobileSessionReadModel } from "../protocol/gatewaySessionReadModel.js";
import { createGatewayMobileInboxAuthority } from "../inbox/authority.js";
import { createDatabaseMobileResourceAuthorizer } from "../identity/resourceAuthorizer.js";
import { registerMobileInboxProtocol } from "../protocol/inboxAdapter.js";
import {
  createMobileGatewayRuntime,
  type MobileGatewayRuntime,
  type MobileGatewayRuntimeOptions,
} from "./runtime.js";

/**
 * Production Gateway composition. Keeps the real mobile session read model
 * attached to the runtime used by the server entry point.
 */
export function createProductionMobileGatewayRuntime(
  options: MobileGatewayRuntimeOptions,
): MobileGatewayRuntime {
  const runtime = createMobileGatewayRuntime({
    ...options,
    resourceAuthorizer:
      options.resourceAuthorizer ??
      createDatabaseMobileResourceAuthorizer(options.database),
    sessionReadModel:
      options.sessionReadModel ?? new GatewayMobileSessionReadModel(),
  });
  if (!options.inboxAuthority) {
    registerMobileInboxProtocol(
      runtime.registry,
      createGatewayMobileInboxAuthority({
        identityRepository: runtime.identityRepository,
        gatewayId: runtime.gateway.gatewayId,
      }),
    );
  }
  return runtime;
}
