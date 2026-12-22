import { AccessMetadataTrail, AuditTrail } from "./audit.js";
import {
  PUBLIC_RELAY_STATE_VERSION,
  type ControlPlaneMetricsSnapshot,
  type JoinCounters,
  type PublicRetentionPolicy,
  type PublicRelayStateSnapshot,
  type StoredAccount,
  type StoredDevice,
  type StoredJoinCredential,
  type StoredPushCredential,
  type StoredRoute,
} from "./types.js";

export interface SnapshotSource {
  readonly exportedAt: number;
  readonly accounts: ReadonlyMap<string, StoredAccount>;
  readonly devices: ReadonlyMap<string, StoredDevice>;
  readonly routes: ReadonlyMap<string, StoredRoute>;
  readonly credentials: ReadonlyMap<string, StoredJoinCredential>;
  readonly pushCredentials: ReadonlyMap<string, StoredPushCredential>;
  readonly audit: AuditTrail;
  readonly access: AccessMetadataTrail;
}

export interface HydratedControlState {
  readonly accounts: Map<string, StoredAccount>;
  readonly devices: Map<string, StoredDevice>;
  readonly routes: Map<string, StoredRoute>;
  readonly credentials: Map<string, StoredJoinCredential>;
  readonly pushCredentials: Map<string, StoredPushCredential>;
  readonly credentialsByRoute: Map<string, string[]>;
  readonly deviceIdsByAccount: Map<string, Set<string>>;
  readonly routeIdsByAccount: Map<string, Set<string>>;
  readonly routeIdsByDevice: Map<string, Set<string>>;
  readonly audit: AuditTrail;
  readonly access: AccessMetadataTrail;
}

export interface MetricsSource extends SnapshotSource {
  readonly now: number;
  readonly joins: JoinCounters;
  readonly joinIpLimiterKeys: number;
  readonly retention: {
    readonly runs: number;
    readonly prunedAudit: number;
    readonly prunedAccessMetadata: number;
    readonly prunedCredentials: number;
    readonly prunedPushCredentials: number;
    readonly prunedRoutes: number;
    readonly prunedDevices: number;
  };
  readonly persistenceFailures: number;
}

export function buildPublicRelaySnapshot(source: SnapshotSource): PublicRelayStateSnapshot {
  const accounts = [...source.accounts.values()]
    .map((account) => Object.freeze({ ...account, quotas: Object.freeze({ ...account.quotas }) }))
    .sort((left, right) => left.accountId.localeCompare(right.accountId));
  const devices = [...source.devices.values()]
    .map((device) => Object.freeze({ ...device }))
    .sort((left, right) => left.deviceId.localeCompare(right.deviceId));
  const routes = [...source.routes.values()]
    .map((route) => Object.freeze({ ...route }))
    .sort((left, right) => left.routeId.localeCompare(right.routeId));
  const credentials = [...source.credentials.values()]
    .map((credential) => Object.freeze({ ...credential }))
    .sort((left, right) => left.credentialId.localeCompare(right.credentialId));
  const pushCredentials = [...source.pushCredentials.values()]
    .map((push) =>
      Object.freeze({ ...push, tokenCiphertext: Object.freeze({ ...push.tokenCiphertext }) }),
    )
    .sort((left, right) => left.credentialId.localeCompare(right.credentialId));
  return Object.freeze({
    schemaVersion: PUBLIC_RELAY_STATE_VERSION,
    exportedAt: source.exportedAt,
    accounts: Object.freeze(accounts),
    devices: Object.freeze(devices),
    routes: Object.freeze(routes),
    credentials: Object.freeze(credentials),
    pushCredentials: Object.freeze(pushCredentials),
    audit: source.audit.exportEntries(),
    accessMetadata: source.access.exportEntries(),
  });
}

