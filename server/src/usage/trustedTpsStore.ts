import { performance } from "node:perf_hooks";

import type {
  UsageSpeedSnapshot,
  UsageTpsMetric,
  UsageTrustedTpsMetrics,
} from "./types.js";
import {
  TurnTpsMetricsAccumulator,
  aggregateTrustedTpsMetrics,
  unavailableTrustedTpsMetrics,
  type TpsIngestResult,
  type TpsOrderedEvent,
  type TpsOrderedEventInput,
  type TrustedTpsSnapshotClock,
} from "./trustedTps.js";

const MAX_TRACKED_USERS = 128;
const MAX_TRACKED_TURNS_PER_USER = 512;
const MAX_TRACKED_TURNS_TOTAL = 4_096;

export interface TrustedTpsReceiptClock {
  readonly clockDomain: string;
  nowMonotonicMs(): number;
}

export const trustedTpsReceiptClock: TrustedTpsReceiptClock = Object.freeze({
  clockDomain: `node:${process.pid}:performance`,
  nowMonotonicMs: () => performance.now(),
});

interface TrackedTurn {
  readonly hostId: string;
  readonly providerId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly sessionKey: string;
  readonly accumulator: TurnTpsMetricsAccumulator;
  ingestOrder: number;
}

const trackedByUser = new Map<string, Map<string, TrackedTurn>>();
const listenersByUser = new Map<string, Set<() => void>>();
let ingestOrder = 0;
let trackedTurnCount = 0;

function sessionKey(hostId: string, providerId: string, sessionId: string): string {
  return JSON.stringify([hostId, providerId, sessionId]);
}

function turnKey(event: Pick<TpsOrderedEventInput, "hostId" | "providerId" | "sessionId" | "turnId">): string {
  return JSON.stringify([event.hostId, event.providerId, event.sessionId, event.turnId]);
}

function touchUser(userId: string): Map<string, TrackedTurn> {
  let turns = trackedByUser.get(userId);
  if (turns) {
    trackedByUser.delete(userId);
    trackedByUser.set(userId, turns);
    return turns;
  }
  turns = new Map();
  trackedByUser.set(userId, turns);
  while (trackedByUser.size > MAX_TRACKED_USERS) {
    const oldestUser = trackedByUser.keys().next().value as string | undefined;
    if (!oldestUser) break;
    trackedTurnCount -= trackedByUser.get(oldestUser)?.size ?? 0;
    trackedByUser.delete(oldestUser);
  }
  return turns;
}

function trimTurns(turns: Map<string, TrackedTurn>): void {
  while (turns.size > MAX_TRACKED_TURNS_PER_USER) {
    const oldest = turns.keys().next().value as string | undefined;
    if (!oldest) break;
    if (turns.delete(oldest)) trackedTurnCount -= 1;
  }
  while (trackedTurnCount > MAX_TRACKED_TURNS_TOTAL) {
    const oldestUser = trackedByUser.keys().next().value as string | undefined;
    const oldestTurns = oldestUser ? trackedByUser.get(oldestUser) : undefined;
    const oldest = oldestTurns?.keys().next().value as string | undefined;
    if (!oldestUser || !oldestTurns || !oldest) break;
    if (oldestTurns.delete(oldest)) trackedTurnCount -= 1;
    if (oldestTurns.size === 0) trackedByUser.delete(oldestUser);
  }
}

export function ingestTrustedTpsEvent(
  userId: string,
  event: TpsOrderedEvent,
): TpsIngestResult {
  if (!userId.trim() || userId.length > 512) return { accepted: false, reason: "invalid_event" };
  const turns = touchUser(userId);
  const key = turnKey(event);
  let entry = turns.get(key);
  const created = entry === undefined;
  if (!entry) {
    entry = {
      hostId: event.hostId,
      providerId: event.providerId,
      sessionId: event.sessionId,
      turnId: event.turnId,
      sessionKey: sessionKey(event.hostId, event.providerId, event.sessionId),
      accumulator: new TurnTpsMetricsAccumulator(),
      ingestOrder: 0,
    };
    turns.set(key, entry);
    trackedTurnCount += 1;
  }
  const result = entry.accumulator.apply(event);
  if (created && !result.accepted) {
    if (turns.delete(key)) trackedTurnCount -= 1;
    return result;
  }
  if (result.accepted) {
    entry.ingestOrder = ++ingestOrder;
    turns.delete(key);
    turns.set(key, entry);
    trimTurns(turns);
    if (result.changed) {
      for (const listener of listenersByUser.get(userId) ?? []) {
        try {
          listener();
        } catch {
          /* metric observers must not alter event ingestion */
        }
      }
    }
  }
  return result;
}

