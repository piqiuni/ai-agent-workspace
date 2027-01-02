import type {
  UsageTpsMetric,
  UsageTpsUnavailableReason,
  UsageTrustedTpsMetrics,
} from './api';
import type {
  SessionProjectionEnvelope,
  SessionProjectionPhase,
} from './sessionProjection';
import { consumeSessionDispatch } from './sessionDispatch';

const DISPLAY_STALE_MS = 5_000;
const E2E_STALE_MS = 120_000;
const MAX_SEEN_EVENT_IDS = 4_096;
const MAX_RETIRED_GENERATIONS = 16;

export interface SessionTpsClock {
  readonly clockDomain: string;
  nowMonotonicMs(): number;
}

export interface SessionTpsIdentity {
  userId?: string | null;
  hostId?: string | null;
  sessionId?: string | null;
  providerId?: string | null;
  providerInstanceId?: string | null;
}

export type SessionTpsRejectReason =
  | 'identity_mismatch'
  | 'missing_snapshot'
  | 'duplicate_event'
  | 'generation_mismatch'
  | 'stale_epoch'
  | 'epoch_mismatch'
  | 'out_of_order';

export interface SessionTpsAcceptResult {
  accepted: boolean;
  reason: SessionTpsRejectReason | null;
  metrics: UsageTrustedTpsMetrics;
}

interface TurnTpsState {
  turnId: string;
  displayBaseOutputTokens: number | null;
  displayBaselineTokens: number | null;
  displayMaxTokens: number | null;
  displayFirstReceiptMs: number | null;
  displayLastReceiptMs: number | null;
  dispatchReceiptMs: number | null;
  dispatchBaselineOutputTokens: number | null;
  terminalReceiptMs: number | null;
  terminalStatus: 'completed' | 'failed' | 'canceled' | 'outcome_unknown' | null;
  terminalFinalOutputTokens: number | null;
}

let browserClockSequence = 0;

function defaultMonotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * One browser monotonic domain per session stream. Tests may pass an explicit
 * clock so receipt timestamps never depend on the host machine's wall clock.
 */
export function createBrowserSessionTpsClock(
  now: () => number = defaultMonotonicNow,
): SessionTpsClock {
  browserClockSequence += 1;
  return {
    clockDomain: `browser:performance:${browserClockSequence}`,
    nowMonotonicMs: now,
  };
}

function roundTps(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

function nonNegativeInteger(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null;
}

function positiveOrdinal(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) > 0 ? value as number : null;
}

function unavailableMetric(
  source: UsageTpsMetric['source'],
  staleAfterMs: number,
  reason: UsageTpsUnavailableReason,
  contributingTurns = 0,
): UsageTpsMetric {
  return {
    value: null,
    unit: 'tokens_per_second',
    state: 'unavailable',
    source,
    clockDomain: null,
    clientClockDomain: null,
    observedAtClientMonotonicMs: null,
    staleAfterMs,
    tokens: null,
    windowMs: null,
    reason,
    contributingTurns,
  };
}

function terminalStatusFor(
  type: string,
  phase: SessionProjectionPhase,
): 'completed' | 'failed' | 'canceled' | 'outcome_unknown' {
  if (type === 'turn.completed' || phase === 'idle') return 'completed';
  if (type === 'turn.failed' || phase === 'failed') return 'failed';
  if (type === 'turn.canceled' || phase === 'canceled') return 'canceled';
  return 'outcome_unknown';
}

function isTerminalEvent(envelope: SessionProjectionEnvelope): boolean {
  return envelope.type === 'turn.completed'
    || envelope.type === 'turn.failed'
    || envelope.type === 'turn.canceled'
    || envelope.type === 'final';
}

export class SessionTpsProjection {
  private readonly identity: SessionTpsIdentity;
  private readonly clock: SessionTpsClock;
  private readonly seenEventIds = new Set<string>();
  private readonly retiredGenerations = new Set<string>();
  private readonly turns = new Map<string, TurnTpsState>();
  private generation: string | null = null;
  private activeEpoch: string | null = null;
  private activeEpochOrdinal = 0;
  private lastSequence = -1;
  private currentTurnId: string | null = null;
  private latestOutputTokens: number | null = null;
  private explicitDispatchReceiptMs: number | null = null;

  constructor(input: {
    identity?: SessionTpsIdentity;
    clock?: SessionTpsClock;
  } = {}) {
    this.identity = input.identity ?? {};
    this.clock = input.clock ?? createBrowserSessionTpsClock();
  }

  get monotonicClockDomain(): string {
    return this.clock.clockDomain;
  }

  get currentTurn(): string | null {
    return this.currentTurnId;
  }