export function hydrateControlState(
  snapshot: PublicRelayStateSnapshot,
  retention: PublicRetentionPolicy,
): HydratedControlState {
  const accounts = new Map(snapshot.accounts.map((account) => [account.accountId, account]));
  const devices = new Map(snapshot.devices.map((device) => [device.deviceId, device]));
  const routes = new Map(snapshot.routes.map((route) => [route.routeId, route]));
  const credentials = new Map(
    snapshot.credentials.map((credential) => [credential.credentialId, credential]),
  );
  const pushCredentials = new Map(
    snapshot.pushCredentials.map((push) => [
      `${push.accountId}\0${push.deviceId}\0${push.platform}`,
      push,
    ]),
  );
  const credentialsByRoute = new Map<string, string[]>();
  const deviceIdsByAccount = new Map<string, Set<string>>();
  const routeIdsByAccount = new Map<string, Set<string>>();
  const routeIdsByDevice = new Map<string, Set<string>>();
  for (const accountId of accounts.keys()) {
    deviceIdsByAccount.set(accountId, new Set());
    routeIdsByAccount.set(accountId, new Set());
  }
  for (const device of devices.values()) {
    deviceIdsByAccount.get(device.accountId)?.add(device.deviceId);
    if (!routeIdsByDevice.has(device.deviceId)) routeIdsByDevice.set(device.deviceId, new Set());
  }
  for (const route of routes.values()) {
    routeIdsByAccount.get(route.accountId)?.add(route.routeId);
    routeIdsByDevice.get(route.gatewayDeviceId)?.add(route.routeId);
    routeIdsByDevice.get(route.mobileDeviceId)?.add(route.routeId);
    if (!credentialsByRoute.has(route.routeId)) credentialsByRoute.set(route.routeId, []);
  }
  for (const credential of credentials.values()) {
    const list = credentialsByRoute.get(credential.routeId);
    if (list) list.push(credential.credentialId);
    else credentialsByRoute.set(credential.routeId, [credential.credentialId]);
  }
  return {
    accounts,
    devices,
    routes,
    credentials,
    pushCredentials,
    credentialsByRoute,
    deviceIdsByAccount,
    routeIdsByAccount,
    routeIdsByDevice,
    audit: new AuditTrail(
      retention.auditRetentionMs,
      retention.maxAuditEntries,
      snapshot.audit,
    ),
    access: new AccessMetadataTrail(
      retention.maxAccessMetadataEntries,
      snapshot.accessMetadata,
    ),
  };
}

export function buildControlMetrics(source: MetricsSource): ControlPlaneMetricsSnapshot {
  const accounts = { total: 0, active: 0, suspended: 0, revoked: 0 };
  for (const account of source.accounts.values()) {
    accounts.total += 1;
    accounts[account.status] += 1;
  }
  const devices = { total: 0, active: 0, revoked: 0 };
  for (const device of source.devices.values()) {
    devices.total += 1;
    devices[device.status] += 1;
  }
  const routes = { total: 0, active: 0, expired: 0, revoked: 0 };
  for (const route of source.routes.values()) {
    routes.total += 1;
    if (route.status === "revoked") routes.revoked += 1;
    else if (route.expiresAt !== null && route.expiresAt <= source.now) routes.expired += 1;
    else routes.active += 1;
  }
  const credentials = { total: 0, active: 0, used: 0, expired: 0, revoked: 0 };
  for (const credential of source.credentials.values()) {
    credentials.total += 1;
    if (credential.revokedAt !== null) credentials.revoked += 1;
    else if (credential.expiresAt <= source.now) credentials.expired += 1;
    else if (credential.usedAt !== null) credentials.used += 1;
    else credentials.active += 1;
  }
  const pushCredentials = { total: 0, active: 0, invalid: 0, revoked: 0 };
  for (const push of source.pushCredentials.values()) {
    pushCredentials.total += 1;
    pushCredentials[push.status] += 1;
  }
  return Object.freeze({
    generatedAt: source.now,
    accounts: Object.freeze(accounts),
    devices: Object.freeze(devices),
    routes: Object.freeze(routes),
    credentials: Object.freeze(credentials),
    pushCredentials: Object.freeze(pushCredentials),
    storage: Object.freeze({
      auditEntries: source.audit.size(),
      accessMetadataEntries: source.access.size(),
      joinIpLimiterKeys: source.joinIpLimiterKeys,
    }),
    joins: source.joins,
    retention: Object.freeze({
      runs: source.retention.runs,
      prunedAudit: source.retention.prunedAudit,
      prunedAccessMetadata: source.retention.prunedAccessMetadata,
      prunedCredentials: source.retention.prunedCredentials,
      prunedPushCredentials: source.retention.prunedPushCredentials,
      prunedRoutes: source.retention.prunedRoutes,
      prunedDevices: source.retention.prunedDevices,
    }),
    persistenceFailures: source.persistenceFailures,
  });
}
