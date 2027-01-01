import type {
  SessionProjectionEnvelope,
  SessionProjectionEventRecord,
} from "../sessionProjection/contracts.js";
import {
  subscribeSessionProjectionEvents,
  subscribeSessionProjectionResets,
  type SessionProjectionResetIdentity,
} from "../sessionProjection/registry.js";
import {
  createTrustedTpsMetricsAdapter,
  resetTrustedTpsSession,
  trustedTpsReceiptClock,
  type TrustedTpsMetricsAdapter,
  type TrustedTpsReceiptClock,
} from "./trustedTpsStore.js";
import type {
  TpsIngestResult,
  TpsOrderedEventInput,
} from "./trustedTps.js";

const MAX_RETIRED_GENERATIONS = 16;
const MAX_TRACKED_USERS = 128;
const MAX_SESSIONS_PER_USER = 128;
const MAX_TURNS_PER_SESSION = 256;

interface TurnBridgeState {
  baselineOutputTokens: number | null;
  dispatchMapped: boolean;
  terminalMapped: boolean;
}

interface SessionBridgeState {
  generation: string | null;
  retiredGenerations: Set<string>;
  connectionEpoch: string | null;
  connectionEpochOrdinal: number;
  sequence: number;
  latestOutputTokens: number | null;
  turns: Map<string, TurnBridgeState>;
}

export interface SessionProjectionTpsBridgeOptions {
  clock?: TrustedTpsReceiptClock;
}

function nonNegativeInteger(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null;
}

function initialOutputTokens(envelope: SessionProjectionEnvelope): number | null {
  const known = nonNegativeInteger(envelope.usageInputs?.outputTokens);
  if (known !== null) return known;
  // A snapshot with no latest turn proves this bounded session has no prior
  // output. Keep that zero baseline so the first completed turn is not erased.
  return envelope.type === "snapshot" && envelope.turnId === null ? 0 : null;
}

function sessionKey(envelope: SessionProjectionEnvelope): string {
  return JSON.stringify([
    envelope.hostId,
    envelope.providerId,
    envelope.providerInstanceId || "default",
    envelope.sessionId,
  ]);
}

function terminalStatus(
  envelope: SessionProjectionEnvelope,
): "completed" | "failed" | "canceled" | "outcome_unknown" {
  if (envelope.phase === "idle") return "completed";
  if (envelope.phase === "failed") return "failed";
  if (envelope.phase === "canceled") return "canceled";
  return "outcome_unknown";
}

function tpsIdentity(
  envelope: SessionProjectionEnvelope,
  turnId: string,
): Omit<TpsOrderedEventInput, "type" | "cumulativeOutputTokens" | "finalOutputTokens"> {
  return {
    eventId: envelope.eventId,
    hostId: envelope.hostId,
    providerId: envelope.providerId,
    providerInstanceId: envelope.providerInstanceId || "default",
    sessionId: envelope.sessionId,
    turnId,
    agentGeneration: envelope.agentGeneration,
    connectionEpoch: envelope.connectionEpoch,
    connectionEpochOrdinal: envelope.connectionEpochOrdinal,
    sequence: envelope.sequence,
  };
}

/**
 * Maps one accepted #739 projection envelope to at most one #740 TPS event.
 * Provider TPS deliberately has no producer here: usage.inputs lacks a
 * provider-clock generation interval, and turn duration/sampledAt must not be
 * substituted for one.
 */
export class SessionProjectionTpsBridge {
  private readonly clock: TrustedTpsReceiptClock;
  private readonly adapters = new Map<string, TrustedTpsMetricsAdapter>();
  private readonly sessionsByUser = new Map<string, Map<string, SessionBridgeState>>();

  constructor(options: SessionProjectionTpsBridgeOptions = {}) {
    this.clock = options.clock ?? trustedTpsReceiptClock;
  }

  ingest(
    userId: string,
    record: SessionProjectionEventRecord,
  ): TpsIngestResult | null {
    const envelope = record.envelope;
    if (!userId || envelope.userId !== userId) return null;
    const state = this.fence(userId, envelope);
    if (!state) return null;

    const previousOutputTokens = state.latestOutputTokens;
    const cumulative = nonNegativeInteger(envelope.usageInputs?.outputTokens);
    if (cumulative !== null) {
      state.latestOutputTokens = state.latestOutputTokens === null
        ? cumulative
        : Math.max(state.latestOutputTokens, cumulative);
    }

    const event = this.mapEnvelope(
      state,
      envelope,
      cumulative,
      previousOutputTokens,
    );
    if (!event) return null;
    return this.adapterFor(userId).accept(event);
  }

