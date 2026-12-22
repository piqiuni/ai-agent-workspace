import { isValidRelayRouteId, type RelayPeerRole } from "../protocol.js";
import { validateEncryptedSecret } from "./secretBox.js";
import {
  PUBLIC_RELAY_STATE_VERSION,
  type AccessMetadataRecord,
  type AccountStatus,
  type AuditActor,
  type AuditAction,
  type AuditEntry,
  type AuditResult,
  type CredentialRevokedReason,
  type DeviceKind,
  type DeviceStatus,
  type JoinDenyReason,
  type PublicAccountQuotas,
  type PublicRelayStateSnapshot,
  type PushCredentialInvalidationReason,
  type PushCredentialStatus,
  type PushPlatform,
  type RouteStatus,
  type StoredAccount,
  type StoredDevice,
  type StoredJoinCredential,
  type StoredPushCredential,
  type StoredRoute,
} from "./types.js";
import {
  deviceIdMatchesKind,
  isPushPlatform,
  isRecord,
  isSha256Hex,
  isValidAccountId,
  isValidCredentialId,
  isValidPushCredentialId,
  resolveAccountQuotas,
} from "./validation.js";

const MAX_SNAPSHOT_RECORDS = 2_000_000;
const UNSAFE_TEXT = /[\u0000-\u001f\u007f]/;
const HEX_REF = /^[a-f0-9]{8,64}$/;
const AUDIT_ID = /^aud_[A-Za-z0-9_-]{12,64}$/;
const ACCOUNT_STATUSES: ReadonlySet<string> = new Set(["active", "suspended", "revoked"]);
const DEVICE_STATUSES: ReadonlySet<string> = new Set(["active", "revoked"]);
const ROUTE_STATUSES: ReadonlySet<string> = new Set(["active", "revoked"]);
const PUSH_STATUSES: ReadonlySet<string> = new Set(["active", "invalid", "revoked"]);
const AUDIT_ACTORS: ReadonlySet<string> = new Set(["account", "ops", "relay", "system"]);
const AUDIT_RESULTS: ReadonlySet<string> = new Set(["denied", "failure", "success"]);
const AUDIT_ACTIONS: ReadonlySet<string> = new Set([
  "account_created",
  "account_resumed",
  "account_revoked",
  "account_suspended",
  "account_token_rotated",
  "credential_issued",
  "credential_revoked",
  "credential_rotated",
  "device_key_epoch_rotated",
  "device_registered",
  "device_revoked",
  "ops_admin_access",
  "push_credential_invalidated",
  "push_credential_registered",
  "push_credential_rotated",
  "retention_run",
  "route_registered",
  "route_revoked",
]);
const CREDENTIAL_REVOKED_REASONS: ReadonlySet<string> = new Set([
  "account_action",
  "device_revoked",
  "key_rotated",
  "route_revoked",
  "rotated",
]);
const PUSH_INVALIDATION_REASONS: ReadonlySet<string> = new Set([
  "account_action",
  "device_revoked",
  "invalid_token",
  "key_rotated",
  "route_revoked",
]);
const JOIN_DENY_REASONS: ReadonlySet<string> = new Set([
  "invalid_request",
  "unknown_route",
  "account_inactive",
  "route_inactive",
  "device_inactive",
  "credential_invalid",
  "credential_expired",
  "credential_reused",
  "credential_revoked",
  "rate_limited",
  "internal_error",
]);

function fail(path: string, message: string): never {
  throw new Error(`state_snapshot_invalid:${path}:${message}`);
}

function exactObject(value: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(value)) fail(path, "must be an object");
  const actual = Object.keys(value);
  if (actual.length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    fail(path, "has unexpected or missing fields");
  }
  return value;
}

function nonNegativeInt(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail(path, "must be a non-negative integer");
  }
  return value;
}

