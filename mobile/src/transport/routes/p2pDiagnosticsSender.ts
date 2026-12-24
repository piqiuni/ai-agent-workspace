import { sanitizeDiagnosticInput, type P2pDiagnosticsBuffer } from './p2pDiagnostics';
import type { P2pDiagnosticEntry, P2pStayOnRelayReason } from './p2pPathTypes';
import type { P2pRolloutNetworkClass, P2pRolloutPlatform } from './p2pRolloutClient';

export const P2P_DIAGNOSTICS_AGGREGATE_VERSION = 1 as const;
export const P2P_DIAGNOSTICS_AGGREGATE_SCHEMA = 'p2p-diagnostics-aggregate-v1' as const;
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
export const P2P_DIAGNOSTICS_DEFAULT_BUCKET_MS = 300_000;
export const P2P_DIAGNOSTICS_DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
export const P2P_DIAGNOSTICS_MAX_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const P2P_DIAGNOSTICS_MAX_COUNTER = 1_000_000;

export const P2P_AGGREGATE_DIAGNOSTIC_REASONS = Object.freeze([
  'policy_unavailable',
  'policy_disabled',
  'kill_switched',
  'platform_unsupported',
  'permission_denied',
  'strict_route_preference',
  'direct_unavailable',
  'quality_not_better',
  'backoff_cooling',
  'attempt_limit_reached',
  'app_backgrounded',
  'network_changed',
  'auth_invalidated',
  'cleanup_blocked',
  'handoff_disabled',
  'other',
] as const);

export type P2pAggregateDiagnosticReason = (typeof P2P_AGGREGATE_DIAGNOSTIC_REASONS)[number];

export interface P2pAggregatedDiagnosticsReport {
  readonly v: typeof P2P_DIAGNOSTICS_AGGREGATE_VERSION;
  readonly schema: typeof P2P_DIAGNOSTICS_AGGREGATE_SCHEMA;
  readonly bucketStartUtcMs: number;
  readonly bucketDurationMs: number;
  readonly platform: P2pRolloutPlatform;
  readonly appVersionBucket: string;
  readonly networkClass: P2pRolloutNetworkClass;
  readonly policyRevision: number | null;
  readonly killGeneration: number;
  readonly counters: Readonly<{
    readonly attempts: number;
    readonly selectedDirect: number;
    readonly qualityPassed: number;
    readonly fallbacks: number;
    readonly remoteDisabledFallbacks: number;
  }>;
  readonly reasonCounts: Readonly<Partial<Record<P2pAggregateDiagnosticReason, number>>>;
  readonly rttBuckets: Readonly<{
    readonly lt_20ms: number;
    readonly '20_50ms': number;
    readonly '50_150ms': number;
    readonly '150_500ms': number;
    readonly gt_500ms: number;
  }>;
  readonly throughputBuckets: Readonly<{
    readonly lt_256k: number;
    readonly '256k_1m': number;
    readonly '1m_5m': number;
    readonly gt_5m: number;
  }>;
}

export interface P2pDiagnosticsSenderOptions {
  readonly platform: P2pRolloutPlatform;
  readonly appVersion: string;
  readonly networkClass?: P2pRolloutNetworkClass;
  readonly bucketDurationMs?: number;
  readonly retentionMs?: number;
  readonly windowMs?: number;
  readonly maxReportsPerWindow?: number;
  readonly maxQueuedReports?: number;
  readonly backoffBaseMs?: number;
  readonly maxBackoffMs?: number;
  readonly sendReport: (report: P2pAggregatedDiagnosticsReport) => Promise<boolean | void>;
  readonly now?: () => number;
}

const REASON_SET = new Set<string>(P2P_AGGREGATE_DIAGNOSTIC_REASONS);
const ALLOWED_BUCKET_DURATION_SET = new Set<number>(P2P_DIAGNOSTICS_ALLOWED_BUCKET_DURATIONS_MS);
const SEMVER_COARSE_RE = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}(?:[-+][A-Za-z0-9.-]+)?$/;

function assertAllowedBucketDuration(value: number | undefined): number {
  const candidate = value ?? P2P_DIAGNOSTICS_DEFAULT_BUCKET_MS;
  if (!Number.isSafeInteger(candidate) || !ALLOWED_BUCKET_DURATION_SET.has(candidate)) {
    throw new RangeError('p2p_diagnostics_bucket_duration_invalid');
  }
  return candidate;
}

export function coarsenAppVersion(version: string | null | undefined): string {
  if (typeof version !== 'string' || version.length > 64) return 'other';
  const match = SEMVER_COARSE_RE.exec(version);
  if (!match) return 'other';
  return `${match[1]}.${match[2]}.x`;
}

