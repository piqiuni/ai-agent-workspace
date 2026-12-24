import {
  AUTH_STATES,
  CANDIDATE_STATES,
  EFFECTIVE_PATHS,
  ICE_STATES,
  QUALITY_STATES,
  SWITCH_STATES,
} from '@sovrel/p2p-transport';
import {
  P2P_DIAGNOSTIC_CODES,
  P2P_DIAGNOSTIC_EVENTS,
  P2P_RTT_BUCKETS,
  P2P_STAY_ON_RELAY_REASONS,
  P2P_THROUGHPUT_BUCKETS,
  type P2pDiagnosticCode,
  type P2pDiagnosticEntry,
  type P2pDiagnosticEvent,
  type P2pDiagnosticsSink,
  type P2pRttBucket,
  type P2pStayOnRelayReason,
  type P2pThroughputBucket,
} from './p2pPathTypes';

export const DEFAULT_P2P_DIAGNOSTICS_CAPACITY = 64;
export const MIN_P2P_DIAGNOSTICS_CAPACITY = 10;
export const MAX_P2P_DIAGNOSTICS_CAPACITY = 200;

const EVENT_SET = new Set<string>(P2P_DIAGNOSTIC_EVENTS);
const CODE_SET = new Set<string>(P2P_DIAGNOSTIC_CODES);
const REASON_SET = new Set<string>(P2P_STAY_ON_RELAY_REASONS);
const CANDIDATE_SET = new Set<string>(CANDIDATE_STATES);
const ICE_SET = new Set<string>(ICE_STATES);
const AUTH_SET = new Set<string>(AUTH_STATES);
const QUALITY_SET = new Set<string>(QUALITY_STATES);
const SWITCH_SET = new Set<string>(SWITCH_STATES);
const PATH_SET = new Set<string>(EFFECTIVE_PATHS);
const RTT_BUCKET_SET = new Set<string>(P2P_RTT_BUCKETS);
const THROUGHPUT_BUCKET_SET = new Set<string>(P2P_THROUGHPUT_BUCKETS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readRequiredEnumValue<T extends string>(
  value: unknown,
  allowed: ReadonlySet<string>,
): T | null {
  return typeof value === 'string' && allowed.has(value) ? (value as T) : null;
}

function readEnumValue<T extends string>(
  value: unknown,
  allowed: ReadonlySet<string>,
  fallback: T,
): T {
  return typeof value === 'string' && allowed.has(value) ? (value as T) : fallback;
}

function readNonNegativeSafeInt(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? value
    : null;
}

/**
 * Strictly constructs an allowlisted diagnostic entry. All unknown properties
 * and non-allowlisted strings (IPs, ports, SSIDs, tokens, SDPs, candidates,
 * ICE passwords, keys, prompts, paths, URLs) are dropped unconditionally.
 */
export function sanitizeDiagnosticInput(raw: unknown): P2pDiagnosticEntry | null {
  let rawAt: unknown;
  let rawAttemptSequence: unknown;
  let rawEvent: unknown;
  let rawCandidateState: unknown;
  let rawIceState: unknown;
  let rawAuthState: unknown;
  let rawQualityState: unknown;
  let rawSwitchState: unknown;
  let rawEffectivePath: unknown;
  let rawReason: unknown;
  let rawCode: unknown;
  let rawRttBucket: unknown;
  let rawThroughputBucket: unknown;
  let rawRetryable: unknown;
  try {
    if (!isPlainRecord(raw)) return null;
    // Capture each property once so getters cannot swap values between check and copy.
    rawAt = raw.at;
    rawAttemptSequence = raw.attemptSequence;
    rawEvent = raw.event;
    rawCandidateState = raw.candidateState;
    rawIceState = raw.iceState;
    rawAuthState = raw.authState;
    rawQualityState = raw.qualityState;
    rawSwitchState = raw.switchState;
    rawEffectivePath = raw.effectivePath;
    rawReason = raw.reason;
    rawCode = raw.code;
    rawRttBucket = raw.rttBucket;
    rawThroughputBucket = raw.throughputBucket;
    rawRetryable = raw.retryable;
  } catch {
    return null;
  }

  const at = readNonNegativeSafeInt(rawAt);
  const attemptSequence = readNonNegativeSafeInt(rawAttemptSequence);
  if (at === null || attemptSequence === null) return null;

  const event = readRequiredEnumValue<P2pDiagnosticEvent>(rawEvent, EVENT_SET);
  const candidateState = readRequiredEnumValue<P2pDiagnosticEntry['candidateState']>(
    rawCandidateState,
    CANDIDATE_SET,
  );
  const iceState = readRequiredEnumValue<P2pDiagnosticEntry['iceState']>(rawIceState, ICE_SET);
  const authState = readRequiredEnumValue<P2pDiagnosticEntry['authState']>(rawAuthState, AUTH_SET);
  const qualityState = readRequiredEnumValue<P2pDiagnosticEntry['qualityState']>(
    rawQualityState,
    QUALITY_SET,
  );
  const switchState = readRequiredEnumValue<P2pDiagnosticEntry['switchState']>(
    rawSwitchState,
    SWITCH_SET,
  );
  const effectivePath = readRequiredEnumValue<P2pDiagnosticEntry['effectivePath']>(
    rawEffectivePath,
    PATH_SET,
  );
  if (
    event === null ||
    candidateState === null ||
    iceState === null ||
    authState === null ||
    qualityState === null ||
    switchState === null ||
    effectivePath === null
  ) {
    return null;
  }

  const reason = readEnumValue<P2pStayOnRelayReason>(
    rawReason,
    REASON_SET,
    'direct_not_attempted',
  );
  const code = readEnumValue<P2pDiagnosticCode>(rawCode, CODE_SET, 'unknown_error');
  const rttBucket = readEnumValue<P2pRttBucket>(rawRttBucket, RTT_BUCKET_SET, 'none');
  const throughputBucket = readEnumValue<P2pThroughputBucket>(
    rawThroughputBucket,
    THROUGHPUT_BUCKET_SET,
    'none',
  );
  const retryable = typeof rawRetryable === 'boolean' ? rawRetryable : false;

  return Object.freeze({
    at,
    event,
    candidateState,
    iceState,
    authState,
    qualityState,
    switchState,
    effectivePath,
    reason,
    code,
    attemptSequence,
    rttBucket,
    throughputBucket,
    retryable,
  });
}

export function clampDiagnosticsCapacity(maxEntries?: number): number {
  if (
    typeof maxEntries !== 'number' ||
    !Number.isFinite(maxEntries) ||
    !Number.isSafeInteger(maxEntries)
  ) {
    return DEFAULT_P2P_DIAGNOSTICS_CAPACITY;
  }
  return Math.max(
    MIN_P2P_DIAGNOSTICS_CAPACITY,
    Math.min(MAX_P2P_DIAGNOSTICS_CAPACITY, maxEntries),
  );
}

/**
 * Bounded, redacted ring buffer storing only allowlisted enum/number/boolean
 * transition entries for P2P path diagnostics.
 */
export class P2pDiagnosticsBuffer implements P2pDiagnosticsSink {
  readonly capacity: number;
  readonly #entries: P2pDiagnosticEntry[] = [];

  constructor(maxEntries: number = DEFAULT_P2P_DIAGNOSTICS_CAPACITY) {
    this.capacity = clampDiagnosticsCapacity(maxEntries);
  }

  record(input: unknown): P2pDiagnosticEntry | null {
    const entry = sanitizeDiagnosticInput(input);
    if (entry === null) return null;
    this.#entries.push(entry);
    if (this.#entries.length > this.capacity) {
      this.#entries.splice(0, this.#entries.length - this.capacity);
    }
    return entry;
  }

  snapshot(): readonly P2pDiagnosticEntry[] {
    return Object.freeze([...this.#entries]);
  }

  clear(): void {
    this.#entries.length = 0;
  }
}
