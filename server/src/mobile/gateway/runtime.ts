import type { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import type { ProtocolMessage } from "@sovrel/mobile-contracts";

import { parseDevicePublicBundle, type DevicePublicBundle } from "../../deviceTranscript.js";
import { ensureMobileIdentitySchema } from "../../db/mobileIdentitySchema.js";
import { mobileGrantSetDigest } from "../identity/capabilities.js";
import type { MobileResourceAuthorizer } from "../identity/repository.js";
import { MobileIdentityService } from "../identity/service.js";
import { SqliteMobileIdentityRepository } from "../identity/sqliteRepository.js";
import type { MobileRoute } from "../identity/types.js";
import {
  createEd25519PairingSigner,
  DatabaseMobilePairingAdapter,
  registerMobilePairingProtocol,
} from "../protocol/pairingAdapter.js";
import {
  DatabaseMobileRelayCredentialAdapter,
  registerMobileRelayCredentialProtocol,
} from "../protocol/relayCredentialAdapter.js";
import {
  createMobileProtocolConnection,
  MobileProtocolRegistry,
} from "../protocol/index.js";
import {
  registerMobileSessionReadModel,
  type MobileSessionReadModel,
} from "../protocol/sessionAdapter.js";
import { registerMobileInboxProtocol } from "../protocol/inboxAdapter.js";
import { registerMobileUsageProtocol } from "../protocol/usageAdapter.js";
import { registerMobileTemplatesProtocol } from "../protocol/templatesAdapter.js";
import { registerMobileServicesProtocol } from "../protocol/servicesAdapter.js";
import { registerMobileDiagnosticsProtocol } from "../protocol/diagnosticsAdapter.js";
import { registerMobileComposeProtocol } from "../protocol/composeAdapter.js";
import {
  registerMobileRunsReadModel,
  type MobileRunsReadModel,
} from "../runs/index.js";
import type { MobileUsageReadModel } from "../usage/readModel.js";
import type { MobileTemplatesReadModel } from "../templates/types.js";
import type { MobileServicesReadModel } from "../services/types.js";
import type {
  MobileDiagnosticsReadModel,
  MobileDiagnosticsTransportSummary,
} from "../diagnostics/types.js";
import type { MobileComposeModel } from "../compose/types.js";
import type { ModelChatService } from "../../modelGateway/chat/service.js";
import { SqliteMobileOperationLedger } from "../protocol/sqliteOperationLedger.js";
import type { MobileAuthContext } from "../protocol/types.js";
import type { MobileInboxAuthority } from "../inbox/types.js";
import { MobileRelayCredentialService } from "../relay/credentialService.js";
import { ensureMobileRelayCredentialSchema } from "../relay/schema.js";
import {
  loadOrCreateMobileGatewayIdentity,
  type MobileGatewayIdentity,
} from "./identity.js";
import { probeMobileNoiseBinary } from "./noiseBinary.js";
import {
  createGatewayNoiseTransport,
  RustNoiseResponderEngine,
  type GatewayNoiseBinding,
  type GatewayNoiseEngine,
} from "./noiseTransport.js";
import {
  GatewayRelayConnectionManager,
  type GatewayRelayRetryPolicy,
  type GatewayRelayTimer,
} from "./relayConnectionManager.js";
import {
  createWebSocketGatewayRelaySocketFactory,
  type GatewayRelaySocketFactory,
} from "./relaySocketFactory.js";
import { GatewayP2pAdapter } from "../p2p/adapter.js";
import { GatewayP2pProductionSignaling } from "../p2p/productionSignaling.js";
import { createGatewayP2pProductionRoutePolicyProvider } from "../p2p/productionPolicy.js";
import { createRustP2pNoiseResponderEngine } from "../p2p/rustNoiseEngine.js";
import { SqliteGatewayP2pRouteGenerations } from "../p2p/routeState.js";
import { createGatewayP2pRuntimeAuthority } from "../p2p/runtimeAuthority.js";
import { systemGatewayP2pTimers } from "../p2p/timers.js";
import type { GatewayP2pRuntimeConfiguration } from "../p2p/types.js";
import { createGatewayP2pGlobalWriteGate } from "../p2p/writeGate.js";
import type { SshAuthorizedKeyProvisioner } from "../ssh/authorizedKeys.js";

export interface MobileGatewayRuntimeOptions {
  readonly database: DatabaseSync;
  readonly masterSecret: Buffer;
  readonly gatewayVersion: string;
  readonly enabled: boolean;
  readonly displayName?: string;
  readonly now?: () => number;
  readonly randomBytes?: (size: number) => Buffer;
  readonly resourceAuthorizer?: MobileResourceAuthorizer;
  readonly sessionReadModel?: MobileSessionReadModel;
  readonly inboxAuthority?: MobileInboxAuthority;
  readonly runsReadModel?: MobileRunsReadModel;
  readonly usageReadModel?: MobileUsageReadModel;
  readonly templatesReadModel?: MobileTemplatesReadModel;
  readonly servicesReadModel?: MobileServicesReadModel;
  readonly diagnosticsReadModel?: MobileDiagnosticsReadModel;
  readonly composeModel?: MobileComposeModel;
  readonly modelChatService?: ModelChatService;
  readonly gatewayHttpPort?: number;
  readonly sshMobileProtocolPort?: number;
  readonly noiseEngine?: GatewayNoiseEngine;
  readonly relaySocketFactory?: GatewayRelaySocketFactory;
  readonly operationRetentionMs?: number;
  readonly allowInsecureLoopbackRelay?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly relayRetryPolicy?: GatewayRelayRetryPolicy;
  readonly relayTimer?: GatewayRelayTimer;
  readonly p2p?: GatewayP2pRuntimeConfiguration;
}

export interface MobileSshIngressControl {
  revokeDevice(deviceId: string): Promise<void>;
  revokeRoute?(deviceId: string, route: MobileRoute, cause?: string): Promise<void>;
  close(): Promise<void>;
}

interface SshNoiseAuthorizationModule {
  authorizeSshNoiseConnection(
    dependencies: {
      readonly database: DatabaseSync;
      readonly gatewayId: string;
      readonly gatewayKeyEpoch: number;
      readonly gatewayPublicBundle: MobileGatewayIdentity["publicBundle"];
      readonly gatewayHttpPort: number;
      readonly mobileProtocolPort: number;
      readonly identityService: MobileIdentityService;
      readonly identityRepository: SqliteMobileIdentityRepository;
      readonly now: () => number;
    },
    input: {
      readonly binding: GatewayNoiseBinding;
      readonly devicePublicBundle: DevicePublicBundle;
    },
  ): {
    readonly auth: MobileAuthContext;
    readonly expectedDeviceX25519PublicKey: Uint8Array;
  } | null;
}

export class MobileGatewayRuntime {
  readonly gateway: MobileGatewayIdentity;
  readonly identityRepository: SqliteMobileIdentityRepository;
  readonly identityService: MobileIdentityService;
  readonly relayCredentials: MobileRelayCredentialService;
  readonly signer: ReturnType<typeof createEd25519PairingSigner>;
  readonly pairingAdapter: DatabaseMobilePairingAdapter;
  readonly relayCredentialAdapter: DatabaseMobileRelayCredentialAdapter;
  readonly resourceAuthorizer: MobileResourceAuthorizer | null;
  readonly registry: MobileProtocolRegistry;
  readonly operationLedger: SqliteMobileOperationLedger;
  readonly noiseTransport: ReturnType<typeof createGatewayNoiseTransport>;
  readonly relayIngress: GatewayRelayConnectionManager;
  readonly p2p: GatewayP2pAdapter | null;
  readonly #p2pSignaling: GatewayP2pProductionSignaling | null;
  readonly enabled: boolean;
  readonly gatewayVersion: string;
  readonly noiseExecutablePath: string | null;
  readonly startedAt: number;
  readonly #database: DatabaseSync;
  readonly #gatewayHttpPort: number;
  readonly #sshMobileProtocolPort: number;
  readonly #hasCustomNoiseEngine: boolean;
  private readonly now: () => number;
  readonly #randomBytes: (size: number) => Uint8Array;
  readonly #disposers: Array<() => void> = [];
  #modelChatService: ModelChatService | null = null;
  #sshIngress: MobileSshIngressControl | null = null;
  sshAuthorizedKeyProvisioner: SshAuthorizedKeyProvisioner | null = null;
  private disposed = false;

  constructor(options: MobileGatewayRuntimeOptions) {
    this.enabled = options.enabled;
    if (options.p2p?.enabled === true && !this.enabled) {
      throw new Error("gateway_p2p_requires_mobile_protocol");
    }
    this.gatewayVersion = options.gatewayVersion.trim();
    if (!this.gatewayVersion) throw new TypeError("gatewayVersion is required");
    this.now = options.now ?? Date.now;
    this.startedAt = Math.trunc(this.now());
    this.#hasCustomNoiseEngine = options.noiseEngine !== undefined;
    this.#randomBytes =
      options.randomBytes ?? ((size) => Uint8Array.from(crypto.randomBytes(size)));
    this.#database = options.database;
    this.#gatewayHttpPort = options.gatewayHttpPort ?? 8_060;
    this.#sshMobileProtocolPort = options.sshMobileProtocolPort ?? 19_443;
    ensureMobileIdentitySchema(options.database);
    ensureMobileRelayCredentialSchema(options.database);
    this.gateway = loadOrCreateMobileGatewayIdentity(options.database, options.masterSecret, {
      displayName: options.displayName,
      now: this.now,
      randomBytes: options.randomBytes,
    });
    this.resourceAuthorizer = options.resourceAuthorizer ?? null;
    this.signer = createEd25519PairingSigner(this.gateway.ed25519Seed);
    this.relayCredentials = new MobileRelayCredentialService({
      database: options.database,
      masterSecret: options.masterSecret,
      gatewayId: this.gateway.gatewayId,
      signer: this.signer,
      now: this.now,
      randomBytes: options.randomBytes,
    });
    this.identityRepository = new SqliteMobileIdentityRepository(options.database);
    let relayIngress: GatewayRelayConnectionManager | null = null;
    this.identityService = new MobileIdentityService({
      repository: this.identityRepository,
      clock: { now: this.now },
      resourceAuthorizer: this.resourceAuthorizer ?? undefined,
      featureEnabled: () => this.enabled,
      relayCredentials: {
        provisionIntent: (input) => {
          this.relayCredentials.provisionIntent(input);
          if (!this.enabled) return;
          for (const route of input.routes) {
            if (route.kind !== "relay") continue;
            queueMicrotask(() => {
              void relayIngress?.ensureRoute(route.routeId).catch(() => {});
            });
          }
        },
        activateDevice: (input) => this.relayCredentials.activateDevice(input),
        revokeIntent: (intentId) => this.relayCredentials.revokeIntent(intentId),
        revokeDevice: (deviceId, userId) => {
          this.relayCredentials.revokeDevice(deviceId, userId);
        },
      },
      onDeviceRevoked: (deviceId) => {
        void relayIngress?.revokeDevice(deviceId).catch(() => {});
        void this.#sshIngress?.revokeDevice(deviceId).catch(() => {});
        void this.p2p?.revokeDevice(deviceId).catch(() => {});
      },
    });
    this.pairingAdapter = new DatabaseMobilePairingAdapter({
      service: this.identityService,
      signer: this.signer,
      relayCredentials: this.relayCredentials,
      now: this.now,
    });
    this.relayCredentialAdapter = new DatabaseMobileRelayCredentialAdapter(
      this.relayCredentials,
    );
    this.registry = new MobileProtocolRegistry();
    this.#modelChatService = options.modelChatService ?? null;
    registerMobilePairingProtocol(this.registry, this.pairingAdapter);
    registerMobileRelayCredentialProtocol(this.registry, this.relayCredentialAdapter);
    if (options.sessionReadModel) {
      registerMobileSessionReadModel(this.registry, options.sessionReadModel);
    }
    if (options.inboxAuthority) {
      registerMobileInboxProtocol(this.registry, options.inboxAuthority);
    }
    if (options.runsReadModel) {
      registerMobileRunsReadModel(this.registry, options.runsReadModel);
    }
    if (options.usageReadModel) {
      registerMobileUsageProtocol(this.registry, options.usageReadModel);
    }
    if (options.templatesReadModel) {
      registerMobileTemplatesProtocol(this.registry, options.templatesReadModel);
    }
    if (options.servicesReadModel) {
      registerMobileServicesProtocol(this.registry, options.servicesReadModel);
    }
    if (options.diagnosticsReadModel) {
      registerMobileDiagnosticsProtocol(this.registry, options.diagnosticsReadModel);
    }
    if (options.composeModel) {
      registerMobileComposeProtocol(this.registry, options.composeModel);
    }
    this.operationLedger = new SqliteMobileOperationLedger(options.database, {
      retentionMs: options.operationRetentionMs,
    });
    const noiseEngine =
      options.noiseEngine ??
      new RustNoiseResponderEngine({
        env: options.env,
      });
    this.noiseExecutablePath =
      noiseEngine instanceof RustNoiseResponderEngine ? noiseEngine.executablePath : null;
    if (this.enabled && !options.noiseEngine && this.noiseExecutablePath === null) {
      throw new Error("gateway_noise_engine_unavailable");
    }
    this.noiseTransport = createGatewayNoiseTransport(noiseEngine);
    const p2pRouteGenerations =
      options.p2p?.enabled === true
        ? new SqliteGatewayP2pRouteGenerations(options.database, this.now)
        : null;
    relayIngress = new GatewayRelayConnectionManager({
      runtime: {
        authorizeNoiseConnection: (input) => this.authorizeNoiseConnection(input),
        createProtocolConnection: (input) => this.createProtocolConnection(input),
        gatewayRelayCredential: (routeId) =>
          this.relayCredentials.gatewayCredentialForRoute(routeId),
        gatewayRelayPrivateKey: () => Uint8Array.from(this.gateway.x25519Seed),
        noiseTransport: this.noiseTransport,
      },
      socketFactory:
        options.relaySocketFactory ??
        createWebSocketGatewayRelaySocketFactory({
          allowInsecureLoopback: options.allowInsecureLoopbackRelay === true,
        }),
      retryPolicy: options.relayRetryPolicy,
      timer: options.relayTimer,
      now: this.now,
      ...(p2pRouteGenerations === null
        ? {}
        : { nextRouteGeneration: (routeId: string, deviceId: string) => p2pRouteGenerations.next(routeId) }),
    });
    this.relayIngress = relayIngress;
    this.p2p = options.p2p?.enabled === true
      ? this.#createP2pAdapter(options.p2p, noiseEngine)
      : null;
    this.#p2pSignaling =
      this.p2p && options.p2p?.productionPolicy
        ? this.#createP2pSignaling(options.p2p)
        : null;
    if (this.#p2pSignaling) {
      this.relayIngress.attachP2pSignaling(this.#p2pSignaling);
    }
    if (this.enabled) {
      queueMicrotask(() => {
        if (this.disposed) return;
        this.relayIngress.restoreRoutes(this.relayCredentials.activeRouteIds());
      });
    }
  }

  get relayAuthorizer() {
    return (request: {
      readonly connectionId: string;
      readonly role: "gateway" | "mobile";
      readonly routeId: string;
      readonly credential: Buffer;
      readonly remoteAddress: string | null;
    }) => this.relayCredentials.authorizeJoin(request);
  }

  authorizeRelayJoinDigest(request: {
    readonly connectionId: string;
    readonly role: "gateway" | "mobile";
    readonly routeId: string;
    readonly credentialSha256: Buffer;
    readonly remoteAddress: string | null;
  }) {
    return this.relayCredentials.authorizeJoinDigest(request);
  }

  authorizeNoiseConnection(input: {
    readonly binding: GatewayNoiseBinding;
    readonly devicePublicBundle: DevicePublicBundle;
  }): {
    readonly auth: MobileAuthContext;
    readonly expectedDeviceX25519PublicKey: Uint8Array;
  } | null {
    if (!this.enabled) return null;
    const { binding, devicePublicBundle } = input;
    if (
      binding.gatewayId !== this.gateway.gatewayId ||
      binding.gatewayKeyEpoch !== this.gateway.keyEpoch ||
      devicePublicBundle.deviceId !== binding.deviceId ||
      devicePublicBundle.keyEpoch !== binding.deviceKeyEpoch
    ) {
      return null;
    }
    if (binding.route.kind === "ssh") {
      const module = loadSshNoiseAuthorizationModule();
      return module
        ? module.authorizeSshNoiseConnection(
            {
              database: this.#database,
              gatewayId: this.gateway.gatewayId,
              gatewayKeyEpoch: this.gateway.keyEpoch,
              gatewayPublicBundle: this.gateway.publicBundle,
              gatewayHttpPort: this.#gatewayHttpPort,
              mobileProtocolPort: this.#sshMobileProtocolPort,
              identityService: this.identityService,
              identityRepository: this.identityRepository,
              now: this.now,
            },
            input,
          )
        : null;
    }
    if (binding.route.kind !== "relay") return null;
    const context = this.relayCredentials.routeBindingContext(
      binding.route.routeId,
      binding.deviceId,
    );
    if (
      !context ||
      context.gatewayId !== this.gateway.gatewayId ||
      !byteArrayEqualHex(binding.bootstrapDigest, context.approved?.bootstrapDigest ??
        context.pending?.bootstrapDigest)
    ) {
      return null;
    }
    const expectedKey = decodeKey(devicePublicBundle.x25519PublicKey);
    if (!expectedKey) return null;
    if (context.approved) {
      const device = this.identityRepository.findDeviceById(binding.deviceId);
      if (
        !device ||
        device.userId !== context.approved.userId ||
        device.status !== "active" ||
        !sameDeviceBundle(device.publicBundle, devicePublicBundle)
      ) {
        return null;
      }
      const deviceAuth = this.identityService.authContextForDevice(device.userId, device.id);
      if (!deviceAuth) return null;
      const auth = Object.freeze({
        ...deviceAuth,
        gatewayId: this.gateway.gatewayId,
      });
      const grants = this.identityRepository.listActiveGrants(device.id, device.userId);
      const digest = Buffer.from(
        mobileGrantSetDigest(
          grants.map(({ capability, resource, constraints }) => ({
            capability,
            resource,
            constraints: constraints ?? {},
          })),
        ),
        "hex",
      );
      if (!byteArrayEqualHex(binding.capabilitySetDigest, digest.toString("hex"))) {
        return null;
      }
      return { auth, expectedDeviceX25519PublicKey: expectedKey };
    }
    if (
      !context.pending ||
      context.pending.expiresAt <= this.now() ||
      !byteArrayEqualHex(
        binding.capabilitySetDigest,
        mobileGrantSetDigest([]),
      )
    ) {
      return null;
    }
    return {
      auth: {
        userId: context.pending.userId,
        deviceId: binding.deviceId,
        gatewayId: this.gateway.gatewayId,
        grantRevision: "0",
        grants: [],
      },
      expectedDeviceX25519PublicKey: expectedKey,
    };
  }

  createProtocolConnection(input: {
    readonly auth: MobileAuthContext;
    readonly send: (message: ProtocolMessage) => Promise<void>;
  }) {
    return createMobileProtocolConnection({
      enabled: this.enabled,
      send: input.send,
      auth: input.auth,
      gatewayId: this.gateway.gatewayId,
      gatewayVersion: this.gatewayVersion,
      registry: this.registry,
      operationLedger: this.operationLedger,
      now: this.now,
    });
  }

  registerDisposer(dispose: () => void): void {
    if (this.disposed) throw new Error("Mobile Gateway runtime is disposed");
    if (typeof dispose !== "function") throw new TypeError("Disposer must be a function");
    this.#disposers.push(dispose);
  }

  async close(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.#p2pSignaling?.close().catch(() => {});
    await this.p2p?.close().catch(() => {});
    let disposerError: unknown = null;
    for (const dispose of this.#disposers.splice(0).reverse()) {
      try {
        dispose();
      } catch (error) {
        disposerError ??= error;
      }
    }
    await this.relayIngress.close();
    await this.#sshIngress?.close().catch(() => {});
    await this.noiseTransport.close();
    this.gateway.ed25519Seed.fill(0);
    this.gateway.x25519Seed.fill(0);
    if (disposerError) throw disposerError;
  }

  attachSshIngress(ingress: MobileSshIngressControl): void {
    this.#sshIngress = ingress;
    this.#bindSshRevocationHandler();
  }

  attachModelChatService(service: ModelChatService): void {
    this.#modelChatService = service;
  }

  getModelChatService(): ModelChatService | null {
    return this.#modelChatService;
  }

  getDiagnosticsTransportSummary(): MobileDiagnosticsTransportSummary {
    const activeRelayRoutes = this.relayCredentials.activeRouteIds().length;
    return Object.freeze({
      relayConfigured: activeRelayRoutes > 0,
      relayActiveRoutes: activeRelayRoutes,
      sshEnabled: this.#sshIngress !== null,
      p2pEnabled: this.p2p !== null,
      noiseReady: this.enabled
        ? this.#hasCustomNoiseEngine || this.noiseExecutablePath !== null
        : false,
    });
  }

  attachSshAuthorizedKeyProvisioner(provisioner: SshAuthorizedKeyProvisioner): void {
    this.sshAuthorizedKeyProvisioner = provisioner;
    this.#bindSshRevocationHandler();
  }

  #bindSshRevocationHandler(): void {
    const provisioner = this.sshAuthorizedKeyProvisioner;
    if (!provisioner) return;
    provisioner.setAuthorizationRevokedHandler((event) => {
      if (event.cause === "device_removed") {
        const device = this.identityRepository.findDeviceById(event.deviceId);
        if (device) this.relayCredentials.revokeDevice(device.id, device.userId);
        void this.relayIngress.revokeDevice(event.deviceId).catch(() => {});
        void this.p2p?.revokeDevice(event.deviceId).catch(() => {});
      }
      const ingress = this.#sshIngress;
      if (!ingress) return;
      if (typeof ingress.revokeRoute === "function") {
        return ingress.revokeRoute(event.deviceId, event.route, event.cause);
      }
      return ingress.revokeDevice(event.deviceId);
    });
  }

  async validateNoiseStartup(): Promise<void> {
    if (!this.enabled || this.noiseExecutablePath === null) return;
    await probeMobileNoiseBinary(this.noiseExecutablePath, {
      requireP2pBinding: this.p2p !== null,
    });
  }

  #createP2pAdapter(
    configuration: GatewayP2pRuntimeConfiguration,
    sharedNoiseEngine: GatewayNoiseEngine,
  ): GatewayP2pAdapter {
    const routePolicy =
      configuration.authority ??
      (configuration.productionPolicy
        ? createGatewayP2pProductionRoutePolicyProvider(
            this.relayIngress,
            configuration.productionPolicy,
            this.now,
          )
        : null);
    const p2pNoiseEngine =
      configuration.noiseEngine ??
      (sharedNoiseEngine instanceof RustNoiseResponderEngine
        ? createRustP2pNoiseResponderEngine(sharedNoiseEngine)
        : null);
    if (!routePolicy || !p2pNoiseEngine) {
      throw new Error("gateway_p2p_configuration_invalid");
    }
    const authority = createGatewayP2pRuntimeAuthority({
      enabled: () => this.enabled,
      gateway: this.gateway,
      identityRepository: this.identityRepository,
      identityService: this.identityService,
      relayCredentials: this.relayCredentials,
      policy: routePolicy,
      now: this.now,
    });
    const writeGate = createGatewayP2pGlobalWriteGate({
      inspectRelay: (deviceId) => this.relayIngress.inspectWriteState(deviceId),
      inspectP2p: (deviceId) =>
        this.p2p?.inspectWriteState(deviceId) ?? {
          inspectable: false,
          connections: 0,
          inFlightWrites: 0,
        },
      countOutcomeUnknown: (deviceId) => {
        const device = this.identityRepository.findDeviceById(deviceId);
        if (!device) throw new Error("gateway_p2p_device_missing");
        return this.operationLedger.countOutcomeUnknown(
          { userId: device.userId, deviceId },
          this.now(),
        );
      },
      ...(configuration.writeGate === undefined
        ? {}
        : { extra: configuration.writeGate }),
    });
    return new GatewayP2pAdapter({
      enabled: true,
      now: this.now,
      ...(configuration.randomBytes === undefined
        ? {}
        : { randomBytes: configuration.randomBytes }),
      ...(configuration.timers === undefined
        ? {}
        : { timers: configuration.timers }),
      ...(configuration.runtimeFactory === undefined
        ? {}
        : { runtimeFactory: configuration.runtimeFactory }),
      ...(configuration.stunServers === undefined
        ? {}
        : { stunServers: configuration.stunServers }),
      ...(configuration.stunAllowedHosts === undefined
        ? {}
        : { stunAllowedHosts: configuration.stunAllowedHosts }),
      ...(configuration.allowStagedRequest === undefined
        ? {}
        : { allowStagedRequest: configuration.allowStagedRequest }),
      writeGate,
      noiseEngine: p2pNoiseEngine,
      verifyTicket: (ticket, canonicalBytes) =>
        authority.verifyTicket(ticket, canonicalBytes),
      authorize: (input) => authority.authorize(input),
      createProtocolConnection: (input) => this.createProtocolConnection(input),
      classifyRequest: (auth, method) =>
        this.registry.resolve(auth).methods.get(method)?.registration.safety ?? null,
      gatewayX25519PrivateKey: () => Uint8Array.from(this.gateway.x25519Seed),
    });
  }

  #createP2pSignaling(
    configuration: GatewayP2pRuntimeConfiguration,
  ): GatewayP2pProductionSignaling {
    if (!this.p2p || !configuration.productionPolicy) {
      throw new Error("gateway_p2p_signaling_configuration_invalid");
    }
    const policyProvider = createGatewayP2pProductionRoutePolicyProvider(
      this.relayIngress,
      configuration.productionPolicy,
      this.now,
    );
    return new GatewayP2pProductionSignaling({
      adapter: this.p2p,
      gateway: this.gateway,
      signer: this.signer,
      identityRepository: this.identityRepository,
      identityService: this.identityService,
      relayCredentials: this.relayCredentials,
      policyProvider,
      now: this.now,
      randomBytes: (size) => Uint8Array.from(this.#randomBytes(size)),
      timers: configuration.timers ?? systemGatewayP2pTimers,
      ...(configuration.stunServers === undefined
        ? {}
        : { stunServers: configuration.stunServers }),
      onCleanupError: () => {},
    });
  }
}

