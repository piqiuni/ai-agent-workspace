import crypto from "node:crypto";

import { env } from "../../env.js";
import {
  MobileIdentityRepositoryConflict,
  type MobileIdentityClock,
  type MobileIdentityIdFactory,
  type MobileIdentityRepository,
  type MobileResourceAuthorizer,
} from "./repository.js";
import {
  identityOk,
  identityError,
  type GatewayPublicBundle,
  type MobileAuditSummary,
  type MobileCapability,
  type MobileDeviceRecord,
  type MobileGrant,
  type MobileIdentityResult,
  type MobilePairingBootstrap,
  type MobilePairingIntentRecord,
  type MobilePairingRequestRecord,
  type MobileResourceRef,
  type MobileRoute,
  type StoredMobileGrant,
} from "./types.js";
import {
  mobileGrantSetDigest,
} from "./capabilities.js";
import {
  MobileRouteCompatibilityError,
  mobilePairingRouteValidationError,
  normalizeMobileRoutesResult,
  validateMobilePairingBootstrap,
  type MobileRouteValidationErrorCode,
} from "./validation.js";

export interface MobileIdentityServiceOptions {
  repository: MobileIdentityRepository;
  gatewayHttpPort?: number;
  clock?: MobileIdentityClock;
  ids?: MobileIdentityIdFactory;
  resourceAuthorizer?: MobileResourceAuthorizer;
  featureEnabled?: () => boolean;
  relayCredentials?: MobileRelayCredentialProvisioner;
  onDeviceRevoked?: (deviceId: string) => void;
}

export interface MobileRelayCredentialProvisioner {
  provisionIntent(input: {
    readonly intentId: string;
    readonly userId: string;
    readonly gatewayId: string;
    readonly routes: readonly MobileRoute[];
    readonly pairingCode: string;
    readonly expiresAt: number;
    readonly bootstrapDigest: string;
    readonly now: number;
  }): void;
  activateDevice(input: {
    readonly intentId: string;
    readonly userId: string;
    readonly deviceId: string;
    readonly gatewayId: string;
    readonly routes: readonly MobileRoute[];
    readonly now: number;
  }): void;
  revokeIntent(intentId: string): void;
  revokeDevice(deviceId: string, userId: string): void;
}

export interface CreatePairingIntentInput {
  userId: string;
  gatewayDisplayName: string;
  gatewayPublicBundle: GatewayPublicBundle;
  routes: readonly MobileRoute[];
  requestedGrants: readonly MobileGrant[];
  pairingCode?: string;
  ttlMs?: number;
  operationId?: string;
}

export interface CreatedPairingIntentView {
  intentId: string;
  gatewayId: string;
  gatewayFingerprint: string;
  requestedGrants: MobileGrant[];
  routes: MobileRoute[];
  issuedAt: number;
  expiresAt: number;
  bootstrap: MobilePairingBootstrap;
}

export interface RedeemPairingRequestInput {
  requestId?: unknown;
  bootstrap: unknown;
  devicePublicBundle: unknown;
  platform?: "ios" | "android";
  displayLabel?: string;
  requestedGrants: unknown;
  nonce: unknown;
  issuedAt: unknown;
  signature: unknown;
}

export interface MobilePairingRequestView {
  id: string;
  status: "pending_owner_confirmation";
  deviceId: string;
  keyFingerprint: string;
  displayLabel: string;
  platform: "ios" | "android" | null;
  requestedGrants: MobileGrant[];
  submittedAt: number;
  expiresAt: number;
  grantsContract: "mobile-grants-v1";
}

export interface ProbeMobilePairingRequestInput {
  requestId: unknown;
  deviceId: unknown;
  bootstrap: unknown;
}

export interface MobilePairingProbeView {
  requestId: string;
  status: "pending" | "approved" | "denied" | "expired" | "burned" | "revoked";
  deviceId: string;
  keyFingerprint: string;
  deviceKeyEpoch: number;
  bootstrapDigest: string;
  approvedGrants?: MobileGrant[];
  approvedRoutes?: MobileRoute[];
  grantRevision?: number;
  capabilitySetDigest?: string;
  decidedAt?: number;
}

export interface ApprovedMobileDeviceView {
  id: string;
  keyFingerprint: string;
  displayLabel: string;
  status: "active" | "revoked";
  createdAt: number;
  revokedAt: number | null;
  grants: Array<{
    id: string;
    capability: MobileCapability;
    resource: MobileResourceRef;
    constraints: MobileGrant["constraints"];
    grantRevision: number;
    createdAt: number;
    revokedAt: number | null;
  }>;
}

export interface ApprovePairingRequestInput {
  requestId: string;
  actorUserId: string;
  approvedGrants: unknown;
  operationId?: string;
}

export interface AuthorizeMobileGrantInput {
  userId: string;
  deviceId: string;
  capability: string;
  resource: unknown;
}

export interface AuthorizedMobileGrantView {
  deviceId: string;
  grantId: string;
  capability: MobileCapability;
  resource: MobileResourceRef;
  constraints: MobileGrant["constraints"];
  grantRevision: number;
}

const OBJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const NONCE_PATTERN = /^[A-Za-z0-9._~-]{16,128}$/;
const OPERATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;
const DISPLAY_LABEL_CONTROL = /[\u0000-\u001f\u007f]/;

export const defaultClock: MobileIdentityClock = { now: () => Date.now() };

