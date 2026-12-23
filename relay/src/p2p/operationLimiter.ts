import type { P2PSignalingPrincipal } from "./authorization.js";
import type {
  OperationBucket,
  P2PSignalingExchangeLimits,
} from "./exchangeTypes.js";
import { P2PSignalingError } from "./envelope.js";

export class P2PSignalingOperationLimiter {
  readonly #limits: P2PSignalingExchangeLimits;
  readonly #buckets = new Map<string, OperationBucket>();

  constructor(limits: P2PSignalingExchangeLimits) {
    this.#limits = limits;
  }

  consume(principal: P2PSignalingPrincipal, now: number): void {
    const key = `${principal.routeId}\0${principal.role}`;
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      if (this.#buckets.size >= this.#limits.maxRateKeys) {
        let oldestKey: string | null = null;
        let oldestUsed = Number.POSITIVE_INFINITY;
        for (const [candidateKey, candidate] of this.#buckets) {
          if (candidate.lastUsed < oldestUsed) {
            oldestUsed = candidate.lastUsed;
            oldestKey = candidateKey;
          }
        }
        if (oldestKey !== null) this.#buckets.delete(oldestKey);
      }
      bucket = {
        tokens: this.#limits.maxOperationsPerWindow,
        lastRefill: now,
        lastUsed: now,
      };
      this.#buckets.set(key, bucket);
    } else {
      const elapsed = Math.max(0, now - bucket.lastRefill);
      const refill =
        (elapsed / this.#limits.operationWindowMs) * this.#limits.maxOperationsPerWindow;
      bucket.tokens = Math.min(this.#limits.maxOperationsPerWindow, bucket.tokens + refill);
      bucket.lastRefill = now;
    }
    bucket.lastUsed = now;
    if (bucket.tokens < 1) {
      const retryAfterMs = Math.max(
        1,
        Math.ceil(
          ((1 - bucket.tokens) / this.#limits.maxOperationsPerWindow) *
            this.#limits.operationWindowMs,
        ),
      );
      throw new P2PSignalingError(
        "rate_limited",
        "p2p signaling operation rate limit exceeded",
        retryAfterMs,
      );
    }
    bucket.tokens -= 1;
  }

  size(): number {
    return this.#buckets.size;
  }
}