function positiveInt(value: unknown, path: string): number {
  const parsed = nonNegativeInt(value, path);
  if (parsed < 1) fail(path, "must be a positive integer");
  return parsed;
}

function nullableTimestamp(value: unknown, path: string): number | null {
  return value === null ? null : nonNegativeInt(value, path);
}

function stringValue(
  value: unknown,
  path: string,
  minimum: number,
  maximum: number,
): string {
  if (
    typeof value !== "string" ||
    value.length < minimum ||
    value.length > maximum ||
    UNSAFE_TEXT.test(value) ||
    value.trim() !== value
  ) {
    fail(path, "must be a bounded string without control characters");
  }
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: ReadonlySet<string>, path: string): T {
  if (typeof value !== "string" || !allowed.has(value)) fail(path, "has an unsupported value");
  return value as T;
}

function arrayValue(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, "must be an array");
  return value;
}

function parseAccount(value: unknown, index: number): StoredAccount {
  const path = `accounts[${index}]`;
  const record = exactObject(value, path, [
    "accountId",
    "displayName",
    "status",
    "quotas",
    "adminTokenSha256",
    "createdAt",
    "updatedAt",
    "suspendedAt",
    "revokedAt",
  ]);
  if (!isValidAccountId(record.accountId)) fail(`${path}.accountId`, "is invalid");
  const displayName = stringValue(record.displayName, `${path}.displayName`, 1, 120);
  const status = oneOf<AccountStatus>(record.status, ACCOUNT_STATUSES, `${path}.status`);
  const quotaRecord = exactObject(record.quotas, `${path}.quotas`, [
    "maxDevices",
    "maxRoutes",
    "maxRoutesPerDevice",
    "maxJoinAttemptsPerWindow",
    "maxControlRequestsPerWindow",
    "maxCredentialIssuesPerWindow",
  ]);
  let quotas: PublicAccountQuotas;
  try {
    quotas = resolveAccountQuotas(quotaRecord as Partial<PublicAccountQuotas>);
  } catch {
    fail(`${path}.quotas`, "contains invalid limits");
  }
  if (!isSha256Hex(record.adminTokenSha256)) {
    fail(`${path}.adminTokenSha256`, "must be a SHA-256 digest");
  }
  const createdAt = nonNegativeInt(record.createdAt, `${path}.createdAt`);
  const updatedAt = nonNegativeInt(record.updatedAt, `${path}.updatedAt`);
  const suspendedAt = nullableTimestamp(record.suspendedAt, `${path}.suspendedAt`);
  const revokedAt = nullableTimestamp(record.revokedAt, `${path}.revokedAt`);
  if (updatedAt < createdAt) fail(`${path}.updatedAt`, "cannot precede createdAt");
  if (status === "active" && (suspendedAt !== null || revokedAt !== null)) {
    fail(path, "active account cannot carry suspension or revocation");
  }
  if (status === "suspended" && (suspendedAt === null || revokedAt !== null)) {
    fail(path, "suspended account timestamps are inconsistent");
  }
  if (status === "revoked" && revokedAt === null) {
    fail(path, "revoked account requires revokedAt");
  }
  return Object.freeze({
    accountId: record.accountId,
    displayName,
    status,
    quotas,
    adminTokenSha256: record.adminTokenSha256,
    createdAt,
    updatedAt,
    suspendedAt,
    revokedAt,
  });
}