export function alignBucketStartUtcMs(timestampMs: number, bucketDurationMs: number): number {
  return Math.floor(timestampMs / bucketDurationMs) * bucketDurationMs;
}

function clampSafeInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const candidate = value ?? fallback;
  if (!Number.isSafeInteger(candidate)) return fallback;
  return Math.max(min, Math.min(max, candidate));
}

function satInc(current: number): number {
  return current >= P2P_DIAGNOSTICS_MAX_COUNTER ? P2P_DIAGNOSTICS_MAX_COUNTER : current + 1;
}

function mapReason(reason: P2pStayOnRelayReason): P2pAggregateDiagnosticReason | null {
  if (reason === 'none' || reason === 'direct_not_attempted' || reason === 'checking_direct') {
    return null;
  }
  return REASON_SET.has(reason) ? (reason as P2pAggregateDiagnosticReason) : 'other';
}

interface MutableBucket {
  bucketStartUtcMs: number;
  attempts: number;
  selectedDirect: number;
  qualityPassed: number;
  fallbacks: number;
  remoteDisabledFallbacks: number;
  reasonCounts: Record<string, number>;
  rtt: { lt_20ms: number; '20_50ms': number; '50_150ms': number; '150_500ms': number; gt_500ms: number };
  tp: { lt_256k: number; '256k_1m': number; '1m_5m': number; gt_5m: number };
}

function emptyBucket(bucketStartUtcMs: number): MutableBucket {
  return {
    bucketStartUtcMs,
    attempts: 0,
    selectedDirect: 0,
    qualityPassed: 0,
    fallbacks: 0,
    remoteDisabledFallbacks: 0,
    reasonCounts: Object.create(null) as Record<string, number>,
    rtt: { lt_20ms: 0, '20_50ms': 0, '50_150ms': 0, '150_500ms': 0, gt_500ms: 0 },
    tp: { lt_256k: 0, '256k_1m': 0, '1m_5m': 0, gt_5m: 0 },
  };
}

/**
 * Pure Hermes/RN-safe aggregator producing strict `p2p-diagnostics-aggregate-v1`
 * reports with zero PII, device/route/session IDs, IPs, ports, SDPs, or tokens.
 */
export function buildAggregatedDiagnosticsReports(input: Readonly<{
  entries: readonly unknown[];
  platform: P2pRolloutPlatform;
  appVersion: string;
  networkClass: P2pRolloutNetworkClass;
  policyRevision: number | null;
  killGeneration: number;
  bucketDurationMs: number;
}>): readonly P2pAggregatedDiagnosticsReport[] {
  const bucketDurationMs = assertAllowedBucketDuration(input.bucketDurationMs);
  const appVersionBucket = coarsenAppVersion(input.appVersion);
  const policyRevision =
    typeof input.policyRevision === 'number' &&
    Number.isSafeInteger(input.policyRevision) &&
    input.policyRevision >= 0
      ? input.policyRevision
      : null;
  const killGeneration =
    Number.isSafeInteger(input.killGeneration) && input.killGeneration >= 0
      ? input.killGeneration
      : 0;

  const grouped = new Map<number, MutableBucket>();
  for (const raw of input.entries) {
    let entry: P2pDiagnosticEntry | null;
    try {
      entry = sanitizeDiagnosticInput(raw);
    } catch {
      continue;
    }
    if (entry === null) continue;
    const start = alignBucketStartUtcMs(entry.at, bucketDurationMs);
    let b = grouped.get(start);
    if (!b) {
      b = emptyBucket(start);
      grouped.set(start, b);
    }
    if (entry.event === 'attempt_started') b.attempts = satInc(b.attempts);
    if (entry.event === 'handoff_commit' && entry.code === 'handoff_committed') {
      b.selectedDirect = satInc(b.selectedDirect);
    }
    if (entry.event === 'quality_evaluated' && entry.code === 'quality_accepted') {
      b.qualityPassed = satInc(b.qualityPassed);
    }
    if (entry.event === 'fallback_to_relay') {
      b.fallbacks = satInc(b.fallbacks);
      if (
        entry.reason === 'kill_switched' ||
        entry.code === 'kill_switched' ||
        entry.reason === 'policy_disabled' ||
        entry.code === 'policy_disabled'
      ) {
        b.remoteDisabledFallbacks = satInc(b.remoteDisabledFallbacks);
      }
    }
    const mappedReason = mapReason(entry.reason);
    if (mappedReason !== null) {
      b.reasonCounts[mappedReason] = satInc(b.reasonCounts[mappedReason] ?? 0);
    }
    if (entry.rttBucket !== 'none') b.rtt[entry.rttBucket] = satInc(b.rtt[entry.rttBucket]);
    if (entry.throughputBucket !== 'none') b.tp[entry.throughputBucket] = satInc(b.tp[entry.throughputBucket]);
  }

  return Object.freeze(
    [...grouped.values()]
      .sort((a, b) => a.bucketStartUtcMs - b.bucketStartUtcMs)
      .map((b) =>
        Object.freeze({
          v: P2P_DIAGNOSTICS_AGGREGATE_VERSION,
          schema: P2P_DIAGNOSTICS_AGGREGATE_SCHEMA,
          bucketStartUtcMs: b.bucketStartUtcMs,
          bucketDurationMs,
          platform: input.platform,
          appVersionBucket,
          networkClass: input.networkClass,
          policyRevision,
          killGeneration,
          counters: Object.freeze({
            attempts: b.attempts,
            selectedDirect: b.selectedDirect,
            qualityPassed: b.qualityPassed,
            fallbacks: b.fallbacks,
            remoteDisabledFallbacks: b.remoteDisabledFallbacks,
          }),
          reasonCounts: Object.freeze(b.reasonCounts) as Readonly<
            Partial<Record<P2pAggregateDiagnosticReason, number>>
          >,
          rttBuckets: Object.freeze({ ...b.rtt }),
          throughputBuckets: Object.freeze({ ...b.tp }),
        }),
      ),
  );
}

