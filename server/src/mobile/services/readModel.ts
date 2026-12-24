import { createHash } from "node:crypto";
import { listHosts, type HostRow } from "../../db.js";
import { availabilityForHost } from "../../routes/tasks.js";
import { listServices, type ServiceRecord } from "../../services.js";
import type { HostAvailabilityEvidence } from "../../taskProjection.js";
import { MobileProtocolError } from "../protocol/errors.js";
import type { MobileAuthContext, MobileAuthGrantScope } from "../protocol/types.js";
import { sanitizeMobileTemplateText } from "../templates/sanitizer.js";
import {
  MOBILE_SERVICES_MAX_CONTROL_BYTES,
  MOBILE_SERVICES_MAX_ITEMS,
  type MobileServiceHostAvailability,
  type MobileServiceState,
  type MobileServiceSummary,
  type MobileServicesListResult,
  type MobileServicesReadModel,
} from "./types.js";

const SERVICE_ID_DOMAIN = "sovrel-mobile-service-id-v1\0";
const HOST_ID_DOMAIN = "sovrel-mobile-host-id-v1\0";
const DEFAULT_MAX_REPLY_TO_BYTES = 160;
const MAX_LABEL_LENGTH = 80;
const MAX_HOST_NAME_LENGTH = 80;

export interface GatewayMobileServicesReadModelOptions {
  readonly listHosts?: (userId: string) => readonly HostRow[];
  readonly listServices?: (userId: string, hostId?: string) => readonly ServiceRecord[];
  readonly hostAvailability?: (
    userId: string,
    host: HostRow,
    now: number,
  ) => HostAvailabilityEvidence;
  readonly now?: () => number;
  readonly maxControlBytes?: number;
}

interface ServicesReadAccess {
  readonly gatewayScope: boolean;
  readonly hostIds: ReadonlySet<string>;
  readonly serviceIds: ReadonlySet<string>;
  readonly openServiceIds: ReadonlySet<string>;
}

function opaqueHandle(domain: string, prefix: string, userId: string, rawId: string): string {
  const digest = createHash("sha256")
    .update(domain, "utf8")
    .update(userId, "utf8")
    .update("\0", "utf8")
    .update(rawId, "utf8")
    .digest("hex")
    .slice(0, 16);
  return `${prefix}-${digest}`;
}

function sanitizeLabel(raw: unknown, maxLength: number, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const sanitized = sanitizeMobileTemplateText(raw)
    .replace(/\s+/g, " ")
    .trim();
  if (sanitized.length === 0) return fallback;
  return sanitized.length <= maxLength ? sanitized : sanitized.slice(0, maxLength);
}

function normalizeAvailability(raw: unknown): MobileServiceHostAvailability {
  if (raw === "reachable" || raw === "offline") return raw;
  return "unknown";
}

function validPort(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= 65_535
    ? value
    : null;
}

function validTimestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function envelopeBytes(result: MobileServicesListResult): number {
  return Buffer.byteLength(
    JSON.stringify({
      v: 1,
      type: "response",
      replyTo: "x".repeat(DEFAULT_MAX_REPLY_TO_BYTES),
      ok: true,
      result,
    }),
    "utf8",
  );
}

function largestFittingCount(
  length: number,
  fits: (count: number) => boolean,
): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

function activeScopesFor(
  auth: MobileAuthContext,
  capability: string,
  now: number,
): readonly MobileAuthGrantScope[] {
  if (!auth.grants.includes(capability)) return [];
  return (auth.grantScopes ?? []).filter(
    (scope) =>
      scope.capability === capability &&
      (scope.constraints.expiresAt === undefined ||
        scope.constraints.expiresAt > now),
  );
}

function authorizeServicesRead(auth: MobileAuthContext, now: number): ServicesReadAccess {
  const gatewayId = typeof auth.gatewayId === "string" ? auth.gatewayId.trim() : "";
  if (gatewayId.length === 0 || gatewayId !== auth.gatewayId) forbidden();
  const readScopes = activeScopesFor(auth, "services.read", now);
  const gatewayScope = readScopes.some(
    (scope) => scope.resource.kind === "gateway" && scope.resource.id === gatewayId,
  );
  const hostIds = new Set(
    readScopes
      .filter((scope) => scope.resource.kind === "host")
      .map((scope) => scope.resource.id),
  );
  const serviceIds = new Set(
    readScopes
      .filter((scope) => scope.resource.kind === "service")
      .map((scope) => scope.resource.id),
  );
  if (!gatewayScope && hostIds.size === 0 && serviceIds.size === 0) forbidden();
  const openServiceIds = new Set(
    activeScopesFor(auth, "services.open", now)
      .filter((scope) => scope.resource.kind === "service")
      .map((scope) => scope.resource.id),
  );
  return { gatewayScope, hostIds, serviceIds, openServiceIds };
}