function parseDevice(value: unknown, index: number): StoredDevice {
  const path = `devices[${index}]`;
  const record = exactObject(value, path, [
    "deviceId",
    "accountId",
    "kind",
    "displayName",
    "keyEpoch",
    "status",
    "createdAt",
    "updatedAt",
    "revokedAt",
  ]);
  if (!isValidAccountId(record.accountId)) fail(`${path}.accountId`, "is invalid");
  const kind = oneOf<DeviceKind>(record.kind, new Set(["gateway", "mobile"]), `${path}.kind`);
  if (
    typeof record.deviceId !== "string" ||
    !deviceIdMatchesKind(record.deviceId, kind)
  ) {
    fail(`${path}.deviceId`, "does not match its device kind");
  }
  const displayName = stringValue(record.displayName, `${path}.displayName`, 1, 120);
  const keyEpoch = positiveInt(record.keyEpoch, `${path}.keyEpoch`);
  if (keyEpoch > 2_147_483_647) fail(`${path}.keyEpoch`, "is out of range");
  const status = oneOf<DeviceStatus>(record.status, DEVICE_STATUSES, `${path}.status`);
  const createdAt = nonNegativeInt(record.createdAt, `${path}.createdAt`);
  const updatedAt = nonNegativeInt(record.updatedAt, `${path}.updatedAt`);
  const revokedAt = nullableTimestamp(record.revokedAt, `${path}.revokedAt`);
  if (updatedAt < createdAt) fail(`${path}.updatedAt`, "cannot precede createdAt");
  if ((status === "active") !== (revokedAt === null)) {
    fail(path, "device status and revokedAt are inconsistent");
  }
  return Object.freeze({
    deviceId: record.deviceId,
    accountId: record.accountId,
    kind,
    displayName,
    keyEpoch,
    status,
    createdAt,
    updatedAt,
    revokedAt,
  });
}

function parseRoute(value: unknown, index: number): StoredRoute {
  const path = `routes[${index}]`;
  const record = exactObject(value, path, [
    "routeId",
    "accountId",
    "gatewayDeviceId",
    "mobileDeviceId",
    "label",
    "status",
    "createdAt",
    "updatedAt",
    "expiresAt",
    "revokedAt",
  ]);
  if (!isValidAccountId(record.accountId)) fail(`${path}.accountId`, "is invalid");
  if (typeof record.routeId !== "string" || !isValidRelayRouteId(record.routeId)) {
    fail(`${path}.routeId`, "does not satisfy the Relay route contract");
  }
  if (
    typeof record.gatewayDeviceId !== "string" ||
    !deviceIdMatchesKind(record.gatewayDeviceId, "gateway")
  ) {
    fail(`${path}.gatewayDeviceId`, "is invalid");
  }
  if (
    typeof record.mobileDeviceId !== "string" ||
    !deviceIdMatchesKind(record.mobileDeviceId, "mobile")
  ) {
    fail(`${path}.mobileDeviceId`, "is invalid");
  }
  const label = stringValue(record.label, `${path}.label`, 1, 120);
  const status = oneOf<RouteStatus>(record.status, ROUTE_STATUSES, `${path}.status`);
  const createdAt = nonNegativeInt(record.createdAt, `${path}.createdAt`);
  const updatedAt = nonNegativeInt(record.updatedAt, `${path}.updatedAt`);
  const expiresAt = nullableTimestamp(record.expiresAt, `${path}.expiresAt`);
  const revokedAt = nullableTimestamp(record.revokedAt, `${path}.revokedAt`);
  if (updatedAt < createdAt) fail(`${path}.updatedAt`, "cannot precede createdAt");
  if (expiresAt !== null && expiresAt <= createdAt) {
    fail(`${path}.expiresAt`, "must be after createdAt");
  }
  if ((status === "active") !== (revokedAt === null)) {
    fail(path, "route status and revokedAt are inconsistent");
  }
  return Object.freeze({
    routeId: record.routeId,
    accountId: record.accountId,
    gatewayDeviceId: record.gatewayDeviceId,
    mobileDeviceId: record.mobileDeviceId,
    label,
    status,
    createdAt,
    updatedAt,
    expiresAt,
    revokedAt,
  });
}