  reset(): void {
    this.adapters.clear();
    this.sessionsByUser.clear();
  }

  resetSession(identity: SessionProjectionResetIdentity): void {
    const sessions = this.sessionsByUser.get(identity.userId);
    const key = JSON.stringify([
      identity.hostId,
      identity.providerId,
      identity.providerInstanceId || "default",
      identity.sessionId,
    ]);
    if (sessions) {
      sessions.delete(key);
      if (sessions.size === 0) this.sessionsByUser.delete(identity.userId);
    }
    resetTrustedTpsSession(identity.userId, identity);
  }

  private adapterFor(userId: string): TrustedTpsMetricsAdapter {
    let adapter = this.adapters.get(userId);
    if (!adapter) {
      adapter = createTrustedTpsMetricsAdapter(userId, this.clock, "gateway");
      this.adapters.set(userId, adapter);
      while (this.adapters.size > MAX_TRACKED_USERS) {
        const oldest = this.adapters.keys().next().value as string | undefined;
        if (!oldest) break;
        this.adapters.delete(oldest);
      }
    }
    return adapter;
  }

  private sessionsForUser(userId: string): Map<string, SessionBridgeState> {
    let sessions = this.sessionsByUser.get(userId);
    if (!sessions) {
      sessions = new Map();
      this.sessionsByUser.set(userId, sessions);
    }
    while (this.sessionsByUser.size > MAX_TRACKED_USERS) {
      const oldestUser = this.sessionsByUser.keys().next().value as string | undefined;
      if (!oldestUser) break;
      this.sessionsByUser.delete(oldestUser);
    }
    return sessions;
  }

  private fence(
    userId: string,
    envelope: SessionProjectionEnvelope,
  ): SessionBridgeState | null {
    if (
      !Number.isSafeInteger(envelope.connectionEpochOrdinal)
      || envelope.connectionEpochOrdinal <= 0
      || !Number.isSafeInteger(envelope.sequence)
      || envelope.sequence < 0
    ) {
      return null;
    }
    const sessions = this.sessionsForUser(userId);
    const key = sessionKey(envelope);
    let state = sessions.get(key);
    if (!state) {
      if (envelope.type !== "snapshot") return null;
      state = {
        generation: envelope.agentGeneration,
        retiredGenerations: new Set(),
        connectionEpoch: envelope.connectionEpoch,
        connectionEpochOrdinal: envelope.connectionEpochOrdinal,
        sequence: envelope.sequence,
        latestOutputTokens: initialOutputTokens(envelope),
        turns: new Map(),
      };
      sessions.set(key, state);
      while (sessions.size > MAX_SESSIONS_PER_USER) {
        const oldest = sessions.keys().next().value as string | undefined;
        if (!oldest) break;
        sessions.delete(oldest);
      }
      return state;
    }

    if (state.generation !== envelope.agentGeneration) {
      if (
        envelope.type !== "snapshot"
        || state.retiredGenerations.has(envelope.agentGeneration)
      ) {
        return null;
      }
      if (state.generation) {
        state.retiredGenerations.add(state.generation);
        while (state.retiredGenerations.size > MAX_RETIRED_GENERATIONS) {
          const oldest = state.retiredGenerations.values().next().value as string | undefined;
          if (!oldest) break;
          state.retiredGenerations.delete(oldest);
        }
      }
      state.generation = envelope.agentGeneration;
      state.connectionEpoch = envelope.connectionEpoch;
      state.connectionEpochOrdinal = envelope.connectionEpochOrdinal;
      state.sequence = envelope.sequence;
      state.latestOutputTokens = initialOutputTokens(envelope);
      state.turns.clear();
      return state;
    }

    if (state.retiredGenerations.has(envelope.agentGeneration)) return null;
    if (envelope.connectionEpochOrdinal < state.connectionEpochOrdinal) return null;
    if (envelope.connectionEpochOrdinal === state.connectionEpochOrdinal) {
      if (
        envelope.connectionEpoch !== state.connectionEpoch
        || envelope.sequence <= state.sequence
      ) {
        return null;
      }
    } else {
      if (envelope.type !== "snapshot") return null;
      state.connectionEpoch = envelope.connectionEpoch;
      state.connectionEpochOrdinal = envelope.connectionEpochOrdinal;
      state.sequence = envelope.sequence;
      if (state.latestOutputTokens === null) {
        state.latestOutputTokens = initialOutputTokens(envelope);
      }
      return state;
    }
    state.sequence = envelope.sequence;
    return state;
  }