export function createMobileGatewayRuntime(
  options: MobileGatewayRuntimeOptions,
): MobileGatewayRuntime {
  return new MobileGatewayRuntime(options);
}

function byteArrayEqualHex(bytes: Uint8Array, hex: string | undefined): boolean {
  if (!hex || !/^[0-9a-f]{64}$/.test(hex)) return false;
  return Buffer.from(bytes).equals(Buffer.from(hex, "hex"));
}

function decodeKey(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  return bytes.byteLength === 32 && bytes.toString("base64url") === value
    ? Uint8Array.from(bytes)
    : null;
}

function sameDeviceBundle(left: DevicePublicBundle, right: DevicePublicBundle): boolean {
  return (
    left.version === right.version &&
    left.deviceId === right.deviceId &&
    left.ed25519PublicKey === right.ed25519PublicKey &&
    left.x25519PublicKey === right.x25519PublicKey &&
    left.signingAlgorithm === right.signingAlgorithm &&
    left.encryptionAlgorithm === right.encryptionAlgorithm &&
    left.keyEpoch === right.keyEpoch &&
    left.createdAt === right.createdAt
  );
}

const optionalRequire = createRequire(import.meta.url);
let cachedSshAuthorizationModule: SshNoiseAuthorizationModule | null | undefined;

function loadSshNoiseAuthorizationModule(): SshNoiseAuthorizationModule | null {
  if (cachedSshAuthorizationModule !== undefined) return cachedSshAuthorizationModule;
  for (const modulePath of ["../ssh/authorization.js", "../ssh/authorization.ts"]) {
    try {
      const candidate = optionalRequire(modulePath) as Partial<SshNoiseAuthorizationModule>;
      if (typeof candidate.authorizeSshNoiseConnection === "function") {
        cachedSshAuthorizationModule = candidate as SshNoiseAuthorizationModule;
        return cachedSshAuthorizationModule;
      }
    } catch {
      // SSH modules are optional until their composition slice is present.
    }
  }
  cachedSshAuthorizationModule = null;
  return null;
}