function parseCredential(value: unknown, index: number): StoredJoinCredential {
  const path = `credentials[${index}]`;
  const record = exactObject(value, path, [
    "credentialId",
    "routeId",
    "accountId",
    "role",
    "deviceId",
    "tokenSha256",
    "createdAt",
    "expiresAt",
    "usedAt",
    "revokedAt",
    "revokedReason",
  ]);
  if (!isValidCredentialId(record.credentialId)) fail(`${path}.credentialId`, "is invalid");
  if (!isValidAccountId(record.accountId)) fail(`${path}.accountId`, "is invalid");
  if (typeof record.routeId !== "string" || !isValidRelayRouteId(record.routeId)) {
    fail(`${path}.routeId`, "is invalid");
  }
  const role = oneOf<RelayPeerRole>(record.role, new Set(["gateway", "mobile"]), `${path}.role`);
  const deviceKind: DeviceKind = role === "gateway" ? "gateway" : "mobile";
  if (
    typeof record.deviceId !== "string" ||
    !deviceIdMatchesKind(record.deviceId, deviceKind)
  ) {
    fail(`${path}.deviceId`, "does not match credential role");
  }
  if (!isSha256Hex(record.tokenSha256)) fail(`${path}.tokenSha256`, "must be a SHA-256 digest");
  const createdAt = nonNegativeInt(record.createdAt, `${path}.createdAt`);
  const expiresAt = nonNegativeInt(record.expiresAt, `${path}.expiresAt`);
  const usedAt = nullableTimestamp(record.usedAt, `${path}.usedAt`);
  const revokedAt = nullableTimestamp(record.revokedAt, `${path}.revokedAt`);
  const revokedReason =
    record.revokedReason === null
      ? null
      : oneOf<CredentialRevokedReason>(
          record.revokedReason,
          CREDENTIAL_REVOKED_REASONS,
          `${path}.revokedReason`,
        );
  if (expiresAt <= createdAt) fail(`${path}.expiresAt`, "must be after createdAt");
  if (usedAt !== null && (usedAt < createdAt || usedAt >= expiresAt)) {
    fail(`${path}.usedAt`, "is outside the credential lifetime");
  }
  if ((revokedAt === null) !== (revokedReason === null)) {
    fail(path, "revokedAt and revokedReason are inconsistent");
  }
  if (revokedAt !== null && revokedAt < createdAt) {
    fail(`${path}.revokedAt`, "cannot precede createdAt");
  }
  return Object.freeze({
    credentialId: record.credentialId,
    routeId: record.routeId,
    accountId: record.accountId,
    role,
    deviceId: record.deviceId,
    tokenSha256: record.tokenSha256,
    createdAt,
    expiresAt,
    usedAt,
    revokedAt,
    revokedReason,
  });
}

