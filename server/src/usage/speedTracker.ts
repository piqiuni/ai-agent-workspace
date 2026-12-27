import { sanitizeUsageText } from "./pricing.js";
import type {
  UsageProviderId,
  UsageSpeedActivityState,
  UsageSpeedBucket,
  UsageSpeedHostItem,
  UsageSpeedSessionItem,
  UsageSpeedSnapshot,
} from "./types.js";

/**
 * Wave 10A (#1) + Issue 612: Ultra-low-overhead, event-driven cross-host
 * concurrency & real-time TPS tracker fused with live turn lifecycle state.
 *
 * - Pure in-memory bounded ring buffer (zero background timers, 0% CPU when idle, < 1 MB RAM).
 * - Strict per-user tenant isolation.
 * - Distinguishes explicit turn-lifecycle activity (persists while thinking / running tools)
 *   from token-inferred activity (15s TTL).
 * - Fuses live running session providers (e.g. `turn_activity` rows) into snapshots so
 *   active thinking/executing sessions never wrongly drop to `0 active · Idle`.
 */

const MAX_TRACKED_USERS = 64;
const MAX_SESSIONS_PER_USER = 128;
const MAX_SAMPLES_PER_USER = 256;
const WINDOW_MS = 60_000;
const SPARKLINE_BUCKETS = 12;
const BUCKET_MS = WINDOW_MS / SPARKLINE_BUCKETS; // 5_000ms
const CURRENT_WINDOW_MS = 10_000;
const ACTIVE_TTL_MS = 15_000;
export const OPEN_TURN_TTL_MS = 180_000;
export const LIFECYCLE_ACTIVE_TTL_MS = 30 * 60_000;
const STALE_SESSION_MS = 5 * 60_000;
const SLOWDOWN_MIN_PEAK_TPS = 8;
const SLOWDOWN_RATIO = 0.35;
const SLOWDOWN_STALL_MS = 8_000;
const SLOWDOWN_MAX_STALL_WINDOW_MS = 60_000;
const DECAY_AFTER_END_MS = 8_000;
const MIN_END_TO_END_SPAN_MS = 250;
const MIN_POST_TTFT_DECODE_SPAN_MS = 200;

export interface SpeedEventInput {
  userId: string;
  hostId: string;
  hostName: string;
  provider: UsageProviderId;
  sessionId: string;
  model?: string | null;
  deltaOutputTokens?: number;
  deltaTotalTokens?: number;
  /** Optional cumulative counters; tracker computes positive delta automatically. */
  cumulativeOutputTokens?: number | null;
  cumulativeTotalTokens?: number | null;
  /** Optional per-turn counters used to avoid historical spikes when unseeded. */
  perTurnOutputTokens?: number | null;
  perTurnTotalTokens?: number | null;
  /**
   * Seed baseline cumulative counters on first sight without emitting a delta
   * spike or forcing `active: true` from existing historical totals.
   */
  seedBaseline?: boolean;
  active?: boolean;
  /** True when tail parser confirms an open turn (survives 180s between JSONL flushes). */
  inOpenTurn?: boolean;
  /**
   * Set to `true` ONLY from authoritative turn/process lifecycle boundaries
   * (e.g. `turn/started`, child process spawn, in-flight model attempt).
   * Lifecycle-active sessions survive thinking/tool pauses beyond the 15s
   * token-delta TTL until explicitly closed with `active: false`.
   */
  lifecycle?: boolean;
  activeReason?: "thinking" | "executing" | "streaming";
  turnStartedAt?: number | null;
  firstOutputAt?: number | null;
  lastOutputAt?: number | null;
  turnEndedAt?: number | null;
  timestamp?: number;
}

export interface LiveSpeedSessionEntry {
  hostId: string;
  hostName: string;
  provider: UsageProviderId;
  sessionId: string;
  model?: string | null;
  startedAt?: number | null;
  updatedAt?: number;
}

export type LiveSpeedSessionProvider = (
  userId: string,
  now: number,
) => readonly LiveSpeedSessionEntry[];

interface SpeedSample {
  ts: number;
  hostId: string;
  sessionKey: string;
  deltaOutput: number;
  deltaTotal: number;
}

