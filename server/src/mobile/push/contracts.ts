import { createHash } from "node:crypto";

export const ATTENTION_DEDUPE_VERSION = "sovrel-attention-dedupe-v1" as const;
export const DEFAULT_ATTENTION_TTL_MS = 15 * 60_000;
export const MAX_ATTENTION_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_DELIVERY_RETENTION_MS = 24 * 60 * 60_000;
export const DEFAULT_MAX_OUTBOX_EVENTS = 4_096;
export const DEFAULT_MAX_QUEUED_DELIVERIES_PER_DEVICE = 32;
export const DEFAULT_MAX_PUSH_ATTEMPTS = 3;

const DOMAIN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,159}$/;
const RESOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,239}$/;

export type PushPlatform = "ios" | "android";

export type AttentionSource =
  | { readonly kind: "approval"; readonly hostId: string; readonly requestId: string }
  | { readonly kind: "user_input"; readonly hostId: string; readonly requestId: string }
  | {
      readonly kind: "failure";
      readonly hostId: string;
      readonly sessionId: string;
      readonly turnId: string;
    }
  | {
      readonly kind: "completion";
      readonly hostId: string;
      readonly sessionId: string;
      readonly turnId: string;
    }
  | { readonly kind: "unknown"; readonly operationId: string };

export interface AttentionTargetRef {
  readonly kind: "inbox_item" | "session";
  readonly id: string;
}

export interface PushDirectoryTarget {
  readonly userId: string;
  readonly deviceId: string;
  readonly gatewayId: string;
  readonly platform: PushPlatform;
  readonly routeId: string;
}

export interface PushTargetDirectory {
  listTargets(gatewayId: string): readonly PushDirectoryTarget[];
}

/**
 * Gateway-to-Relay control payload. It contains only routing and opaque
 * handles; provider content fields have no representation in this contract.
 */
export interface GatewayPushDelivery {
  readonly deviceId: string;
  readonly gatewayId: string;
  readonly platform: PushPlatform;
  readonly routeId: string;
  readonly deliveryId: string;
  readonly targetHandle: string;
  readonly expiresAt: number;
}

export function isPushPlatform(value: unknown): value is PushPlatform {
  return value === "ios" || value === "android";
}

export function isDomainIdentifier(value: unknown): value is string {
  return typeof value === "string" && DOMAIN_ID.test(value);
}

export function isResourceIdentifier(value: unknown): value is string {
  return typeof value === "string" && RESOURCE_ID.test(value);
}

export function isPushDirectoryTarget(value: unknown): value is PushDirectoryTarget {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const target = value as Record<string, unknown>;
  return (
    isDomainIdentifier(target.userId) &&
    isDomainIdentifier(target.deviceId) &&
    isDomainIdentifier(target.gatewayId) &&
    isDomainIdentifier(target.routeId) &&
    isPushPlatform(target.platform)
  );
}

export function attentionDedupeKey(source: AttentionSource): string {
  let material: string;
  switch (source.kind) {
    case "approval":
    case "user_input": {
      if (!isDomainIdentifier(source.hostId) || !isDomainIdentifier(source.requestId)) {
        throw new TypeError("Attention source contains an invalid identifier");
      }
      material = `${source.kind}\0${source.hostId}\0${source.requestId}`;
      break;
    }
    case "failure":
    case "completion": {
      if (
        !isDomainIdentifier(source.hostId) ||
        !isDomainIdentifier(source.sessionId) ||
        !isResourceIdentifier(source.turnId)
      ) {
        throw new TypeError("Attention source contains an invalid identifier");
      }
      material = `${source.kind}\0${source.hostId}\0${source.sessionId}\0${source.turnId}`;
      break;
    }
    case "unknown": {
      if (!isDomainIdentifier(source.operationId)) {
        throw new TypeError("Attention source contains an invalid operationId");
      }
      material = `unknown\0${source.operationId}`;
      break;
    }
    default: {
      const exhaustive: never = source;
      return exhaustive;
    }
  }
  const digest = createHash("sha256")
    .update(`${ATTENTION_DEDUPE_VERSION}\0`)
    .update(material)
    .digest("base64url");
  return `attn:v1:${digest}`;
}

/**
 * Completion/failure bursts for one session are safe to coalesce. Approval,
 * user-input and unknown outcomes always remain individually addressable.
 */
export function defaultCoalesceGroup(source: AttentionSource): string | null {
  if (source.kind === "failure" || source.kind === "completion") {
    return `${source.kind}:${source.hostId}:${source.sessionId}`;
  }
  return null;
}