  noteDispatchAccepted(monotonicMs: number = this.clock.nowMonotonicMs()): void {
    if (Number.isFinite(monotonicMs) && monotonicMs >= 0) {
      this.explicitDispatchReceiptMs = monotonicMs;
    }
  }

  accept(envelope: SessionProjectionEnvelope): SessionTpsAcceptResult {
    // Capture exactly one browser receipt timestamp for this accepted envelope.
    const receiptMs = this.clock.nowMonotonicMs();
    const rejected = this.fence(envelope);
    if (rejected) {
      return {
        accepted: false,
        reason: rejected,
        metrics: this.snapshotAt(receiptMs),
      };
    }
    const previousOutputTokens = this.latestOutputTokens;
    const cumulative = nonNegativeInteger(envelope.usageInputs?.outputTokens);
    if (cumulative !== null) {
      this.latestOutputTokens = this.latestOutputTokens === null
        ? cumulative
        : Math.max(this.latestOutputTokens, cumulative);
    }
    this.applyEnvelope(envelope, receiptMs, cumulative, previousOutputTokens);
    return {
      accepted: true,
      reason: null,
      metrics: this.snapshotAt(receiptMs),
    };
  }

  snapshot(nowMonotonicMs?: number): UsageTrustedTpsMetrics {
    return this.snapshotAt(nowMonotonicMs ?? this.clock.nowMonotonicMs());
  }

  reset(): void {
    this.seenEventIds.clear();
    this.retiredGenerations.clear();
    this.turns.clear();
    this.generation = null;
    this.activeEpoch = null;
    this.activeEpochOrdinal = 0;
    this.lastSequence = -1;
    this.currentTurnId = null;
    this.latestOutputTokens = null;
    this.explicitDispatchReceiptMs = null;
  }

  private identityMatches(envelope: SessionProjectionEnvelope): boolean {
    return (
      (!this.identity.userId
        || !envelope.userId
        || envelope.userId === this.identity.userId)
      && (!this.identity.hostId || envelope.hostId === this.identity.hostId)
      && (!this.identity.sessionId || envelope.sessionId === this.identity.sessionId)
      && (
        !this.identity.providerId
        || !envelope.providerId
        || envelope.providerId === this.identity.providerId
      )
      && (
        !this.identity.providerInstanceId
        || !envelope.providerInstanceId
        || envelope.providerInstanceId === this.identity.providerInstanceId
      )
    );
  }

  private rememberEvent(eventId: string): void {
    if (this.seenEventIds.size >= MAX_SEEN_EVENT_IDS) {
      const oldest = this.seenEventIds.values().next().value as string | undefined;
      if (oldest) this.seenEventIds.delete(oldest);
    }
    this.seenEventIds.add(eventId);
  }

  private retireGeneration(generation: string): void {
    this.retiredGenerations.add(generation);
    while (this.retiredGenerations.size > MAX_RETIRED_GENERATIONS) {
      const oldest = this.retiredGenerations.values().next().value as string | undefined;
      if (!oldest) break;
      this.retiredGenerations.delete(oldest);
    }
  }

  private startGeneration(envelope: SessionProjectionEnvelope, ordinal: number): void {
    this.generation = envelope.agentGeneration;
    this.activeEpoch = envelope.connectionEpoch;
    this.activeEpochOrdinal = ordinal;
    this.lastSequence = envelope.sequence;
    this.latestOutputTokens = null;
    this.turns.clear();
    this.currentTurnId = null;
  }

  private fence(envelope: SessionProjectionEnvelope): SessionTpsRejectReason | null {
    if (
      !envelope.eventId
      || !envelope.hostId
      || !envelope.sessionId
      || !envelope.agentGeneration
      || !envelope.connectionEpoch
      || !Number.isSafeInteger(envelope.sequence)
      || envelope.sequence < 0
      || !this.identityMatches(envelope)
    ) {
      return 'identity_mismatch';
    }
    const ordinal = positiveOrdinal(envelope.connectionEpochOrdinal);
    if (ordinal === null) return 'epoch_mismatch';
    if (this.seenEventIds.has(envelope.eventId)) return 'duplicate_event';

    if (this.generation === null) {
      if (envelope.type !== 'snapshot') return 'missing_snapshot';
      this.startGeneration(envelope, ordinal);
      this.rememberEvent(envelope.eventId);
      return null;
    }

    if (envelope.agentGeneration !== this.generation) {
      if (
        this.retiredGenerations.has(envelope.agentGeneration)
        || envelope.type !== 'snapshot'
      ) {
        return 'generation_mismatch';
      }
      this.retireGeneration(this.generation);
      this.startGeneration(envelope, ordinal);
      this.rememberEvent(envelope.eventId);
      return null;
    }
    if (this.retiredGenerations.has(envelope.agentGeneration)) {
      return 'generation_mismatch';
    }

    if (ordinal < this.activeEpochOrdinal) return 'stale_epoch';
    if (ordinal === this.activeEpochOrdinal) {
      if (envelope.connectionEpoch !== this.activeEpoch) return 'epoch_mismatch';
      if (envelope.sequence <= this.lastSequence) return 'out_of_order';
    } else {
      if (envelope.type !== 'snapshot') return 'epoch_mismatch';
      this.activeEpoch = envelope.connectionEpoch;
      this.activeEpochOrdinal = ordinal;
    }
    this.lastSequence = envelope.sequence;
    this.rememberEvent(envelope.eventId);
    return null;
  }

