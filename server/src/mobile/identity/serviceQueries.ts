import { grantAllowsAt, isMobileCapability, normalizeMobileResource } from "./capabilities.js";
import type {
  MobileIdentityClock,
  MobileIdentityRepository,
} from "./repository.js";
import {
  deviceView,
  failure,
  pendingPairingRequestViews,
  validObjectId,
  type ApprovedMobileDeviceView,
  type AuthorizedMobileGrantView,
  type AuthorizeMobileGrantInput,
  type MobilePairingRequestView,
} from "./serviceSupport.js";
import type { MobileAuthContext } from "../protocol/types.js";
import {
  identityOk,
  type MobileCapability,
  type MobileIdentityResult,
} from "./types.js";

export function authorizeRepositoryGrant(
  repository: MobileIdentityRepository,
  clock: MobileIdentityClock,
  featureEnabled: () => boolean,
  input: AuthorizeMobileGrantInput,
): MobileIdentityResult<AuthorizedMobileGrantView> {
  if (!featureEnabled()) {
    return failure("feature_disabled", "mobile identity is disabled", 404);
  }
  const resource = normalizeMobileResource(input.resource);
  if (!validObjectId(input.userId) || !isMobileCapability(input.capability) || !resource) {
    return failure("authorization_denied", "mobile authorization was denied", 403);
  }
  const device = repository.findDeviceById(input.deviceId);
  if (!device || device.userId !== input.userId || device.status !== "active") {
    return failure("authorization_denied", "mobile authorization was denied", 403);
  }
  const now = clock.now();
  const grant = repository.listActiveGrants(device.id, input.userId).find((candidate) =>
    grantAllowsAt(candidate, input.capability as MobileCapability, resource, now));
  if (!grant) {
    return failure("authorization_denied", "mobile authorization was denied", 403);
  }
  return identityOk({
    deviceId: device.id,
    grantId: grant.id,
    capability: input.capability as MobileCapability,
    resource,
    constraints: grant.constraints,
    grantRevision: grant.grantRevision,
  });
}

export function listRepositoryAudit(
  repository: MobileIdentityRepository,
  featureEnabled: () => boolean,
  userId: string,
  limit = 100,
): MobileIdentityResult<ReturnType<MobileIdentityRepository["listAudit"]>> {
  if (!featureEnabled()) {
    return failure("feature_disabled", "mobile identity is disabled", 404);
  }
  if (!validObjectId(userId)) {
    return failure("invalid_pairing_request", "owner id is invalid", 400);
  }
  return identityOk(repository.listAudit(userId, limit));
}

export function resolveMobileDeviceAuth(
  repository: MobileIdentityRepository,
  userId: string,
  deviceId: string,
): MobileAuthContext | null {
  if (!validObjectId(userId)) return null;
  const device = repository.findDeviceById(deviceId);
  if (!device || device.userId !== userId || device.status !== "active") return null;
  const grants = repository.listActiveGrants(deviceId, userId);
  if (grants.length === 0) return null;
  const grantRevision = grants.reduce(
    (maximum, grant) => Math.max(maximum, grant.grantRevision),
    0,
  );
  return Object.freeze({
    userId,
    deviceId,
    grantRevision: String(grantRevision),
    grants: Object.freeze([...new Set(grants.map((grant) => grant.capability))]),
    grantScopes: Object.freeze(
      grants.map((grant) =>
        Object.freeze({
          capability: grant.capability,
          resource: Object.freeze({
            kind: grant.resource.kind,
            id: grant.resource.id,
          }),
          constraints: Object.freeze({ ...grant.constraints }),
        }),
      ),
    ),
  });
}

export function listPendingRepositoryRequests(
  repository: MobileIdentityRepository,
  clock: MobileIdentityClock,
  featureEnabled: () => boolean,
  userId: string,
  limit: number,
  gatewayHttpPort: number,
): MobileIdentityResult<MobilePairingRequestView[]> {
  if (!featureEnabled()) {
    return failure("feature_disabled", "mobile identity is disabled", 404);
  }
  if (!validObjectId(userId)) {
    return failure("invalid_pairing_request", "owner id is invalid", 400);
  }
  const now = clock.now();
  repository.expirePairingState(now, userId);
  const requests = repository.listPendingPairingRequests(userId, now, limit);
  return pendingPairingRequestViews(repository, requests, gatewayHttpPort);
}

export function listApprovedDevices(
  repository: MobileIdentityRepository,
  featureEnabled: () => boolean,
  userId: string,
): MobileIdentityResult<ApprovedMobileDeviceView[]> {
  if (!featureEnabled()) {
    return failure("feature_disabled", "mobile identity is disabled", 404);
  }
  if (!validObjectId(userId)) {
    return failure("invalid_pairing_request", "owner id is invalid", 400);
  }
  return identityOk(
    repository.listDevicesForUser(userId)
      .map((device) => deviceView(device, repository.listActiveGrants(device.id, userId))),
  );
}
