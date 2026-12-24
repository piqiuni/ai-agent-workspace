export const P2P_DIAGNOSTICS_AGGREGATE_VERSION = 1 as const;
export const P2P_DIAGNOSTICS_AGGREGATE_SCHEMA = "p2p-diagnostics-aggregate-v1" as const;
export const P2P_DIAGNOSTICS_SUMMARY_SCHEMA = "p2p-diagnostics-aggregate-summary-v1" as const;
export const P2P_DIAGNOSTICS_MIN_BUCKET_MS = 60_000;
export const P2P_DIAGNOSTICS_MAX_BUCKET_MS = 24 * 60 * 60 * 1_000;
export const P2P_DIAGNOSTICS_ALLOWED_BUCKET_DURATIONS_MS = Object.freeze([
  60_000,
  300_000,
  900_000,
  3_600_000,
  86_400_000,
] as const);
export const P2P_DIAGNOSTICS_MAX_FUTURE_SKEW_MS = 300_000;
export const P2P_DIAGNOSTICS_DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
export const P2P_DIAGNOSTICS_MAX_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const P2P_DIAGNOSTICS_MAX_COUNTER_PER_REPORT = 1_000_000;

export const P2P_AGGREGATE_PLATFORMS = Object.freeze(["ios", "android"] as const);
export const P2P_AGGREGATE_NETWORK_CLASSES = Object.freeze([
  "wifi",
  "cellular",
  "ethernet",
  "other",
] as const);
export const P2P_AGGREGATE_DIAGNOSTIC_REASONS = Object.freeze([
  "policy_unavailable",
  "policy_disabled",
  "kill_switched",
  "platform_unsupported",
  "permission_denied",
  "strict_route_preference",
  "direct_unavailable",
  "quality_not_better",
  "backoff_cooling",
  "attempt_limit_reached",
  "app_backgrounded",
  "network_changed",
  "auth_invalidated",
  "cleanup_blocked",
  "handoff_disabled",
  "other",
] as const);
export const P2P_AGGREGATE_RTT_KEYS = Object.freeze([
  "lt_20ms",
  "20_50ms",
  "50_150ms",
  "150_500ms",
  "gt_500ms",
] as const);
export const P2P_AGGREGATE_THROUGHPUT_KEYS = Object.freeze([
  "lt_256k",
  "256k_1m",
  "1m_5m",
  "gt_5m",
] as const);

export type P2pAggregatePlatform = (typeof P2P_AGGREGATE_PLATFORMS)[number];
export type P2pAggregateNetworkClass = (typeof P2P_AGGREGATE_NETWORK_CLASSES)[number];
export type P2pAggregateDiagnosticReason = (typeof P2P_AGGREGATE_DIAGNOSTIC_REASONS)[number];
export type P2pAggregateRttKey = (typeof P2P_AGGREGATE_RTT_KEYS)[number];
export type P2pAggregateThroughputKey = (typeof P2P_AGGREGATE_THROUGHPUT_KEYS)[number];

export interface P2pAggregateCounters {
  readonly attempts: number;
  readonly selectedDirect: number;
  readonly qualityPassed: number;
  readonly fallbacks: number;
  readonly remoteDisabledFallbacks: number;
}

export interface P2pAggregateRttBuckets {
  readonly lt_20ms: number;
  readonly "20_50ms": number;
  readonly "50_150ms": number;
  readonly "150_500ms": number;
  readonly gt_500ms: number;
}

export interface P2pAggregateThroughputBuckets {
  readonly lt_256k: number;
  readonly "256k_1m": number;
  readonly "1m_5m": number;
  readonly gt_5m: number;
}

