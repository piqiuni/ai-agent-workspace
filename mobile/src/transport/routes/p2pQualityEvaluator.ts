import {
  MIN_DEGRADE_WINDOWS,
  MIN_PASS_WINDOWS,
  MIN_RETRY_COOLDOWN_MS,
  evaluateQualityPair,
  parseQualityPolicy,
  parseQualityReport,
  type QualityEvaluation,
  type QualityPolicy,
  type QualityState,
} from '@sovrel/p2p-transport';
import type {
  P2pDiagnosticCode,
  P2pRttBucket,
  P2pStayOnRelayReason,
  P2pThroughputBucket,
  ValidatedP2pAttemptPolicy,
} from './p2pPathTypes';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function bucketRttMicros(rttMicros: number | null | undefined): P2pRttBucket {
  if (typeof rttMicros !== 'number' || !Number.isFinite(rttMicros) || rttMicros < 0) {
    return 'none';
  }
  if (rttMicros < 20_000) return 'lt_20ms';
  if (rttMicros < 50_000) return '20_50ms';
  if (rttMicros < 150_000) return '50_150ms';
  if (rttMicros < 500_000) return '150_500ms';
  return 'gt_500ms';
}

export function bucketThroughputBytesPerSec(
  bytesPerSecond: number | null | undefined,
): P2pThroughputBucket {
  if (
    typeof bytesPerSecond !== 'number' ||
    !Number.isFinite(bytesPerSecond) ||
    bytesPerSecond < 0
  ) {
    return 'none';
  }
  if (bytesPerSecond < 262_144) return 'lt_256k';
  if (bytesPerSecond < 1_048_576) return '256k_1m';
  if (bytesPerSecond < 5_242_880) return '1m_5m';
  return 'gt_5m';
}

export type ParsedAttemptPolicyResult =
  | Readonly<{ ok: true; policy: ValidatedP2pAttemptPolicy }>
  | Readonly<{
      ok: false;
      reason: P2pStayOnRelayReason;
      code: P2pDiagnosticCode;
      envelopeValid: boolean;
      policyRevision?: number;
      killGeneration?: number;
      enabled?: boolean;
    }>;

/**
 * Parses and validates an attempt policy fail-closed. No hardcoded global RTT
 * or throughput percentage exists anywhere in this module; all thresholds come
 * exclusively from the verified `QualityPolicy`.
 */
