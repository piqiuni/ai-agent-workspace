import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  RELAY_MAX_CREDENTIAL_BYTES,
  RELAY_MIN_CREDENTIAL_BYTES,
  isValidRelayRouteId,
  type RelayPeerRole,
} from "../protocol.js";
import {
  DEFAULT_ACCOUNT_QUOTAS,
  DEFAULT_PUBLIC_POLICY,
  DEFAULT_PUBLIC_RETENTION,
  MAX_DISPLAY_NAME_LENGTH,
  MAX_PUSH_TOKEN_LENGTH,
  MAX_ROUTE_LABEL_LENGTH,
  MAX_SECRET_KEY_BYTES,
  MIN_PUSH_TOKEN_LENGTH,
  MIN_SECRET_KEY_BYTES,
  PUBLIC_RELAY_ACCOUNT_TOKEN_DOMAIN,
  PUBLIC_RELAY_JOIN_CREDENTIAL_DOMAIN,
  PUBLIC_RELAY_OPS_TOKEN_DOMAIN,
  PUBLIC_RELAY_PUSH_TOKEN_DOMAIN,
  type DeviceKind,
  type PublicAccountQuotas,
  type PublicPolicyConfig,
  type PublicRetentionPolicy,
  type PushPlatform,
} from "./types.js";

const SHA256_HEX = /^[a-f0-9]{64}$/;
const ACCOUNT_ID = /^acct_[A-Za-z0-9_-]{12,64}$/;
const CREDENTIAL_ID = /^rc_[A-Za-z0-9_-]{16,64}$/;
const PUSH_CREDENTIAL_ID = /^pc_[A-Za-z0-9_-]{16,64}$/;
const GATEWAY_DEVICE_ID =
  /^gw:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MOBILE_DEVICE_ID =
  /^dev:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const PRINTABLE_SECRET = /^[\x21-\x7e]+$/;

export type PublicRelayErrorCode =
  | "account_inactive"
  | "account_token_invalid"
  | "capacity_exceeded"
  | "credential_invalid"
  | "credential_reused"
  | "credential_revoked"
  | "device_inactive"
  | "device_id_unavailable"
  | "forbidden"
  | "internal_error"
  | "invalid_request"
  | "method_not_allowed"
  | "not_found"
  | "payload_too_large"
  | "persistence_failed"
  | "push_unavailable"
  | "quota_exceeded"
  | "rate_limited"
  | "route_id_unavailable"
  | "route_inactive"
  | "service_unavailable"
  | "state_invalid"
  | "token_already_bound"
  | "unauthorized"
  | "unsupported_media_type";

export class PublicRelayError extends Error {
  readonly code: PublicRelayErrorCode;
  readonly httpStatus: number;
  readonly retryAfterMs: number | null;

  constructor(
    code: PublicRelayErrorCode,
    message: string,
    options: { readonly httpStatus?: number; readonly retryAfterMs?: number | null } = {},
  ) {
    super(message);
    this.name = "PublicRelayError";
    this.code = code;
    this.httpStatus = options.httpStatus ?? defaultHttpStatus(code);
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

function defaultHttpStatus(code: PublicRelayErrorCode): number {
  switch (code) {
    case "unauthorized":
    case "account_token_invalid":
      return 401;
    case "forbidden":
    case "account_inactive":
      return 403;
    case "not_found":
      return 404;
    case "capacity_exceeded":
    case "quota_exceeded":
    case "rate_limited":
      return 429;
    case "device_id_unavailable":
    case "route_id_unavailable":
    case "route_inactive":
    case "device_inactive":
    case "token_already_bound":
      return 409;
    case "payload_too_large":
      return 413;
    case "unsupported_media_type":
      return 415;
    case "method_not_allowed":
      return 405;
    case "push_unavailable":
    case "persistence_failed":
    case "service_unavailable":
      return 503;
    case "internal_error":
    case "state_invalid":
      return 500;
    default:
      return 400;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assertExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  path: string,
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new PublicRelayError("invalid_request", `${path}.${key} is not allowed`);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      throw new PublicRelayError("invalid_request", `${path}.${key} is required`);
    }
  }
}

export function isSafeInteger(
  value: unknown,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= minimum &&
    value <= maximum
  );
}