export const defaultIds: MobileIdentityIdFactory = {
  next(kind) {
    const prefix = {
      intent: "mpi:v1",
      request: "mpr:v1",
      "device-key": "mdk:v1",
      grant: "mg:v1",
      audit: "ma:v1",
    }[kind];
    return `${prefix}:${crypto.randomUUID()}`;
  },
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validObjectId(value: unknown): value is string {
  return typeof value === "string" && OBJECT_ID_PATTERN.test(value);
}

export function validOperationId(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && OPERATION_ID_PATTERN.test(value));
}

export function validNonce(value: unknown): value is string {
  return typeof value === "string" && NONCE_PATTERN.test(value);
}

export function displayName(value: unknown, fallback?: string): string | null {
  const candidate = value === undefined ? fallback : value;
  if (
    typeof candidate !== "string" ||
    candidate.trim().length < 1 ||
    candidate.trim().length > 120 ||
    DISPLAY_LABEL_CONTROL.test(candidate)
  ) {
    return null;
  }
  return candidate.trim();
}

export function failure<T>(
  code: Parameters<typeof identityError<T>>[0],
  message: string,
  status: number,
  retryable = false,
): MobileIdentityResult<T> {
  return identityError<T>(code, message, status, retryable);
}

export function gatewayHttpPortFrom(value: number | undefined): number {
  const port = value ?? env.port;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError("gatewayHttpPort must be an integer in 1-65535");
  }
  return port;
}

export function mobileRouteFailure<T>(
  code: MobileRouteValidationErrorCode,
): MobileIdentityResult<T> {
  if (code === "legacy_ssh_route_upgrade_required") {
    return failure(
      code,
      "legacy SSH routes must be re-paired with mobileProtocolPort",
      400,
    );
  }
  if (code === "mobile_protocol_port_conflict") {
    return failure(
      code,
      "mobileProtocolPort conflicts with the effective Gateway HTTP/UI port",
      400,
    );
  }
  return failure("invalid_pairing_bootstrap", "pairing routes are invalid", 400);
}

export function trustedMobilePairingBootstrap(
  input: unknown,
  gatewayHttpPort: number,
): MobileIdentityResult<MobilePairingBootstrap> {
  const routeError = mobilePairingRouteValidationError(input, gatewayHttpPort);
  if (routeError) return mobileRouteFailure(routeError);
  const bootstrap = validateMobilePairingBootstrap(input, undefined, gatewayHttpPort);
  return bootstrap
    ? identityOk(bootstrap)
    : failure("invalid_pairing_bootstrap", "pairing bootstrap is invalid or expired", 400);
}

export function conflictResult<T>(error: unknown): MobileIdentityResult<T> | null {
  if (error instanceof MobileRouteCompatibilityError) {
    return mobileRouteFailure(error.code);
  }
  if (!(error instanceof MobileIdentityRepositoryConflict)) return null;
  if (error.conflictCode === "pairing_replay_detected") {
    return failure("pairing_replay_detected", "pairing request was already seen", 409);
  }
  if (error.conflictCode === "device_already_registered") {
    return failure("device_already_registered", "an active device already uses this key", 409);
  }
  return failure("pairing_intent_active", "a pairing intent is already pending", 409);
}

export function grantSummary(grants: readonly MobileGrant[]): MobileAuditSummary {
  return {
    grantCount: grants.length,
    grantSetDigest: mobileGrantSetDigest(grants),
  };
}

export function requestView(
  request: MobilePairingRequestRecord,
  intent: MobilePairingIntentRecord,
): MobilePairingRequestView {
  return {
    id: request.id,
    status: "pending_owner_confirmation",
    deviceId: request.deviceId,
    keyFingerprint: request.deviceKeyFingerprint,
    displayLabel: request.displayLabel,
    platform: request.platform ?? null,
    requestedGrants: request.requestedGrants,
    submittedAt: request.submittedAt,
    expiresAt: intent.expiresAt,
    grantsContract: "mobile-grants-v1",
  };
}

export function pendingPairingRequestViews(
  repository: Pick<MobileIdentityRepository, "findIntentById">,
  requests: readonly MobilePairingRequestRecord[],
  gatewayHttpPort: number,
): MobileIdentityResult<MobilePairingRequestView[]> {
  const views: MobilePairingRequestView[] = [];
  try {
    for (const request of requests) {
      const intent = repository.findIntentById(request.intentId);
      if (!intent) continue;
      const routeValidation = normalizeMobileRoutesResult(intent.routes, gatewayHttpPort);
      if (!routeValidation.ok) return mobileRouteFailure(routeValidation.code);
      views.push(requestView(request, intent));
    }
    return identityOk(views);
  } catch (error) {
    const failure = conflictResult<MobilePairingRequestView[]>(error);
    if (failure) return failure;
    throw error;
  }
}

export function deviceView(
  device: MobileDeviceRecord,
  grants: readonly StoredMobileGrant[],
): ApprovedMobileDeviceView {
  return {
    id: device.id,
    keyFingerprint: device.keyFingerprint,
    displayLabel: device.displayLabel,
    status: device.status,
    createdAt: device.createdAt,
    revokedAt: device.revokedAt,
    grants: grants.map((grant) => ({
      id: grant.id,
      capability: grant.capability,
      resource: grant.resource,
      constraints: grant.constraints,
      grantRevision: grant.grantRevision,
      createdAt: grant.createdAt,
      revokedAt: grant.revokedAt,
    })),
  };
}