export function parseAttemptPolicy(
  input: unknown,
  options: Readonly<{
    now: number;
    platform?: 'android' | 'ios';
    protocolVersion?: number;
  }>,
): ParsedAttemptPolicyResult {
  if (input === null || input === undefined) {
    return Object.freeze({
      ok: false,
      reason: 'policy_unavailable',
      code: 'policy_missing',
      envelopeValid: false,
    });
  }
  if (!isRecord(input)) {
    return Object.freeze({
      ok: false,
      reason: 'policy_unavailable',
      code: 'policy_invalid',
      envelopeValid: false,
    });
  }
  const {
    enabled,
    policyRevision,
    killGeneration,
    issuedAt,
    expiresAt,
    qualityPolicy,
    allowedPlatforms,
    minProtocolVersion,
  } = input;

  if (
    typeof enabled !== 'boolean' ||
    !isNonNegativeSafeInt(policyRevision) ||
    !isNonNegativeSafeInt(killGeneration) ||
    !isNonNegativeSafeInt(expiresAt) ||
    (issuedAt !== undefined && (!isNonNegativeSafeInt(issuedAt) || issuedAt >= expiresAt))
  ) {
    return Object.freeze({
      ok: false,
      reason: 'policy_unavailable',
      code: 'policy_invalid',
      envelopeValid: false,
    });
  }
  if (allowedPlatforms !== undefined) {
    if (
      !Array.isArray(allowedPlatforms) ||
      allowedPlatforms.some((item) => item !== 'android' && item !== 'ios')
    ) {
      return Object.freeze({
        ok: false,
        reason: 'policy_unavailable',
        code: 'policy_invalid',
        envelopeValid: false,
      });
    }
  }
  if (minProtocolVersion !== undefined && !isNonNegativeSafeInt(minProtocolVersion)) {
    return Object.freeze({
      ok: false,
      reason: 'policy_unavailable',
      code: 'policy_invalid',
      envelopeValid: false,
    });
  }

  if ((issuedAt !== undefined && options.now < issuedAt) || options.now >= expiresAt) {
    return Object.freeze({
      ok: false,
      reason: 'policy_unavailable',
      code: 'policy_expired',
      envelopeValid: true,
      killGeneration,
      enabled,
    });
  }
  if (!enabled) {
    return Object.freeze({
      ok: false,
      reason: 'policy_disabled',
      code: 'policy_disabled',
      envelopeValid: true,
      policyRevision,
      killGeneration,
      enabled: false,
    });
  }
  if (
    allowedPlatforms !== undefined &&
    (options.platform === undefined || !allowedPlatforms.includes(options.platform))
  ) {
    return Object.freeze({
      ok: false,
      reason: 'platform_unsupported',
      code: 'platform_unsupported',
      envelopeValid: true,
      killGeneration,
      enabled: true,
    });
  }
  if (
    minProtocolVersion !== undefined &&
    (options.protocolVersion === undefined || options.protocolVersion < minProtocolVersion)
  ) {
    return Object.freeze({
      ok: false,
      reason: 'policy_unavailable',
      code: 'protocol_incompatible',
      envelopeValid: true,
      killGeneration,
      enabled: true,
    });
  }

  let parsedQuality: QualityPolicy;
  try {
    parsedQuality = parseQualityPolicy(qualityPolicy);
  } catch {
    return Object.freeze({
      ok: false,
      reason: 'policy_unavailable',
      code: 'policy_invalid',
      envelopeValid: true,
      killGeneration,
      enabled: true,
    });
  }
  if (
    parsedQuality.policyRevision !== policyRevision ||
    parsedQuality.killGeneration !== killGeneration
  ) {
    return Object.freeze({
      ok: false,
      reason: 'policy_unavailable',
      code: 'quality_policy_mismatch',
      envelopeValid: true,
      killGeneration,
      enabled: true,
    });
  }

  return Object.freeze({
    ok: true,
    policy: Object.freeze({
      enabled: true,
      policyRevision,
      killGeneration,
      ...(issuedAt === undefined ? {} : { issuedAt }),
      expiresAt,
      qualityPolicy: parsedQuality,
      ...(allowedPlatforms === undefined
        ? {}
        : { allowedPlatforms: Object.freeze([...allowedPlatforms] as ('android' | 'ios')[]) }),
      ...(minProtocolVersion === undefined ? {} : { minProtocolVersion }),
    }),
  });
}

export interface QualityWindowEvaluationInput {
  readonly relay: unknown;
  readonly direct: unknown;
  readonly now: number;
  readonly isDirectEffective: boolean;
  readonly expectedRouteGeneration?: number;
  readonly expectedSessionId?: string;
  readonly expectedBindingDigest?: string;
}

export interface QualityWindowEvaluationResult {
  readonly qualityState: QualityState;
  readonly accepted: boolean;
  readonly reason: P2pStayOnRelayReason;
  readonly code: P2pDiagnosticCode;
  readonly evaluation: QualityEvaluation | null;
  readonly rttBucket: P2pRttBucket;
  readonly throughputBucket: P2pThroughputBucket;
  readonly consecutivePassWindows: number;
  readonly consecutiveDegradeWindows: number;
  readonly cooldownUntil: number | null;
}

/**
 * Hysteresis quality evaluator built solely on `@sovrel/p2p-transport`
 * `evaluateQualityPair`. Requires >= 3 consecutive passing windows to emit
 * `passed`, >= 3 consecutive failing windows to emit `degraded`, and >= 30s
 * cooldown before re-evaluating after failure/fallback.
 */
export class P2pQualityEvaluator {
  #policy: QualityPolicy | null = null;
  #qualityState: QualityState = 'not_started';
  #consecutivePassWindows = 0;
  #consecutiveDegradeWindows = 0;
  #cooldownUntil: number | null = null;
  #lastWindowIndex: number | null = null;
  #lastNetworkDigest: string | null = null;
  #lastSessionId: string | null = null;
  #lastRouteGeneration: number | null = null;

