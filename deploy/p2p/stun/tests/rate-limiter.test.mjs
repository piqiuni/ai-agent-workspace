import assert from "node:assert/strict";
import test from "node:test";

import { StunRateLimiter, TokenBucket } from "../rateLimiter.mjs";

function limits(overrides = {}) {
  return {
    globalPacketsPerSecond: 1000,
    globalBurst: 1000,
    perSourcePacketsPerSecond: 1,
    perSourceBurst: 1,
    maxTrackedSources: 64,
    sourceIdleTtlMs: 1000,
    ...overrides,
  };
}

test("TokenBucket refills at the configured rate and never exceeds burst", () => {
  const bucket = new TokenBucket(2, 2);
  assert.equal(bucket.take(0), true);
  assert.equal(bucket.take(0), true);
  assert.equal(bucket.take(0), false);
  assert.equal(bucket.take(499), false);
  assert.equal(bucket.take(500), true);
  assert.equal(bucket.take(500), false);
  assert.equal(bucket.take(5000), true);
  assert.equal(bucket.take(5000), true);
  assert.equal(bucket.take(5000), false);
});

test("global and per-source buckets are independent and aggregate by source", () => {
  const limiter = new StunRateLimiter(
    limits({
      globalPacketsPerSecond: 100,
      globalBurst: 100,
      perSourcePacketsPerSecond: 1,
      perSourceBurst: 1,
    }),
  );
  assert.deepEqual(limiter.allow("v4:01020304", 0), { allowed: true, scope: null });
  assert.deepEqual(limiter.allow("v4:01020304", 0), { allowed: false, scope: "source" });
  assert.deepEqual(limiter.allow("v4:01020305", 0), { allowed: true, scope: null });
  assert.deepEqual(limiter.allow("v4:01020304", 999), { allowed: false, scope: "source" });
  assert.deepEqual(limiter.allow("v4:01020304", 1000), { allowed: true, scope: null });
});

test("global limiter rejects before allocating a new source bucket", () => {
  const limiter = new StunRateLimiter(
    limits({
      globalPacketsPerSecond: 1,
      globalBurst: 1,
      perSourcePacketsPerSecond: 100,
      perSourceBurst: 100,
    }),
  );
  assert.deepEqual(limiter.allow("v4:01020304", 0), { allowed: true, scope: null });
  assert.deepEqual(limiter.allow("v4:01020305", 0), { allowed: false, scope: "global" });
  assert.equal(limiter.trackedSourceCount(), 1);
});

test("source table is bounded and expires idle entries after the TTL", () => {
  const limiter = new StunRateLimiter(
    limits({
      globalPacketsPerSecond: 1000,
      globalBurst: 1000,
      perSourcePacketsPerSecond: 100,
      perSourceBurst: 100,
      maxTrackedSources: 64,
      sourceIdleTtlMs: 1000,
    }),
  );
  for (let index = 0; index < 64; index += 1) {
    assert.equal(limiter.allow(`v4:${index.toString(16).padStart(8, "0")}`, 0).allowed, true);
  }
  assert.equal(limiter.trackedSourceCount(), 64);
  assert.deepEqual(limiter.allow("v4:ffffffff", 0), {
    allowed: false,
    scope: "source_table_full",
  });
  assert.equal(limiter.trackedSourceCount(), 64);
  assert.deepEqual(limiter.allow("v4:ffffffff", 1001), { allowed: true, scope: null });
  assert.equal(limiter.trackedSourceCount(), 1);
});