function parsePushCredential(value: unknown, index: number): StoredPushCredential {
  const path = `pushCredentials[${index}]`;
  const record = exactObject(value, path, [
    "credentialId",
    "accountId",
    "deviceId",
    "routeId",
    "platform",
    "revision",
    "status",
    "tokenFingerprint",
    "tokenHint",
    "tokenCiphertext",
    "createdAt",
    "updatedAt",
    "invalidatedAt",
    "invalidatedReason",
  ]);
  if (!isValidPushCredentialId(record.credentialId)) {
    fail(`${path}.credentialId`, "is invalid");
  }
  if (!isValidAccountId(record.accountId)) fail(`${path}.accountId`, "is invalid");
  if (
    typeof record.deviceId !== "string" ||
    !deviceIdMatchesKind(record.deviceId, "mobile")
  ) {
    fail(`${path}.deviceId`, "must be a mobile device identity");
  }
  if (typeof record.routeId !== "string" || !isValidRelayRouteId(record.routeId)) {
    fail(`${path}.routeId`, "is invalid");
  }
  const platform = record.platform;
  if (!isPushPlatform(platform)) fail(`${path}.platform`, "is unsupported");
  const revision = positiveInt(record.revision, `${path}.revision`);
  const status = oneOf<PushCredentialStatus>(record.status, PUSH_STATUSES, `${path}.status`);
  if (!isSha256Hex(record.tokenFingerprint)) {
    fail(`${path}.tokenFingerprint`, "must be a SHA-256 digest");
  }
  const tokenHint = stringValue(record.tokenHint, `${path}.tokenHint`, 1, 16);
  if (!validateEncryptedSecret(record.tokenCiphertext)) {
    fail(`${path}.tokenCiphertext`, "must be a valid AES-GCM envelope");
  }
  const tokenCiphertext = Object.freeze({ ...record.tokenCiphertext });
  const createdAt = nonNegativeInt(record.createdAt, `${path}.createdAt`);
  const updatedAt = nonNegativeInt(record.updatedAt, `${path}.updatedAt`);
  const invalidatedAt = nullableTimestamp(record.invalidatedAt, `${path}.invalidatedAt`);
  const invalidatedReason =
    record.invalidatedReason === null
      ? null
      : oneOf<PushCredentialInvalidationReason>(
          record.invalidatedReason,
          PUSH_INVALIDATION_REASONS,
          `${path}.invalidatedReason`,
        );
  if (updatedAt < createdAt) fail(`${path}.updatedAt`, "cannot precede createdAt");
  if ((status === "active") !== (invalidatedAt === null)) {
    fail(path, "push credential status and invalidatedAt are inconsistent");
  }
  if ((invalidatedAt === null) !== (invalidatedReason === null)) {
    fail(path, "push credential invalidation fields are inconsistent");
  }
  return Object.freeze({
    credentialId: record.credentialId,
    accountId: record.accountId,
    deviceId: record.deviceId,
    routeId: record.routeId,
    platform: platform as PushPlatform,
    revision,
    status,
    tokenFingerprint: record.tokenFingerprint,
    tokenHint,
    tokenCiphertext,
    createdAt,
    updatedAt,
    invalidatedAt,
    invalidatedReason,
  });
}

function parseAudit(value: unknown, index: number): AuditEntry {
  const path = `audit[${index}]`;
  const record = exactObject(value, path, [
    "id",
    "timestamp",
    "accountId",
    "actor",
    "action",
    "result",
    "resourceType",
    "resourceRef",
    "role",
    "platform",
    "reason",
  ]);
  if (typeof record.id !== "string" || !AUDIT_ID.test(record.id)) {
    fail(`${path}.id`, "is invalid");
  }
  const timestamp = nonNegativeInt(record.timestamp, `${path}.timestamp`);
  if (record.accountId !== null && !isValidAccountId(record.accountId)) {
    fail(`${path}.accountId`, "is invalid");
  }
  const actor = oneOf<AuditActor>(record.actor, AUDIT_ACTORS, `${path}.actor`);
  const action = oneOf<AuditAction>(record.action, AUDIT_ACTIONS, `${path}.action`);
  const result = oneOf<AuditResult>(record.result, AUDIT_RESULTS, `${path}.result`);
  const resourceType = stringValue(record.resourceType, `${path}.resourceType`, 1, 64);
  if (
    record.resourceRef !== null &&
    (typeof record.resourceRef !== "string" || !HEX_REF.test(record.resourceRef))
  ) {
    fail(`${path}.resourceRef`, "is invalid");
  }
  const role =
    record.role === null
      ? null
      : oneOf<RelayPeerRole>(record.role, new Set(["gateway", "mobile"]), `${path}.role`);
  const platform =
    record.platform === null
      ? null
      : (() => {
          if (!isPushPlatform(record.platform)) fail(`${path}.platform`, "is invalid");
          return record.platform;
        })();
  const reason =
    record.reason === null
      ? null
      : stringValue(record.reason, `${path}.reason`, 1, 120);
  return Object.freeze({
    id: record.id,
    timestamp,
    accountId: record.accountId as string | null,
    actor,
    action,
    result,
    resourceType,
    resourceRef: record.resourceRef as string | null,
    role,
    platform,
    reason,
  });
}