interface TrackedSession {
  key: string;
  hostId: string;
  hostName: string;
  provider: UsageProviderId;
  sessionId: string;
  model: string | null;
  active: boolean;
  /** True when explicitly started by a turn/process lifecycle event (`active: true`). */
  lifecycleActive: boolean;
  /** True when transcript tail parser detected an open turn (180s TTL). */
  inOpenTurn: boolean;
  activeReason: "thinking" | "executing" | "streaming" | null;
  lastEventAt: number;
  lastTokenAt: number;
  lastCumulativeOutput: number | null;
  lastCumulativeTotal: number | null;
  turnStartedAt: number | null;
  firstOutputAt: number | null;
  firstOutputTokens: number;
  lastOutputAt: number | null;
  turnEndedAt: number | null;
  turnOutputTokens: number;
}

interface UserSpeedState {
  sessions: Map<string, TrackedSession>;
  samples: SpeedSample[];
  lastTouchedAt: number;
}

const byUser = new Map<string, UserSpeedState>();
const speedSubscribers = new Map<string, Set<() => void>>();
const liveProviders = new Map<string, LiveSpeedSessionProvider>();

export function registerLiveSpeedSessionProvider(
  id: string,
  provider: LiveSpeedSessionProvider,
): () => void {
  liveProviders.set(id, provider);
  return () => {
    if (liveProviders.get(id) === provider) {
      liveProviders.delete(id);
    }
  };
}

export function clearLiveSpeedSessionProvidersForTests(): void {
  liveProviders.clear();
}

export function getTotalSpeedSubscriberCount(): number {
  let total = 0;
  for (const set of speedSubscribers.values()) total += set.size;
  return total;
}

export function subscribeSpeedEvents(
  userId: string,
  listener: () => void,
): () => void {
  let set = speedSubscribers.get(userId);
  if (!set) {
    set = new Set();
    speedSubscribers.set(userId, set);
  }
  set.add(listener);
  return () => {
    const current = speedSubscribers.get(userId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) speedSubscribers.delete(userId);
  };
}

export function notifySpeedChanged(userId: string): void {
  const listeners = speedSubscribers.get(userId);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* ignore closed subscriber errors */
    }
  }
}

function nonNegInt(v: number | null | undefined): number { return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0; }
function roundTps(v: number): number { return !Number.isFinite(v) || v <= 0 ? 0 : Math.round(v * 10) / 10; }
function posTs(v: number | null | undefined): number | null { return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : null; }
function avgTtft(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return Math.round(sum / values.length);
}

function applyCumulativeCounter(
  rawNext: number | null | undefined,
  prevVal: number | null,
  perTurn: number | null,
  turnOutTok: number,
  curDelta: number,
  seedBaseline: boolean,
): { nextVal: number | null; delta: number } {
  if (typeof rawNext !== "number" || !Number.isFinite(rawNext) || rawNext < 0) {
    return { nextVal: prevVal, delta: curDelta };
  }
  const next = Math.round(rawNext);
  let delta = curDelta;
  if (!seedBaseline && delta === 0) {
    if (prevVal !== null) {
      if (prevVal === 0 && turnOutTok === 0 && perTurn !== null && next > perTurn) delta = perTurn;
      else if (next > prevVal) delta = next - prevVal;
    } else if (perTurn !== null) {
      delta = perTurn;
    }
  }
  return { nextVal: next, delta };
}