export interface P2pAggregatedDiagnosticsReport {
  readonly v: typeof P2P_DIAGNOSTICS_AGGREGATE_VERSION;
  readonly schema: typeof P2P_DIAGNOSTICS_AGGREGATE_SCHEMA;
  readonly bucketStartUtcMs: number;
  readonly bucketDurationMs: number;
  readonly platform: P2pAggregatePlatform;
  readonly appVersionBucket: string;
  readonly networkClass: P2pAggregateNetworkClass;
  readonly policyRevision: number | null;
  readonly killGeneration: number;
  readonly counters: P2pAggregateCounters;
  readonly reasonCounts: Readonly<Partial<Record<P2pAggregateDiagnosticReason, number>>>;
  readonly rttBuckets: P2pAggregateRttBuckets;
  readonly throughputBuckets: P2pAggregateThroughputBuckets;
}

export type P2pAggregatedDiagnosticsParseResult =
  | Readonly<{ ok: true; report: P2pAggregatedDiagnosticsReport }>
  | Readonly<{ ok: false; code: string }>;

export type P2pAggregatedDiagnosticsIngestResult =
  | Readonly<{ accepted: true; reason: "accepted"; bucketCount: number }>
  | Readonly<{
      accepted: false;
      reason:
        | "invalid_report"
        | "expired_bucket"
        | "future_bucket"
        | "sampling_capped"
        | "bucket_cap_reached";
      detail?: string;
    }>;

export interface P2pAggregatedDiagnosticsStoreOptions {
  readonly retentionMs?: number;
  readonly windowMs?: number;
  readonly maxReportsPerWindow?: number;
  readonly maxBuckets?: number;
  readonly bucketOverflowPolicy?: "evict_oldest" | "reject";
}

export interface P2pAggregatedDiagnosticsSummary {
  readonly schema: typeof P2P_DIAGNOSTICS_SUMMARY_SCHEMA;
  readonly generatedAt: number;
  readonly retentionMs: number;
  readonly bucketCount: number;
  readonly evictedBuckets: number;
  readonly totals: Readonly<{
    readonly counters: P2pAggregateCounters;
    readonly reasonCounts: Readonly<Record<string, number>>;
    readonly rttBuckets: P2pAggregateRttBuckets;
    readonly throughputBuckets: P2pAggregateThroughputBuckets;
  }>;
  readonly buckets: readonly P2pAggregatedDiagnosticsReport[];
}

const TOP_LEVEL_KEYS = [
  "v",
  "schema",
  "bucketStartUtcMs",
  "bucketDurationMs",
  "platform",
  "appVersionBucket",
  "networkClass",
  "policyRevision",
  "killGeneration",
  "counters",
  "reasonCounts",
  "rttBuckets",
  "throughputBuckets",
] as const;
const COUNTER_KEYS = [
  "attempts",
  "selectedDirect",
  "qualityPassed",
  "fallbacks",
  "remoteDisabledFallbacks",
] as const;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VERSION_BUCKET_RE = /^(?:\d{1,3}\.\d{1,3}\.x|other)$/;
const PLATFORM_SET = new Set<string>(P2P_AGGREGATE_PLATFORMS);
const NETWORK_SET = new Set<string>(P2P_AGGREGATE_NETWORK_CLASSES);
const REASON_SET = new Set<string>(P2P_AGGREGATE_DIAGNOSTIC_REASONS);
const ALLOWED_BUCKET_DURATION_SET = new Set<number>(P2P_DIAGNOSTICS_ALLOWED_BUCKET_DURATIONS_MS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function captureExactRecord(
  raw: unknown,
  allowedKeys: readonly string[],
  requireAll: boolean,
): Record<string, unknown> | null {
  if (!isPlainRecord(raw)) return null;
  if (Object.getOwnPropertySymbols(raw).length > 0) return null;
  const ownKeys = Object.getOwnPropertyNames(raw);
  const allowed = new Set(allowedKeys);
  const out: Record<string, unknown> = Object.create(null);
  for (const key of ownKeys) {
    if (FORBIDDEN_KEYS.has(key) || !allowed.has(key)) return null;
    // Capture each property once so getters cannot swap values mid-validation.
    try {
      out[key] = raw[key];
    } catch {
      return null;
    }
  }
  if (requireAll) {
    for (const key of allowedKeys) {
      if (!Object.prototype.hasOwnProperty.call(out, key)) return null;
    }
  }
  return out;
}

function readBoundedInt(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isSafeInteger(value)) {
    return null;
  }
  if (value < min || value > max) return null;
  return value === 0 ? 0 : value;
}