function parseAccessMetadata(value: unknown, index: number): AccessMetadataRecord {
  const path = `accessMetadata[${index}]`;
  const record = exactObject(value, path, [
    "timestamp",
    "expiresAt",
    "ipRef",
    "accountRef",
    "routeRef",
    "role",
    "outcome",
    "reason",
  ]);
  const timestamp = nonNegativeInt(record.timestamp, `${path}.timestamp`);
  const expiresAt = nonNegativeInt(record.expiresAt, `${path}.expiresAt`);
  if (expiresAt <= timestamp) fail(`${path}.expiresAt`, "must be after timestamp");
  if (typeof record.ipRef !== "string" || !HEX_REF.test(record.ipRef)) {
    fail(`${path}.ipRef`, "is invalid");
  }
  for (const field of ["accountRef", "routeRef"] as const) {
    const entry = record[field];
    if (entry !== null && (typeof entry !== "string" || !HEX_REF.test(entry))) {
      fail(`${path}.${field}`, "is invalid");
    }
  }
  const role = oneOf<RelayPeerRole>(record.role, new Set(["gateway", "mobile"]), `${path}.role`);
  const outcome = oneOf<"allowed" | "denied">(
    record.outcome,
    new Set(["allowed", "denied"]),
    `${path}.outcome`,
  );
  let reason: JoinDenyReason | null;
  if (record.reason === null) {
    reason = null;
  } else {
    reason = oneOf<JoinDenyReason>(record.reason, JOIN_DENY_REASONS, `${path}.reason`);
  }
  if ((outcome === "allowed") !== (reason === null)) {
    fail(path, "access outcome and reason are inconsistent");
  }
  return Object.freeze({
    timestamp,
    expiresAt,
    ipRef: record.ipRef,
    accountRef: record.accountRef as string | null,
    routeRef: record.routeRef as string | null,
    role,
    outcome,
    reason,
  });
}