function computeSessionTpsModes(
  sess: TrackedSession,
  sessWindowTps: number,
  effectiveActive: boolean,
  now: number,
): { endToEndTps: number; postTtftTps: number; ttftMs: number | null; decayed: boolean } {
  const lastActivity = Math.max(sess.lastTokenAt, sess.lastOutputAt ?? 0, sess.turnEndedAt ?? 0, sess.lastEventAt);
  const ttftMs =
    sess.turnStartedAt !== null && sess.firstOutputAt !== null && sess.firstOutputAt >= sess.turnStartedAt
      ? Math.round(sess.firstOutputAt - sess.turnStartedAt)
      : null;
  if (!effectiveActive && (lastActivity <= 0 || now - lastActivity > DECAY_AFTER_END_MS)) {
    return { endToEndTps: 0, postTtftTps: 0, ttftMs, decayed: true };
  }
  const endTs = effectiveActive ? now : (sess.turnEndedAt ?? sess.lastOutputAt ?? sess.lastEventAt);
  const endToEndTps =
    sess.turnStartedAt !== null && sess.turnOutputTokens > 0
      ? roundTps(sess.turnOutputTokens / (Math.max(MIN_END_TO_END_SPAN_MS, endTs - sess.turnStartedAt) / 1000))
      : roundTps(sessWindowTps);
  let postTtftTps = 0;
  if (sess.firstOutputAt !== null && sess.lastOutputAt !== null && sess.turnOutputTokens > 0) {
    const decodeSpanMs = sess.lastOutputAt - sess.firstOutputAt;
    if (decodeSpanMs >= MIN_POST_TTFT_DECODE_SPAN_MS) {
      const decodeTokens = sess.turnOutputTokens > sess.firstOutputTokens ? sess.turnOutputTokens - sess.firstOutputTokens : sess.turnOutputTokens;
      postTtftTps = roundTps(decodeTokens / (decodeSpanMs / 1000));
    } else {
      postTtftTps = endToEndTps;
    }
  }
  return { endToEndTps, postTtftTps, ttftMs, decayed: false };
}

function sessionKeyOf(hostId: string, provider: UsageProviderId, sessionId: string): string {
  return `${hostId}\0${provider}\0${sessionId}`;
}

function getOrCreateUserState(userId: string, now: number): UserSpeedState {
  let state = byUser.get(userId);
  if (state) {
    state.lastTouchedAt = now;
    return state;
  }
  if (byUser.size >= MAX_TRACKED_USERS) {
    let oldestKey: string | null = null;
    let oldestTs = Infinity;
    for (const [uid, entry] of byUser.entries()) {
      if (entry.lastTouchedAt < oldestTs) {
        oldestTs = entry.lastTouchedAt;
        oldestKey = uid;
      }
    }
    if (oldestKey) byUser.delete(oldestKey);
  }
  state = { sessions: new Map(), samples: [], lastTouchedAt: now };
  byUser.set(userId, state);
  return state;
}

function pruneUserState(state: UserSpeedState, now: number): void {
  const sampleCutoff = now - WINDOW_MS;
  if (state.samples.length > 0 && state.samples[0]!.ts < sampleCutoff) {
    let firstValid = 0;
    while (firstValid < state.samples.length && state.samples[firstValid]!.ts < sampleCutoff) {
      firstValid += 1;
    }
    if (firstValid > 0) state.samples.splice(0, firstValid);
  }
  if (state.samples.length > MAX_SAMPLES_PER_USER) {
    state.samples.splice(0, state.samples.length - MAX_SAMPLES_PER_USER);
  }

  for (const [key, sess] of state.sessions.entries()) {
    const ttl = sess.lifecycleActive ? LIFECYCLE_ACTIVE_TTL_MS : sess.inOpenTurn ? OPEN_TURN_TTL_MS : ACTIVE_TTL_MS;
    if (sess.active && now - sess.lastEventAt > ttl) {
      sess.active = false; sess.lifecycleActive = false; sess.inOpenTurn = false; sess.activeReason = null;
    }
    if (!sess.active && now - sess.lastEventAt > STALE_SESSION_MS) {
      state.sessions.delete(key);
    }
  }
  if (state.sessions.size > MAX_SESSIONS_PER_USER) {
    const ordered = [...state.sessions.values()].sort((a, b) => a.lastEventAt - b.lastEventAt);
    const excess = ordered.length - MAX_SESSIONS_PER_USER;
    for (let i = 0; i < excess; i += 1) {
      state.sessions.delete(ordered[i]!.key);
    }
  }
}

export function clearHostActiveSpeedSessions(
  userId: string,
  hostId: string,
  provider?: UsageProviderId,
): void {
  const state = byUser.get(userId);
  if (!state) return;
  let changed = false;
  for (const sess of state.sessions.values()) {
    if (sess.hostId !== hostId) continue;
    if (provider && sess.provider !== provider) continue;
    if (sess.active || sess.lifecycleActive || sess.inOpenTurn) {
      sess.active = false; sess.lifecycleActive = false; sess.inOpenTurn = false; sess.activeReason = null;
      changed = true;
    }
  }
  if (changed) notifySpeedChanged(userId);
}

