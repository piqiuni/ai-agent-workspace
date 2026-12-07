import { sanitizeUsageText } from "./pricing.js";
import type {
  UsageProviderId,
  UsageSpeedBucket,
  UsageSpeedHostItem,
  UsageSpeedSessionItem,
  UsageSpeedSnapshot,
} from "./types.js";

/**
 * Wave 10A (#1): Ultra-low-overhead, event-driven cross-host concurrency &
 * real-time TPS tracker inspired by `zoefix/agent-speed`.
 *
 * - Pure in-memory bounded ring buffer (zero background timers, 0% CPU when idle, < 1 MB RAM).
 * - Strict per-user tenant isolation.
 * - Handles both direct token deltas and cumulative token counters (without fabricating a
 *   spike on initial session attach).
 */

const MAX_TRACKED_USERS = 64;
const MAX_SESSIONS_PER_USER = 128;
const MAX_SAMPLES_PER_USER = 256;
const WINDOW_MS = 60_000;
const SPARKLINE_BUCKETS = 12;
const BUCKET_MS = WINDOW_MS / SPARKLINE_BUCKETS; // 5_000ms
const CURRENT_WINDOW_MS = 10_000;
const ACTIVE_TTL_MS = 15_000;
const STALE_SESSION_MS = 5 * 60_000;
const SLOWDOWN_MIN_PEAK_TPS = 8;
const SLOWDOWN_RATIO = 0.35;
const SLOWDOWN_STALL_MS = 8_000;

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
  active?: boolean;
  timestamp?: number;
}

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
  lastEventAt: number;
  lastTokenAt: number;
  lastCumulativeOutput: number | null;
  lastCumulativeTotal: number | null;
}

interface UserSpeedState {
  sessions: Map<string, TrackedSession>;
  samples: SpeedSample[];
  lastTouchedAt: number;
}

const byUser = new Map<string, UserSpeedState>();
const speedSubscribers = new Map<string, Set<() => void>>();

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