function parseCounterMap<K extends string>(
  raw: unknown,
  keys: readonly K[],
): Readonly<Record<K, number>> | null {
  const rec = captureExactRecord(raw, keys, true);
  if (!rec) return null;
  const out: Record<string, number> = Object.create(null);
  for (const key of keys) {
    const n = readBoundedInt(rec[key], 0, P2P_DIAGNOSTICS_MAX_COUNTER_PER_REPORT);
    if (n === null) return null;
    out[key] = n;
  }
  return Object.freeze(out) as Readonly<Record<K, number>>;
}

function parseReasonCounts(
  raw: unknown,
): Readonly<Partial<Record<P2pAggregateDiagnosticReason, number>>> | null {
  const rec = captureExactRecord(raw, P2P_AGGREGATE_DIAGNOSTIC_REASONS, false);
  if (!rec) return null;
  const out: Record<string, number> = Object.create(null);
  for (const key of Object.keys(rec)) {
    if (!REASON_SET.has(key)) return null;
    const n = readBoundedInt(rec[key], 0, P2P_DIAGNOSTICS_MAX_COUNTER_PER_REPORT);
    if (n === null) return null;
    if (n > 0) out[key] = n;
  }
  return Object.freeze(out) as Readonly<Partial<Record<P2pAggregateDiagnosticReason, number>>>;
}

export function parseAggregatedDiagnosticsReport(
  raw: unknown,
): P2pAggregatedDiagnosticsParseResult {
  const rec = captureExactRecord(raw, TOP_LEVEL_KEYS, true);
  if (!rec) return Object.freeze({ ok: false, code: "invalid_shape_or_unknown_key" });
  if (rec.v !== P2P_DIAGNOSTICS_AGGREGATE_VERSION || rec.schema !== P2P_DIAGNOSTICS_AGGREGATE_SCHEMA) {
    return Object.freeze({ ok: false, code: "unsupported_schema" });
  }
  const bucketDurationMs = readBoundedInt(
    rec.bucketDurationMs,
    P2P_DIAGNOSTICS_MIN_BUCKET_MS,
    P2P_DIAGNOSTICS_MAX_BUCKET_MS,
  );
  const bucketStartUtcMs = readBoundedInt(rec.bucketStartUtcMs, 0, Number.MAX_SAFE_INTEGER);
  if (bucketDurationMs === null || bucketStartUtcMs === null) {
    return Object.freeze({ ok: false, code: "invalid_bucket_time" });
  }
  if (!ALLOWED_BUCKET_DURATION_SET.has(bucketDurationMs)) {
    return Object.freeze({ ok: false, code: "invalid_bucket_duration" });
  }
  if (bucketStartUtcMs % bucketDurationMs !== 0) {
    return Object.freeze({ ok: false, code: "unaligned_bucket_start" });
  }
  if (typeof rec.platform !== "string" || !PLATFORM_SET.has(rec.platform)) {
    return Object.freeze({ ok: false, code: "invalid_platform" });
  }
  if (typeof rec.appVersionBucket !== "string" || !VERSION_BUCKET_RE.test(rec.appVersionBucket)) {
    return Object.freeze({ ok: false, code: "invalid_version_bucket" });
  }
  if (typeof rec.networkClass !== "string" || !NETWORK_SET.has(rec.networkClass)) {
    return Object.freeze({ ok: false, code: "invalid_network_class" });
  }
  const policyRevision = rec.policyRevision === null
    ? null
    : readBoundedInt(rec.policyRevision, 0, Number.MAX_SAFE_INTEGER);
  if (rec.policyRevision !== null && policyRevision === null) {
    return Object.freeze({ ok: false, code: "invalid_policy_revision" });
  }
  const killGeneration = readBoundedInt(rec.killGeneration, 0, Number.MAX_SAFE_INTEGER);
  if (killGeneration === null) {
    return Object.freeze({ ok: false, code: "invalid_kill_generation" });
  }
  const counters = parseCounterMap(rec.counters, COUNTER_KEYS);
  if (!counters) return Object.freeze({ ok: false, code: "invalid_counters" });
  const reasonCounts = parseReasonCounts(rec.reasonCounts);
  if (!reasonCounts) return Object.freeze({ ok: false, code: "invalid_reason_counts" });
  const rttBuckets = parseCounterMap(rec.rttBuckets, P2P_AGGREGATE_RTT_KEYS);
  if (!rttBuckets) return Object.freeze({ ok: false, code: "invalid_rtt_buckets" });
  const throughputBuckets = parseCounterMap(rec.throughputBuckets, P2P_AGGREGATE_THROUGHPUT_KEYS);
  if (!throughputBuckets) return Object.freeze({ ok: false, code: "invalid_throughput_buckets" });

  return Object.freeze({
    ok: true,
    report: Object.freeze({
      v: P2P_DIAGNOSTICS_AGGREGATE_VERSION,
      schema: P2P_DIAGNOSTICS_AGGREGATE_SCHEMA,
      bucketStartUtcMs,
      bucketDurationMs,
      platform: rec.platform as P2pAggregatePlatform,
      appVersionBucket: rec.appVersionBucket,
      networkClass: rec.networkClass as P2pAggregateNetworkClass,
      policyRevision,
      killGeneration,
      counters: counters as P2pAggregateCounters,
      reasonCounts,
      rttBuckets: rttBuckets as P2pAggregateRttBuckets,
      throughputBuckets: throughputBuckets as P2pAggregateThroughputBuckets,
    }),
  });
}