export function requireSafeInteger(
  value: unknown,
  field: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (!isSafeInteger(value, minimum, maximum)) {
    throw new PublicRelayError(
      "invalid_request",
      `${field} must be an integer from ${minimum} to ${maximum}`,
    );
  }
  return value;
}

export function requireBoundedString(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
): string {
  if (
    typeof value !== "string" ||
    value.length < minimum ||
    value.length > maximum ||
    CONTROL_CHARACTERS.test(value) ||
    value.trim() !== value
  ) {
    throw new PublicRelayError(
      "invalid_request",
      `${field} must be a bounded string without control characters`,
    );
  }
  return value;
}

export function validateDisplayName(value: unknown, field = "displayName"): string {
  return requireBoundedString(value, field, 1, MAX_DISPLAY_NAME_LENGTH);
}

export function validateRouteLabel(value: unknown): string {
  if (value === undefined) return "route";
  return requireBoundedString(value, "label", 1, MAX_ROUTE_LABEL_LENGTH);
}

export function validateKeyEpoch(value: unknown): number {
  return requireSafeInteger(value, "keyEpoch", 1, 2_147_483_647);
}

export function isPushPlatform(value: unknown): value is PushPlatform {
  return value === "ios" || value === "android";
}

export function validatePushPlatform(value: unknown): PushPlatform {
  if (!isPushPlatform(value)) {
    throw new PublicRelayError("invalid_request", "platform must be ios or android");
  }
  return value;
}

export function isPeerRole(value: unknown): value is RelayPeerRole {
  return value === "gateway" || value === "mobile";
}

export function validatePeerRole(value: unknown): RelayPeerRole {
  if (!isPeerRole(value)) {
    throw new PublicRelayError("invalid_request", "role must be gateway or mobile");
  }
  return value;
}

export function isDeviceKind(value: unknown): value is DeviceKind {
  return value === "gateway" || value === "mobile";
}

export function validateDeviceKind(value: unknown): DeviceKind {
  if (!isDeviceKind(value)) {
    throw new PublicRelayError("invalid_request", "kind must be gateway or mobile");
  }
  return value;
}

export function deviceIdMatchesKind(deviceId: string, kind: DeviceKind): boolean {
  return kind === "gateway" ? GATEWAY_DEVICE_ID.test(deviceId) : MOBILE_DEVICE_ID.test(deviceId);
}

export function validateDeviceId(value: unknown, kind: DeviceKind): string {
  if (typeof value !== "string" || !deviceIdMatchesKind(value, kind)) {
    throw new PublicRelayError("invalid_request", "deviceId does not match the ADR identity format");
  }
  return value;
}

export function validatePushToken(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < MIN_PUSH_TOKEN_LENGTH ||
    value.length > MAX_PUSH_TOKEN_LENGTH ||
    !PRINTABLE_SECRET.test(value)
  ) {
    throw new PublicRelayError("invalid_request", "push token is invalid");
  }
  return value;
}

export function isValidAccountId(value: unknown): value is string {
  return typeof value === "string" && ACCOUNT_ID.test(value);
}

export function isValidCredentialId(value: unknown): value is string {
  return typeof value === "string" && CREDENTIAL_ID.test(value);
}

export function isValidPushCredentialId(value: unknown): value is string {
  return typeof value === "string" && PUSH_CREDENTIAL_ID.test(value);
}

export function generateAccountId(): string {
  return `acct_${randomBytes(12).toString("base64url")}`;
}

export function generateCredentialId(): string {
  return `rc_${randomBytes(12).toString("base64url")}`;
}

export function generatePushCredentialId(): string {
  return `pc_${randomBytes(12).toString("base64url")}`;
}

export function generateRouteId(): string {
  return `rt_${randomBytes(18).toString("base64url")}`;
}

export function generateDeviceId(kind: DeviceKind): string {
  return `${kind === "gateway" ? "gw" : "dev"}:v1:${randomUUID()}`;
}