export class GatewayMobileServicesReadModel implements MobileServicesReadModel {
  private readonly readHosts: (userId: string) => readonly HostRow[];
  private readonly readServices: (userId: string, hostId?: string) => readonly ServiceRecord[];
  private readonly readAvailability: (
    userId: string,
    host: HostRow,
    now: number,
  ) => HostAvailabilityEvidence;
  private readonly now: () => number;
  private readonly maxControlBytes: number;

  constructor(options: GatewayMobileServicesReadModelOptions = {}) {
    this.readHosts = options.listHosts ?? listHosts;
    this.readServices = options.listServices ?? listServices;
    this.readAvailability = options.hostAvailability ?? availabilityForHost;
    this.now = options.now ?? Date.now;
    const requestedBudget = options.maxControlBytes ?? MOBILE_SERVICES_MAX_CONTROL_BYTES;
    this.maxControlBytes = Number.isSafeInteger(requestedBudget) && requestedBudget > 0
      ? Math.min(requestedBudget, MOBILE_SERVICES_MAX_CONTROL_BYTES)
      : MOBILE_SERVICES_MAX_CONTROL_BYTES;
  }

  async listServices(
    auth: MobileAuthContext,
    signal?: AbortSignal,
  ): Promise<MobileServicesListResult> {
    assertAuth(auth, signal);
    const now = this.now();
    const access = authorizeServicesRead(auth, now);
    try {
      assertNotAborted(signal);
      const hosts = this.readHosts(auth.userId);
      assertNotAborted(signal);
      const hostsById = new Map<string, HostRow>();
      for (const host of hosts) {
        if (!host || host.userId !== auth.userId) continue;
        hostsById.set(host.id, host);
      }
      const records = this.readServices(auth.userId);
      assertNotAborted(signal);

      const projected: MobileServiceSummary[] = [];
      const seenIds = new Set<string>();
      for (const service of records) {
        if (!service || service.userId !== auth.userId) continue;
        if (
          !access.gatewayScope &&
          !access.hostIds.has(service.hostId) &&
          !access.serviceIds.has(service.id)
        ) {
          continue;
        }
        const port = validPort(service.port);
        const createdAt = validTimestamp(service.createdAt);
        if (port === null || createdAt === null) continue;
        const host = hostsById.get(service.hostId);
        const availability = host
          ? normalizeAvailability(this.readAvailability(auth.userId, host, now).availability)
          : "unknown";
        const canOpen =
          availability === "reachable" && access.openServiceIds.has(service.id);
        const state: MobileServiceState =
          availability === "offline"
            ? "host-offline"
            : availability === "reachable"
              ? canOpen
                ? "confirmation-required"
                : "permission-denied"
              : "available";
        const id = opaqueHandle(SERVICE_ID_DOMAIN, "svc", auth.userId, service.id);
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const hostId = opaqueHandle(HOST_ID_DOMAIN, "host", auth.userId, service.hostId);
        const lastUsedAt =
          service.lastUsedAt === null ? null : validTimestamp(service.lastUsedAt);
        projected.push(
          Object.freeze({
            id,
            label: sanitizeLabel(service.label, MAX_LABEL_LENGTH, "Web service"),
            hostId,
            hostName: sanitizeLabel(host?.config?.name, MAX_HOST_NAME_LENGTH, "Host"),
            hostAvailability: availability,
            port,
            canOpen,
            state,
            createdAt,
            lastUsedAt,
          }),
        );
      }

      projected.sort(
        (left, right) =>
          left.hostName.localeCompare(right.hostName) ||
          left.label.localeCompare(right.label) ||
          left.port - right.port ||
          left.id.localeCompare(right.id),
      );

      const totalCount = projected.length;
      let truncated = totalCount > MOBILE_SERVICES_MAX_ITEMS;
      let services: readonly MobileServiceSummary[] = truncated
        ? projected.slice(0, MOBILE_SERVICES_MAX_ITEMS)
        : projected;

      if (envelopeBytes({ services, totalCount, truncated }) > this.maxControlBytes) {
        if (envelopeBytes({ services: [], totalCount, truncated: true }) > this.maxControlBytes) {
          throw servicesUnavailable();
        }
        const count = largestFittingCount(
          services.length,
          (candidate) =>
            envelopeBytes({
              services: services.slice(0, candidate),
              totalCount,
              truncated: true,
            }) <= this.maxControlBytes,
        );
        services = services.slice(0, count);
        truncated = true;
      }

      assertNotAborted(signal);
      return Object.freeze({
        services: Object.freeze(services),
        totalCount,
        truncated,
      });
    } catch (error) {
      if (error instanceof MobileProtocolError) throw error;
      assertNotAborted(signal);
      throw servicesUnavailable();
    }
  }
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
    messageKey: "mobile.error.services_permission_denied",
    safeToRetrySameOperation: false,
  });
}

function servicesUnavailable(): MobileProtocolError {
  return new MobileProtocolError({
    code: "internal_error",
    messageKey: "mobile.error.services_unavailable",
    safeToRetrySameOperation: false,
  });
}