  get qualityState(): QualityState {
    return this.#qualityState;
  }

  get policy(): QualityPolicy | null {
    return this.#policy;
  }

  get cooldownUntil(): number | null {
    return this.#cooldownUntil;
  }

  setPolicy(policy: QualityPolicy | null): void {
    const changed =
      this.#policy === null ||
      policy === null ||
      this.#policy.policyRevision !== policy.policyRevision ||
      this.#policy.killGeneration !== policy.killGeneration;
    this.#policy = policy;
    if (changed) {
      this.resetWindows('not_started');
    }
  }

  resetWindows(nextState: 'not_started' | 'stale' | 'failed' = 'not_started'): void {
    this.#qualityState = nextState;
    this.#consecutivePassWindows = 0;
    this.#consecutiveDegradeWindows = 0;
    this.#lastWindowIndex = null;
    this.#lastNetworkDigest = null;
    this.#lastSessionId = null;
    this.#lastRouteGeneration = null;
  }

  clearCooldown(): void {
    this.#cooldownUntil = null;
  }

  enterCooldown(now: number): number {
    const duration = Math.max(
      MIN_RETRY_COOLDOWN_MS,
      this.#policy?.retryCooldownMs ?? MIN_RETRY_COOLDOWN_MS,
    );
    const nextUntil = now + duration;
    this.#cooldownUntil =
      this.#cooldownUntil === null ? nextUntil : Math.max(this.#cooldownUntil, nextUntil);
    return this.#cooldownUntil;
  }

  isCooldownActive(now: number): boolean {
    return this.#cooldownUntil !== null && now < this.#cooldownUntil;
  }

  evaluateWindow(input: QualityWindowEvaluationInput): QualityWindowEvaluationResult {
    const policy = this.#policy;
    if (policy === null) {
      this.resetWindows('not_started');
      return this.#result(false, 'policy_unavailable', 'policy_missing', null, 'none', 'none');
    }
    if (!input.isDirectEffective && this.isCooldownActive(input.now)) {
      return this.#result(
        false,
        'backoff_cooling',
        'quality_cooldown',
        null,
        'none',
        'none',
      );
    }