export function generateAdminToken(): string {
  return `rat_${randomBytes(32).toString("base64url")}`;
}

export function generateJoinToken(): string {
  return `rjc_${randomBytes(32).toString("base64url")}`;
}

export function validateRouteId(value: unknown): string {
  if (typeof value !== "string" || !isValidRelayRouteId(value)) {
    throw new PublicRelayError("invalid_request", "routeId does not satisfy the Relay route contract");
  }
  return value;
}

export function validateCredentialBytes(value: Buffer): boolean {
  return (
    value.byteLength >= RELAY_MIN_CREDENTIAL_BYTES &&
    value.byteLength <= RELAY_MAX_CREDENTIAL_BYTES
  );
}

export function validateSecretKey(
  value: Uint8Array,
  field: string,
  options: { readonly exact?: boolean } = {},
): Buffer {
  const key = Buffer.from(value);
  if (options.exact) {
    if (key.byteLength !== MIN_SECRET_KEY_BYTES) {
      throw new PublicRelayError("invalid_request", `${field} must contain exactly 32 bytes`);
    }
    return key;
  }
  if (key.byteLength < MIN_SECRET_KEY_BYTES || key.byteLength > MAX_SECRET_KEY_BYTES) {
    throw new PublicRelayError(
      "invalid_request",
      `${field} must contain ${MIN_SECRET_KEY_BYTES} to ${MAX_SECRET_KEY_BYTES} bytes`,
    );
  }
  return key;
}

export function deriveKey(rootKey: Uint8Array, domain: string): Buffer {
  return createHmac("sha256", rootKey).update(domain, "utf8").digest();
}

export function sha256DomainHex(domain: string, value: string): string {
  return createHash("sha256").update(domain, "utf8").update("\0", "utf8").update(value, "utf8").digest("hex");
}

export function hashAccountAdminToken(token: string): string {
  return sha256DomainHex(PUBLIC_RELAY_ACCOUNT_TOKEN_DOMAIN, token);
}

export function hashJoinCredential(token: string): string {
  return sha256DomainHex(PUBLIC_RELAY_JOIN_CREDENTIAL_DOMAIN, token);
}

export function hashJoinCredentialBytes(value: Uint8Array): string {
  return createHash("sha256")
    .update(PUBLIC_RELAY_JOIN_CREDENTIAL_DOMAIN, "utf8")
    .update("\0", "utf8")
    .update(value)
    .digest("hex");
}

export function hashPushToken(token: string): string {
  return sha256DomainHex(PUBLIC_RELAY_PUSH_TOKEN_DOMAIN, token);
}