interface QueuedDiagnosticEntry {
  readonly report: P2pAggregatedDiagnosticsReport;
  readonly expiresAtMs: number;
}

/**
 * Failure-isolated, sampling-capped, retention-bounded sender for coarse
 * aggregated P2P diagnostics. Never throws into or blocks Relay traffic.
 */
export class P2pDiagnosticsSender {
  readonly #platform: P2pRolloutPlatform;
  readonly #bucketDurationMs: number;
  readonly #retentionMs: number;
  readonly #windowMs: number;
  readonly #maxReportsPerWindow: number;
  readonly #maxQueuedReports: number;
  readonly #backoffBaseMs: number;
  readonly #maxBackoffMs: number;
  readonly #sendReport: P2pDiagnosticsSenderOptions['sendReport'];
  readonly #now: () => number;
  readonly #queue: QueuedDiagnosticEntry[] = [];

  #appVersion: string;
  #networkClass: P2pRolloutNetworkClass;
  #windowIndex = -1;
  #windowCount = 0;
  #consecutiveFailures = 0;
  #nextSendAtMs = 0;
  #flushing = false;

  constructor(options: P2pDiagnosticsSenderOptions) {
    this.#platform = options.platform;
    this.#appVersion = options.appVersion;
    this.#networkClass = options.networkClass ?? 'other';
    this.#bucketDurationMs = assertAllowedBucketDuration(options.bucketDurationMs);
    this.#retentionMs = clampSafeInt(
      options.retentionMs,
      P2P_DIAGNOSTICS_DEFAULT_RETENTION_MS,
      P2P_DIAGNOSTICS_MIN_BUCKET_MS,
      P2P_DIAGNOSTICS_MAX_RETENTION_MS,
    );
    this.#windowMs = clampSafeInt(options.windowMs, 60_000, 1_000, P2P_DIAGNOSTICS_MAX_BUCKET_MS);
    this.#maxReportsPerWindow = clampSafeInt(options.maxReportsPerWindow, 20, 1, 10_000);
    this.#maxQueuedReports = clampSafeInt(options.maxQueuedReports, 32, 1, 1_024);
    this.#backoffBaseMs = clampSafeInt(options.backoffBaseMs, 30_000, 1_000, 3_600_000);
    this.#maxBackoffMs = clampSafeInt(
      options.maxBackoffMs,
      300_000,
      this.#backoffBaseMs,
      24 * 60 * 60 * 1_000,
    );
    this.#sendReport = options.sendReport;
    this.#now = options.now ?? Date.now;
  }

  setContext(patch: Readonly<{ appVersion?: string; networkClass?: P2pRolloutNetworkClass }>): void {
    if (patch.appVersion !== undefined) this.#appVersion = patch.appVersion;
    if (patch.networkClass !== undefined) this.#networkClass = patch.networkClass;
  }

  purgeExpired(nowMs: number = this.#now()): number {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) return 0;
    let purged = 0;
    for (let i = this.#queue.length - 1; i >= 0; i -= 1) {
      const item = this.#queue[i];
      if (item !== undefined && item.expiresAtMs <= nowMs) {
        this.#queue.splice(i, 1);
        purged += 1;
      }
    }
    return purged;
  }

  enqueueEntries(
    entries: readonly unknown[],
    meta: Readonly<{ policyRevision: number | null; killGeneration: number }>,
    nowMs: number = this.#now(),
  ): Readonly<{ enqueued: number; dropped: number; capped: boolean }> {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
      return Object.freeze({ enqueued: 0, dropped: entries.length, capped: false });
    }
    this.purgeExpired(nowMs);
    const reports = buildAggregatedDiagnosticsReports({
      entries,
      platform: this.#platform,
      appVersion: this.#appVersion,
      networkClass: this.#networkClass,
      policyRevision: meta.policyRevision,
      killGeneration: meta.killGeneration,
      bucketDurationMs: this.#bucketDurationMs,
    });
    const windowIndex = Math.floor(nowMs / this.#windowMs);
    // Advance only forward so backward clock skew can never reset the sampling cap.
    if (windowIndex > this.#windowIndex) {
      this.#windowIndex = windowIndex;
      this.#windowCount = 0;
    }
    let enqueued = 0;
    let dropped = 0;
    let capped = false;
    for (const report of reports) {
      if (report.bucketStartUtcMs > nowMs + P2P_DIAGNOSTICS_MAX_FUTURE_SKEW_MS) {
        dropped += 1;
        continue;
      }
      const expiresAtMs = Math.min(report.bucketStartUtcMs, nowMs) + this.#retentionMs;
      if (expiresAtMs <= nowMs) {
        dropped += 1;
        continue;
      }
      if (this.#windowCount >= this.#maxReportsPerWindow) {
        capped = true;
        dropped += 1;
        continue;
      }
      this.#windowCount += 1;
      this.#queue.push({ report, expiresAtMs });
      enqueued += 1;
      if (this.#queue.length > this.#maxQueuedReports) {
        this.#queue.shift();
        dropped += 1;
      }
    }
    return Object.freeze({ enqueued, dropped, capped });
  }

  enqueueFromBuffer(
    buffer: Pick<P2pDiagnosticsBuffer, 'snapshot'>,
    meta: Readonly<{ policyRevision: number | null; killGeneration: number }>,
    nowMs: number = this.#now(),
  ): Readonly<{ enqueued: number; dropped: number; capped: boolean }> {
    return this.enqueueEntries(buffer.snapshot(), meta, nowMs);
  }

  getQueueSnapshot(): readonly P2pAggregatedDiagnosticsReport[] {
    return Object.freeze(this.#queue.map((entry) => entry.report));
  }

  getBackoffState(): Readonly<{ consecutiveFailures: number; nextSendAtMs: number }> {
    return Object.freeze({
      consecutiveFailures: this.#consecutiveFailures,
      nextSendAtMs: this.#nextSendAtMs,
    });
  }

  async flush(
    nowMs: number = this.#now(),
  ): Promise<Readonly<{ sent: number; failed: number; deferred: boolean; purged: number }>> {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
      return Object.freeze({ sent: 0, failed: 0, deferred: this.#queue.length > 0, purged: 0 });
    }
    const purged = this.purgeExpired(nowMs);
    if (this.#flushing || (this.#nextSendAtMs > 0 && nowMs < this.#nextSendAtMs)) {
      return Object.freeze({ sent: 0, failed: 0, deferred: this.#queue.length > 0, purged });
    }
    if (this.#queue.length === 0) {
      return Object.freeze({ sent: 0, failed: 0, deferred: false, purged });
    }
    this.#flushing = true;
    let sent = 0;
    let failed = 0;
    try {
      while (this.#queue.length > 0) {
        const next = this.#queue[0]!;
        let ok = false;
        try {
          const result = await this.#sendReport(next.report);
          ok = result !== false;
        } catch {
          ok = false;
        }
        if (!ok) {
          failed += 1;
          this.#consecutiveFailures += 1;
          const exponent = Math.min(20, Math.max(0, this.#consecutiveFailures - 1));
          const delay = Math.min(this.#maxBackoffMs, this.#backoffBaseMs * 2 ** exponent);
          this.#nextSendAtMs = nowMs + delay;
          break;
        }
        // Only shift if head was not already evicted by enqueueEntries mid-flight.
        if (this.#queue[0] === next) this.#queue.shift();
        sent += 1;
        this.#consecutiveFailures = 0;
        this.#nextSendAtMs = 0;
      }
    } finally {
      this.#flushing = false;
    }
    return Object.freeze({ sent, failed, deferred: failed > 0, purged });
  }
}