  private turnState(turnId: string, switchCurrent: boolean): TurnTpsState {
    let state = this.turns.get(turnId);
    if (!state) {
      state = {
        turnId,
        displayBaseOutputTokens: null,
        displayBaselineTokens: null,
        displayMaxTokens: null,
        displayFirstReceiptMs: null,
        displayLastReceiptMs: null,
        dispatchReceiptMs: null,
        dispatchBaselineOutputTokens: null,
        terminalReceiptMs: null,
        terminalStatus: null,
        terminalFinalOutputTokens: null,
      };
      this.turns.set(turnId, state);
    }
    if (switchCurrent) this.currentTurnId = turnId;
    return state;
  }

  private observeDisplay(
    state: TurnTpsState,
    cumulative: number,
    receiptMs: number,
    previousOutputTokens: number | null,
  ): void {
    if (state.displayBaseOutputTokens === null) {
      state.displayBaseOutputTokens = previousOutputTokens ?? cumulative;
    }
    if (cumulative < state.displayBaseOutputTokens) return;
    const cumulativeWithinTurn = cumulative - state.displayBaseOutputTokens;
    if (cumulativeWithinTurn <= 0) return;
    if (state.displayMaxTokens === null) {
      state.displayBaselineTokens = cumulativeWithinTurn;
      state.displayMaxTokens = cumulativeWithinTurn;
      state.displayFirstReceiptMs = receiptMs;
      state.displayLastReceiptMs = receiptMs;
      return;
    }
    if (cumulativeWithinTurn > state.displayMaxTokens) {
      state.displayMaxTokens = cumulativeWithinTurn;
      state.displayLastReceiptMs = receiptMs;
    }
  }

  private adoptDispatch(
    state: TurnTpsState,
    receiptMs: number,
    previousOutputTokens: number | null,
  ): void {
    if (state.dispatchReceiptMs !== null) return;
    const dispatchReceipt =
      this.explicitDispatchReceiptMs
      ?? (this.identity.hostId && this.identity.sessionId
        ? consumeSessionDispatch(
          this.identity.hostId,
          this.identity.sessionId,
          receiptMs,
        )
        : null);
    this.explicitDispatchReceiptMs = null;
    state.dispatchReceiptMs =
      dispatchReceipt !== null && dispatchReceipt <= receiptMs
        ? dispatchReceipt
        : null;
    state.dispatchBaselineOutputTokens =
      state.displayBaseOutputTokens ?? previousOutputTokens;
  }

  private applyEnvelope(
    envelope: SessionProjectionEnvelope,
    receiptMs: number,
    cumulative: number | null,
    previousOutputTokens: number | null,
  ): void {
    const turnId = envelope.turnId;
    if (!turnId) return;

    if (envelope.type === 'snapshot') {
      const state = this.turnState(turnId, true);
      if (
        ['executing', 'waiting', 'finalizing'].includes(envelope.phase)
        && state.dispatchReceiptMs === null
      ) {
        this.adoptDispatch(state, receiptMs, previousOutputTokens);
      }
      if (cumulative !== null) {
        this.observeDisplay(state, cumulative, receiptMs, previousOutputTokens);
      }
      return;
    }

    if (envelope.type === 'turn.started') {
      const state = this.turnState(turnId, true);
      if (state.displayBaseOutputTokens === null) {
        state.displayBaseOutputTokens = previousOutputTokens;
      }
      this.adoptDispatch(state, receiptMs, previousOutputTokens);
      return;
    }

    if (envelope.type === 'usage.updated') {
      if (cumulative === null) return;
      const state = this.turnState(turnId, true);
      this.observeDisplay(state, cumulative, receiptMs, previousOutputTokens);
      return;
    }

    if (!isTerminalEvent(envelope)) return;
    const state = this.turnState(turnId, true);
    if (state.terminalReceiptMs === null) {
      state.terminalReceiptMs = receiptMs;
      state.terminalStatus = terminalStatusFor(envelope.type, envelope.phase);
    } else if (state.terminalStatus === 'outcome_unknown') {
      state.terminalStatus = terminalStatusFor(envelope.type, envelope.phase);
    }
    if (state.terminalFinalOutputTokens === null) {
      const terminalCumulative =
        nonNegativeInteger(envelope.finalOutputTokens)
        ?? cumulative;
      state.terminalFinalOutputTokens =
        state.dispatchBaselineOutputTokens !== null && terminalCumulative !== null
          ? Math.max(0, terminalCumulative - state.dispatchBaselineOutputTokens)
          : null;
    }
  }

