import { DEFAULT_P2P_SIGNALING_RELAY_LIMITS } from "./constants.js";

export interface RelayP2PSignalingLimits {
  readonly maxFrames: number;
  readonly maxBytes: number;
  readonly windowMs: number;
  readonly maxRoutes: number;
}

export type RelayP2PSignalingQuotaDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: "frame_quota" | "byte_quota" | "capacity";
      readonly retryAfterMs: number;
    };

interface QuotaBucket {
  frames: number;
  bytes: number;
  lastRefill: number;
  lastUsed: number;
}

function validateLimits(input: Partial<RelayP2PSignalingLimits>): RelayP2PSignalingLimits {
  const merged = { ...DEFAULT_P2P_SIGNALING_RELAY_LIMITS, ...input };
  for (const key of ["maxFrames", "maxBytes", "windowMs", "maxRoutes"] as const) {
    if (!Number.isSafeInteger(merged[key]) || merged[key] < 1) {
      throw new RangeError(`p2p signaling relay ${key} must be a positive integer`);
    }
  }
  if (
    merged.maxFrames > 256 ||
    merged.maxBytes > 4 * 1024 * 1024 ||
    merged.windowMs > 60_000 ||
    merged.maxRoutes > 100_000
  ) {
    throw new RangeError("p2p signaling relay limits exceed their safety ceiling");
  }
  return Object.freeze(merged);
}

/**
 * Independent per-route token bucket for the opaque signaling subchannel.
 * It never keys on device or session identity and never stores frame content.
 */
export class RelayP2PSignalingQuota {
  readonly #limits: RelayP2PSignalingLimits;
  readonly #buckets = new Map<string, QuotaBucket>();

  constructor(limits: Partial<RelayP2PSignalingLimits> = {}) {
    this.#limits = validateLimits(limits);
  }

  get limits(): RelayP2PSignalingLimits {
    return this.#limits;
  }

  consume(
    routeId: string,
    payloadBytes: number,
    now: number,
  ): RelayP2PSignalingQuotaDecision {
    if (!Number.isSafeInteger(payloadBytes) || payloadBytes < 1) {
      return { allowed: false, reason: "byte_quota", retryAfterMs: this.#limits.windowMs };
    }
    let bucket = this.#buckets.get(routeId);
    if (!bucket) {
      this.#makeCapacity(now);
      if (this.#buckets.size >= this.#limits.maxRoutes) {
        return { allowed: false, reason: "capacity", retryAfterMs: this.#limits.windowMs };
      }
      bucket = {
        frames: this.#limits.maxFrames,
        bytes: this.#limits.maxBytes,
        lastRefill: now,
        lastUsed: now,
      };
      this.#buckets.set(routeId, bucket);
    } else {
      this.#refill(bucket, now);
    }
    bucket.lastUsed = now;
    const frameAvailable = bucket.frames >= 1;
    const byteAvailable = bucket.bytes >= payloadBytes;
    if (frameAvailable && byteAvailable) {
      bucket.frames -= 1;
      bucket.bytes -= payloadBytes;
      return { allowed: true };
    }
    if (!frameAvailable) {
      const chargedBytes = Math.min(payloadBytes, bucket.bytes);
      bucket.bytes -= chargedBytes;
      return {
        allowed: false,
        reason: "frame_quota",
        retryAfterMs: Math.max(
          1,
          Math.ceil(((1 - bucket.frames) / this.#limits.maxFrames) * this.#limits.windowMs),
        ),
      };
    }
    bucket.frames -= 1;
    const chargedBytes = Math.min(payloadBytes, bucket.bytes);
    bucket.bytes -= chargedBytes;
    return {
      allowed: false,
      reason: "byte_quota",
      retryAfterMs: Math.max(
        1,
        Math.ceil((payloadBytes / this.#limits.maxBytes) * this.#limits.windowMs),
      ),
    };
  }

  release(routeId: string): void {
    this.#buckets.delete(routeId);
  }

  size(): number {
    return this.#buckets.size;
  }

  #refill(bucket: QuotaBucket, now: number): void {
    const elapsed = Math.max(0, now - bucket.lastRefill);
    if (elapsed === 0) return;
    const fraction = Math.min(1, elapsed / this.#limits.windowMs);
    bucket.frames = Math.min(
      this.#limits.maxFrames,
      bucket.frames + fraction * this.#limits.maxFrames,
    );
    bucket.bytes = Math.min(
      this.#limits.maxBytes,
      bucket.bytes + fraction * this.#limits.maxBytes,
    );
    bucket.lastRefill = now;
  }

  #makeCapacity(now: number): void {
    if (this.#buckets.size < this.#limits.maxRoutes) return;
    const staleBefore = now - this.#limits.windowMs;
    for (const [routeId, bucket] of this.#buckets) {
      if (bucket.lastUsed <= staleBefore) this.#buckets.delete(routeId);
    }
    while (this.#buckets.size >= this.#limits.maxRoutes) {
      let oldestRoute: string | null = null;
      let oldestUsed = Number.POSITIVE_INFINITY;
      for (const [routeId, bucket] of this.#buckets) {
        if (bucket.lastUsed < oldestUsed) {
          oldestUsed = bucket.lastUsed;
          oldestRoute = routeId;
        }
      }
      if (oldestRoute === null) break;
      this.#buckets.delete(oldestRoute);
    }
  }
}