export function hashOpsAdminToken(token: string): string {
  return sha256DomainHex(PUBLIC_RELAY_OPS_TOKEN_DOMAIN, token);
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

export function timingSafeHexEqual(expectedHex: string, actualHex: string): boolean {
  if (!SHA256_HEX.test(expectedHex) || !SHA256_HEX.test(actualHex)) return false;
  return timingSafeEqual(Buffer.from(expectedHex, "hex"), Buffer.from(actualHex, "hex"));
}

export function validatedRootKey(value: Uint8Array): Buffer {
  return validateSecretKey(value, "metadataHmacKey");
}

export function resolvePublicPolicy(input: Partial<PublicPolicyConfig> = {}): PublicPolicyConfig {
  if (!isRecord(input)) {
    throw new PublicRelayError("invalid_request", "policy must be an object");
  }
  const merged: Record<keyof PublicPolicyConfig, number> = {
    ...DEFAULT_PUBLIC_POLICY,
    ...(input as Partial<Record<keyof PublicPolicyConfig, number>>),
  };
  const limits: Record<keyof PublicPolicyConfig, readonly [number, number]> = {
    defaultCredentialTtlMs: [1, 3_600_000],
    maxCredentialTtlMs: [1, 3_600_000],
    maxActiveCredentialsPerRoute: [1, 64],
    maxCredentialRecordsPerRoute: [1, 1024],
    rateWindowMs: [1, 3_600_000],
    joinAttemptsPerIp: [1, 100_000],
    controlRequestsPerIp: [1, 100_000],
    maxInflightControlRequests: [1, 10_000],
    maxAccounts: [1, 1_000_000],
    maxRateLimiterKeys: [1, 1_000_000],
  };
  for (const key of Object.keys(limits) as Array<keyof PublicPolicyConfig>) {
    const [minimum, maximum] = limits[key];
    requireSafeInteger(merged[key], `policy.${key}`, minimum, maximum);
  }
  if (merged.defaultCredentialTtlMs > merged.maxCredentialTtlMs) {
    throw new PublicRelayError(
      "invalid_request",
      "policy.defaultCredentialTtlMs cannot exceed maxCredentialTtlMs",
    );
  }
  if (merged.maxActiveCredentialsPerRoute > merged.maxCredentialRecordsPerRoute) {
    throw new PublicRelayError(
      "invalid_request",
      "policy.maxActiveCredentialsPerRoute cannot exceed maxCredentialRecordsPerRoute",
    );
  }
  return Object.freeze(merged);
}

export function resolveRetentionPolicy(
  input: Partial<PublicRetentionPolicy> = {},
): PublicRetentionPolicy {
  if (!isRecord(input)) {
    throw new PublicRelayError("invalid_request", "retention must be an object");
  }
  const merged: Record<keyof PublicRetentionPolicy, number> = {
    ...DEFAULT_PUBLIC_RETENTION,
    ...(input as Partial<Record<keyof PublicRetentionPolicy, number>>),
  };
  const limits: Record<keyof PublicRetentionPolicy, readonly [number, number]> = {
    auditRetentionMs: [1, 10 * 365 * 24 * 60 * 60 * 1000],
    accessMetadataRetentionMs: [1, 10 * 365 * 24 * 60 * 60 * 1000],
    credentialTombstoneRetentionMs: [1, 10 * 365 * 24 * 60 * 60 * 1000],
    pushCredentialTombstoneRetentionMs: [1, 10 * 365 * 24 * 60 * 60 * 1000],
    revokedResourceRetentionMs: [1, 10 * 365 * 24 * 60 * 60 * 1000],
    maxAuditEntries: [1, 1_000_000],
    maxAccessMetadataEntries: [1, 1_000_000],
  };
  for (const key of Object.keys(limits) as Array<keyof PublicRetentionPolicy>) {
    const [minimum, maximum] = limits[key];
    requireSafeInteger(merged[key], `retention.${key}`, minimum, maximum);
  }
  return Object.freeze(merged);
}

export function resolveAccountQuotas(
  input: Partial<PublicAccountQuotas> | undefined,
): PublicAccountQuotas {
  if (input !== undefined && !isRecord(input)) {
    throw new PublicRelayError("invalid_request", "quotas must be an object");
  }
  const merged: Record<keyof PublicAccountQuotas, number> = {
    ...DEFAULT_ACCOUNT_QUOTAS,
    ...(input ?? {}),
  };
  const limits: Record<keyof PublicAccountQuotas, readonly [number, number]> = {
    maxDevices: [1, 10_000],
    maxRoutes: [1, 10_000],
    maxRoutesPerDevice: [1, 10_000],
    maxJoinAttemptsPerWindow: [1, 100_000],
    maxControlRequestsPerWindow: [1, 100_000],
    maxCredentialIssuesPerWindow: [1, 10_000],
  };
  for (const key of Object.keys(limits) as Array<keyof PublicAccountQuotas>) {
    const [minimum, maximum] = limits[key];
    requireSafeInteger(merged[key], `quotas.${key}`, minimum, maximum);
  }
  return Object.freeze(merged);
}

export function resolveCredentialTtl(
  options: { readonly ttlMs?: number } | undefined,
  policy: PublicPolicyConfig,
): number {
  if (options !== undefined && !isRecord(options)) {
    throw new PublicRelayError("invalid_request", "credential options must be an object");
  }
  const ttl = options?.ttlMs ?? policy.defaultCredentialTtlMs;
  return requireSafeInteger(ttl, "ttlMs", 1, policy.maxCredentialTtlMs);
}