function notifySpeedSubscribers(userId: string): void {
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

function nonNegInt(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

function roundTps(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 10) / 10;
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
    if (sess.active && now - sess.lastEventAt > ACTIVE_TTL_MS) {
      sess.active = false;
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

export function recordSpeedEvent(input: SpeedEventInput): void {
  if (!input.userId || !input.hostId || !input.sessionId) return;
  const ts =
    typeof input.timestamp === "number" && Number.isFinite(input.timestamp) && input.timestamp > 0
      ? Math.round(input.timestamp)
      : Date.now();
  const state = getOrCreateUserState(input.userId, ts);
  const key = `${input.hostId}\0${input.provider}\0${input.sessionId}`;
  const cleanHost = sanitizeUsageText(input.hostName, 80) || input.hostId;
  const cleanModel = input.model?.trim() ? sanitizeUsageText(input.model, 128) : null;

  let sess = state.sessions.get(key);
  if (!sess) {
    sess = {
      key,
      hostId: input.hostId,
      hostName: cleanHost,
      provider: input.provider,
      sessionId: input.sessionId,
      model: cleanModel,
      active: Boolean(input.active),
      lastEventAt: ts,
      lastTokenAt: 0,
      lastCumulativeOutput: null,
      lastCumulativeTotal: null,
    };
    state.sessions.set(key, sess);
  } else {
    sess.hostName = cleanHost;
    if (cleanModel) sess.model = cleanModel;
    sess.lastEventAt = Math.max(sess.lastEventAt, ts);
  }

  let deltaOutput = nonNegInt(input.deltaOutputTokens);
  let deltaTotal = nonNegInt(input.deltaTotalTokens);

  if (
    deltaOutput === 0 &&
    typeof input.cumulativeOutputTokens === "number" &&
    Number.isFinite(input.cumulativeOutputTokens) &&
    input.cumulativeOutputTokens >= 0
  ) {
    const nextOut = Math.round(input.cumulativeOutputTokens);
    if (sess.lastCumulativeOutput !== null && nextOut > sess.lastCumulativeOutput) {
      deltaOutput = nextOut - sess.lastCumulativeOutput;
    }
    sess.lastCumulativeOutput = nextOut;
  }

  if (
    deltaTotal === 0 &&
    typeof input.cumulativeTotalTokens === "number" &&
    Number.isFinite(input.cumulativeTotalTokens) &&
    input.cumulativeTotalTokens >= 0
  ) {
    const nextTotal = Math.round(input.cumulativeTotalTokens);
    if (sess.lastCumulativeTotal !== null && nextTotal > sess.lastCumulativeTotal) {
      deltaTotal = nextTotal - sess.lastCumulativeTotal;
    }
    sess.lastCumulativeTotal = nextTotal;
  }

  if (deltaTotal < deltaOutput) deltaTotal = deltaOutput;

  if (typeof input.active === "boolean") {
    sess.active = input.active;
  } else if (deltaTotal > 0 || deltaOutput > 0) {
    sess.active = true;
  }

  if (deltaTotal > 0 || deltaOutput > 0) {
    sess.lastTokenAt = Math.max(sess.lastTokenAt, ts);
    state.samples.push({
      ts,
      hostId: input.hostId,
      sessionKey: key,
      deltaOutput,
      deltaTotal,
    });
    if (state.samples.length > MAX_SAMPLES_PER_USER) {
      state.samples.splice(0, state.samples.length - MAX_SAMPLES_PER_USER);
    }
  }

  pruneUserState(state, ts);
  notifySpeedSubscribers(input.userId);
}

function effectiveSampleTokens(sample: SpeedSample): number {
  return sample.deltaOutput > 0 ? sample.deltaOutput : sample.deltaTotal;
}

export function getSpeedSnapshot(userId: string, now = Date.now()): UsageSpeedSnapshot {
  const windowStart = now - WINDOW_MS;
  const currentStart = now - CURRENT_WINDOW_MS;
  const sparkline: UsageSpeedBucket[] = Array.from({ length: SPARKLINE_BUCKETS }, (_, idx) => ({
    ts: windowStart + idx * BUCKET_MS,
    tps: 0,
    tokens: 0,
    concurrency: 0,
  }));

  const state = byUser.get(userId);
  if (!state) {
    return {
      generatedAt: now,
      activeConcurrency: 0,
      currentTps: 0,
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

  pruneUserState(state, now);

  const bucketSessionSets = Array.from({ length: SPARKLINE_BUCKETS }, () => new Set<string>());
  const sessionRecentTokens = new Map<string, number>();
  const sessionOut60s = new Map<string, number>();
  const sessionTot60s = new Map<string, number>();

  let outputTokens60s = 0;
  let totalTokens60s = 0;
  let recentEffectiveTokens = 0;

  for (const sample of state.samples) {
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
  const currentTps = roundTps(recentEffectiveTokens / currentWindowSec);
  const avgTps60s = roundTps((outputTokens60s > 0 ? outputTokens60s : totalTokens60s) / (WINDOW_MS / 1000));

  const activeSessions: UsageSpeedSessionItem[] = [];
  const hostMap = new Map<string, {
    hostId: string;
    hostName: string;
    activeConcurrency: number;
    currentTps: number;
    outputTokens60s: number;
    totalTokens60s: number;
    providers: Set<UsageProviderId>;
  }>();

  let stalledActive = false;
  for (const sess of state.sessions.values()) {
    const sessOut = sessionOut60s.get(sess.key) ?? 0;
    const sessTot = sessionTot60s.get(sess.key) ?? 0;
    const sessRecent = sessionRecentTokens.get(sess.key) ?? 0;
    const sessTps = roundTps(sessRecent / currentWindowSec);
    if (!sess.active && sessTot <= 0) continue;

    if (sess.active && sess.lastTokenAt > 0 && now - sess.lastTokenAt >= SLOWDOWN_STALL_MS) {
      stalledActive = true;
    }

    if (sess.active || sessTps > 0) {
      activeSessions.push({
        hostId: sess.hostId,
        hostName: sess.hostName,
        provider: sess.provider,
        sessionId: sess.sessionId,
        model: sess.model,
        active: sess.active,
        currentTps: sessTps,
        outputTokens60s: sessOut,
        totalTokens60s: sessTot,
        lastEventAt: sess.lastEventAt,
      });
    }

    let h = hostMap.get(sess.hostId);
    if (!h) {
      h = {
        hostId: sess.hostId,
        hostName: sess.hostName,
        activeConcurrency: 0,
        currentTps: 0,
        outputTokens60s: 0,
        totalTokens60s: 0,
        providers: new Set(),
      };
      hostMap.set(sess.hostId, h);
    }
    if (sess.active) h.activeConcurrency += 1;
    h.currentTps = roundTps(h.currentTps + sessTps);
    h.outputTokens60s += sessOut;
    h.totalTokens60s += sessTot;
    h.providers.add(sess.provider);
  }

  activeSessions.sort((a, b) =>
    Number(b.active) - Number(a.active) || b.currentTps - a.currentTps || b.lastEventAt - a.lastEventAt,
  );

  const activeConcurrency = activeSessions.filter((s) => s.active).length;
  const byHost: UsageSpeedHostItem[] = [...hostMap.values()]
    .map((h) => ({
      hostId: h.hostId,
      hostName: h.hostName,
      activeConcurrency: h.activeConcurrency,
      currentTps: h.currentTps,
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
    currentTps,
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
  const key = `${hostId}\0${provider}\0${sessionId}`;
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
