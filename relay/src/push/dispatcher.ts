import {
  buildOpaquePushEnvelope,
  PushConfigurationError,
  validatePushDelivery,
  type PushDelivery,
  type PushPlatform,
  type PushProviderName,
} from "./contracts.js";
import { PushRateLimiter } from "./rateLimiter.js";
import type { ProviderSendResult, PushProviderAdapter } from "./providers.js";
import { PushTokenRegistry } from "./tokenRegistry.js";

export type PushDispatchResult =
  | {
      readonly status: "delivered";
      readonly deliveryId: string;
      readonly attempts: number;
      readonly receiptId: string;
    }
  | {
      readonly status: "invalid_request";
      readonly code: string;
    }
  | {
      readonly status: "expired" | "invalid_device_binding" | "unavailable";
      readonly deliveryId: string;
    }
  | {
      readonly status: "rate_limited";
      readonly deliveryId: string;
      readonly retryAfterMs: number;
    }
  | {
      readonly status: "failed_before_acceptance";
      readonly deliveryId: string;
      readonly attempts: number;
      readonly code: string;
    }
  | {
      readonly status: "outcome_unknown";
      readonly deliveryId: string;
      readonly attempts: number;
      readonly code: string;
    };

export interface PushDispatcherOptions {
  readonly registry: PushTokenRegistry;
  readonly adapters: Partial<Record<PushProviderName, PushProviderAdapter>>;
  readonly rateLimiter?: PushRateLimiter;
  readonly maxAttempts?: number;
  readonly now?: () => number;
}

function providerFor(platform: PushPlatform): PushProviderName {
  return platform === "ios" ? "apns" : "fcm";
}

export class PushDispatcher {
  readonly registry: PushTokenRegistry;
  readonly adapters: Partial<Record<PushProviderName, PushProviderAdapter>>;
  readonly rateLimiter: PushRateLimiter;
  readonly maxAttempts: number;
  private readonly now: () => number;

  constructor(options: PushDispatcherOptions) {
    if (
      !Number.isSafeInteger(options.maxAttempts ?? 3) ||
      (options.maxAttempts ?? 3) < 1 ||
      (options.maxAttempts ?? 3) > 5
    ) {
      throw new RangeError("maxAttempts must be an integer from 1 to 5");
    }
    this.registry = options.registry;
    this.adapters = options.adapters;
    this.rateLimiter = options.rateLimiter ?? new PushRateLimiter();
    this.maxAttempts = options.maxAttempts ?? 3;
    this.now = options.now ?? Date.now;
  }

  async dispatch(input: unknown): Promise<PushDispatchResult> {
    let delivery: PushDelivery;
    try {
      delivery = validatePushDelivery(input, this.now());
    } catch (error) {
      return {
        status: "invalid_request",
        code: error instanceof PushConfigurationError ? error.code : "invalid_request",
      };
    }
    if (delivery.expiresAt <= this.now()) {
      return { status: "expired", deliveryId: delivery.deliveryId };
    }

    const resolved = this.registry.resolve(
      delivery.deviceId,
      delivery.gatewayId,
      delivery.platform,
      delivery.routeId,
    );
    if (!resolved) {
      return { status: "invalid_device_binding", deliveryId: delivery.deliveryId };
    }

    const providerName = providerFor(delivery.platform);
    const adapter = this.adapters[providerName];
    if (!adapter || adapter.name !== providerName || !adapter.isAvailable()) {
      return { status: "unavailable", deliveryId: delivery.deliveryId };
    }

    const limit = this.rateLimiter.consume(delivery.deviceId, this.now());
    if (!limit.allowed) {
      return {
        status: "rate_limited",
        deliveryId: delivery.deliveryId,
        retryAfterMs: limit.retryAfterMs,
      };
    }

    const envelope = buildOpaquePushEnvelope({
      deliveryId: delivery.deliveryId,
      targetHandle: delivery.targetHandle,
    });
    let attempts = 0;
    let lastCode = "provider_failed";
    while (attempts < this.maxAttempts) {
      attempts += 1;
      let result: ProviderSendResult;
      try {
        result = await adapter.send({
          token: resolved.token,
          platform: delivery.platform,
          envelope,
        });
      } catch {
        // A thrown provider call is ambiguous: it may have been accepted.
        return {
          status: "outcome_unknown",
          deliveryId: delivery.deliveryId,
          attempts,
          code: "provider_threw",
        };
      }

      if (result.status === "accepted") {
        return {
          status: "delivered",
          deliveryId: delivery.deliveryId,
          attempts,
          receiptId: result.receiptId,
        };
      }
      if (result.status === "invalid_token") {
        this.registry.invalidate(
          delivery.deviceId,
          delivery.platform,
          "invalid_token",
          this.now(),
        );
        return {
          status: "invalid_device_binding",
          deliveryId: delivery.deliveryId,
        };
      }
      if (result.status === "outcome_unknown") {
        return {
          status: "outcome_unknown",
          deliveryId: delivery.deliveryId,
          attempts,
          code: result.code,
        };
      }
      if (result.status === "unavailable") {
        return { status: "unavailable", deliveryId: delivery.deliveryId };
      }
      lastCode = result.code;
      if (!result.retryable) {
        return {
          status: "failed_before_acceptance",
          deliveryId: delivery.deliveryId,
          attempts,
          code: result.code,
        };
      }
    }

    return {
      status: "failed_before_acceptance",
      deliveryId: delivery.deliveryId,
      attempts,
      code: lastCode,
    };
  }
}
