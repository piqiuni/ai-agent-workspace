export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterMs: number;
  readonly limit: number;
  readonly windowMs: number;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/**
 * Bounded token-bucket limiter keyed by a pseudonymous identifier.
 * Tokens refill linearly over the window; rejected calls return retry-after
 * backpressure without growing the key set.
 */
export class TokenBucketRateLimiter {
  readonly #capacity: number;
  readonly #windowMs: number;
  readonly #maxKeys: number;
  readonly #buckets = new Map<string, Bucket>();

  constructor(capacity: number, windowMs: number, maxKeys: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError("capacity must be a positive integer");
    }
    if (!Number.isSafeInteger(windowMs) || windowMs < 1) {
      throw new RangeError("windowMs must be a positive integer");
    }
    if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) {
      throw new RangeError("maxKeys must be a positive integer");
    }
    this.#capacity = capacity;
    this.#windowMs = windowMs;
    this.#maxKeys = maxKeys;
  }

  consume(key: string, now: number): RateLimitDecision {
    if (!key) throw new TypeError("rate-limit key is required");
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new RangeError("now must be a non-negative integer");
    }

    let bucket = this.#buckets.get(key);
    if (!bucket) {
      if (this.#buckets.size >= this.#maxKeys) {
        const oldest = this.#buckets.keys().next().value;
        if (oldest !== undefined) this.#buckets.delete(oldest);
      }
      bucket = { tokens: this.#capacity, updatedAt: now };
    } else {
      this.#buckets.delete(key);
      const elapsed = Math.max(0, now - bucket.updatedAt);
      const refill = (elapsed * this.#capacity) / this.#windowMs;
      bucket.tokens = Math.min(this.#capacity, bucket.tokens + refill);
      if (now > bucket.updatedAt) bucket.updatedAt = now;
    }
    this.#buckets.set(key, bucket);

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        retryAfterMs: 0,
        limit: this.#capacity,
        windowMs: this.#windowMs,
      };
    }

    const missing = 1 - bucket.tokens;
    return {
      allowed: false,
      remaining: 0,
      retryAfterMs: Math.max(1, Math.ceil((missing * this.#windowMs) / this.#capacity)),
      limit: this.#capacity,
      windowMs: this.#windowMs,
    };
  }

  pruneExpired(now: number): number {
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new RangeError("now must be a non-negative integer");
    }
    let pruned = 0;
    for (const [key, bucket] of this.#buckets) {
      if (now - bucket.updatedAt >= this.#windowMs) {
        this.#buckets.delete(key);
        pruned += 1;
      }
    }
    return pruned;
  }

  size(): number {
    return this.#buckets.size;
  }

  clear(): void {
    this.#buckets.clear();
  }
}
