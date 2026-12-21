import { createHash } from "node:crypto";
import {
  isDomainIdentifier,
  isPushPlatform,
  isPushToken,
  validatePushTokenRegistration,
  type PushPlatform,
  type PushTokenRegistration,
} from "./contracts.js";

export type PushTokenStatus = "active" | "invalid" | "revoked";
export type PushTokenInvalidationReason = "invalid_token" | "rotated" | "device_revoked";

export interface PushTokenBinding {
  readonly deviceId: string;
  readonly gatewayId: string;
  readonly platform: PushPlatform;
  readonly routeId: string;
  readonly tokenRevision: number;
  readonly status: PushTokenStatus;
  readonly registeredAt: number;
  readonly updatedAt: number;
  readonly invalidatedAt: number | null;
  readonly invalidatedReason: PushTokenInvalidationReason | null;
}

export interface PushTokenPublicView extends PushTokenBinding {
  readonly tokenFingerprint: string;
  readonly tokenHint: string;
}

export interface ResolvedPushToken {
  readonly token: string;
  readonly platform: PushPlatform;
  readonly routeId: string;
  readonly tokenRevision: number;
}

interface StoredPushToken extends PushTokenBinding {
  readonly token: string;
  readonly tokenFingerprint: string;
}

export type PushTokenRegistryErrorCode =
  | "token_already_bound"
  | "gateway_mismatch"
  | "route_mismatch";

export class PushTokenRegistryError extends Error {
  constructor(readonly code: PushTokenRegistryErrorCode, message: string) {
    super(message);
    this.name = "PushTokenRegistryError";
  }
}

function keyOf(deviceId: string, platform: PushPlatform): string {
  return `${deviceId}\0${platform}`;
}

function fingerprintOf(token: string): string {
  return createHash("sha256").update("sovrel-push-token-v1\0").update(token).digest("hex");
}

function hintOf(token: string): string {
  return token.length <= 8 ? "••••" : `••••${token.slice(-4)}`;
}

function publicView(record: StoredPushToken): PushTokenPublicView {
  return Object.freeze({
    deviceId: record.deviceId,
    gatewayId: record.gatewayId,
    platform: record.platform,
    routeId: record.routeId,
    tokenRevision: record.tokenRevision,
    status: record.status,
    registeredAt: record.registeredAt,
    updatedAt: record.updatedAt,
    invalidatedAt: record.invalidatedAt,
    invalidatedReason: record.invalidatedReason,
    tokenFingerprint: record.tokenFingerprint,
    tokenHint: hintOf(record.token),
  });
}

export class PushTokenRegistry {
  private readonly bindings = new Map<string, StoredPushToken>();

  register(input: PushTokenRegistration, now: number): PushTokenPublicView {
    validatePushTokenRegistration(input);
    if (!Number.isSafeInteger(now)) throw new RangeError("now must be an integer");
    const key = keyOf(input.deviceId, input.platform);
    const fingerprint = fingerprintOf(input.token);
    const existing = this.bindings.get(key);
    if (existing?.status === "active") {
      if (existing.gatewayId !== input.gatewayId) {
        throw new PushTokenRegistryError(
          "gateway_mismatch",
          "A push binding cannot move to another Gateway without revocation",
        );
      }
      if (existing.routeId !== input.routeId) {
        throw new PushTokenRegistryError(
          "route_mismatch",
          "Use rotate with the current route binding",
        );
      }
      if (existing.tokenFingerprint === fingerprint) return publicView(existing);
    }

    for (const [otherKey, other] of this.bindings) {
      if (
        otherKey !== key &&
        other.status === "active" &&
        other.tokenFingerprint === fingerprint
      ) {
        throw new PushTokenRegistryError(
          "token_already_bound",
          "The push token is already bound to another device",
        );
      }
    }

    const revision = existing ? existing.tokenRevision + 1 : 1;
    const record: StoredPushToken = Object.freeze({
      deviceId: input.deviceId,
      gatewayId: input.gatewayId,
      platform: input.platform,
      routeId: input.routeId,
      tokenRevision: revision,
      status: "active",
      registeredAt: existing?.registeredAt ?? now,
      updatedAt: now,
      invalidatedAt: null,
      invalidatedReason: null,
      token: input.token,
      tokenFingerprint: fingerprint,
    });
    this.bindings.set(key, record);
    return publicView(record);
  }

  rotate(input: PushTokenRegistration, now: number): PushTokenPublicView {
    const key = keyOf(input.deviceId, input.platform);
    const existing = this.bindings.get(key);
    if (!existing) {
      throw new PushTokenRegistryError("route_mismatch", "No existing binding to rotate");
    }
    if (existing.gatewayId !== input.gatewayId) {
      throw new PushTokenRegistryError("gateway_mismatch", "Gateway binding mismatch");
    }
    return this.register(input, now);
  }

  invalidate(
    deviceId: string,
    platform: PushPlatform,
    reason: PushTokenInvalidationReason,
    now: number,
  ): PushTokenPublicView | null {
    if (!isDomainIdentifier(deviceId) || !isPushPlatform(platform)) return null;
    const key = keyOf(deviceId, platform);
    const existing = this.bindings.get(key);
    if (!existing) return null;
    if (existing.status !== "active") return publicView(existing);
    const next: StoredPushToken = Object.freeze({
      ...existing,
      status: reason === "device_revoked" ? "revoked" : "invalid",
      updatedAt: now,
      invalidatedAt: now,
      invalidatedReason: reason,
    });
    this.bindings.set(key, next);
    return publicView(next);
  }

  revokeDevice(deviceId: string, now: number): PushTokenPublicView[] {
    if (!isDomainIdentifier(deviceId)) return [];
    const changed: PushTokenPublicView[] = [];
    for (const [key, binding] of this.bindings) {
      if (binding.deviceId !== deviceId || binding.status !== "active") continue;
      const next: StoredPushToken = Object.freeze({
        ...binding,
        status: "revoked",
        updatedAt: now,
        invalidatedAt: now,
        invalidatedReason: "device_revoked",
      });
      this.bindings.set(key, next);
      changed.push(publicView(next));
    }
    return changed;
  }

  resolve(
    deviceId: string,
    gatewayId: string,
    platform: PushPlatform,
    routeId?: string,
  ): ResolvedPushToken | null {
    if (
      !isDomainIdentifier(deviceId) ||
      !isDomainIdentifier(gatewayId) ||
      !isPushPlatform(platform)
    ) {
      return null;
    }
    const binding = this.bindings.get(keyOf(deviceId, platform));
    if (
      !binding ||
      binding.status !== "active" ||
      binding.gatewayId !== gatewayId ||
      (routeId !== undefined && binding.routeId !== routeId) ||
      !isPushToken(binding.token)
    ) {
      return null;
    }
    return Object.freeze({
      token: binding.token,
      platform: binding.platform,
      routeId: binding.routeId,
      tokenRevision: binding.tokenRevision,
    });
  }

  publicView(deviceId: string, platform: PushPlatform): PushTokenPublicView | null {
    const binding = this.bindings.get(keyOf(deviceId, platform));
    return binding ? publicView(binding) : null;
  }
}
