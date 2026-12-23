import { createSecureContext } from "node:tls";
import { createRelayClientAddressResolver } from "../clientAddress.js";
import type { RelayJoinDecision } from "../authorizer.js";
import { ControlHttpServer, type ControlListenInfo } from "../control/controlHttpServer.js";
import { PublicRelayControlPlane } from "../control/controlPlane.js";
import type {
  PublicJoinDecision,
  PublicRelayStateSnapshot,
  RetentionReport,
} from "../control/types.js";
import { PublicRelayError } from "../control/validation.js";
import {
  RelayServer,
  type RelayListenInfo,
  type RelayTlsOptions,
} from "../server.js";
import {
  BackupError,
  assertDistinctPublicRelayPaths,
  createPublicRelayBackup,
  type PublicRelayBackupEnvelope,
  writePublicRelayBackupFile,
} from "./backup.js";
import { PublicRelayLogger } from "./logging.js";
import {
  buildPublicRelayObservability,
  renderPublicRelayPrometheus,
  type PublicRelayObservabilitySnapshot,
  type PublicServiceTelemetry,
} from "./observability.js";
import {
  loadPublicRelayConfig,
  loadPublicRelayRuntimeMaterial,
  parsePublicRelayConfig,
  type PublicRelayConfig,
  type PublicRelayRuntimeMaterial,
} from "./publicConfig.js";
import {
  emptyPublicRelayState,
  PublicStateStoreError,
  readPublicRelayStateFile,
  writePublicRelayStateFile,
} from "./stateStore.js";

export type PublicRelayServicePhase =
  | "created"
  | "failed"
  | "started"
  | "starting"
  | "stopped"
  | "stopping";

export type PublicRelayServiceErrorCode =
  | "already_closed"
  | "already_started"
  | "close_failed"
  | "configuration_invalid"
  | "not_running"
  | "start_failed"
  | "state_load_failed";

export class PublicRelayServiceError extends Error {
  constructor(
    readonly code: PublicRelayServiceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PublicRelayServiceError";
  }
}

export interface PublicRelayServiceOptions {
  readonly config: PublicRelayConfig;
  readonly material: PublicRelayRuntimeMaterial;
  readonly logger?: PublicRelayLogger;
  readonly now?: () => number;
}

export interface LoadPublicRelayServiceOptions {
  readonly configFile: string;
  readonly logger?: PublicRelayLogger;
  readonly now?: () => number;
}

export interface PublicRelayServiceEndpoints {
  readonly dataPlane: RelayListenInfo;
  readonly controlPlane: ControlListenInfo;
}

interface ValidatedRuntimeMaterial {
  readonly dataPlaneTls?: RelayTlsOptions;
  readonly controlPlaneTls?: RelayTlsOptions;
  readonly metadataHmacKey: Buffer;
  readonly pushEncryptionKey?: Buffer;
}

export function toRelayJoinDecision(decision: PublicJoinDecision): RelayJoinDecision {
  if (decision.allowed) return { allowed: true };
  if (decision.reason === "rate_limited" || decision.reason === "internal_error") {
    return { allowed: false, outcome: "unavailable" };
  }
  return { allowed: false, outcome: "invalid_credential" };
}

function safeErrorCode(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string" &&
    /^[A-Za-z][A-Za-z0-9_]{1,63}$/.test((error as { code: string }).code)
  ) {
    return (error as { code: string }).code;
  }
  if (error instanceof PublicRelayServiceError) return error.code;
  return "internal_error";
}

function validateRuntimeMaterial(
  config: PublicRelayConfig,
  material: PublicRelayRuntimeMaterial,
): ValidatedRuntimeMaterial {
  const tlsMatches =
    (config.dataPlane.tls === null) === (material.dataPlaneTls === undefined) &&
    (config.controlPlane.tls === null) === (material.controlPlaneTls === undefined);
  const pushMatches =
    (config.push.mode === "management-only") === (material.pushEncryptionKey !== undefined);
  if (!tlsMatches || !pushMatches) {
    throw new PublicRelayServiceError(
      "configuration_invalid",
      "runtime material does not match the public Relay configuration",
    );
  }
  try {
    if (material.dataPlaneTls) {
      createSecureContext({ ...material.dataPlaneTls, minVersion: "TLSv1.2" });
    }
    if (material.controlPlaneTls) {
      createSecureContext({ ...material.controlPlaneTls, minVersion: "TLSv1.2" });
    }
  } catch {
    throw new PublicRelayServiceError(
      "configuration_invalid",
      "runtime TLS material is invalid",
    );
  }
  const metadataHmacKey = Buffer.from(material.metadataHmacKey);
  if (metadataHmacKey.byteLength < 32 || metadataHmacKey.byteLength > 64) {
    throw new PublicRelayServiceError(
      "configuration_invalid",
      "metadata HMAC key must contain 32 to 64 bytes",
    );
  }
  const pushEncryptionKey =
    material.pushEncryptionKey === undefined
      ? undefined
      : Buffer.from(material.pushEncryptionKey);
  if (pushEncryptionKey && pushEncryptionKey.byteLength !== 32) {
    throw new PublicRelayServiceError(
      "configuration_invalid",
      "push encryption key must contain exactly 32 bytes",
    );
  }
  return Object.freeze({
    ...(material.dataPlaneTls ? { dataPlaneTls: material.dataPlaneTls } : {}),
    ...(material.controlPlaneTls ? { controlPlaneTls: material.controlPlaneTls } : {}),
    metadataHmacKey,
    ...(pushEncryptionKey ? { pushEncryptionKey } : {}),
  });
}