export function recordSpeedEvent(input: SpeedEventInput): void {
  if (!input.userId || !input.hostId || !input.sessionId) return;
  const ts =
    typeof input.timestamp === "number" && Number.isFinite(input.timestamp) && input.timestamp > 0
      ? Math.round(input.timestamp)
      : Date.now();
  const state = getOrCreateUserState(input.userId, ts);
  const key = sessionKeyOf(input.hostId, input.provider, input.sessionId);
  const cleanHost = sanitizeUsageText(input.hostName, 80) || input.hostId;
  const cleanModel = input.model?.trim() ? sanitizeUsageText(input.model, 128) : null;

  const isLifecycleStart = input.active === true && input.lifecycle === true && !input.seedBaseline;
  const inTurnStart = posTs(input.turnStartedAt);
  const inFirstOut = posTs(input.firstOutputAt);
  const inLastOut = posTs(input.lastOutputAt);
  const inTurnEnd = posTs(input.turnEndedAt);
  let sess = state.sessions.get(key);
  let resetTurn = false;
  if (!sess) {
    sess = {
      key, hostId: input.hostId, hostName: cleanHost, provider: input.provider, sessionId: input.sessionId,
      model: cleanModel, active: Boolean(input.active), lifecycleActive: isLifecycleStart,
      inOpenTurn: Boolean(input.inOpenTurn) && Boolean(input.active),
      activeReason: input.activeReason ?? (isLifecycleStart ? "thinking" : null),
      lastEventAt: ts, lastTokenAt: 0,
      lastCumulativeOutput: isLifecycleStart ? 0 : null, lastCumulativeTotal: isLifecycleStart ? 0 : null,
      turnStartedAt: inTurnStart ?? (isLifecycleStart ? ts : null),
      firstOutputAt: null, firstOutputTokens: 0, lastOutputAt: null, turnEndedAt: null, turnOutputTokens: 0,
    };
    state.sessions.set(key, sess);
  } else {
    const wasInactive = !sess.active;
    sess.hostName = cleanHost;
    if (cleanModel) sess.model = cleanModel;
    sess.lastEventAt = Math.max(sess.lastEventAt, ts);
    // Never reset cumulative baseline when an existing multi-turn thread already tracks tokens.
    const unseededIdle = isLifecycleStart && wasInactive && sess.lastTokenAt === 0 && sess.turnOutputTokens === 0;
    if (unseededIdle && sess.lastCumulativeOutput === null && input.cumulativeOutputTokens == null) sess.lastCumulativeOutput = 0;
    if (unseededIdle && sess.lastCumulativeTotal === null && input.cumulativeTotalTokens == null) sess.lastCumulativeTotal = 0;
    if ((isLifecycleStart && wasInactive) || (inTurnStart !== null && sess.turnStartedAt !== null && inTurnStart > sess.turnStartedAt)) resetTurn = true;
    else if (inTurnStart !== null && sess.turnStartedAt === null) sess.turnStartedAt = inTurnStart;
  }
  if (resetTurn) {
    sess.turnStartedAt = inTurnStart ?? ts;
    sess.firstOutputAt = null; sess.firstOutputTokens = 0; sess.lastOutputAt = null;
    sess.turnEndedAt = null; sess.turnOutputTokens = 0;
  }
  const perTurnOut = posTs(input.perTurnOutputTokens) ?? (input.perTurnOutputTokens === 0 ? 0 : null);
  const perTurnTot = posTs(input.perTurnTotalTokens) ?? (input.perTurnTotalTokens === 0 ? 0 : null);
  const outRes = applyCumulativeCounter(input.cumulativeOutputTokens, sess.lastCumulativeOutput, perTurnOut, sess.turnOutputTokens, input.seedBaseline ? 0 : nonNegInt(input.deltaOutputTokens), Boolean(input.seedBaseline));
  const totRes = applyCumulativeCounter(input.cumulativeTotalTokens, sess.lastCumulativeTotal, perTurnTot, sess.turnOutputTokens, input.seedBaseline ? 0 : nonNegInt(input.deltaTotalTokens), Boolean(input.seedBaseline));
  sess.lastCumulativeOutput = outRes.nextVal;
  sess.lastCumulativeTotal = totRes.nextVal;
  const deltaOutput = outRes.delta;
  const deltaTotal = Math.max(totRes.delta, deltaOutput);

  const hasTokens = deltaTotal > 0 || deltaOutput > 0;
  if (typeof input.active === "boolean") {
    sess.active = input.active;
    if (!input.active) {
      sess.lifecycleActive = false; sess.inOpenTurn = false; sess.activeReason = null;
      const endTs = inTurnEnd ?? ts;
      sess.turnEndedAt = sess.turnStartedAt !== null ? Math.max(sess.turnStartedAt, endTs) : endTs;
    } else {
      sess.turnEndedAt = null;
      if (input.lifecycle === true) sess.lifecycleActive = true;
      if (typeof input.inOpenTurn === "boolean") sess.inOpenTurn = input.inOpenTurn;
      sess.activeReason = input.activeReason ?? (hasTokens ? "streaming" : sess.activeReason ?? "thinking");
    }
  } else {
    if (typeof input.inOpenTurn === "boolean") sess.inOpenTurn = input.inOpenTurn;
    if (hasTokens) { sess.active = true; sess.activeReason = "streaming"; sess.turnEndedAt = null; }
  }
  if (hasTokens) {
    const outInc = deltaOutput > 0 ? deltaOutput : (input.deltaOutputTokens == null && input.cumulativeOutputTokens == null ? deltaTotal : 0);
    sess.lastTokenAt = Math.max(sess.lastTokenAt, ts);
    if (outInc > 0) {
      const evFirstTs = inFirstOut ?? ts;
      const evLastTs = inLastOut ?? ts;
      if (sess.firstOutputAt === null) {
        sess.firstOutputAt = sess.turnStartedAt !== null && evFirstTs < sess.turnStartedAt ? sess.turnStartedAt : evFirstTs;
        sess.firstOutputTokens = outInc;
      } else if (evFirstTs < sess.firstOutputAt && (sess.turnStartedAt === null || evFirstTs >= sess.turnStartedAt)) {
        sess.firstOutputAt = evFirstTs;
      }
      sess.turnOutputTokens += outInc;
      sess.lastOutputAt = Math.max(sess.firstOutputAt, sess.lastOutputAt === null ? evLastTs : Math.max(sess.lastOutputAt, evLastTs));
    }
    if (sess.active && !input.activeReason) sess.activeReason = "streaming";
    state.samples.push({ ts, hostId: input.hostId, sessionKey: key, deltaOutput, deltaTotal });
    if (state.samples.length > MAX_SAMPLES_PER_USER) state.samples.splice(0, state.samples.length - MAX_SAMPLES_PER_USER);
  }
  if (sess.turnEndedAt !== null && sess.lastOutputAt !== null && sess.turnEndedAt < sess.lastOutputAt) sess.turnEndedAt = sess.lastOutputAt;

  pruneUserState(state, ts);
  notifySpeedChanged(input.userId);
}

