import { GatewayMobileSessionReadModel } from "../protocol/gatewaySessionReadModel.js";
import { createGatewayMobileInboxAuthority } from "../inbox/authority.js";
import { createDatabaseMobileResourceAuthorizer } from "../identity/resourceAuthorizer.js";
import { GatewayMobileComposerModel } from "../composer/gatewayComposerModel.js";
import { loadGatewayP2pRuntimeConfiguration } from "../p2p/config.js";
import { registerMobileComposerProtocol } from "../protocol/composerAdapter.js";
import { GatewayMobileRunsReadModel } from "../runs/readModel.js";
import { GatewayMobileUsageReadModel } from "../usage/readModel.js";
import { GatewayMobileTemplatesReadModel } from "../templates/readModel.js";
import { GatewayMobileServicesReadModel } from "../services/readModel.js";
import { GatewayMobileDiagnosticsReadModel } from "../diagnostics/readModel.js";
import { GatewayMobileComposeModel } from "../compose/model.js";
import { registerMobileComposeProtocol } from "../protocol/composeAdapter.js";
import { registerMobileDiagnosticsProtocol } from "../protocol/diagnosticsAdapter.js";
import { registerMobileInboxProtocol } from "../protocol/inboxAdapter.js";
import { SshAuthorizedKeyProvisioner } from "../ssh/authorizedKeys.js";
import { attachSshAuthorizedKeyProvisioner } from "../ssh/authorizedKeysIntegration.js";
import { attachSshDirectRuntimePolicy } from "../ssh/runtimeIntegration.js";
import type { SshDirectPolicy } from "../ssh/types.js";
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
  options: ProductionMobileGatewayRuntimeOptions,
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
    usageReadModel:
      options.usageReadModel ??
      new GatewayMobileUsageReadModel(
        options.now === undefined ? {} : { now: options.now },
      ),
    templatesReadModel:
      options.templatesReadModel ??
      new GatewayMobileTemplatesReadModel(
        options.now === undefined ? {} : { now: options.now },
      ),
    servicesReadModel:
      options.servicesReadModel ??
      new GatewayMobileServicesReadModel(
        options.now === undefined ? {} : { now: options.now },
      ),
  });
  if (!options.diagnosticsReadModel) {
    registerMobileDiagnosticsProtocol(
      runtime.registry,
      new GatewayMobileDiagnosticsReadModel({
        gatewayVersion: runtime.gatewayVersion,
        isEnabled: () => runtime.enabled,
        startedAt: runtime.startedAt,
        getTransportSummary: () => runtime.getDiagnosticsTransportSummary(),
        getCapabilities: (auth) => runtime.registry.resolve(auth).capabilities,
        getActiveDeviceCount: (userId) =>
          runtime.identityRepository
            .listDevicesForUser(userId)
            .filter((device) => device.status === "active").length,
        ...(options.now === undefined ? {} : { now: options.now }),
      }),
    );
  }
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
  if (!options.composeModel) {
    registerMobileComposeProtocol(
      runtime.registry,
      new GatewayMobileComposeModel({
        identityRepository: runtime.identityRepository,
        getModelChatService: () => runtime.getModelChatService(),
        ...(options.now === undefined ? {} : { now: options.now }),
      }),
    );
  }
  const provisioning = options.sshAuthorizedKeyProvisioning;
  if (!provisioning) return runtime;
  try {
    attachSshDirectRuntimePolicy(runtime, provisioning.policy, {
      gatewayHttpPort: provisioning.gatewayHttpPort,
      mobileProtocolPort: provisioning.mobileProtocolPort,
    });
    const provisioner = new SshAuthorizedKeyProvisioner({
      database: options.database,
      repository: runtime.identityRepository,
      gatewayId: runtime.gateway.gatewayId,
      gatewayPublicBundle: runtime.gateway.publicBundle,
      gatewayKeyEpoch: runtime.gateway.keyEpoch,
      gatewayHttpPort: provisioning.gatewayHttpPort,
      mobileProtocolPort: provisioning.mobileProtocolPort,
      policy: provisioning.policy,
      authorizedKeysPath: provisioning.authorizedKeysPath,
      now: options.now,
    });
    provisioner.reconcile();
    attachSshAuthorizedKeyProvisioner(runtime, provisioner);
    runtime.attachSshAuthorizedKeyProvisioner(provisioner);
    return runtime;
  } catch (error) {
    void runtime.close().catch(() => {});
    throw error;
  }
}

export interface ProductionMobileGatewayRuntimeOptions extends MobileGatewayRuntimeOptions {
  readonly sshAuthorizedKeyProvisioning?: {
    readonly authorizedKeysPath: string;
    readonly policy: SshDirectPolicy;
    readonly gatewayHttpPort: number;
    readonly mobileProtocolPort: number;
  };
}