function reportTotal(report: RetentionReport): number {
  return (
    report.prunedAudit +
    report.prunedAccessMetadata +
    report.prunedCredentials +
    report.prunedPushCredentials +
    report.prunedRoutes +
    report.prunedDevices
  );
}

export class PublicRelayService {
  readonly #config: PublicRelayConfig;
  readonly #material: ValidatedRuntimeMaterial;
  readonly #logger: PublicRelayLogger;
  readonly #now: () => number;
  #phase: PublicRelayServicePhase = "created";
  #controlPlane: PublicRelayControlPlane | null = null;
  #relayServer: RelayServer | null = null;
  #controlHttpServer: ControlHttpServer | null = null;
  #endpoints: PublicRelayServiceEndpoints | null = null;
  #retentionTimer: NodeJS.Timeout | null = null;
  #retentionInFlight = false;
  #retentionFailures = 0;
  #persistenceFailures = 0;
  #persistenceHealthy = true;
  #backupsCreated = 0;
  #lastRetention: RetentionReport | null = null;
  #closePromise: Promise<void> | null = null;

  constructor(options: PublicRelayServiceOptions) {
    this.#config = parsePublicRelayConfig(options.config);
    this.#material = validateRuntimeMaterial(this.#config, options.material);
    this.#now = options.now ?? Date.now;
    this.#logger =
      options.logger ??
      new PublicRelayLogger({
        level: this.#config.logging.level,
        now: this.#now,
      });
  }

  get config(): PublicRelayConfig {
    return this.#config;
  }

  get logger(): PublicRelayLogger {
    return this.#logger;
  }

  get phase(): PublicRelayServicePhase {
    return this.#phase;
  }

  get lastRetention(): RetentionReport | null {
    return this.#lastRetention;
  }

  get controlPlane(): PublicRelayControlPlane {
    return this.#requireControlPlane();
  }

  get dataPlane(): RelayServer {
    const server = this.#relayServer;
    if (!server) {
      throw new PublicRelayServiceError("not_running", "public Relay service is not running");
    }
    return server;
  }

  get controlHttp(): ControlHttpServer {
    const server = this.#controlHttpServer;
    if (!server) {
      throw new PublicRelayServiceError("not_running", "public Relay service is not running");
    }
    return server;
  }

  get endpoints(): PublicRelayServiceEndpoints {
    if (!this.#endpoints) {
      throw new PublicRelayServiceError("not_running", "public Relay service is not running");
    }
    return this.#endpoints;
  }