function satAdd(a: number, b: number): number {
  const sum = a + b;
  return sum > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : sum;
}

function bucketKey(report: P2pAggregatedDiagnosticsReport): string {
  return [
    report.bucketStartUtcMs,
    report.bucketDurationMs,
    report.platform,
    report.appVersionBucket,
    report.networkClass,
    report.policyRevision === null ? "none" : report.policyRevision,
    report.killGeneration,
  ].join("|");
}

function mergeReport(
  base: P2pAggregatedDiagnosticsReport,
  next: P2pAggregatedDiagnosticsReport,
): P2pAggregatedDiagnosticsReport {
  const reasonOut: Record<string, number> = Object.create(null);
  for (const key of P2P_AGGREGATE_DIAGNOSTIC_REASONS) {
    const total = satAdd(base.reasonCounts[key] ?? 0, next.reasonCounts[key] ?? 0);
    if (total > 0) reasonOut[key] = total;
  }
  return Object.freeze({
    ...base,
    counters: Object.freeze({
      attempts: satAdd(base.counters.attempts, next.counters.attempts),
      selectedDirect: satAdd(base.counters.selectedDirect, next.counters.selectedDirect),
      qualityPassed: satAdd(base.counters.qualityPassed, next.counters.qualityPassed),
      fallbacks: satAdd(base.counters.fallbacks, next.counters.fallbacks),
      remoteDisabledFallbacks: satAdd(
        base.counters.remoteDisabledFallbacks,
        next.counters.remoteDisabledFallbacks,
      ),
    }),
    reasonCounts: Object.freeze(reasonOut) as Readonly<Partial<Record<P2pAggregateDiagnosticReason, number>>>,
    rttBuckets: Object.freeze({
      lt_20ms: satAdd(base.rttBuckets.lt_20ms, next.rttBuckets.lt_20ms),
      "20_50ms": satAdd(base.rttBuckets["20_50ms"], next.rttBuckets["20_50ms"]),
      "50_150ms": satAdd(base.rttBuckets["50_150ms"], next.rttBuckets["50_150ms"]),
      "150_500ms": satAdd(base.rttBuckets["150_500ms"], next.rttBuckets["150_500ms"]),
      gt_500ms: satAdd(base.rttBuckets.gt_500ms, next.rttBuckets.gt_500ms),
    }),
    throughputBuckets: Object.freeze({
      lt_256k: satAdd(base.throughputBuckets.lt_256k, next.throughputBuckets.lt_256k),
      "256k_1m": satAdd(base.throughputBuckets["256k_1m"], next.throughputBuckets["256k_1m"]),
      "1m_5m": satAdd(base.throughputBuckets["1m_5m"], next.throughputBuckets["1m_5m"]),
      gt_5m: satAdd(base.throughputBuckets.gt_5m, next.throughputBuckets.gt_5m),
    }),
  });
}

function escapePromLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function promBlock(
  lines: string[],
  name: string,
  type: "counter" | "gauge",
  help: string,
  samples: readonly string[],
): void {
  lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...samples);
}

function cmpLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface StoredDiagnosticBucket {
  readonly report: P2pAggregatedDiagnosticsReport;
  readonly expiresAtMs: number;
}

export class P2pAggregatedDiagnosticsStore {
  readonly #retentionMs: number;
  readonly #windowMs: number;
  readonly #maxReportsPerWindow: number;
  readonly #maxBuckets: number;
  readonly #overflowPolicy: "evict_oldest" | "reject";
  readonly #buckets = new Map<string, StoredDiagnosticBucket>();
  #currentWindowIndex = -1;
  #currentWindowCount = 0;
  #evictedBuckets = 0;

  constructor(options: P2pAggregatedDiagnosticsStoreOptions = {}) {
    const retentionMs = options.retentionMs ?? P2P_DIAGNOSTICS_DEFAULT_RETENTION_MS;
    if (!Number.isSafeInteger(retentionMs) || retentionMs < P2P_DIAGNOSTICS_MIN_BUCKET_MS || retentionMs > P2P_DIAGNOSTICS_MAX_RETENTION_MS) {
      throw new RangeError("p2p_diagnostics_retention_out_of_range");
    }
    const windowMs = options.windowMs ?? 60_000;
    if (!Number.isSafeInteger(windowMs) || windowMs < 1_000 || windowMs > P2P_DIAGNOSTICS_MAX_BUCKET_MS) {
      throw new RangeError("p2p_diagnostics_window_out_of_range");
    }
    const maxReportsPerWindow = options.maxReportsPerWindow ?? 100;
    if (!Number.isSafeInteger(maxReportsPerWindow) || maxReportsPerWindow < 1 || maxReportsPerWindow > 100_000) {
      throw new RangeError("p2p_diagnostics_sampling_cap_out_of_range");
    }
    const maxBuckets = options.maxBuckets ?? 1_024;
    if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1 || maxBuckets > 10_000) {
      throw new RangeError("p2p_diagnostics_max_buckets_out_of_range");
    }
    this.#retentionMs = retentionMs;
    this.#windowMs = windowMs;
    this.#maxReportsPerWindow = maxReportsPerWindow;
    this.#maxBuckets = maxBuckets;
    this.#overflowPolicy = options.bucketOverflowPolicy ?? "evict_oldest";
  }

  purgeExpired(nowMs: number): number {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) return 0;
    let purged = 0;
    for (const [key, entry] of this.#buckets.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        this.#buckets.delete(key);
        purged += 1;
      }
    }
    return purged;
  }

  ingest(raw: unknown, nowMs: number): P2pAggregatedDiagnosticsIngestResult {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
      return Object.freeze({ accepted: false, reason: "invalid_report", detail: "invalid_now" });
    }
    this.purgeExpired(nowMs);
    const parsed = parseAggregatedDiagnosticsReport(raw);
    if (!parsed.ok) {
      return Object.freeze({ accepted: false, reason: "invalid_report", detail: parsed.code });
    }
    const { report } = parsed;
    if (report.bucketStartUtcMs > nowMs + P2P_DIAGNOSTICS_MAX_FUTURE_SKEW_MS) {
      return Object.freeze({ accepted: false, reason: "future_bucket" });
    }
    const candidateExpiresAt = Math.min(report.bucketStartUtcMs, nowMs) + this.#retentionMs;
    if (candidateExpiresAt <= nowMs) {
      return Object.freeze({ accepted: false, reason: "expired_bucket" });
    }
    const windowIndex = Math.floor(nowMs / this.#windowMs);
    // Advance only forward so backward clock skew can never reset the sampling cap.
    if (windowIndex > this.#currentWindowIndex) {
      this.#currentWindowIndex = windowIndex;
      this.#currentWindowCount = 0;
    }
    if (this.#currentWindowCount >= this.#maxReportsPerWindow) {
      return Object.freeze({ accepted: false, reason: "sampling_capped" });
    }
    const key = bucketKey(report);
    const existing = this.#buckets.get(key);
    if (!existing && this.#buckets.size >= this.#maxBuckets) {
      if (this.#overflowPolicy === "reject") {
        return Object.freeze({ accepted: false, reason: "bucket_cap_reached" });
      }
      this.#evictOldestBucket();
    }
    this.#currentWindowCount += 1;
    this.#buckets.set(
      key,
      existing
        ? {
            report: mergeReport(existing.report, report),
            expiresAtMs: Math.min(existing.expiresAtMs, candidateExpiresAt),
          }
        : { report, expiresAtMs: candidateExpiresAt },
    );
    return Object.freeze({ accepted: true, reason: "accepted", bucketCount: this.#buckets.size });
  }

  #evictOldestBucket(): void {
    let oldestKey: string | null = null;
    let oldestStart = Number.POSITIVE_INFINITY;
    for (const [key, entry] of this.#buckets.entries()) {
      if (entry.report.bucketStartUtcMs < oldestStart) {
        oldestStart = entry.report.bucketStartUtcMs;
        oldestKey = key;
      }
    }
    if (oldestKey !== null) {
      this.#buckets.delete(oldestKey);
      this.#evictedBuckets += 1;
    }
  }

  #sortedBuckets(nowMs: number): P2pAggregatedDiagnosticsReport[] {
    this.purgeExpired(nowMs);
    return [...this.#buckets.values()].map((e) => e.report).sort((a, b) =>
      a.bucketStartUtcMs - b.bucketStartUtcMs ||
      cmpLex(a.platform, b.platform) ||
      cmpLex(a.networkClass, b.networkClass) ||
      cmpLex(a.appVersionBucket, b.appVersionBucket),
    );
  }

  exportSummary(nowMs: number): P2pAggregatedDiagnosticsSummary {
    const buckets = this.#sortedBuckets(nowMs);
    let attempts = 0; let selectedDirect = 0; let qualityPassed = 0;
    let fallbacks = 0; let remoteDisabledFallbacks = 0;
    const reasonTotals: Record<string, number> = Object.create(null);
    const rttTotals: Record<P2pAggregateRttKey, number> = {
      lt_20ms: 0, "20_50ms": 0, "50_150ms": 0, "150_500ms": 0, gt_500ms: 0,
    };
    const tpTotals: Record<P2pAggregateThroughputKey, number> = {
      lt_256k: 0, "256k_1m": 0, "1m_5m": 0, gt_5m: 0,
    };
    for (const b of buckets) {
      attempts = satAdd(attempts, b.counters.attempts);
      selectedDirect = satAdd(selectedDirect, b.counters.selectedDirect);
      qualityPassed = satAdd(qualityPassed, b.counters.qualityPassed);
      fallbacks = satAdd(fallbacks, b.counters.fallbacks);
      remoteDisabledFallbacks = satAdd(remoteDisabledFallbacks, b.counters.remoteDisabledFallbacks);
      for (const r of P2P_AGGREGATE_DIAGNOSTIC_REASONS) {
        const count = b.reasonCounts[r] ?? 0;
        if (count > 0) reasonTotals[r] = satAdd(reasonTotals[r] ?? 0, count);
      }
      for (const k of P2P_AGGREGATE_RTT_KEYS) rttTotals[k] = satAdd(rttTotals[k], b.rttBuckets[k]);
      for (const k of P2P_AGGREGATE_THROUGHPUT_KEYS) tpTotals[k] = satAdd(tpTotals[k], b.throughputBuckets[k]);
    }
    return Object.freeze({
      schema: P2P_DIAGNOSTICS_SUMMARY_SCHEMA,
      generatedAt: nowMs,
      retentionMs: this.#retentionMs,
      bucketCount: buckets.length,
      evictedBuckets: this.#evictedBuckets,
      totals: Object.freeze({
        counters: Object.freeze({ attempts, selectedDirect, qualityPassed, fallbacks, remoteDisabledFallbacks }),
        reasonCounts: Object.freeze(reasonTotals),
        rttBuckets: Object.freeze(rttTotals),
        throughputBuckets: Object.freeze(tpTotals),
      }),
      buckets: Object.freeze(buckets),
    });
  }

  renderPrometheus(nowMs: number): string {
    const buckets = this.#sortedBuckets(nowMs);
    const rolled = new Map<string, {
      platform: string;
      networkClass: string;
      appVersionBucket: string;
      bucket: string;
      attempts: number;
      selectedDirect: number;
      qualityPassed: number;
      fallbacks: number;
      remoteDisabledFallbacks: number;
      rtt: Record<P2pAggregateRttKey, number>;
      tp: Record<P2pAggregateThroughputKey, number>;
      reasons: Record<string, number>;
    }>();
    for (const b of buckets) {
      const bucketSec = String(Math.floor(b.bucketStartUtcMs / 1_000));
      const key = `${b.platform}|${b.networkClass}|${b.appVersionBucket}|${bucketSec}`;
      let acc = rolled.get(key);
      if (!acc) {
        acc = {
          platform: b.platform,
          networkClass: b.networkClass,
          appVersionBucket: b.appVersionBucket,
          bucket: bucketSec,
          attempts: 0,
          selectedDirect: 0,
          qualityPassed: 0,
          fallbacks: 0,
          remoteDisabledFallbacks: 0,
          rtt: { lt_20ms: 0, "20_50ms": 0, "50_150ms": 0, "150_500ms": 0, gt_500ms: 0 },
          tp: { lt_256k: 0, "256k_1m": 0, "1m_5m": 0, gt_5m: 0 },
          reasons: Object.create(null) as Record<string, number>,
        };
        rolled.set(key, acc);
      }
      acc.attempts = satAdd(acc.attempts, b.counters.attempts);
      acc.selectedDirect = satAdd(acc.selectedDirect, b.counters.selectedDirect);
      acc.qualityPassed = satAdd(acc.qualityPassed, b.counters.qualityPassed);
      acc.fallbacks = satAdd(acc.fallbacks, b.counters.fallbacks);
      acc.remoteDisabledFallbacks = satAdd(acc.remoteDisabledFallbacks, b.counters.remoteDisabledFallbacks);
      for (const k of P2P_AGGREGATE_RTT_KEYS) acc.rtt[k] = satAdd(acc.rtt[k], b.rttBuckets[k]);
      for (const k of P2P_AGGREGATE_THROUGHPUT_KEYS) acc.tp[k] = satAdd(acc.tp[k], b.throughputBuckets[k]);
      for (const r of P2P_AGGREGATE_DIAGNOSTIC_REASONS) {
        const count = b.reasonCounts[r] ?? 0;
        if (count > 0) acc.reasons[r] = satAdd(acc.reasons[r] ?? 0, count);
      }
    }
    const labels = (e: { platform: string; networkClass: string; appVersionBucket: string; bucket: string }) =>
      `platform="${escapePromLabel(e.platform)}",network_class="${escapePromLabel(e.networkClass)}",version_bucket="${escapePromLabel(e.appVersionBucket)}",bucket="${escapePromLabel(e.bucket)}"`;
    const rows = [...rolled.values()];
    const lines: string[] = [];
    promBlock(lines, "sovrel_p2p_diagnostics_buckets_active", "gauge", "Active coarse P2P diagnostic buckets.", [
      `sovrel_p2p_diagnostics_buckets_active ${buckets.length}`,
    ]);
    promBlock(lines, "sovrel_p2p_diagnostics_buckets_evicted_total", "counter", "Evicted coarse P2P diagnostic buckets.", [
      `sovrel_p2p_diagnostics_buckets_evicted_total ${this.#evictedBuckets}`,
    ]);
    promBlock(lines, "sovrel_p2p_diagnostics_attempts_total", "counter", "Coarse P2P attempt count.",
      rows.map((r) => `sovrel_p2p_diagnostics_attempts_total{${labels(r)}} ${r.attempts}`));
    promBlock(lines, "sovrel_p2p_diagnostics_selected_direct_total", "counter", "Coarse P2P direct selections.",
      rows.map((r) => `sovrel_p2p_diagnostics_selected_direct_total{${labels(r)}} ${r.selectedDirect}`));
    promBlock(lines, "sovrel_p2p_diagnostics_quality_passed_total", "counter", "Coarse P2P quality-passed windows.",
      rows.map((r) => `sovrel_p2p_diagnostics_quality_passed_total{${labels(r)}} ${r.qualityPassed}`));
    promBlock(lines, "sovrel_p2p_diagnostics_fallbacks_total", "counter", "Coarse P2P fallback count.",
      rows.map((r) => `sovrel_p2p_diagnostics_fallbacks_total{${labels(r)}} ${r.fallbacks}`));
    promBlock(lines, "sovrel_p2p_diagnostics_remote_disabled_fallbacks_total", "counter", "Coarse P2P remote-disable fallbacks.",
      rows.map((r) => `sovrel_p2p_diagnostics_remote_disabled_fallbacks_total{${labels(r)}} ${r.remoteDisabledFallbacks}`));
    for (const k of P2P_AGGREGATE_RTT_KEYS) {
      promBlock(lines, `sovrel_p2p_diagnostics_rtt_${k}_total`, "counter", `Coarse RTT bucket ${k}.`,
        rows.map((r) => `sovrel_p2p_diagnostics_rtt_${k}_total{${labels(r)}} ${r.rtt[k]}`));
    }
    for (const k of P2P_AGGREGATE_THROUGHPUT_KEYS) {
      promBlock(lines, `sovrel_p2p_diagnostics_throughput_${k}_total`, "counter", `Coarse throughput bucket ${k}.`,
        rows.map((r) => `sovrel_p2p_diagnostics_throughput_${k}_total{${labels(r)}} ${r.tp[k]}`));
    }
    for (const reason of P2P_AGGREGATE_DIAGNOSTIC_REASONS) {
      const reasonSamples = rows
        .filter((r) => (r.reasons[reason] ?? 0) > 0)
        .map((r) => `sovrel_p2p_diagnostics_reason_${reason}_total{${labels(r)}} ${r.reasons[reason] ?? 0}`);
      if (reasonSamples.length > 0) {
        promBlock(lines, `sovrel_p2p_diagnostics_reason_${reason}_total`, "counter", `Coarse reason ${reason}.`, reasonSamples);
      }
    }
    return `${lines.join("\n")}\n`;
  }
}