function effectiveSampleTokens(sample: SpeedSample): number {
  return sample.deltaOutput > 0 ? sample.deltaOutput : sample.deltaTotal;
}

function collectLiveSessions(
  userId: string,
  now: number,
  extra?: readonly LiveSpeedSessionEntry[],
): Map<string, LiveSpeedSessionEntry> {
  const merged = new Map<string, LiveSpeedSessionEntry>();
  const ingest = (entries: readonly LiveSpeedSessionEntry[]) => {
    for (const entry of entries) {
      if (!entry.hostId || !entry.sessionId) continue;
      const key = sessionKeyOf(entry.hostId, entry.provider, entry.sessionId);
      if (!merged.has(key)) merged.set(key, entry);
    }
  };
  for (const provider of liveProviders.values()) {
    try {
      ingest(provider(userId, now));
    } catch {
      /* ignore provider errors so speed snapshots stay resilient */
    }
  }
  if (extra) ingest(extra);
  return merged;
}

export interface SpeedSnapshotOptions {
  liveSessions?: readonly LiveSpeedSessionEntry[];
}

export function getSpeedSnapshot(
  userId: string,
  now = Date.now(),
  options: SpeedSnapshotOptions = {},
): UsageSpeedSnapshot {
  const windowStart = now - WINDOW_MS;
  const currentStart = now - CURRENT_WINDOW_MS;
  const sparkline: UsageSpeedBucket[] = Array.from({ length: SPARKLINE_BUCKETS }, (_, idx) => ({
    ts: windowStart + idx * BUCKET_MS,
    tps: 0,
    tokens: 0,
    concurrency: 0,
  }));

  const state = byUser.get(userId);
  const liveMap = collectLiveSessions(userId, now, options.liveSessions);

  if (!state && liveMap.size === 0) {
    return {
      generatedAt: now,
      activeConcurrency: 0,
      streamingConcurrency: 0,
      thinkingConcurrency: 0,
      currentTps: 0,
      endToEndTps: 0,
      postTtftTps: 0,
      ttftMs: null,
      peakTps60s: 0,
      avgTps60s: 0,
      outputTokens60s: 0,
      totalTokens60s: 0,
      slowdownDetected: false,
      slowdownReason: null,
      sparkline,
      byHost: [],
      activeSessions: [],
    };
  }

  if (state) pruneUserState(state, now);

  const bucketSessionSets = Array.from({ length: SPARKLINE_BUCKETS }, () => new Set<string>());
  const sessionRecentTokens = new Map<string, number>();
  const sessionOut60s = new Map<string, number>();
  const sessionTot60s = new Map<string, number>();

  let outputTokens60s = 0;
  let totalTokens60s = 0;
  let recentEffectiveTokens = 0;

  for (const sample of state?.samples ?? []) {
    if (sample.ts < windowStart || sample.ts > now + 1000) continue;
    const eff = effectiveSampleTokens(sample);
    outputTokens60s += sample.deltaOutput;
    totalTokens60s += sample.deltaTotal;
    sessionOut60s.set(sample.sessionKey, (sessionOut60s.get(sample.sessionKey) ?? 0) + sample.deltaOutput);
    sessionTot60s.set(sample.sessionKey, (sessionTot60s.get(sample.sessionKey) ?? 0) + sample.deltaTotal);

    const bucketIdx = Math.min(
      SPARKLINE_BUCKETS - 1,
      Math.max(0, Math.floor((sample.ts - windowStart) / BUCKET_MS)),
    );
    const bucket = sparkline[bucketIdx]!;
    bucket.tokens += eff;
    bucketSessionSets[bucketIdx]!.add(sample.sessionKey);

    if (sample.ts >= currentStart) {
      recentEffectiveTokens += eff;
      sessionRecentTokens.set(sample.sessionKey, (sessionRecentTokens.get(sample.sessionKey) ?? 0) + eff);
    }
  }

  let peakTps60s = 0;
  const bucketSec = BUCKET_MS / 1000;
  for (let i = 0; i < SPARKLINE_BUCKETS; i += 1) {
    const bucket = sparkline[i]!;
    bucket.tps = roundTps(bucket.tokens / bucketSec);
    bucket.concurrency = bucketSessionSets[i]!.size;
    if (bucket.tps > peakTps60s) peakTps60s = bucket.tps;
  }

  const currentWindowSec = CURRENT_WINDOW_MS / 1000;
  let currentTps = roundTps(recentEffectiveTokens / currentWindowSec);
  const avgTps60s = roundTps((outputTokens60s > 0 ? outputTokens60s : totalTokens60s) / (WINDOW_MS / 1000));

  const activeSessions: UsageSpeedSessionItem[] = [];
  const seenKeys = new Set<string>();
  const hostMap = new Map<string, {
    hostId: string;
    hostName: string;
    activeConcurrency: number;
    currentTps: number;
    endToEndTps: number;
    postTtftTps: number;
    ttftSamples: number[];
    outputTokens60s: number;
    totalTokens60s: number;
    providers: Set<UsageProviderId>;
  }>();

  const ensureHost = (hostId: string, hostName: string) => {
    let h = hostMap.get(hostId);
    if (!h) {
      h = {
        hostId,
        hostName: sanitizeUsageText(hostName, 80) || hostId,
        activeConcurrency: 0,
        currentTps: 0,
        endToEndTps: 0,
        postTtftTps: 0,
        ttftSamples: [],
        outputTokens60s: 0,
        totalTokens60s: 0,
        providers: new Set(),
      };
      hostMap.set(hostId, h);
    }
    return h;
  };

  let stalledActive = false;
  let snapEndToEndTps = 0;
  let snapPostTtftTps = 0;
  let snapCurrentTpsSum = 0;
  const activeTtftSamples: number[] = [];
  const allTtftSamples: number[] = [];
  let hasLiveWindowSample = false;

  for (const sess of state?.sessions.values() ?? []) {
    const liveMatch = liveMap.get(sess.key);
    const effectiveActive = sess.active || Boolean(liveMatch);
    const sessOut = sessionOut60s.get(sess.key) ?? 0;
    const sessTot = sessionTot60s.get(sess.key) ?? 0;
    const sessRecent = sessionRecentTokens.get(sess.key) ?? 0;
    const rawSessTps = roundTps(sessRecent / currentWindowSec);
    if (!effectiveActive && sessTot <= 0) continue;

    seenKeys.add(sess.key);
    const modeTps = computeSessionTpsModes(sess, rawSessTps, effectiveActive, now);
    const sessTps = modeTps.decayed ? 0 : rawSessTps;
    if (!modeTps.decayed && rawSessTps > 0) hasLiveWindowSample = true;

    const sinceLastToken = sess.lastTokenAt > 0 ? now - sess.lastTokenAt : -1;
    if (
      effectiveActive &&
      sinceLastToken >= SLOWDOWN_STALL_MS &&
      sinceLastToken <= SLOWDOWN_MAX_STALL_WINDOW_MS &&
      sess.activeReason === "streaming"
    ) {
      stalledActive = true;
    }

    const activityState: UsageSpeedActivityState =
      sessTps > 0 ? "streaming" : effectiveActive ? "thinking" : "idle";

    // Concurrency and TPS share one active set: a session contributing TPS is always counted active.
    const countsActive = effectiveActive || sessTps > 0;
    if (effectiveActive || sessTps > 0 || modeTps.endToEndTps > 0 || modeTps.postTtftTps > 0) {
      activeSessions.push({
        hostId: sess.hostId,
        hostName: sess.hostName,
        provider: sess.provider,
        sessionId: sess.sessionId,
        model: sess.model ?? liveMatch?.model ?? null,
        active: countsActive,
        activityState,
        currentTps: sessTps,
        endToEndTps: modeTps.endToEndTps,
        postTtftTps: modeTps.postTtftTps,
        ttftMs: modeTps.ttftMs,
        outputTokens60s: sessOut,
        totalTokens60s: sessTot,
        lastEventAt: Math.max(sess.lastEventAt, liveMatch?.updatedAt ?? 0),
      });
      snapEndToEndTps = roundTps(snapEndToEndTps + modeTps.endToEndTps);
      snapPostTtftTps = roundTps(snapPostTtftTps + modeTps.postTtftTps);
      snapCurrentTpsSum = roundTps(snapCurrentTpsSum + sessTps);
      if (modeTps.ttftMs !== null) {
        allTtftSamples.push(modeTps.ttftMs);
        if (effectiveActive) activeTtftSamples.push(modeTps.ttftMs);
      }
    }

    const h = ensureHost(sess.hostId, sess.hostName);
    if (countsActive) h.activeConcurrency += 1;
    h.currentTps = roundTps(h.currentTps + sessTps);
    h.endToEndTps = roundTps(h.endToEndTps + modeTps.endToEndTps);
    h.postTtftTps = roundTps(h.postTtftTps + modeTps.postTtftTps);
    if (!modeTps.decayed && modeTps.ttftMs !== null) h.ttftSamples.push(modeTps.ttftMs);
    h.outputTokens60s += sessOut;
    h.totalTokens60s += sessTot;
    h.providers.add(sess.provider);
  }

  // Fuse live running sessions (e.g. `turn_activity`) that have not emitted token deltas yet.
  for (const [key, entry] of liveMap.entries()) {
    if (seenKeys.has(key)) continue;
    const cleanHost = sanitizeUsageText(entry.hostName, 80) || entry.hostId;
    const cleanModel = entry.model?.trim() ? sanitizeUsageText(entry.model, 128) : null;
    const lastEventAt = entry.updatedAt ?? entry.startedAt ?? now;
    activeSessions.push({
      hostId: entry.hostId,
      hostName: cleanHost,
      provider: entry.provider,
      sessionId: entry.sessionId,
      model: cleanModel,
      active: true,
      activityState: "thinking",
      currentTps: 0,
      endToEndTps: 0,
      postTtftTps: 0,
      ttftMs: null,
      outputTokens60s: 0,
      totalTokens60s: 0,
      lastEventAt,
    });
    const h = ensureHost(entry.hostId, cleanHost);
    h.activeConcurrency += 1;
    h.providers.add(entry.provider);
  }

  activeSessions.sort((a, b) =>
    Number(b.active) - Number(a.active) || b.currentTps - a.currentTps || b.lastEventAt - a.lastEventAt,
  );

  const activeOnly = activeSessions.filter((s) => s.active);
  const activeConcurrency = activeOnly.length;
  const streamingConcurrency = activeOnly.filter((s) => s.currentTps > 0).length;
  const thinkingConcurrency = activeConcurrency - streamingConcurrency;
  if (!hasLiveWindowSample && activeConcurrency === 0 && snapEndToEndTps === 0 && snapPostTtftTps === 0) {
    currentTps = 0;
  } else if (hasLiveWindowSample && snapCurrentTpsSum > 0) {
    currentTps = snapCurrentTpsSum;
  }
  if (activeConcurrency === 0 && currentTps > 0) currentTps = 0;
  const snapTtftMs = avgTtft(activeTtftSamples.length > 0 ? activeTtftSamples : allTtftSamples);

  const byHost: UsageSpeedHostItem[] = [...hostMap.values()]
    .map((h) => ({
      hostId: h.hostId,
      hostName: h.hostName,
      activeConcurrency: h.activeConcurrency,
      currentTps: h.currentTps,
      endToEndTps: h.endToEndTps,
      postTtftTps: h.postTtftTps,
      ttftMs: avgTtft(h.ttftSamples),
      outputTokens60s: h.outputTokens60s,
      totalTokens60s: h.totalTokens60s,
      providers: [...h.providers].sort(),
    }))
    .sort((a, b) => b.activeConcurrency - a.activeConcurrency || b.currentTps - a.currentTps);

  let slowdownDetected = false;
  let slowdownReason: string | null = null;
  if (activeConcurrency > 0) {
    if (peakTps60s >= SLOWDOWN_MIN_PEAK_TPS && currentTps < peakTps60s * SLOWDOWN_RATIO) {
      slowdownDetected = true;
      slowdownReason = "throughput_drop";
    } else if (stalledActive) {
      slowdownDetected = true;
      slowdownReason = "stream_stalled";
    }
  }

  return {
    generatedAt: now,
    activeConcurrency,
    streamingConcurrency,
    thinkingConcurrency,
    currentTps,
    endToEndTps: snapEndToEndTps,
    postTtftTps: snapPostTtftTps,
    ttftMs: snapTtftMs,
    peakTps60s,
    avgTps60s,
    outputTokens60s,
    totalTokens60s,
    slowdownDetected,
    slowdownReason,
    sparkline,
    byHost,
    activeSessions,
  };
}

export function getSessionSpeed(
  userId: string,
  hostId: string,
  provider: UsageProviderId,
  sessionId: string,
  now = Date.now(),
): { active: boolean; currentTps: number; outputTokens60s: number } | null {
  const state = byUser.get(userId);
  if (!state) return null;
  pruneUserState(state, now);
  const key = sessionKeyOf(hostId, provider, sessionId);
  const sess = state.sessions.get(key);
  if (!sess) return null;
  const currentStart = now - CURRENT_WINDOW_MS;
  const windowStart = now - WINDOW_MS;
  let recentTokens = 0;
  let outputTokens60s = 0;
  for (const sample of state.samples) {
    if (sample.sessionKey !== key) continue;
    if (sample.ts < windowStart || sample.ts > now + 1000) continue;
    outputTokens60s += sample.deltaOutput;
    if (sample.ts >= currentStart) {
      recentTokens += effectiveSampleTokens(sample);
    }
  }
  const currentTps = roundTps(recentTokens / (CURRENT_WINDOW_MS / 1000));
  return { active: sess.active, currentTps, outputTokens60s };
}

export function resetSpeedTracker(userId?: string): void {
  if (userId) {
    byUser.delete(userId);
    return;
  }
  byUser.clear();
}