export function subscribeTrustedTpsMetrics(
  userId: string,
  listener: () => void,
): () => void {
  let listeners = listenersByUser.get(userId);
  if (!listeners) {
    listeners = new Set();
    listenersByUser.set(userId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = listenersByUser.get(userId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersByUser.delete(userId);
  };
}

export interface TrustedTpsMetricsAdapter {
  readonly clockDomain: string;
  accept(
    event: TpsOrderedEventInput,
    receipt?: TrustedTpsSnapshotClock,
  ): TpsIngestResult;
}

/**
 * #739 can bind each ordered turn projection to this adapter. The adapter
 * stamps the local monotonic receipt time before any TPS interval is computed;
 * remote wall-clock timestamps must never be substituted here.
 */
export function createTrustedTpsMetricsAdapter(
  userId: string,
  clock: TrustedTpsReceiptClock = trustedTpsReceiptClock,
): TrustedTpsMetricsAdapter {
  return {
    clockDomain: clock.clockDomain,
    accept(event, receipt) {
      const observedAtClientMonotonicMs =
        receipt?.monotonicMs ?? clock.nowMonotonicMs();
      const clientClockDomain = receipt?.clockDomain ?? clock.clockDomain;
      return ingestTrustedTpsEvent(userId, {
        ...event,
        observedAtClientMonotonicMs,
        clientClockDomain,
      });
    },
  };
}

function turnsBySession(userId: string): Map<string, TrackedTurn[]> {
  const grouped = new Map<string, TrackedTurn[]>();
  const turns = trackedByUser.get(userId);
  if (!turns) return grouped;
  for (const entry of turns.values()) {
    const list = grouped.get(entry.sessionKey) ?? [];
    list.push(entry);
    grouped.set(entry.sessionKey, list);
  }
  for (const list of grouped.values()) {
    list.sort((left, right) => right.ingestOrder - left.ingestOrder);
  }
  return grouped;
}

function snapshotEntry(
  entry: TrackedTurn,
  clock: TrustedTpsReceiptClock,
): UsageTrustedTpsMetrics {
  return entry.accumulator.snapshot({
    monotonicMs: clock.nowMonotonicMs(),
    clockDomain: clock.clockDomain,
  });
}

function staleFallback(metric: UsageTpsMetric): UsageTpsMetric {
  return {
    ...metric,
    state: "stale",
    reason: "source_stale",
  };
}

function sessionMetricsWithFallback(
  entries: readonly TrackedTurn[],
  clock: TrustedTpsReceiptClock,
): UsageTrustedTpsMetrics {
  const snapshots = entries.map((entry) => snapshotEntry(entry, clock));
  const current = snapshots[0]!;
  const metricFor = <K extends keyof UsageTrustedTpsMetrics>(
    key: K,
  ): UsageTrustedTpsMetrics[K] => {
    if (current[key].value !== null) return current[key];
    const prior = snapshots.slice(1).find((candidate) => candidate[key].value !== null);
    return prior ? staleFallback(prior[key]) as UsageTrustedTpsMetrics[K] : current[key];
  };
  return {
    provider: metricFor("provider"),
    display: metricFor("display"),
    endToEnd: metricFor("endToEnd"),
  };
}

export interface AttachTrustedTpsOptions {
  clock?: TrustedTpsReceiptClock;
}

export function attachTrustedTpsMetrics(
  userId: string,
  snapshot: UsageSpeedSnapshot,
  options: AttachTrustedTpsOptions = {},
): UsageSpeedSnapshot {
  const clock = options.clock ?? trustedTpsReceiptClock;
  const grouped = turnsBySession(userId);
  const bySession = new Map<string, UsageTrustedTpsMetrics>();
  const byHostInputs = new Map<string, UsageTrustedTpsMetrics[]>();
  const all: UsageTrustedTpsMetrics[] = [];
  for (const entries of grouped.values()) {
    const entry = entries[0]!;
    const metrics = sessionMetricsWithFallback(entries, clock);
    bySession.set(entry.sessionKey, metrics);
    all.push(metrics);
    const hostInputs = byHostInputs.get(entry.hostId) ?? [];
    hostInputs.push(metrics);
    byHostInputs.set(entry.hostId, hostInputs);
  }

  const unavailable = unavailableTrustedTpsMetrics();
  return {
    ...snapshot,
    trustedTps: all.length > 0 ? aggregateTrustedTpsMetrics(all) : unavailable,
    activeSessions: snapshot.activeSessions.map((item) => {
      const trustedTps = bySession.get(
        sessionKey(item.hostId, item.provider, item.sessionId),
      );
      return trustedTps ? { ...item, trustedTps } : item;
    }),
    byHost: snapshot.byHost.map((item) => {
      const hostMetrics = byHostInputs.get(item.hostId);
      return hostMetrics && hostMetrics.length > 0
        ? { ...item, trustedTps: aggregateTrustedTpsMetrics(hostMetrics) }
        : item;
    }),
  };
}

export function resetTrustedTpsMetrics(): void {
  trackedByUser.clear();
  listenersByUser.clear();
  ingestOrder = 0;
  trackedTurnCount = 0;
}
