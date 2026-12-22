import type { AccessMetadataTrail, AuditTrail, AuditAppendInput } from "./audit.js";
import type { PushCredentialStore } from "./pushStore.js";
import type { TokenBucketRateLimiter } from "./rateLimiter.js";
import type {
  PublicRetentionPolicy,
  RetentionReport,
  StoredDevice,
  StoredJoinCredential,
  StoredPushCredential,
  StoredRoute,
} from "./types.js";

export interface RetentionStore {
  readonly retention: PublicRetentionPolicy;
  readonly devices: Map<string, StoredDevice>;
  readonly routes: Map<string, StoredRoute>;
  readonly credentials: Map<string, StoredJoinCredential>;
  readonly pushCredentials: Map<string, StoredPushCredential>;
  readonly credentialsByRoute: Map<string, string[]>;
  readonly routeIdsByAccount: Map<string, Set<string>>;
  readonly routeIdsByDevice: Map<string, Set<string>>;
  readonly deviceIdsByAccount: Map<string, Set<string>>;
  readonly audit: AuditTrail;
  readonly access: AccessMetadataTrail;
  readonly ipJoinLimiter: TokenBucketRateLimiter;
  readonly accountJoinLimiters: Map<string, TokenBucketRateLimiter>;
  readonly credentialIssueLimiters: Map<string, TokenBucketRateLimiter>;
  readonly pushStore: PushCredentialStore;
  readonly appendAudit: (input: AuditAppendInput) => void;
}

export function pruneRouteCredentials(
  credentials: Map<string, StoredJoinCredential>,
  credentialsByRoute: Map<string, string[]>,
  routeId: string,
  now: number,
  retentionMs: number,
): number {
  const ids = credentialsByRoute.get(routeId);
  if (!ids) return 0;
  let pruned = 0;
  const retained: string[] = [];
  for (const id of ids) {
    const credential = credentials.get(id);
    if (!credential) continue;
    const base = Math.max(credential.expiresAt, credential.revokedAt ?? 0);
    if (now - base >= retentionMs) {
      credentials.delete(id);
      pruned += 1;
    } else {
      retained.push(id);
    }
  }
  if (retained.length === 0) credentialsByRoute.delete(routeId);
  else credentialsByRoute.set(routeId, retained);
  return pruned;
}

export function applyRetentionPass(store: RetentionStore, now: number): RetentionReport {
  const prunedAudit = store.audit.prune(now);
  const prunedAccessMetadata = store.access.prune(now);
  let prunedCredentials = 0;
  let prunedPushCredentials = 0;
  let prunedRoutes = 0;
  let prunedDevices = 0;

  for (const push of [...store.pushCredentials.values()]) {
    if (push.status !== "active") continue;
    const route = store.routes.get(push.routeId);
    const device = store.devices.get(push.deviceId);
    if (
      !route ||
      route.status !== "active" ||
      (route.expiresAt !== null && route.expiresAt <= now)
    ) {
      store.pushStore.invalidate(push, "route_revoked", now);
    } else if (!device || device.status !== "active") {
      store.pushStore.invalidate(push, "device_revoked", now);
    }
  }
  prunedPushCredentials += store.pushStore.pruneTombstones(
    now,
    store.retention.pushCredentialTombstoneRetentionMs,
  );
  for (const routeId of [...store.credentialsByRoute.keys()]) {
    prunedCredentials += pruneRouteCredentials(
      store.credentials,
      store.credentialsByRoute,
      routeId,
      now,
      store.retention.credentialTombstoneRetentionMs,
    );
  }
  for (const route of [...store.routes.values()]) {
    const base = route.revokedAt ?? route.expiresAt;
    if (base === null || now - base < store.retention.revokedResourceRetentionMs) continue;
    const referencedByPush = [...store.pushCredentials.values()].some(
      (push) => push.routeId === route.routeId,
    );
    if (referencedByPush) continue;
    for (const credentialId of store.credentialsByRoute.get(route.routeId) ?? []) {
      if (store.credentials.delete(credentialId)) prunedCredentials += 1;
    }
    store.credentialsByRoute.delete(route.routeId);
    store.routes.delete(route.routeId);
    store.routeIdsByAccount.get(route.accountId)?.delete(route.routeId);
    store.routeIdsByDevice.get(route.gatewayDeviceId)?.delete(route.routeId);
    store.routeIdsByDevice.get(route.mobileDeviceId)?.delete(route.routeId);
    prunedRoutes += 1;
  }
  for (const device of [...store.devices.values()]) {
    if (
      device.status !== "revoked" ||
      device.revokedAt === null ||
      now - device.revokedAt < store.retention.revokedResourceRetentionMs
    ) {
      continue;
    }
    if ((store.routeIdsByDevice.get(device.deviceId)?.size ?? 0) > 0) continue;
    const referencedByPush = [...store.pushCredentials.values()].some(
      (push) => push.deviceId === device.deviceId,
    );
    if (referencedByPush) continue;
    store.devices.delete(device.deviceId);
    store.deviceIdsByAccount.get(device.accountId)?.delete(device.deviceId);
    prunedDevices += 1;
  }
  store.ipJoinLimiter.pruneExpired(now);
  for (const limiter of store.accountJoinLimiters.values()) limiter.pruneExpired(now);
  for (const limiter of store.credentialIssueLimiters.values()) limiter.pruneExpired(now);
  store.appendAudit({
    timestamp: now,
    accountId: null,
    actor: "system",
    action: "retention_run",
    result: "success",
    resourceType: "retention",
    resourceRef: null,
    reason: `pruned:${prunedAudit + prunedAccessMetadata + prunedCredentials + prunedPushCredentials + prunedRoutes + prunedDevices}`,
  });
  return Object.freeze({
    at: now,
    prunedAudit,
    prunedAccessMetadata,
    prunedCredentials,
    prunedPushCredentials,
    prunedRoutes,
    prunedDevices,
  });
}
