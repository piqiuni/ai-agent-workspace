import assert from "node:assert/strict";
import test from "node:test";
import {
  P2P_DIAGNOSTICS_AGGREGATE_SCHEMA,
  P2P_DIAGNOSTICS_AGGREGATE_VERSION,
  P2P_DIAGNOSTICS_MAX_RETENTION_MS,
  P2pAggregatedDiagnosticsStore,
  parseAggregatedDiagnosticsReport,
} from "../src/p2p/aggregatedDiagnostics.js";

const BUCKET_MS = 300_000;
const BASE_START = Math.floor(1_800_000_000_000 / BUCKET_MS) * BUCKET_MS;

function makeReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: P2P_DIAGNOSTICS_AGGREGATE_VERSION,
    schema: P2P_DIAGNOSTICS_AGGREGATE_SCHEMA,
    bucketStartUtcMs: BASE_START,
    bucketDurationMs: BUCKET_MS,
    platform: "android",
    appVersionBucket: "1.2.x",
    networkClass: "wifi",
    policyRevision: 3,
    killGeneration: 1,
    counters: {
      attempts: 5,
      selectedDirect: 2,
      qualityPassed: 3,
      fallbacks: 1,
      remoteDisabledFallbacks: 1,
    },
    reasonCounts: {
      kill_switched: 1,
      quality_not_better: 2,
    },
    rttBuckets: {
      lt_20ms: 1,
      "20_50ms": 2,
      "50_150ms": 0,
      "150_500ms": 0,
      gt_500ms: 0,
    },
    throughputBuckets: {
      lt_256k: 0,
      "256k_1m": 1,
      "1m_5m": 2,
      gt_5m: 0,
    },
    ...overrides,
  };
}

test("strict schema allowlist rejects extra keys, PII, secrets, unaligned buckets, and bad types", () => {
  const valid = makeReport();
  assert.equal(parseAggregatedDiagnosticsReport(valid).ok, true);

  const piiFields = [
    "deviceId", "sessionId", "routeId", "userId", "ip", "port",
    "ssid", "sdp", "candidate", "token", "key", "prompt", "url", "filePath",
  ];
  for (const field of piiFields) {
    const res = parseAggregatedDiagnosticsReport({ ...valid, [field]: "leaked-value" });
    assert.equal(res.ok, false, `expected ${field} to be rejected`);
  }

  // Wrong schema / version
  assert.equal(parseAggregatedDiagnosticsReport({ ...valid, v: 2 }).ok, false);
  assert.equal(parseAggregatedDiagnosticsReport({ ...valid, schema: "other-v1" }).ok, false);

  // Unaligned bucket timestamp
  assert.equal(parseAggregatedDiagnosticsReport({ ...valid, bucketStartUtcMs: BASE_START + 1 }).ok, false);

  // Full semver / commit / user-agent rejected
  assert.equal(parseAggregatedDiagnosticsReport({ ...valid, appVersionBucket: "1.2.3" }).ok, false);
  assert.equal(parseAggregatedDiagnosticsReport({ ...valid, appVersionBucket: "1.2.3+abc123" }).ok, false);
  assert.equal(parseAggregatedDiagnosticsReport({ ...valid, appVersionBucket: "Mozilla/5.0" }).ok, false);
  assert.equal(parseAggregatedDiagnosticsReport({ ...valid, appVersionBucket: "other" }).ok, true);

  // Invalid enums and nested/negative/float values
  assert.equal(parseAggregatedDiagnosticsReport({ ...valid, platform: "windows" }).ok, false);
  assert.equal(parseAggregatedDiagnosticsReport({ ...valid, networkClass: "vpn" }).ok, false);
  assert.equal(parseAggregatedDiagnosticsReport({ ...valid, reasonCounts: { unknown_reason: 1 } }).ok, false);
  assert.equal(parseAggregatedDiagnosticsReport({ ...valid, reasonCounts: { other: { secret: "x" } } }).ok, false);
  assert.equal(
    parseAggregatedDiagnosticsReport({
      ...valid,
      counters: { ...(valid.counters as object), attempts: -1 },
    }).ok,
    false,
  );
  assert.equal(
    parseAggregatedDiagnosticsReport({
      ...valid,
      counters: { ...(valid.counters as object), attempts: 1.5 },
    }).ok,
    false,
  );

  // Non-plain class prototype rejected
  class CustomReport {
    v = 1;
  }
  assert.equal(parseAggregatedDiagnosticsReport(new CustomReport()).ok, false);

  // Symbol key rejected
  const withSym = { ...valid, [Symbol("x")]: 1 };
  assert.equal(parseAggregatedDiagnosticsReport(withSym).ok, false);
});

