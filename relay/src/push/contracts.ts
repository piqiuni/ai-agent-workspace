export const PUSH_ENVELOPE_VERSION = 1 as const;
export const MAX_PUSH_TOKEN_LENGTH = 4096;
export const MIN_PUSH_TOKEN_LENGTH = 16;
export const MAX_OPAQUE_HANDLE_LENGTH = 128;
export const MIN_OPAQUE_HANDLE_LENGTH = 22;

const OPAQUE_ID = /^[A-Za-z0-9_-]{22,128}$/;
const DOMAIN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,159}$/;

export type PushPlatform = "ios" | "android";
export type PushProviderName = "apns" | "fcm";

/**
 * This is the entire provider-visible payload. It intentionally contains no
 * event kind, host, session, title, command, path, prompt or provider identity.
 */
export interface OpaquePushEnvelope {
  readonly v: typeof PUSH_ENVELOPE_VERSION;
  readonly deliveryId: string;
  readonly targetHandle: string;
}

export interface PushDelivery {
  readonly deviceId: string;
  readonly gatewayId: string;
  readonly platform: PushPlatform;
  readonly routeId: string;
  readonly deliveryId: string;
  readonly targetHandle: string;
  readonly expiresAt: number;
}

export interface PushTokenRegistration {
  readonly deviceId: string;
  readonly gatewayId: string;
  readonly platform: PushPlatform;
  readonly routeId: string;
  readonly token: string;
}

export type PushConfigurationErrorCode =
  | "invalid_platform"
  | "invalid_device_id"
  | "invalid_gateway_id"
  | "invalid_route_id"
  | "invalid_delivery_id"
  | "invalid_target_handle"
  | "invalid_expiry"
  | "invalid_token";

export class PushConfigurationError extends Error {
  constructor(readonly code: PushConfigurationErrorCode, message: string) {
    super(message);
    this.name = "PushConfigurationError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export function isPushPlatform(value: unknown): value is PushPlatform {
  return value === "ios" || value === "android";
}

export function isPushProviderName(value: unknown): value is PushProviderName {
  return value === "apns" || value === "fcm";
}

export function isOpaquePushIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= MIN_OPAQUE_HANDLE_LENGTH &&
    value.length <= MAX_OPAQUE_HANDLE_LENGTH &&
    OPAQUE_ID.test(value)
  );
}

export function isDomainIdentifier(value: unknown): value is string {
  return typeof value === "string" && DOMAIN_ID.test(value);
}

export function isPushToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= MIN_PUSH_TOKEN_LENGTH &&
    value.length <= MAX_PUSH_TOKEN_LENGTH &&
    /^[\x21-\x7e]+$/.test(value)
  );
}

export function isValidDeliveryExpiry(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= Number.MAX_SAFE_INTEGER
  );
}

export function validateOpaquePushEnvelope(value: unknown): OpaquePushEnvelope {
  if (
    !isRecord(value) ||
    !exactKeys(value, ["v", "deliveryId", "targetHandle"]) ||
    value.v !== PUSH_ENVELOPE_VERSION ||
    !isOpaquePushIdentifier(value.deliveryId) ||
    !isOpaquePushIdentifier(value.targetHandle)
  ) {
    throw new PushConfigurationError("invalid_delivery_id", "Push envelope is invalid");
  }
  return Object.freeze({
    v: PUSH_ENVELOPE_VERSION,
    deliveryId: value.deliveryId,
    targetHandle: value.targetHandle,
  });
}

export function buildOpaquePushEnvelope(input: {
  readonly deliveryId: string;
  readonly targetHandle: string;
}): OpaquePushEnvelope {
  return validateOpaquePushEnvelope({
    v: PUSH_ENVELOPE_VERSION,
    deliveryId: input.deliveryId,
    targetHandle: input.targetHandle,
  });
}

export function validatePushDelivery(
  value: unknown,
  now: number,
): PushDelivery {
  if (!isRecord(value)) {
    throw new PushConfigurationError("invalid_device_id", "Push delivery must be an object");
  }
  if (!isDomainIdentifier(value.deviceId)) {
    throw new PushConfigurationError("invalid_device_id", "deviceId is invalid");
  }
  if (!isDomainIdentifier(value.gatewayId)) {
    throw new PushConfigurationError("invalid_gateway_id", "gatewayId is invalid");
  }
  if (!isDomainIdentifier(value.routeId)) {
    throw new PushConfigurationError("invalid_route_id", "routeId is invalid");
  }
  if (!isPushPlatform(value.platform)) {
    throw new PushConfigurationError("invalid_platform", "platform is invalid");
  }
  if (!isOpaquePushIdentifier(value.deliveryId)) {
    throw new PushConfigurationError("invalid_delivery_id", "deliveryId is invalid");
  }
  if (!isOpaquePushIdentifier(value.targetHandle)) {
    throw new PushConfigurationError("invalid_target_handle", "targetHandle is invalid");
  }
  if (!Number.isSafeInteger(now)) {
    throw new PushConfigurationError("invalid_expiry", "now must be an integer");
  }
  if (!isValidDeliveryExpiry(value.expiresAt)) {
    throw new PushConfigurationError("invalid_expiry", "expiresAt is invalid");
  }
  return Object.freeze({
    deviceId: value.deviceId,
    gatewayId: value.gatewayId,
    platform: value.platform,
    routeId: value.routeId,
    deliveryId: value.deliveryId,
    targetHandle: value.targetHandle,
    expiresAt: value.expiresAt,
  });
}

export function validatePushTokenRegistration(
  value: PushTokenRegistration,
): PushTokenRegistration {
  if (!isDomainIdentifier(value.deviceId)) {
    throw new PushConfigurationError("invalid_device_id", "deviceId is invalid");
  }
  if (!isDomainIdentifier(value.gatewayId)) {
    throw new PushConfigurationError("invalid_gateway_id", "gatewayId is invalid");
  }
  if (!isDomainIdentifier(value.routeId)) {
    throw new PushConfigurationError("invalid_route_id", "routeId is invalid");
  }
  if (!isPushPlatform(value.platform)) {
    throw new PushConfigurationError("invalid_platform", "platform is invalid");
  }
  if (!isPushToken(value.token)) {
    throw new PushConfigurationError("invalid_token", "Push token is invalid");
  }
  return value;
}