  async start(): Promise<PublicRelayServiceEndpoints> {
    if (this.#phase === "started" || this.#phase === "starting") {
      throw new PublicRelayServiceError("already_started", "public Relay service already started");
    }
    if (this.#phase === "stopped" || this.#phase === "failed" || this.#closePromise) {
      throw new PublicRelayServiceError(
        "already_closed",
        "public Relay service instance cannot be restarted",
      );
    }
    this.#phase = "starting";
    try {
      const snapshot = this.#loadOrInitializeState();
      let relayServer: RelayServer | null = null;
      const controlPlane = new PublicRelayControlPlane({
        now: this.#now,
        policy: this.#config.policy,
        retention: this.#config.retention,
        metadataHmacKey: this.#material.metadataHmacKey,
        ...(this.#material.pushEncryptionKey
          ? { pushEncryptionKey: this.#material.pushEncryptionKey }
          : {}),
        state: snapshot,
        onPersist: (next) => this.#persistState(next),
        onConnectionRevoked: (event) => {
          relayServer?.disconnectRoutes(event.routeIds, event.reason);
        },
      });
      relayServer = new RelayServer({
        host: this.#config.dataPlane.host,
        port: this.#config.dataPlane.port,
        ...(this.#material.dataPlaneTls ? { tls: this.#material.dataPlaneTls } : {}),
        allowInsecureLoopback: this.#config.dataPlane.allowInsecureLoopback,
        authorizer: (request) => toRelayJoinDecision(controlPlane.authorizeJoin(request)),
        limits: this.#config.limits,
        ready: () => this.#isReady(),
        resolveClientAddress: createRelayClientAddressResolver(this.#config.clientAddress),
        now: this.#now,
        p2pSignaling: {
          onAudit: (event) => {
            const fields = {
              channel: event.channel,
              role: event.role,
              outcome: event.outcome,
              code: event.code,
              ...(event.bytes === null ? {} : { p2pSignalingBytes: event.bytes }),
            };
            if (event.outcome === "success") this.#logger.info(event.event, fields);
            else this.#logger.warn(event.event, fields);
          },
        },
      });
      const controlHttpServer = new ControlHttpServer({
        host: this.#config.controlPlane.host,
        port: this.#config.controlPlane.port,
        ...(this.#material.controlPlaneTls ? { tls: this.#material.controlPlaneTls } : {}),
        allowInsecureLoopback: this.#config.controlPlane.allowInsecureLoopback,
        controlPlane,
        opsAdminTokenSha256: this.#config.security.opsAdminTokenSha256,
        ready: () => this.#isReady(),
        metrics: () => {
          const metrics = this.#buildMetrics();
          return {
            json: metrics,
            prometheus: renderPublicRelayPrometheus(metrics),
          };
        },
        logger: this.#logger,
        now: this.#now,
      });
      this.#controlPlane = controlPlane;
      this.#relayServer = relayServer;
      this.#controlHttpServer = controlHttpServer;
      this.#logger.info("state_loaded", {
        accounts: snapshot.accounts.length,
        devices: snapshot.devices.length,
        routes: snapshot.routes.length,
        credentials: snapshot.credentials.length,
        pushCredentials: snapshot.pushCredentials.length,
      });
      const dataPlane = await relayServer.start();
      let controlPlaneInfo: ControlListenInfo;
      try {
        controlPlaneInfo = await controlHttpServer.start();
      } catch (error) {
        await relayServer.close().catch(() => undefined);
        throw error;
      }
      this.#endpoints = Object.freeze({ dataPlane, controlPlane: controlPlaneInfo });
      this.#phase = "started";
      this.#startRetentionTimer();
      this.#logger.info("service_started", {
        port: dataPlane.port,
        controlPort: controlPlaneInfo.port,
        secure: dataPlane.secure,
        phase: "started",
        outcome: "success",
      });
      return this.#endpoints;
    } catch (error) {
      const stateFailure =
        error instanceof PublicStateStoreError ||
        (error instanceof PublicRelayError && error.code === "state_invalid");
      if (error instanceof PublicStateStoreError) {
        this.#persistenceFailures += 1;
        this.#persistenceHealthy = false;
      }
      this.#phase = "failed";
      this.#logger.error("service_start_failed", {
        code: safeErrorCode(error),
        phase: "start",
        outcome: "failure",
      });
      if (error instanceof PublicRelayServiceError) throw error;
      if (stateFailure) {
        throw new PublicRelayServiceError(
          "state_load_failed",
          "persistent public Relay state could not be loaded safely",
        );
      }
      throw new PublicRelayServiceError("start_failed", "public Relay service could not start");
    }
  }

  async close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    if (
      this.#phase === "created" ||
      this.#phase === "stopped" ||
      this.#phase === "failed"
    ) {
      return;
    }
    this.#phase = "stopping";
    if (this.#retentionTimer) {
      clearInterval(this.#retentionTimer);
      this.#retentionTimer = null;
    }
    const controlServer = this.#controlHttpServer;
    const relayServer = this.#relayServer;
    this.#closePromise = (async () => {
      const results = await Promise.allSettled([
        controlServer ? controlServer.close() : Promise.resolve(),
        relayServer ? relayServer.close() : Promise.resolve(),
      ]);
      const failed = results.some((result) => result.status === "rejected");
      this.#phase = failed ? "failed" : "stopped";
      this.#logger.info("service_stopped", {
        phase: failed ? "failed" : "stopped",
        outcome: failed ? "failure" : "success",
        persistenceFailures: this.#persistenceFailures,
      });
      if (failed) {
        throw new PublicRelayServiceError("close_failed", "public Relay service did not close cleanly");
      }
    })();
    return this.#closePromise;
  }

  runRetention(): RetentionReport {
    const controlPlane = this.#requireControlPlane();
    try {
      const report = controlPlane.runRetention(this.#now());
      this.#lastRetention = report;
      this.#logger.info("retention_completed", {
        phase: "retention",
        status: "ok",
        pruned: reportTotal(report),
      });
      return report;
    } catch (error) {
      this.#retentionFailures += 1;
      this.#logger.warn("retention_failed", {
        code: safeErrorCode(error),
        phase: "retention",
        outcome: "failure",
      });
      throw error;
    }
  }

  backup(
    filePath: string,
    options: { readonly replace?: boolean } = {},
  ): PublicRelayBackupEnvelope {
    const controlPlane = this.#requireControlPlane();
    try {
      assertDistinctPublicRelayPaths(this.#config.stateFile, filePath);
      const envelope = createPublicRelayBackup(controlPlane.exportState(), {
        rootKey: this.#material.metadataHmacKey,
        createdAt: this.#now(),
      });
      writePublicRelayBackupFile(filePath, envelope, {
        overwrite: options.replace ?? false,
      });
      this.#backupsCreated += 1;
      this.#logger.info("backup_created", {
        phase: "backup",
        status: "ok",
        backupsCreated: this.#backupsCreated,
      });
      return envelope;
    } catch (error) {
      this.#logger.warn("backup_failed", {
        code: safeErrorCode(error),
        phase: "backup",
        outcome: "failure",
      });
      if (error instanceof BackupError) throw error;
      throw new BackupError("backup_write_failed", "backup could not be created");
    }
  }

  telemetry(): PublicServiceTelemetry {
    return Object.freeze({
      started: this.#phase === "started",
      ready: this.#isReady(),
      stopping: this.#phase === "stopping",
      persistenceHealthy: this.#persistenceHealthy,
      persistenceFailures: this.#persistenceFailures,
      retentionFailures: this.#retentionFailures,
      backupsCreated: this.#backupsCreated,
    });
  }

  metrics(): PublicRelayObservabilitySnapshot {
    if (!this.#controlPlane || !this.#relayServer || !this.#controlHttpServer) {
      throw new PublicRelayServiceError("not_running", "public Relay service is not running");
    }
    return this.#buildMetrics();
  }

  prometheus(): string {
    return renderPublicRelayPrometheus(this.metrics());
  }

  #loadOrInitializeState(): PublicRelayStateSnapshot {
    try {
      return readPublicRelayStateFile(this.#config.stateFile);
    } catch (error) {
      if (!(error instanceof PublicStateStoreError) || error.code !== "state_file_missing") {
        throw error;
      }
    }
    const empty = emptyPublicRelayState(this.#now());
    try {
      writePublicRelayStateFile(this.#config.stateFile, empty, { overwrite: false });
    } catch (error) {
      if (error instanceof PublicStateStoreError && error.code === "state_file_exists") {
        return readPublicRelayStateFile(this.#config.stateFile);
      }
      throw error;
    }
    this.#logger.info("state_initialized", { phase: "start", status: "ok" });
    return empty;
  }

  #persistState(snapshot: PublicRelayStateSnapshot): void {
    try {
      writePublicRelayStateFile(this.#config.stateFile, snapshot, { overwrite: true });
      this.#persistenceHealthy = true;
    } catch (error) {
      this.#persistenceHealthy = false;
      this.#persistenceFailures += 1;
      this.#logger.error("state_persist_failed", {
        code: safeErrorCode(error),
        phase: "persist",
        outcome: "failure",
        persistenceFailures: this.#persistenceFailures,
      });
      throw error;
    }
  }

  #startRetentionTimer(): void {
    const interval = this.#config.maintenance.retentionIntervalMs;
    this.#retentionTimer = setInterval(() => {
      if (this.#retentionInFlight || !this.#isReady()) return;
      this.#retentionInFlight = true;
      try {
        this.runRetention();
      } catch {
        /* failure is recorded by runRetention and surfaced through readiness */
      } finally {
        this.#retentionInFlight = false;
      }
    }, interval);
    this.#retentionTimer.unref();
  }

  #isReady(): boolean {
    return this.#phase === "started" && this.#persistenceHealthy;
  }

  #requireControlPlane(): PublicRelayControlPlane {
    if (!this.#controlPlane) {
      throw new PublicRelayServiceError("not_running", "public Relay service is not running");
    }
    return this.#controlPlane;
  }

  #buildMetrics(): PublicRelayObservabilitySnapshot {
    if (!this.#controlPlane || !this.#relayServer || !this.#controlHttpServer) {
      throw new PublicRelayServiceError("not_running", "public Relay service is not running");
    }
    return buildPublicRelayObservability({
      generatedAt: this.#now(),
      service: this.telemetry(),
      controlPlane: this.#controlPlane.metrics(),
      dataPlane: this.#relayServer.stats(),
      http: this.#controlHttpServer.stats(),
    });
  }
}

export function loadPublicRelayService(
  options: LoadPublicRelayServiceOptions,
): PublicRelayService {
  const config = loadPublicRelayConfig(options.configFile);
  const material = loadPublicRelayRuntimeMaterial(config);
  return new PublicRelayService({
    config,
    material,
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
}