test("single-read capture defeats getter TOCTOU and throwing getters", () => {
  const base = makeReport();
  let reads = 0;
  Object.defineProperty(base, "platform", {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? "android" : "192.168.1.10";
    },
  });
  const parsed = parseAggregatedDiagnosticsReport(base);
  assert.equal(parsed.ok, true);
  assert.equal(reads, 1);
  if (parsed.ok) assert.equal(parsed.report.platform, "android");

  const throwing = makeReport();
  Object.defineProperty(throwing, "networkClass", {
    enumerable: true,
    get() {
      throw new Error("boom");
    },
  });
  assert.equal(parseAggregatedDiagnosticsReport(throwing).ok, false);
});

test("store enforces sampling cap, bucket cardinality cap, retention purge, and hard max retention", () => {
  assert.throws(
    () => new P2pAggregatedDiagnosticsStore({ retentionMs: P2P_DIAGNOSTICS_MAX_RETENTION_MS + 1 }),
    RangeError,
  );

  const evictStore = new P2pAggregatedDiagnosticsStore({
    retentionMs: 600_000,
    windowMs: 60_000,
    maxReportsPerWindow: 2,
    maxBuckets: 2,
    bucketOverflowPolicy: "evict_oldest",
  });
  const now = BASE_START + 1_000;
  assert.equal(evictStore.ingest(makeReport({ bucketStartUtcMs: BASE_START }), now).accepted, true);
  assert.equal(
    evictStore.ingest(makeReport({ bucketStartUtcMs: BASE_START, platform: "ios" }), now).accepted,
    true,
  );
  // 3rd report in same window hits sampling cap
  assert.deepEqual(evictStore.ingest(makeReport({ bucketStartUtcMs: BASE_START }), now), {
    accepted: false,
    reason: "sampling_capped",
  });

  // Next window resets sampling cap and evicts oldest bucket on 3rd distinct bucket
  const nextWin = now + 60_000;
  const third = evictStore.ingest(
    makeReport({ bucketStartUtcMs: BASE_START + BUCKET_MS, platform: "ios" }),
    nextWin,
  );
  assert.deepEqual(third, { accepted: true, reason: "accepted", bucketCount: 2 });
  assert.equal(evictStore.exportSummary(nextWin).evictedBuckets, 1);

  // Already expired bucket rejected; advancing clock purges remaining buckets
  assert.deepEqual(
    evictStore.ingest(makeReport({ bucketStartUtcMs: BASE_START - 900_000 }), nextWin),
    { accepted: false, reason: "expired_bucket" },
  );
  assert.equal(evictStore.purgeExpired(BASE_START + BUCKET_MS + 600_000), 2);
  assert.equal(evictStore.exportSummary(BASE_START + BUCKET_MS + 600_000).bucketCount, 0);

  // Reject overflow policy rejects new bucket cleanly
  const rejectStore = new P2pAggregatedDiagnosticsStore({
    maxBuckets: 1,
    bucketOverflowPolicy: "reject",
  });
  assert.equal(rejectStore.ingest(makeReport(), now).accepted, true);
  assert.deepEqual(
    rejectStore.ingest(makeReport({ platform: "ios" }), now),
    { accepted: false, reason: "bucket_cap_reached" },
  );
});

