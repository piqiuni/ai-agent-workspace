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
export const PUSH_EVENT_CATEGORIES = [
  "approval",
  "user_input",
  "failure",
  "completion",
  "unknown",
] as const;
export type PushEventCategory = (typeof PUSH_EVENT_CATEGORIES)[number];

export const PUSH_PROVIDER_FORMATS = ["expo", "apns", "fcm"] as const;
export type PushProviderFormat = (typeof PUSH_PROVIDER_FORMATS)[number];

export const MAX_PUSH_PREVIEW_TITLE_LENGTH = 120;
export const MAX_PUSH_PREVIEW_BODY_LENGTH = 300;
export const MAX_PUSH_PREVIEW_METADATA_LENGTH = 240;

export interface PushNotificationPreview {
  readonly title?: string;
  readonly body?: string;
  readonly command?: string;
  readonly path?: string;
  readonly pluginId?: string;
  readonly pluginName?: string;
  readonly detail?: string;
}

export interface PushNotificationPrivacyPolicy {
  readonly hideNotificationPreviews?: boolean;
}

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
  readonly hideNotificationPreviews?: boolean;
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
  readonly hideNotificationPreviews: boolean;
}

export interface ExpoPushPayload {
  readonly provider: "expo";
  readonly title: string;
  readonly body: string;
  readonly data: Readonly<{
    readonly deliveryId: string;
    readonly targetHandle: string;
    readonly category: PushEventCategory;
    readonly previewsHidden: boolean;
    readonly command?: string;
    readonly path?: string;
    readonly pluginId?: string;
    readonly pluginName?: string;
    readonly detail?: string;
  }>;
}

export interface ApnsPushPayload {
  readonly provider: "apns";
  readonly aps: Readonly<{
    readonly alert: Readonly<{ readonly title: string; readonly body: string }>;
    readonly category: PushEventCategory;
    readonly "mutable-content": 0 | 1;
  }>;
  readonly data: Readonly<{
    readonly deliveryId: string;
    readonly targetHandle: string;
    readonly category: PushEventCategory;
    readonly previewsHidden: boolean;
    readonly command?: string;
    readonly path?: string;
    readonly pluginId?: string;
    readonly pluginName?: string;
    readonly detail?: string;
  }>;
}

export interface FcmPushPayload {
  readonly provider: "fcm";
  readonly notification: Readonly<{
    readonly title: string;
    readonly body: string;
  }>;
  readonly data: Readonly<Record<string, string>>;
}

export type ProviderPushPayload = ExpoPushPayload | ApnsPushPayload | FcmPushPayload;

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
  if (
    target.hideNotificationPreviews !== undefined &&
    typeof target.hideNotificationPreviews !== "boolean"
  ) {
    return false;
  }
  return (
    isDomainIdentifier(target.userId) &&
    isDomainIdentifier(target.deviceId) &&
    isDomainIdentifier(target.gatewayId) &&
    isDomainIdentifier(target.routeId) &&
    isPushPlatform(target.platform)
  );
}

export function isPushEventCategory(value: unknown): value is PushEventCategory {
  return (
    typeof value === "string" &&
    (PUSH_EVENT_CATEGORIES as readonly string[]).includes(value)
  );
}

export function genericPushNotificationText(category: PushEventCategory): {
  readonly title: string;
  readonly body: string;
} {
  switch (category) {
    case "approval":
      return Object.freeze({
        title: "Approval needed",
        body: "Open Sovrel to review this request.",
      });
    case "user_input":
      return Object.freeze({
        title: "Input needed",
        body: "Open Sovrel to respond.",
      });
    case "failure":
      return Object.freeze({
        title: "Task failed",
        body: "Open Sovrel to inspect status.",
      });
    case "completion":
      return Object.freeze({
        title: "Task completed",
        body: "Open Sovrel to view the update.",
      });
    case "unknown":
      return Object.freeze({
        title: "Attention needed",
        body: "Open Sovrel to check status.",
      });
  }
}

function boundPreviewField(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/\r?\n/g, " ").trim();
  if (normalized.length === 0) return undefined;
  return normalized.length <= maxLength
    ? normalized
    : normalized.slice(0, maxLength);
}

export interface BuildProviderPushPayloadInput {
  readonly provider: PushProviderFormat;
  readonly delivery: GatewayPushDelivery;
  readonly eventCategory: PushEventCategory;
  readonly hideNotificationPreviews?: boolean;
  readonly preview?: PushNotificationPreview;
}

/**
 * Formats a provider-specific push payload while enforcing opt-in
 * `hideNotificationPreviews`. When enabled, preview text, commands, paths, and
 * plugin metadata are omitted; only the opaque targetHandle, deliveryId, and
 * generic event category remain.
 */
export function buildProviderPushPayload(
  input: BuildProviderPushPayloadInput,
): ProviderPushPayload {
  if (!isPushEventCategory(input.eventCategory)) {
    throw new TypeError("Push event category is invalid");
  }
  if (!(PUSH_PROVIDER_FORMATS as readonly string[]).includes(input.provider)) {
    throw new TypeError("Push provider format is invalid");
  }
  if (
    input.hideNotificationPreviews !== undefined &&
    typeof input.hideNotificationPreviews !== "boolean"
  ) {
    throw new TypeError("hideNotificationPreviews must be a boolean");
  }
  const previewsHidden =
    input.hideNotificationPreviews === true ||
    input.delivery.hideNotificationPreviews === true;
  const generic = genericPushNotificationText(input.eventCategory);
  const title = previewsHidden
    ? generic.title
    : (boundPreviewField(input.preview?.title, MAX_PUSH_PREVIEW_TITLE_LENGTH) ??
      generic.title);
  const body = previewsHidden
    ? generic.body
    : (boundPreviewField(input.preview?.body, MAX_PUSH_PREVIEW_BODY_LENGTH) ??
      generic.body);

  const previewMeta: Record<string, string> = {};
  if (!previewsHidden && input.preview) {
    for (const key of ["command", "path", "pluginId", "pluginName", "detail"] as const) {
      const value = boundPreviewField(input.preview[key], MAX_PUSH_PREVIEW_METADATA_LENGTH);
      if (value !== undefined) previewMeta[key] = value;
    }
  }

  const sharedData = Object.freeze({
    deliveryId: input.delivery.deliveryId,
    targetHandle: input.delivery.targetHandle,
    category: input.eventCategory,
    previewsHidden,
    ...previewMeta,
  });

  if (input.provider === "expo") {
    return Object.freeze({
      provider: "expo",
      title,
      body,
      data: sharedData,
    });
  }
  if (input.provider === "apns") {
    return Object.freeze({
      provider: "apns",
      aps: Object.freeze({
        alert: Object.freeze({ title, body }),
        category: input.eventCategory,
        "mutable-content": previewsHidden ? 0 : 1,
      }),
      data: sharedData,
    });
  }
  return Object.freeze({
    provider: "fcm",
    notification: Object.freeze({ title, body }),
    data: Object.freeze({
      deliveryId: input.delivery.deliveryId,
      targetHandle: input.delivery.targetHandle,
      category: input.eventCategory,
      previewsHidden: previewsHidden ? "true" : "false",
      ...previewMeta,
    }),
  });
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
