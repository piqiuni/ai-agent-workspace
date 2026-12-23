export class TokenBucket {
  constructor(ratePerSecond, burst) {
    if (!Number.isFinite(ratePerSecond) || ratePerSecond <= 0) {
      throw new TypeError("ratePerSecond must be positive");
    }
    if (!Number.isInteger(burst) || burst < 1) {
      throw new TypeError("burst must be a positive integer");
    }
    this.ratePerSecond = ratePerSecond;
    this.capacity = burst;
    this.tokens = burst;
    this.lastRefillMs = null;
  }

  take(nowMs) {
    if (!Number.isFinite(nowMs)) throw new TypeError("nowMs must be finite");
    if (this.lastRefillMs === null) {
      this.lastRefillMs = nowMs;
    } else if (nowMs > this.lastRefillMs) {
      const elapsedSeconds = (nowMs - this.lastRefillMs) / 1000;
      this.tokens = Math.min(this.capacity, this.tokens + elapsedSeconds * this.ratePerSecond);
      this.lastRefillMs = nowMs;
    }
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

export class StunRateLimiter {
  constructor(limits) {
    this.limits = limits;
    this.globalBucket = new TokenBucket(
      limits.globalPacketsPerSecond,
      limits.globalBurst,
    );
    this.sourceBuckets = new Map();
    this.lastSweepMs = null;
    this.sweepIntervalMs = Math.min(
      5000,
      Math.max(1000, Math.floor(limits.sourceIdleTtlMs / 2)),
    );
  }

  sweep(nowMs, force = false) {
    if (!force && this.lastSweepMs !== null && nowMs - this.lastSweepMs < this.sweepIntervalMs) {
      return;
    }
    this.lastSweepMs = nowMs;
    for (const [key, entry] of this.sourceBuckets) {
      if (nowMs - entry.lastSeenMs > this.limits.sourceIdleTtlMs) {
        this.sourceBuckets.delete(key);
      }
    }
  }

  allow(sourceKey, nowMs = Date.now()) {
    if (!this.globalBucket.take(nowMs)) {
      return { allowed: false, scope: "global" };
    }

    this.sweep(nowMs);
    let entry = this.sourceBuckets.get(sourceKey);
    if (entry && nowMs - entry.lastSeenMs > this.limits.sourceIdleTtlMs) {
      this.sourceBuckets.delete(sourceKey);
      entry = undefined;
    }
    if (!entry) {
      if (this.sourceBuckets.size >= this.limits.maxTrackedSources) {
        this.sweep(nowMs, true);
      }
      if (this.sourceBuckets.size >= this.limits.maxTrackedSources) {
        return { allowed: false, scope: "source_table_full" };
      }
      entry = {
        bucket: new TokenBucket(
          this.limits.perSourcePacketsPerSecond,
          this.limits.perSourceBurst,
        ),
        lastSeenMs: nowMs,
      };
      this.sourceBuckets.set(sourceKey, entry);
    } else {
      entry.lastSeenMs = nowMs;
    }

    if (!entry.bucket.take(nowMs)) {
      return { allowed: false, scope: "source" };
    }
    return { allowed: true, scope: null };
  }

  trackedSourceCount() {
    return this.sourceBuckets.size;
  }
}
