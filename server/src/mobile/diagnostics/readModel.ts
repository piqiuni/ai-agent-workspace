import { createHash } from "node:crypto";
import type { CapabilityDescriptor } from "@sovrel/mobile-contracts";
import { listHosts, type HostRow } from "../../db.js";
import { availabilityForHost } from "../../routes/tasks.js";
import { listServices, type ServiceRecord } from "../../services.js";
import type { HostAvailabilityEvidence } from "../../taskProjection.js";
import { MobileProtocolError } from "../protocol/errors.js";
import type { MobileAuthContext } from "../protocol/types.js";
import { sanitizeMobileTemplateText } from "../templates/sanitizer.js";
import {
  MOBILE_DIAGNOSTICS_MAX_CAPABILITIES,
  MOBILE_DIAGNOSTICS_MAX_CONTROL_BYTES,
  MOBILE_DIAGNOSTICS_MAX_HOSTS,
  MOBILE_HOST_DIAGNOSTIC_KINDS,
  type MobileDiagnosticsCapabilitySummary,
  type MobileDiagnosticsHostSummary,
  type MobileDiagnosticsReadModel,
  type MobileDiagnosticsSnapshot,
  type MobileDiagnosticsTransportSummary,
  type MobileGatewayHealthStatus,
  type MobileHostDiagnosticKind,
} from "./types.js";

const HOST_ID_DOMAIN = "sovrel-mobile-host-id-v1\0";
const DEFAULT_MAX_REPLY_TO_BYTES = 160;
const MAX_VERSION_LENGTH = 48;
const MAX_HOST_NAME_LENGTH = 80;
const SAFE_CAPABILITY_ID = /^[a-z][a-z0-9._-]{1,63}$/;

export interface GatewayMobileDiagnosticsReadModelOptions {
  readonly gatewayVersion: string;
  readonly isEnabled: () => boolean;
  readonly startedAt: number;
  readonly getTransportSummary: () => MobileDiagnosticsTransportSummary;
  readonly getCapabilities: (auth: MobileAuthContext) => readonly CapabilityDescriptor[];
  readonly getActiveDeviceCount?: (userId: string) => number;
  readonly listHosts?: (userId: string) => readonly HostRow[];
  readonly listServices?: (userId: string) => readonly ServiceRecord[];
  readonly hostAvailability?: (
    userId: string,
    host: HostRow,
    now: number,
  ) => HostAvailabilityEvidence;
  readonly now?: () => number;
  readonly maxControlBytes?: number;
}

function opaqueHostId(userId: string, rawId: string): string {
  const digest = createHash("sha256")
    .update(HOST_ID_DOMAIN, "utf8")
    .update(userId, "utf8")
    .update("\0", "utf8")
    .update(rawId, "utf8")
    .digest("hex")
    .slice(0, 16);
  return `host-${digest}`;
}

function sanitizeText(raw: unknown, maxLength: number, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const sanitized = sanitizeMobileTemplateText(raw)
    .replace(/\s+/g, " ")
    .trim();
  if (sanitized.length === 0) return fallback;
  return sanitized.length <= maxLength ? sanitized : sanitized.slice(0, maxLength);
}

function normalizeHostKind(raw: unknown): MobileHostDiagnosticKind {
  return typeof raw === "string" &&
    (MOBILE_HOST_DIAGNOSTIC_KINDS as readonly string[]).includes(raw)
    ? (raw as MobileHostDiagnosticKind)
    : "unknown";
}

