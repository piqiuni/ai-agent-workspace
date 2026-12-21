import crypto from "node:crypto";

import { mobileGrantSetDigest } from "./capabilities.js";
import { canonicalJson } from "./canonical.js";
import { isMobilePairingRequestId } from "./pairingRequestId.js";
import type {
  MobileIdentityClock,
  MobileIdentityRepository,
} from "./repository.js";
import {
  failure,
  type MobilePairingProbeView,
  type ProbeMobilePairingRequestInput,
} from "./serviceSupport.js";
import {
  identityOk,
  type MobileIdentityResult,
  type MobilePairingBootstrap,
} from "./types.js";
import {
  hashMobilePairingCode,
  mobilePairingCodeHashMatches,
  validateMobilePairingBootstrap,
} from "./validation.js";

const DEVICE_ID_PATTERN =
  /^dev:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface MobilePairingProbeDependencies {
  readonly repository: MobileIdentityRepository;
  readonly clock: MobileIdentityClock;
  readonly featureEnabled: () => boolean;
}

export function mobilePairingBootstrapDigest(bootstrap: MobilePairingBootstrap): string {
  return crypto.createHash("sha256").update(canonicalJson(bootstrap), "utf8").digest("hex");
}

export function probeMobilePairingRequest(
  dependencies: MobilePairingProbeDependencies,
  input: ProbeMobilePairingRequestInput,
): MobileIdentityResult<MobilePairingProbeView> {
  if (!dependencies.featureEnabled()) {
    return failure("feature_disabled", "mobile identity is disabled", 404);
  }
  if (
    !isMobilePairingRequestId(input.requestId) ||
    typeof input.deviceId !== "string" ||
    !DEVICE_ID_PATTERN.test(input.deviceId)
  ) {
    return failure("invalid_pairing_request", "pairing probe is invalid", 400);
  }
  const bootstrap = validateMobilePairingBootstrap(input.bootstrap);
  if (!bootstrap) {
    return failure("invalid_pairing_bootstrap", "pairing bootstrap is invalid", 400);
  }
  const now = dependencies.clock.now();
  dependencies.repository.expirePairingState(now);
  const request = dependencies.repository.findPairingRequestById(input.requestId);
  if (request?.deviceId !== input.deviceId) {
    return failure("pairing_request_not_found", "pairing request was not found", 404);
  }
  const intent = dependencies.repository.findIntentById(request.intentId);
  const codeHash = hashMobilePairingCode(bootstrap.pairingCode);
  if (
    !intent ||
    bootstrap.intentId !== request.intentId ||
    !mobilePairingCodeHashMatches(intent.codeHash, codeHash) ||
    intent.gatewayId !== bootstrap.gateway.id ||
    intent.gatewayFingerprint !== bootstrap.gateway.keyFingerprint ||
    intent.expiresAt !== bootstrap.expiresAt ||
    canonicalJson(intent.gatewayPublicBundle) !==
      canonicalJson(bootstrap.gateway.publicBundle) ||
    canonicalJson(intent.routes) !== canonicalJson(bootstrap.routes)
  ) {
    return failure("invalid_pairing_bootstrap", "pairing bootstrap does not match", 400);
  }
  const device = dependencies.repository.findDeviceById(request.deviceId);
  const status =
    request.status === "approved" && device?.status === "revoked"
      ? "revoked"
      : request.status === "pending_owner_confirmation"
        ? intent.expiresAt <= now
          ? "expired"
          : "pending"
        : request.status;
  const decidedAt =
    status === "revoked"
      ? device?.revokedAt ?? request.decidedAt
      : request.decidedAt;
  const bootstrapDigest = mobilePairingBootstrapDigest(bootstrap);
  if (status !== "approved") {
    return identityOk({
      requestId: request.id,
      status,
      deviceId: request.deviceId,
      keyFingerprint: request.deviceKeyFingerprint,
      deviceKeyEpoch: request.devicePublicBundle.keyEpoch,
      bootstrapDigest,
      ...(decidedAt !== null ? { decidedAt } : {}),
    });
  }
  const active = dependencies.repository.listActiveGrants(request.deviceId, request.userId);
  const approvedGrants = active.map(({ capability, resource, constraints }) => ({
    capability,
    resource,
    constraints: constraints ?? {},
  }));
  const grantRevision = active.reduce(
    (maximum, grant) => Math.max(maximum, grant.grantRevision),
    0,
  );
  if (grantRevision <= 0) {
    return failure("pairing_request_not_found", "approved mobile grants were not found", 404);
  }
  return identityOk({
    requestId: request.id,
    status: "approved",
    deviceId: request.deviceId,
    keyFingerprint: request.deviceKeyFingerprint,
    deviceKeyEpoch: request.devicePublicBundle.keyEpoch,
    bootstrapDigest,
    approvedGrants,
    approvedRoutes: intent.routes,
    grantRevision,
    capabilitySetDigest: mobileGrantSetDigest(approvedGrants),
    ...(decidedAt !== null ? { decidedAt } : {}),
  });
}