    let relayReport;
    let directReport;
    try {
      relayReport = parseQualityReport(input.relay);
      directReport = parseQualityReport(input.direct);
    } catch {
      this.resetWindows('failed');
      return this.#result(
        false,
        'policy_unavailable',
        'quality_policy_mismatch',
        null,
        'none',
        'none',
      );
    }

    const rttBucket = bucketRttMicros(directReport.rttP50Micros);
    const throughputBucket = bucketThroughputBytesPerSec(
      directReport.throughputBytesPerSecond,
    );

    if (
      (input.expectedRouteGeneration !== undefined &&
        (relayReport.routeGeneration !== input.expectedRouteGeneration ||
          directReport.routeGeneration !== input.expectedRouteGeneration)) ||
      (input.expectedSessionId !== undefined &&
        (relayReport.p2pSessionId !== input.expectedSessionId ||
          directReport.p2pSessionId !== input.expectedSessionId)) ||
      (input.expectedBindingDigest !== undefined &&
        (relayReport.p2pBindingDigest !== input.expectedBindingDigest ||
          directReport.p2pBindingDigest !== input.expectedBindingDigest))
    ) {
      this.resetWindows('stale');
      return this.#result(
        false,
        'quality_not_better',
        'quality_policy_mismatch',
        null,
        rttBucket,
        throughputBucket,
      );
    }

    const maxStalenessMs = policy.windowDurationMs * 2;
    if (
      directReport.windowEndedAt > input.now ||
      input.now - directReport.windowEndedAt > maxStalenessMs
    ) {
      this.resetWindows('stale');
      return this.#result(
        false,
        'quality_not_better',
        'quality_stale',
        null,
        rttBucket,
        throughputBucket,
      );
    }

    if (
      this.#lastNetworkDigest !== null &&
      (this.#lastNetworkDigest !== directReport.comparedNetworkStateDigest ||
        this.#lastSessionId !== directReport.p2pSessionId ||
        this.#lastRouteGeneration !== directReport.routeGeneration)
    ) {
      this.resetWindows('not_started');
    }

    if (this.#lastWindowIndex !== null) {
      if (directReport.windowIndex < this.#lastWindowIndex) {
        this.resetWindows('stale');
        return this.#result(
          false,
          'quality_not_better',
          'quality_stale',
          null,
          rttBucket,
          throughputBucket,
        );
      }
      if (directReport.windowIndex === this.#lastWindowIndex) {
        return this.#result(
          this.#qualityState === 'passed',
          this.#qualityState === 'passed' ? 'none' : 'quality_not_better',
          'quality_stale',
          null,
          rttBucket,
          throughputBucket,
        );
      }
      if (directReport.windowIndex > this.#lastWindowIndex + 1) {
        this.#consecutivePassWindows = 0;
        this.#consecutiveDegradeWindows = 0;
      }
    }

    const evaluation = evaluateQualityPair(policy, relayReport, directReport);
    if (evaluation.reason === 'policy_mismatch') {
      this.resetWindows('failed');
      return this.#result(
        false,
        'policy_unavailable',
        'quality_policy_mismatch',
        evaluation,
        rttBucket,
        throughputBucket,
      );
    }
    if (evaluation.reason === 'network_mismatch') {
      this.resetWindows('stale');
      return this.#result(
        false,
        'network_changed',
        'quality_stale',
        evaluation,
        rttBucket,
        throughputBucket,
      );
    }

    this.#lastWindowIndex = directReport.windowIndex;
    this.#lastNetworkDigest = directReport.comparedNetworkStateDigest;
    this.#lastSessionId = directReport.p2pSessionId;
    this.#lastRouteGeneration = directReport.routeGeneration;

    const passThreshold = Math.max(MIN_PASS_WINDOWS, policy.consecutivePassWindows);
    const degradeThreshold = Math.max(MIN_DEGRADE_WINDOWS, policy.consecutiveDegradeWindows);

    if (evaluation.accepted) {
      this.#consecutiveDegradeWindows = 0;
      this.#consecutivePassWindows += 1;
      if (input.isDirectEffective || this.#consecutivePassWindows >= passThreshold) {
        this.#qualityState = 'passed';
        return this.#result(
          true,
          'none',
          'quality_accepted',
          evaluation,
          rttBucket,
          throughputBucket,
        );
      }
      this.#qualityState = 'sampling';
      return this.#result(
        false,
        'checking_direct',
        'quality_accepted',
        evaluation,
        rttBucket,
        throughputBucket,
      );
    }

    this.#consecutivePassWindows = 0;
    if (input.isDirectEffective || this.#qualityState === 'passed') {
      this.#consecutiveDegradeWindows += 1;
      if (this.#consecutiveDegradeWindows >= degradeThreshold) {
        this.#qualityState = 'degraded';
        this.enterCooldown(input.now);
        return this.#result(
          false,
          'quality_not_better',
          'quality_degraded',
          evaluation,
          rttBucket,
          throughputBucket,
        );
      }
      this.#qualityState = 'passed';
      return this.#result(
        false,
        'quality_not_better',
        'quality_rejected',
        evaluation,
        rttBucket,
        throughputBucket,
      );
    }

    this.#qualityState = 'sampling';
    return this.#result(
      false,
      'quality_not_better',
      'quality_rejected',
      evaluation,
      rttBucket,
      throughputBucket,
    );
  }

  #result(
    accepted: boolean,
    reason: P2pStayOnRelayReason,
    code: P2pDiagnosticCode,
    evaluation: QualityEvaluation | null,
    rttBucket: P2pRttBucket,
    throughputBucket: P2pThroughputBucket,
  ): QualityWindowEvaluationResult {
    return Object.freeze({
      qualityState: this.#qualityState,
      accepted,
      reason,
      code,
      evaluation,
      rttBucket,
      throughputBucket,
      consecutivePassWindows: this.#consecutivePassWindows,
      consecutiveDegradeWindows: this.#consecutiveDegradeWindows,
      cooldownUntil: this.#cooldownUntil,
    });
  }
}