function normalizeAvailability(raw: unknown): "reachable" | "offline" | "unknown" {
  if (raw === "reachable" || raw === "offline") return raw;
  return "unknown";
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

function envelopeBytes(snapshot: MobileDiagnosticsSnapshot): number {
  return Buffer.byteLength(
    JSON.stringify({
      v: 1,
      type: "response",
      replyTo: "x".repeat(DEFAULT_MAX_REPLY_TO_BYTES),
      ok: true,
      result: snapshot,
    }),
    "utf8",
  );
}

function authorizeDiagnosticsRead(auth: MobileAuthContext, now: number): void {
  if (!auth.grants.includes("gateway.status.read")) forbidden();
  const gatewayId = typeof auth.gatewayId === "string" ? auth.gatewayId.trim() : "";
  if (gatewayId.length === 0 || gatewayId !== auth.gatewayId) forbidden();
  const allowed = (auth.grantScopes ?? []).some(
    (scope) =>
      scope.capability === "gateway.status.read" &&
      scope.resource.kind === "gateway" &&
      scope.resource.id === gatewayId &&
      (scope.constraints.expiresAt === undefined ||
        scope.constraints.expiresAt > now),
  );
  if (!allowed) forbidden();
}

export class GatewayMobileDiagnosticsReadModel implements MobileDiagnosticsReadModel {
  private readonly gatewayVersion: string;
  private readonly isEnabled: () => boolean;
  private readonly startedAt: number;
  private readonly getTransportSummary: () => MobileDiagnosticsTransportSummary;
  private readonly getCapabilities: (auth: MobileAuthContext) => readonly CapabilityDescriptor[];
  private readonly getActiveDeviceCount: (userId: string) => number;
  private readonly readHosts: (userId: string) => readonly HostRow[];
  private readonly readServices: (userId: string) => readonly ServiceRecord[];
  private readonly readAvailability: (
    userId: string,
    host: HostRow,
    now: number,
  ) => HostAvailabilityEvidence;
  private readonly now: () => number;
  private readonly maxControlBytes: number;

  constructor(options: GatewayMobileDiagnosticsReadModelOptions) {
    this.gatewayVersion = sanitizeText(options.gatewayVersion, MAX_VERSION_LENGTH, "unknown");
    this.isEnabled = options.isEnabled;
    this.startedAt = options.startedAt;
    this.getTransportSummary = options.getTransportSummary;
    this.getCapabilities = options.getCapabilities;
    this.getActiveDeviceCount = options.getActiveDeviceCount ?? (() => 0);
    this.readHosts = options.listHosts ?? listHosts;
    this.readServices = options.listServices ?? listServices;
    this.readAvailability = options.hostAvailability ?? availabilityForHost;
    this.now = options.now ?? Date.now;
    const requestedBudget = options.maxControlBytes ?? MOBILE_DIAGNOSTICS_MAX_CONTROL_BYTES;
    this.maxControlBytes = Number.isSafeInteger(requestedBudget) && requestedBudget > 0
      ? Math.min(requestedBudget, MOBILE_DIAGNOSTICS_MAX_CONTROL_BYTES)
      : MOBILE_DIAGNOSTICS_MAX_CONTROL_BYTES;
  }

  async readSnapshot(
    auth: MobileAuthContext,
    signal?: AbortSignal,
  ): Promise<MobileDiagnosticsSnapshot> {
    assertAuth(auth, signal);
    const checkedAt = Math.trunc(this.now());
    authorizeDiagnosticsRead(auth, checkedAt);
    try {
      assertNotAborted(signal);
      const rawHosts = this.readHosts(auth.userId);
      assertNotAborted(signal);
      const rawServices = this.readServices(auth.userId);
      assertNotAborted(signal);

      let reachable = 0;
      let offline = 0;
      let unknown = 0;
      let enabledHostOffline = false;
      const hostSummaries: MobileDiagnosticsHostSummary[] = [];
      for (const host of rawHosts) {
        if (!host || host.userId !== auth.userId) continue;
        const enabled = host.config?.enabled !== false;
        const availability = normalizeAvailability(
          this.readAvailability(auth.userId, host, checkedAt).availability,
        );
        if (availability === "reachable") reachable += 1;
        else if (availability === "offline") {
          offline += 1;
          if (enabled) enabledHostOffline = true;
        } else {
          unknown += 1;
        }
        hostSummaries.push(
          Object.freeze({
            id: opaqueHostId(auth.userId, host.id),
            name: sanitizeText(host.config?.name, MAX_HOST_NAME_LENGTH, "Host"),
            kind: normalizeHostKind(host.config?.kind),
            availability,
            enabled,
          }),
        );
      }
      hostSummaries.sort(
        (left, right) =>
          left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
      );

      const rawCapabilities = this.getCapabilities(auth);
      const capabilitySummaries: MobileDiagnosticsCapabilitySummary[] = [];
      for (const capability of rawCapabilities) {
        if (!capability || typeof capability.id !== "string") continue;
        if (!SAFE_CAPABILITY_ID.test(capability.id)) continue;
        const support =
          capability.support === "supported" || capability.support === "unsupported"
            ? capability.support
            : "unknown";
        capabilitySummaries.push(
          Object.freeze({
            id: capability.id,
            revision:
              Number.isSafeInteger(capability.revision) && capability.revision > 0
                ? capability.revision
                : 1,
            support,
            methodCount: Array.isArray(capability.methods) ? capability.methods.length : 0,
          }),
        );
      }
      capabilitySummaries.sort((left, right) => left.id.localeCompare(right.id));

      const rawTransport = this.getTransportSummary();
      const transport = Object.freeze({
        relayConfigured: rawTransport.relayConfigured === true,
        relayActiveRoutes: nonNegativeInt(rawTransport.relayActiveRoutes),
        sshEnabled: rawTransport.sshEnabled === true,
        p2pEnabled: rawTransport.p2pEnabled === true,
        noiseReady: rawTransport.noiseReady === true,
      });

      const enabled = this.isEnabled() === true;
      const health: MobileGatewayHealthStatus = !enabled
        ? "offline"
        : !transport.noiseReady || enabledHostOffline
          ? "degraded"
          : "healthy";

      const uptimeSeconds = Math.max(0, Math.floor((checkedAt - this.startedAt) / 1_000));
      const serviceCount = rawServices.filter((svc) => svc && svc.userId === auth.userId).length;
      const activeDeviceCount = nonNegativeInt(this.getActiveDeviceCount(auth.userId));
      const hostSummary = Object.freeze({
        total: hostSummaries.length,
        reachable,
        offline,
        unknown,
      });

      let hostsTruncated = hostSummaries.length > MOBILE_DIAGNOSTICS_MAX_HOSTS;
      let capabilitiesTruncated =
        capabilitySummaries.length > MOBILE_DIAGNOSTICS_MAX_CAPABILITIES;
      let hosts = hostSummaries.slice(0, MOBILE_DIAGNOSTICS_MAX_HOSTS);
      let capabilities = capabilitySummaries.slice(0, MOBILE_DIAGNOSTICS_MAX_CAPABILITIES);

      let snapshot = buildSnapshot({
        gatewayVersion: this.gatewayVersion,
        health,
        uptimeSeconds,
        checkedAt,
        transport,
        hostSummary,
        hosts,
        hostsTruncated,
        capabilities,
        capabilitiesTruncated,
        serviceCount,
        activeDeviceCount,
      });

      while (
        envelopeBytes(snapshot) > this.maxControlBytes &&
        (hosts.length > 0 || capabilities.length > 0)
      ) {
        if (hosts.length >= capabilities.length && hosts.length > 0) {
          hosts = hosts.slice(0, Math.floor(hosts.length / 2));
          hostsTruncated = true;
        } else if (capabilities.length > 0) {
          capabilities = capabilities.slice(0, Math.floor(capabilities.length / 2));
          capabilitiesTruncated = true;
        }
        snapshot = buildSnapshot({
          gatewayVersion: this.gatewayVersion,
          health,
          uptimeSeconds,
          checkedAt,
          transport,
          hostSummary,
          hosts,
          hostsTruncated,
          capabilities,
          capabilitiesTruncated,
          serviceCount,
          activeDeviceCount,
        });
      }

      if (envelopeBytes(snapshot) > this.maxControlBytes) {
        throw diagnosticsUnavailable();
      }
      assertNotAborted(signal);
      return snapshot;
    } catch (error) {
      if (error instanceof MobileProtocolError) throw error;
      assertNotAborted(signal);
      throw diagnosticsUnavailable();
    }
  }
}

function buildSnapshot(input: {
  readonly gatewayVersion: string;
  readonly health: MobileGatewayHealthStatus;
  readonly uptimeSeconds: number;
  readonly checkedAt: number;
  readonly transport: MobileDiagnosticsSnapshot["transport"];
  readonly hostSummary: MobileDiagnosticsSnapshot["hostSummary"];
  readonly hosts: readonly MobileDiagnosticsHostSummary[];
  readonly hostsTruncated: boolean;
  readonly capabilities: readonly MobileDiagnosticsCapabilitySummary[];
  readonly capabilitiesTruncated: boolean;
  readonly serviceCount: number;
  readonly activeDeviceCount: number;
}): MobileDiagnosticsSnapshot {
  return Object.freeze({
    gatewayVersion: input.gatewayVersion,
    health: input.health,
    uptimeSeconds: input.uptimeSeconds,
    checkedAt: input.checkedAt,
    transport: input.transport,
    hostSummary: input.hostSummary,
    hosts: Object.freeze(input.hosts),
    hostsTruncated: input.hostsTruncated,
    capabilities: Object.freeze(input.capabilities),
    capabilitiesTruncated: input.capabilitiesTruncated,
    serviceCount: input.serviceCount,
    activeDeviceCount: input.activeDeviceCount,
    truncated: input.hostsTruncated || input.capabilitiesTruncated,
  });
}

function assertAuth(auth: MobileAuthContext, signal?: AbortSignal): void {
  if (
    !auth ||
    typeof auth.userId !== "string" ||
    auth.userId.length === 0 ||
    typeof auth.deviceId !== "string" ||
    auth.deviceId.length === 0
  ) {
    throw new MobileProtocolError({
      code: "unauthenticated",
      messageKey: "mobile.error.unauthenticated",
      safeToRetrySameOperation: false,
    });
  }
  assertNotAborted(signal);
}

function assertNotAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof MobileProtocolError) throw signal.reason;
  throw new MobileProtocolError({
    code: "deadline_exceeded",
    messageKey: "mobile.error.deadline_exceeded",
    safeToRetrySameOperation: true,
  });
}

function forbidden(): never {
  throw new MobileProtocolError({
    code: "forbidden",
    messageKey: "mobile.error.diagnostics_permission_denied",
    safeToRetrySameOperation: false,
  });
}

function diagnosticsUnavailable(): MobileProtocolError {
  return new MobileProtocolError({
    code: "internal_error",
    messageKey: "mobile.error.diagnostics_unavailable",
    safeToRetrySameOperation: false,
  });
}
