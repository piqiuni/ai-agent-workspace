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
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
  if (!isPlainRecord(raw)) return null;
  const at = readNonNegativeSafeInt(raw.at);
  const attemptSequence = readNonNegativeSafeInt(raw.attemptSequence);
  if (at === null || attemptSequence === null) return null;
  if (typeof raw.event !== 'string' || !EVENT_SET.has(raw.event)) return null;
  if (typeof raw.candidateState !== 'string' || !CANDIDATE_SET.has(raw.candidateState)) {
    return null;
  }
  if (typeof raw.iceState !== 'string' || !ICE_SET.has(raw.iceState)) return null;
  if (typeof raw.authState !== 'string' || !AUTH_SET.has(raw.authState)) return null;
  if (typeof raw.qualityState !== 'string' || !QUALITY_SET.has(raw.qualityState)) {
    return null;
  }
  if (typeof raw.switchState !== 'string' || !SWITCH_SET.has(raw.switchState)) return null;
  if (typeof raw.effectivePath !== 'string' || !PATH_SET.has(raw.effectivePath)) {
    return null;
  }

  const event = raw.event as P2pDiagnosticEvent;
  const reason = readEnumValue<P2pStayOnRelayReason>(
    raw.reason,
    REASON_SET,
    'direct_not_attempted',
  );
  const code = readEnumValue<P2pDiagnosticCode>(raw.code, CODE_SET, 'unknown_error');
  const rttBucket = readEnumValue<P2pRttBucket>(raw.rttBucket, RTT_BUCKET_SET, 'none');
  const throughputBucket = readEnumValue<P2pThroughputBucket>(
    raw.throughputBucket,
    THROUGHPUT_BUCKET_SET,
    'none',
  );
  const retryable = typeof raw.retryable === 'boolean' ? raw.retryable : false;

  return Object.freeze({
    at,
    event,
    candidateState: raw.candidateState as P2pDiagnosticEntry['candidateState'],
    iceState: raw.iceState as P2pDiagnosticEntry['iceState'],
    authState: raw.authState as P2pDiagnosticEntry['authState'],
    qualityState: raw.qualityState as P2pDiagnosticEntry['qualityState'],
    switchState: raw.switchState as P2pDiagnosticEntry['switchState'],
    effectivePath: raw.effectivePath as P2pDiagnosticEntry['effectivePath'],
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