  private turnState(state: SessionBridgeState, turnId: string): TurnBridgeState {
    let turn = state.turns.get(turnId);
    if (!turn) {
      turn = {
        baselineOutputTokens: null,
        dispatchMapped: false,
        terminalMapped: false,
      };
      state.turns.set(turnId, turn);
      while (state.turns.size > MAX_TURNS_PER_SESSION) {
        const oldest = state.turns.keys().next().value as string | undefined;
        if (!oldest) break;
        state.turns.delete(oldest);
      }
    }
    return turn;
  }

  private mapEnvelope(
    state: SessionBridgeState,
    envelope: SessionProjectionEnvelope,
    cumulative: number | null,
    previousOutputTokens: number | null,
  ): TpsOrderedEventInput | null {
    const turnId = envelope.turnId;
    if (!turnId) return null;

    if (envelope.type === "snapshot") {
      const turn = this.turnState(state, turnId);
      if (turn.baselineOutputTokens === null) {
        turn.baselineOutputTokens =
          previousOutputTokens ?? cumulative ?? state.latestOutputTokens;
      }
      if (
        !turn.dispatchMapped
        && ["executing", "waiting", "finalizing"].includes(envelope.phase)
      ) {
        turn.dispatchMapped = true;
        return {
          ...tpsIdentity(envelope, turnId),
          type: "dispatch_accepted",
        };
      }
      if (turn.baselineOutputTokens === null || cumulative === null) return null;
      return {
        ...tpsIdentity(envelope, turnId),
        type: "verified_display_tokens",
        cumulativeOutputTokens: Math.max(0, cumulative - turn.baselineOutputTokens),
      };
    }

    if (envelope.type === "turn.started") {
      const turn = this.turnState(state, turnId);
      if (turn.baselineOutputTokens === null) {
        turn.baselineOutputTokens = state.latestOutputTokens;
      }
      if (turn.dispatchMapped) return null;
      turn.dispatchMapped = true;
      return {
        ...tpsIdentity(envelope, turnId),
        type: "dispatch_accepted",
      };
    }

    if (envelope.type === "usage.updated") {
      if (cumulative === null) return null;
      const turn = this.turnState(state, turnId);
      if (turn.baselineOutputTokens === null) {
        turn.baselineOutputTokens = previousOutputTokens ?? cumulative;
      }
      return {
        ...tpsIdentity(envelope, turnId),
        type: "verified_display_tokens",
        cumulativeOutputTokens: Math.max(0, cumulative - turn.baselineOutputTokens),
      };
    }

    if (envelope.type === "final") {
      const turn = this.turnState(state, turnId);
      if (turn.terminalMapped) return null;
      turn.terminalMapped = true;
      const terminalCumulative =
        nonNegativeInteger(envelope.finalOutputTokens) ?? cumulative;
      const finalOutputTokens =
        turn.baselineOutputTokens !== null && terminalCumulative !== null
          ? Math.max(0, terminalCumulative - turn.baselineOutputTokens)
          : null;
      return {
        ...tpsIdentity(envelope, turnId),
        type: "terminal_projection",
        status: terminalStatus(envelope),
        finalOutputTokens,
      };
    }

    return null;
  }
}

export function createSessionProjectionTpsBridge(
  options: SessionProjectionTpsBridgeOptions = {},
): SessionProjectionTpsBridge {
  return new SessionProjectionTpsBridge(options);
}

/**
 * Installs the single production bridge from ordered #739 events into #740.
 * The returned function unsubscribes for shutdown and deterministic tests.
 */
export function installSessionProjectionTpsBridge(
  options: SessionProjectionTpsBridgeOptions = {},
): () => void {
  const bridge = createSessionProjectionTpsBridge(options);
  const unsubscribeEvents = subscribeSessionProjectionEvents((userId, record) => {
    bridge.ingest(userId, record);
  });
  const unsubscribeResets = subscribeSessionProjectionResets((identity) => {
    bridge.resetSession(identity);
  });
  return () => {
    unsubscribeEvents();
    unsubscribeResets();
    bridge.reset();
  };
}