  private displayMetric(
    state: TurnTpsState | null,
    nowMs: number,
  ): UsageTpsMetric {
    const contributingTurns = state ? 1 : 0;
    if (
      !state
      || state.displayBaselineTokens === null
      || state.displayMaxTokens === null
      || state.displayFirstReceiptMs === null
      || state.displayLastReceiptMs === null
    ) {
      return unavailableMetric(
        'client_stream',
        DISPLAY_STALE_MS,
        'missing_display_samples',
        contributingTurns,
      );
    }
    const tokens = state.displayMaxTokens - state.displayBaselineTokens;
    const windowMs = state.displayLastReceiptMs - state.displayFirstReceiptMs;
    if (tokens <= 0 || windowMs <= 0) {
      return {
        ...unavailableMetric(
          'client_stream',
          DISPLAY_STALE_MS,
          'insufficient_display_interval',
          contributingTurns,
        ),
        clockDomain: this.clock.clockDomain,
        clientClockDomain: this.clock.clockDomain,
        observedAtClientMonotonicMs: state.displayLastReceiptMs,
        tokens: Math.max(0, tokens),
        windowMs: Math.max(0, windowMs),
      };
    }
    const metric: UsageTpsMetric = {
      value: roundTps(tokens / (windowMs / 1_000)),
      unit: 'tokens_per_second',
      state: 'available',
      source: 'client_stream',
      clockDomain: this.clock.clockDomain,
      clientClockDomain: this.clock.clockDomain,
      observedAtClientMonotonicMs: state.displayLastReceiptMs,
      staleAfterMs: DISPLAY_STALE_MS,
      tokens,
      windowMs,
      reason: null,
      contributingTurns,
    };
    if (state.terminalReceiptMs === null) {
      const age = nowMs - state.displayLastReceiptMs;
      if (age < 0) {
        return { ...metric, state: 'stale', reason: 'invalid_timing' };
      }
      if (age > DISPLAY_STALE_MS) {
        return { ...metric, state: 'stale', reason: 'source_stale' };
      }
    }
    return metric;
  }

  private endToEndMetric(
    state: TurnTpsState | null,
  ): UsageTpsMetric {
    const contributingTurns = state ? 1 : 0;
    if (!state || state.dispatchReceiptMs === null) {
      return unavailableMetric(
        'client_dispatch_terminal',
        E2E_STALE_MS,
        'missing_dispatch',
        contributingTurns,
      );
    }
    if (state.terminalReceiptMs === null) {
      return unavailableMetric(
        'client_dispatch_terminal',
        E2E_STALE_MS,
        'missing_terminal',
        contributingTurns,
      );
    }
    if (state.terminalFinalOutputTokens === null) {
      return unavailableMetric(
        'client_dispatch_terminal',
        E2E_STALE_MS,
        'missing_provider_usage',
        contributingTurns,
      );
    }
    const windowMs = state.terminalReceiptMs - state.dispatchReceiptMs;
    if (windowMs <= 0) {
      return unavailableMetric(
        'client_dispatch_terminal',
        E2E_STALE_MS,
        'invalid_timing',
        contributingTurns,
      );
    }
    return {
      value: roundTps(state.terminalFinalOutputTokens / (windowMs / 1_000)),
      unit: 'tokens_per_second',
      state: 'available',
      source: 'client_dispatch_terminal',
      clockDomain: this.clock.clockDomain,
      clientClockDomain: this.clock.clockDomain,
      observedAtClientMonotonicMs: state.terminalReceiptMs,
      staleAfterMs: E2E_STALE_MS,
      tokens: state.terminalFinalOutputTokens,
      windowMs,
      reason: null,
      contributingTurns,
    };
  }

  private snapshotAt(nowMs: number): UsageTrustedTpsMetrics {
    const state = this.currentTurnId ? this.turns.get(this.currentTurnId) ?? null : null;
    const contributingTurns = state ? 1 : 0;
    return {
      provider: unavailableMetric(
        'provider_usage',
        15_000,
        'missing_provider_usage',
        contributingTurns,
      ),
      display: this.displayMetric(state, nowMs),
      endToEnd: this.endToEndMetric(state),
      scope: state && state.terminalReceiptMs !== null ? 'terminal' : 'active',
    };
  }
}