test("exportSummary and renderPrometheus contain only redacted aggregates and bounded low-cardinality labels", () => {
  const store = new P2pAggregatedDiagnosticsStore();
  const now = BASE_START + 5_000;
  assert.equal(store.ingest(makeReport(), now).accepted, true);
  assert.equal(store.ingest(makeReport({ counters: { attempts: 2, selectedDirect: 1, qualityPassed: 1, fallbacks: 0, remoteDisabledFallbacks: 0 } }), now).accepted, true);

  const summary = store.exportSummary(now);
  assert.equal(summary.totals.counters.attempts, 7);
  assert.equal(summary.totals.counters.selectedDirect, 3);
  assert.equal(summary.totals.counters.remoteDisabledFallbacks, 1);

  const prom = store.renderPrometheus(now);
  assert.match(prom, /^# HELP sovrel_p2p_diagnostics_attempts_total /m);
  assert.match(prom, /sovrel_p2p_diagnostics_attempts_total\{platform="android",network_class="wifi",version_bucket="1\.2\.x",bucket="\d+"\} 7/);
  assert.match(prom, /sovrel_p2p_diagnostics_reason_kill_switched_total\{/);

  // Every label key in the Prometheus output must belong strictly to the 4-key allowlist.
  const allowedLabelKeys = new Set(["platform", "network_class", "version_bucket", "bucket"]);
  for (const match of prom.matchAll(/\{([^}]+)\}/g)) {
    const pairs = match[1]!.split(",");
    for (const pair of pairs) {
      const key = pair.split("=")[0]!.trim();
      assert.ok(allowedLabelKeys.has(key), `unexpected Prometheus label key: ${key}`);
    }
  }
  assert.doesNotMatch(prom, /device|session|route|token|secret|ip=|sdp|candidate/i);
});

test("regression: allowlisted bucket durations, future skew cap, 30d expiry cap, backward clock skew, and NaN nowMs", () => {
  // Non-allowlisted bucketDurationMs rejected
  const aligned60001 = Math.floor(1_800_000_000_000 / 60_001) * 60_001;
  assert.deepEqual(
    parseAggregatedDiagnosticsReport(
      makeReport({ bucketStartUtcMs: aligned60001, bucketDurationMs: 60_001 }),
    ),
    { ok: false, code: "invalid_bucket_duration" },
  );

  const store = new P2pAggregatedDiagnosticsStore({
    retentionMs: P2P_DIAGNOSTICS_MAX_RETENTION_MS,
    windowMs: 60_000,
    maxReportsPerWindow: 2,
  });

  // NaN nowMs fails closed
  assert.deepEqual(store.ingest(makeReport(), Number.NaN), {
    accepted: false,
    reason: "invalid_report",
    detail: "invalid_now",
  });

  // Future bucket beyond 300_000ms skew rejected (even for 86_400_000ms buckets)
  const dayMs = 86_400_000;
  const futureDayStart = Math.ceil((BASE_START + 300_001) / dayMs) * dayMs;
  assert.deepEqual(
    store.ingest(makeReport({ bucketStartUtcMs: futureDayStart, bucketDurationMs: dayMs }), BASE_START),
    { accepted: false, reason: "future_bucket" },
  );

  // 30-day retention cap never overruns into 30d + 24h even for a slightly-future bucket (<= 300_000ms)
  const slightFuture = BASE_START;
  const ingestNow = BASE_START - 120_000;
  assert.equal(store.ingest(makeReport({ bucketStartUtcMs: slightFuture }), ingestNow).accepted, true);
  assert.equal(store.purgeExpired(ingestNow + P2P_DIAGNOSTICS_MAX_RETENTION_MS), 1);

  // Backward clock skew must NOT reset maxReportsPerWindow sampling cap
  const t1 = BASE_START + 120_000;
  assert.equal(store.ingest(makeReport({ bucketStartUtcMs: BASE_START }), t1).accepted, true);
  assert.equal(store.ingest(makeReport({ bucketStartUtcMs: BASE_START }), t1).accepted, true);
  assert.equal(store.ingest(makeReport({ bucketStartUtcMs: BASE_START }), t1 - 120_000).reason, "sampling_capped");
});
