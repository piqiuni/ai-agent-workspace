import { performance } from "node:perf_hooks";

import type {
  UsageSpeedSnapshot,
  UsageTpsMetric,
  UsageTrustedTpsMetrics,
  UsageTrustedTpsScope,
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
export type TrustedTpsMetricSourceMode = "client" | "gateway";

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

function providerInstanceId(value: string | null | undefined): string {
  return value?.trim() || "default";
}

function sessionKey(
  hostId: string,
  providerId: string,
  instanceId: string | null | undefined,
  sessionId: string,
): string {
  return JSON.stringify([hostId, providerId, providerInstanceId(instanceId), sessionId]);
}

function turnKey(event: Pick<
  TpsOrderedEventInput,
  "hostId" | "providerId" | "providerInstanceId" | "sessionId" | "turnId"
>, sourceMode: TrustedTpsMetricSourceMode): string {
  return JSON.stringify([
    event.hostId,
    event.providerId,
    providerInstanceId(event.providerInstanceId),
    event.sessionId,
    event.turnId,
    sourceMode,
  ]);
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

function notifyTrustedTpsListeners(userId: string): void {
  for (const listener of listenersByUser.get(userId) ?? []) {
    try {
      listener();
    } catch {
      /* metric observers must not alter event ingestion */
    }
  }
}

export function ingestTrustedTpsEvent(
  userId: string,
  event: TpsOrderedEvent,
  sourceMode: TrustedTpsMetricSourceMode = "client",
): TpsIngestResult {
  if (!userId.trim() || userId.length > 512) return { accepted: false, reason: "invalid_event" };
  const turns = touchUser(userId);
  const key = turnKey(event, sourceMode);
  let entry = turns.get(key);
  const created = entry === undefined;
  if (!entry) {
    entry = {
      hostId: event.hostId,
      providerId: event.providerId,
      sessionId: event.sessionId,
      turnId: event.turnId,
      sessionKey: sessionKey(
        event.hostId,
        event.providerId,
        event.providerInstanceId,
        event.sessionId,
      ),
      accumulator: new TurnTpsMetricsAccumulator({ sourceMode }),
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
      notifyTrustedTpsListeners(userId);
    }
  }
  return result;
}

export function resetTrustedTpsSession(
  userId: string,
  identity: {
    hostId: string;
    providerId: string;
    providerInstanceId?: string | null;
    sessionId: string;
  },
): boolean {
  const turns = trackedByUser.get(userId);
  if (!turns) return false;
  const targetSessionKey = sessionKey(
    identity.hostId,
    identity.providerId,
    identity.providerInstanceId,
    identity.sessionId,
  );
  let removed = false;
  for (const [key, entry] of turns) {
    if (entry.sessionKey !== targetSessionKey) continue;
    turns.delete(key);
    trackedTurnCount -= 1;
    removed = true;
  }
  if (turns.size === 0) trackedByUser.delete(userId);
  if (removed) notifyTrustedTpsListeners(userId);
  return removed;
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
  sourceMode: TrustedTpsMetricSourceMode = "client",
): TrustedTpsMetricsAdapter {
  return {
    clockDomain: clock.clockDomain,
    accept(event, receipt) {
      const observedAtClientMonotonicMs =
        receipt?.monotonicMs ?? clock.nowMonotonicMs();
      const clientClockDomain = receipt?.clockDomain ?? clock.clockDomain;
      return ingestTrustedTpsEvent(
        userId,
        {
          ...event,
          observedAtClientMonotonicMs,
          clientClockDomain,
        },
        sourceMode,
      );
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
  const metricFor = (
    key: "provider" | "display" | "endToEnd",
  ): UsageTpsMetric => {
    if (current[key].value !== null) return current[key];
    const prior = snapshots.slice(1).find((candidate) => candidate[key].value !== null);
    return prior ? staleFallback(prior[key]) : current[key];
  };
  return {
    provider: metricFor("provider"),
    display: metricFor("display"),
    endToEnd: metricFor("endToEnd"),
  };
}

function scopeFor(entry: TrackedTurn): UsageTrustedTpsScope {
  return entry.accumulator.finalStatus === null ? "active" : "terminal";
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
  const byHostAll = new Map<string, UsageTrustedTpsMetrics[]>();
  const byHostActive = new Map<string, UsageTrustedTpsMetrics[]>();
  const all: UsageTrustedTpsMetrics[] = [];
  const activeKeys = new Set(
    snapshot.activeSessions
      .filter((item) => item.active)
      .map((item) => sessionKey(
        item.hostId,
        item.provider,
        "default",
        item.sessionId,
      )),
  );
  const active: UsageTrustedTpsMetrics[] = [];
  for (const entries of grouped.values()) {
    const entry = entries[0]!;
    const metrics = {
      ...sessionMetricsWithFallback(entries, clock),
      scope: scopeFor(entry),
    };
    bySession.set(entry.sessionKey, metrics);
    all.push(metrics);
    if (activeKeys.has(entry.sessionKey)) active.push(metrics);
    const hostInputs = byHostAll.get(entry.hostId) ?? [];
    hostInputs.push(metrics);
    byHostAll.set(entry.hostId, hostInputs);
    if (activeKeys.has(entry.sessionKey)) {
      const activeHostInputs = byHostActive.get(entry.hostId) ?? [];
      activeHostInputs.push(metrics);
      byHostActive.set(entry.hostId, activeHostInputs);
    }
  }

  const unavailable = unavailableTrustedTpsMetrics();
  const aggregateScope: UsageTrustedTpsScope = active.length > 0
    ? "active"
    : "terminal";
  return {
    ...snapshot,
    trustedTps: all.length > 0
      ? aggregateTrustedTpsMetrics(
          active.length > 0 ? active : all,
          aggregateScope,
        )
      : { ...unavailable, scope: "active" },
    activeSessions: snapshot.activeSessions.map((item) => {
      const trustedTps = bySession.get(
        sessionKey(item.hostId, item.provider, "default", item.sessionId),
      );
      return trustedTps ? { ...item, trustedTps } : item;
    }),
    byHost: snapshot.byHost.map((item) => {
      const activeHostMetrics = byHostActive.get(item.hostId);
      const hostMetrics = activeHostMetrics?.length
        ? activeHostMetrics
        : byHostAll.get(item.hostId);
      const hostScope: UsageTrustedTpsScope = activeHostMetrics?.length
        ? "active"
        : "terminal";
      return hostMetrics && hostMetrics.length > 0
        ? {
            ...item,
            trustedTps: aggregateTrustedTpsMetrics(hostMetrics, hostScope),
          }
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