export function validatePublicRelayState(value: unknown): PublicRelayStateSnapshot {
  const record = exactObject(value, "$", [
    "schemaVersion",
    "exportedAt",
    "accounts",
    "devices",
    "routes",
    "credentials",
    "pushCredentials",
    "audit",
    "accessMetadata",
  ]);
  if (record.schemaVersion !== PUBLIC_RELAY_STATE_VERSION) {
    fail("$.schemaVersion", "is unsupported");
  }
  const exportedAt = nonNegativeInt(record.exportedAt, "$.exportedAt");
  const accountsRaw = arrayValue(record.accounts, "$.accounts");
  const devicesRaw = arrayValue(record.devices, "$.devices");
  const routesRaw = arrayValue(record.routes, "$.routes");
  const credentialsRaw = arrayValue(record.credentials, "$.credentials");
  const pushRaw = arrayValue(record.pushCredentials, "$.pushCredentials");
  const auditRaw = arrayValue(record.audit, "$.audit");
  const accessRaw = arrayValue(record.accessMetadata, "$.accessMetadata");
  if (
    accountsRaw.length +
      devicesRaw.length +
      routesRaw.length +
      credentialsRaw.length +
      pushRaw.length +
      auditRaw.length +
      accessRaw.length >
    MAX_SNAPSHOT_RECORDS
  ) {
    fail("$", "exceeds the snapshot record ceiling");
  }

  const accounts = accountsRaw.map(parseAccount);
  const accountIds = new Set<string>();
  for (const account of accounts) {
    if (accountIds.has(account.accountId)) fail("$.accounts", "contains duplicate account IDs");
    accountIds.add(account.accountId);
  }

  const devices = devicesRaw.map(parseDevice);
  const deviceById = new Map<string, StoredDevice>();
  for (const device of devices) {
    if (deviceById.has(device.deviceId)) fail("$.devices", "contains duplicate device IDs");
    if (!accountIds.has(device.accountId)) fail("$.devices", "references an unknown account");
    deviceById.set(device.deviceId, device);
  }

  const routes = routesRaw.map(parseRoute);
  const routeById = new Map<string, StoredRoute>();
  for (const route of routes) {
    if (routeById.has(route.routeId)) fail("$.routes", "contains duplicate route IDs");
    if (!accountIds.has(route.accountId)) fail("$.routes", "references an unknown account");
    const gateway = deviceById.get(route.gatewayDeviceId);
    const mobile = deviceById.get(route.mobileDeviceId);
    if (
      !gateway ||
      gateway.accountId !== route.accountId ||
      gateway.kind !== "gateway"
    ) {
      fail("$.routes", "references an invalid gateway device");
    }
    if (!mobile || mobile.accountId !== route.accountId || mobile.kind !== "mobile") {
      fail("$.routes", "references an invalid mobile device");
    }
    if (route.gatewayDeviceId === route.mobileDeviceId) {
      fail("$.routes", "cannot pair a device with itself");
    }
    routeById.set(route.routeId, route);
  }

  const credentials = credentialsRaw.map(parseCredential);
  const credentialIds = new Set<string>();
  for (const credential of credentials) {
    if (credentialIds.has(credential.credentialId)) {
      fail("$.credentials", "contains duplicate credential IDs");
    }
    credentialIds.add(credential.credentialId);
    const route = routeById.get(credential.routeId);
    if (!route || route.accountId !== credential.accountId) {
      fail("$.credentials", "references an unknown or cross-tenant route");
    }
    const expectedDevice =
      credential.role === "gateway" ? route.gatewayDeviceId : route.mobileDeviceId;
    if (credential.deviceId !== expectedDevice) {
      fail("$.credentials", "device binding does not match its route role");
    }
  }

  const pushCredentials = pushRaw.map(parsePushCredential);
  const pushIds = new Set<string>();
  const pushKeys = new Set<string>();
  for (const push of pushCredentials) {
    if (pushIds.has(push.credentialId)) {
      fail("$.pushCredentials", "contains duplicate credential IDs");
    }
    pushIds.add(push.credentialId);
    const key = `${push.accountId}\0${push.deviceId}\0${push.platform}`;
    if (pushKeys.has(key)) fail("$.pushCredentials", "contains a duplicate device binding");
    pushKeys.add(key);
    const device = deviceById.get(push.deviceId);
    const route = routeById.get(push.routeId);
    if (
      !device ||
      device.accountId !== push.accountId ||
      device.kind !== "mobile" ||
      !route ||
      route.accountId !== push.accountId ||
      route.mobileDeviceId !== push.deviceId
    ) {
      fail("$.pushCredentials", "binding is invalid or cross-tenant");
    }
  }

  const audit = auditRaw.map(parseAudit);
  const auditIds = new Set<string>();
  for (const entry of audit) {
    if (auditIds.has(entry.id)) fail("$.audit", "contains duplicate audit IDs");
    auditIds.add(entry.id);
    if (entry.accountId !== null && !accountIds.has(entry.accountId)) {
      fail("$.audit", "references an unknown account");
    }
  }

  const accessMetadata = accessRaw.map(parseAccessMetadata);
  return Object.freeze({
    schemaVersion: PUBLIC_RELAY_STATE_VERSION,
    exportedAt,
    accounts: Object.freeze(accounts),
    devices: Object.freeze(devices),
    routes: Object.freeze(routes),
    credentials: Object.freeze(credentials),
    pushCredentials: Object.freeze(pushCredentials),
    audit: Object.freeze(audit),
    accessMetadata: Object.freeze(accessMetadata),
  });
}

export function stateSnapshotError(error: unknown): string {
  if (error instanceof Error && error.message.startsWith("state_snapshot_invalid:")) {
    return error.message.slice(0, 240);
  }
  return "state_snapshot_invalid";
}
