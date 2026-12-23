import { GatewayMobileSessionReadModel } from "../protocol/gatewaySessionReadModel.js";
import { createGatewayMobileInboxAuthority } from "../inbox/authority.js";
import { createDatabaseMobileResourceAuthorizer } from "../identity/resourceAuthorizer.js";
import { registerMobileInboxProtocol } from "../protocol/inboxAdapter.js";
import { loadGatewayP2pRuntimeConfiguration } from "../p2p/config.js";
import { GatewayMobileComposerModel } from "../composer/gatewayComposerModel.js";
import { registerMobileComposerProtocol } from "../protocol/composerAdapter.js";
import { GatewayMobileRunsReadModel } from "../runs/readModel.js";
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
  let composerModel: GatewayMobileComposerModel | null = null;
  const p2p =
    options.p2p ?? loadGatewayP2pRuntimeConfiguration(options.env ?? process.env);
  const runtime = createMobileGatewayRuntime({
    ...options,
    ...(p2p === undefined ? {} : { p2p }),
    resourceAuthorizer:
      options.resourceAuthorizer ??
      createDatabaseMobileResourceAuthorizer(options.database),
    sessionReadModel:
      options.sessionReadModel ?? new GatewayMobileSessionReadModel(),
    runsReadModel:
      options.runsReadModel ?? new GatewayMobileRunsReadModel(),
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
  composerModel = new GatewayMobileComposerModel({
    identityRepository: runtime.identityRepository,
  });
  registerMobileComposerProtocol(runtime.registry, composerModel);
  runtime.registerDisposer(() => composerModel?.dispose());
  return runtime;
}
