import type {
  AcpUsage,
  ProviderId,
  SessionSummary,
  UsageSessionDetailResponse,
} from './api';
import { resolveModelContextWindow } from './cliModelCatalog';
import {
  asRecord,
  formatRelative,
  normalizeTimestamp,
  readNumber,
  readString,
} from './format';
import type { TranscriptStore, TurnView } from './transcriptStore';
import type { Locale } from '../i18n/types';

function positiveNumber(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function nonNegativeNumber(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

export function computeCacheHitRate(
  cachedInputTokens: number | null | undefined,
  inputTokens: number | null | undefined,
): number | null {
  const input = positiveNumber(inputTokens);
  const cached = nonNegativeNumber(cachedInputTokens);
  if (input === null || cached === null) return null;
  const pct = Math.min(100, (cached / input) * 100);
  return Math.round(pct * 10) / 10;
}

export function formatCacheHitRate(rate: number | null | undefined): string | null {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 100) {
    return null;
  }
  if (rate >= 100) return '100';
  return Number.isInteger(rate) ? String(rate) : rate.toFixed(1);
}

export function formatCompactTokens(value: number | null | undefined): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const rounded = Math.round(value);
  if (rounded < 1_000) return String(rounded);
  if (rounded < 100_000) {
    return `${(rounded / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  }
  if (rounded < 1_000_000) {
    return `${Math.round(rounded / 1_000)}K`;
  }
  return `${(rounded / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

export function computeContextRatio(
  used: number | null | undefined,
  size: number | null | undefined,
): number | null {
  const validSize = positiveNumber(size);
  const validUsed = nonNegativeNumber(used);
  if (validSize === null || validUsed === null) return null;
  return Math.max(0, Math.min(100, Math.round((validUsed / validSize) * 100)));
}

export function formatTurnClockTime(timestamp: number | null | undefined): string | null {
  const normalized = normalizeTimestamp(timestamp);
  if (normalized === null) return null;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return null;
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

export interface TurnTimestampView {
  clock: string;
  relative: string;
  absolute: string;
  title: string;
  iso: string;
}

export function formatTurnTimestamp(
  timestamp: number | null | undefined,
  locale: Locale = 'en-US',
): TurnTimestampView | null {
  const normalized = normalizeTimestamp(timestamp);
  if (normalized === null) return null;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return null;
  const clock = formatTurnClockTime(normalized);
  if (clock === null) return null;
  return {
    clock,
    relative: formatRelative(normalized),
    absolute: date.toLocaleString(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }),
    title: date.toLocaleString(locale, {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }),
    iso: date.toISOString(),
  };
}

function readTimestampCandidate(value: unknown): number | null {
  if (typeof value === 'number') return normalizeTimestamp(value);
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return normalizeTimestamp(numeric);
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

const TIMESTAMP_KEYS = [
  'completedAt',
  'completed_at',
  'timestamp',
  'createdAt',
  'created_at',
  'updatedAt',
  'updated_at',
  'startedAt',
  'started_at',
  'ts',
  'time',
] as const;

export interface TurnTimingSummary {
  startedAt: number | null;
  completedAt: number | null;
  durationMs: number | null;
}

export type SessionUsageState =
  | 'observed'
  | 'zero'
  | 'unpriced'
  | 'pending'
  | 'unobserved';

/**
 * A missing ledger row is not the same as zero usage. Recent/running sessions
 * are still awaiting collection; old rows without a ledger record were never
 * observed. A present row can additionally be zero-token or unpriced.
 */
export function classifySessionUsageState(
  detail: UsageSessionDetailResponse | null,
  session: Pick<SessionSummary, 'status' | 'updatedAt'> | null,
  now = Date.now(),
): SessionUsageState {
  const row = detail?.session ?? null;
  if (row) {
    if (row.totalTokens === 0) return 'zero';
    if (row.costSource === 'unpriced') return 'unpriced';
    return 'observed';
  }
  if (!session) return 'unobserved';
  if (session.status === 'running' || session.status === 'waiting') {
    return 'pending';
  }
  const updatedAt = normalizeTimestamp(session.updatedAt);
  if (updatedAt !== null && now - updatedAt <= 5 * 60_000) {
    return 'pending';
  }
  return 'unobserved';
}

export function resolveTurnTiming(
  turn: Pick<TurnView, 'startedAt' | 'completedAt' | 'durationMs' | 'itemIds'>,
  store: Pick<TranscriptStore, 'getItem'>,
  fallbackUsage?: AcpUsage | null,
): TurnTimingSummary {
  let startedAt = normalizeTimestamp(turn.startedAt);
  let completedAt = normalizeTimestamp(turn.completedAt);

  if (startedAt === null || completedAt === null) {
    let earliest: number | null = startedAt;
    let latest: number | null = completedAt;
    for (const itemId of turn.itemIds) {
      const item = store.getItem(itemId);
      const raw = asRecord(item?.raw);
      if (!raw) continue;
      for (const key of TIMESTAMP_KEYS) {
        const ts = readTimestampCandidate(raw[key]);
        if (ts === null) continue;
        if (earliest === null || ts < earliest) earliest = ts;
        if (latest === null || ts > latest) latest = ts;
      }
    }
    if (startedAt === null) startedAt = earliest;
    if (completedAt === null) completedAt = latest;
  }

  let durationMs = positiveNumber(turn.durationMs);
  if (durationMs === null && startedAt !== null && completedAt !== null && completedAt > startedAt) {
    durationMs = completedAt - startedAt;
  }
  if (durationMs === null) {
    durationMs = positiveNumber(fallbackUsage?.lastDurationMs);
  }
  if (completedAt === null && startedAt !== null) {
    completedAt = durationMs !== null ? startedAt + durationMs : startedAt;
  }

  return {
    startedAt,
    completedAt,
    durationMs: durationMs !== null ? Math.round(durationMs) : null,
  };
}

/** Shared reader for ACP `usage` events and Codex rollout usage projections. */
export function readUsage(
  data: unknown,
  fallbackModel?: string | null,
  fallbackProvider?: ProviderId | null,
): AcpUsage | null {
  const record = asRecord(data);
  if (!record) return null;
  const used = readNumber(record, 'used');
  const rawSize = positiveNumber(readNumber(record, 'size'));
  const modelHint = readString(record, 'model') ?? fallbackModel ?? null;
  const size =
    rawSize ??
    (modelHint || fallbackProvider
      ? resolveModelContextWindow(modelHint, fallbackProvider)
      : null);
  const steps = readNumber(record, 'steps') ?? 0;
  const cost = asRecord(record.cost);
  const amount = cost ? readNumber(cost, 'amount') : null;
  const currency = cost ? readString(cost, 'currency') : null;
  const inputTokens = positiveNumber(readNumber(record, 'inputTokens'));
  const cachedInputTokens = nonNegativeNumber(readNumber(record, 'cachedInputTokens'));
  const lastInputTokens = positiveNumber(readNumber(record, 'lastInputTokens'));
  const lastCachedInputTokens = nonNegativeNumber(readNumber(record, 'lastCachedInputTokens'));
  const explicitCacheHitRate = nonNegativeNumber(readNumber(record, 'cacheHitRate'));
  const outputTokens = positiveNumber(readNumber(record, 'outputTokens'));
  const lastOutputTokens = positiveNumber(readNumber(record, 'lastOutputTokens'));
  const lastDurationMs = positiveNumber(readNumber(record, 'lastDurationMs'));
  const tokensPerSecond = positiveNumber(readNumber(record, 'tokensPerSecond'));

  const usage: AcpUsage = {
    used,
    size,
    cost: amount !== null && currency ? { amount, currency } : null,
    steps,
    updatedAt: readNumber(record, 'sampledAt') ?? readNumber(record, 'updatedAt') ?? Date.now(),
  };
  if (inputTokens !== null) usage.inputTokens = Math.round(inputTokens);
  if (cachedInputTokens !== null) usage.cachedInputTokens = Math.round(cachedInputTokens);
  if (lastInputTokens !== null) usage.lastInputTokens = Math.round(lastInputTokens);
  if (lastCachedInputTokens !== null) usage.lastCachedInputTokens = Math.round(lastCachedInputTokens);
  if (explicitCacheHitRate !== null && explicitCacheHitRate <= 100) {
    usage.cacheHitRate = Math.round(explicitCacheHitRate * 10) / 10;
  }
  if (outputTokens !== null) usage.outputTokens = Math.round(outputTokens);
  if (lastOutputTokens !== null) usage.lastOutputTokens = Math.round(lastOutputTokens);
  if (lastDurationMs !== null) usage.lastDurationMs = Math.round(lastDurationMs);
  if (tokensPerSecond !== null) {
    usage.tokensPerSecond = Math.round(tokensPerSecond * 10) / 10;
  }
  return usage;
}

export type UsageTone = 'warn' | 'hot' | null;

/** Context pressure is advisory; it never blocks the session. */
export function usageTone(used: number | null): UsageTone {
  if (used === null || !Number.isFinite(used)) return null;
  if (used >= 400_000) return 'hot';
  if (used >= 300_000) return 'warn';
  return null;
}

export interface OutputMetricsSummary {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheHitRate: number | null;
  outputTokens: number | null;
  tokensPerSecond: number | null;
  durationMs: number | null;
}

export interface LiveSessionSpeedSample {
  active?: boolean;
  currentTps?: number | null;
  outputTokens60s?: number | null;
}

export function formatOutputSpeed(tps: number | null | undefined): string | null {
  const valid = positiveNumber(tps);
  if (valid === null) return null;
  return valid >= 100 ? String(Math.round(valid)) : valid.toFixed(1);
}

export function formatTurnDuration(durationMs: number | null | undefined): string | null {
  const valid = positiveNumber(durationMs);
  if (valid === null) return null;
  if (valid < 1000) return `${Math.round(valid)}ms`;
  const seconds = valid / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = Math.round(seconds % 60);
  return remSeconds > 0 ? `${minutes}m ${remSeconds}s` : `${minutes}m`;
}

export function resolveTurnOutputMetrics(
  turn: Pick<
    TurnView,
    | 'startedAt'
    | 'completedAt'
    | 'durationMs'
    | 'inputTokens'
    | 'cachedInputTokens'
    | 'cacheHitRate'
    | 'outputTokens'
    | 'tokensPerSecond'
  >,
  fallbackUsage?: AcpUsage | null,
): OutputMetricsSummary {
  const inputTokens =
    positiveNumber(turn.inputTokens) ??
    positiveNumber(fallbackUsage?.lastInputTokens) ??
    positiveNumber(fallbackUsage?.used);
  const cachedInputTokens =
    nonNegativeNumber(turn.cachedInputTokens) ??
    nonNegativeNumber(fallbackUsage?.lastCachedInputTokens) ??
    nonNegativeNumber(fallbackUsage?.cachedInputTokens);
  const cacheHitRate =
    nonNegativeNumber(turn.cacheHitRate) ??
    computeCacheHitRate(turn.cachedInputTokens, turn.inputTokens) ??
    nonNegativeNumber(fallbackUsage?.cacheHitRate) ??
    computeCacheHitRate(
      fallbackUsage?.lastCachedInputTokens ?? fallbackUsage?.cachedInputTokens,
      fallbackUsage?.lastInputTokens ?? fallbackUsage?.inputTokens ?? fallbackUsage?.used,
    );
  const outputTokens =
    positiveNumber(turn.outputTokens) ?? positiveNumber(fallbackUsage?.lastOutputTokens);
  const computedDuration =
    positiveNumber(turn.durationMs) ??
    (turn.startedAt && turn.completedAt && turn.completedAt > turn.startedAt
      ? turn.completedAt - turn.startedAt
      : null) ??
    positiveNumber(fallbackUsage?.lastDurationMs);
  let tokensPerSecond =
    positiveNumber(turn.tokensPerSecond) ?? positiveNumber(fallbackUsage?.tokensPerSecond);
  if (
    tokensPerSecond === null &&
    outputTokens !== null &&
    computedDuration !== null &&
    computedDuration >= 200
  ) {
    const calc = outputTokens / (computedDuration / 1000);
    if (Number.isFinite(calc) && calc > 0) {
      tokensPerSecond = Math.round(calc * 10) / 10;
    }
  }
  return {
    inputTokens: inputTokens !== null ? Math.round(inputTokens) : null,
    cachedInputTokens: cachedInputTokens !== null ? Math.round(cachedInputTokens) : null,
    cacheHitRate:
      cacheHitRate !== null && cacheHitRate <= 100
        ? Math.round(cacheHitRate * 10) / 10
        : null,
    outputTokens: outputTokens !== null ? Math.round(outputTokens) : null,
    tokensPerSecond,
    durationMs: computedDuration !== null ? Math.round(computedDuration) : null,
  };
}

export function resolveLatestOutputMetrics(options: {
  usage: AcpUsage | null;
  turns?: readonly TurnView[];
  liveSpeed?: LiveSessionSpeedSample | null;
  running?: boolean;
}): OutputMetricsSummary {
  const { usage, turns = [], liveSpeed = null, running = false } = options;

  let latestTurnMetrics: OutputMetricsSummary = {
    inputTokens: null,
    cachedInputTokens: null,
    cacheHitRate: null,
    outputTokens: null,
    tokensPerSecond: null,
    durationMs: null,
  };
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const candidate = resolveTurnOutputMetrics(turns[i]!);
    if (
      candidate.inputTokens !== null ||
      candidate.cacheHitRate !== null ||
      candidate.outputTokens !== null ||
      candidate.tokensPerSecond !== null ||
      candidate.durationMs !== null
    ) {
      latestTurnMetrics = candidate;
      break;
    }
  }

  const inputTokens =
    positiveNumber(usage?.lastInputTokens) ??
    latestTurnMetrics.inputTokens ??
    positiveNumber(usage?.inputTokens);
  const cachedInputTokens =
    nonNegativeNumber(usage?.lastCachedInputTokens) ??
    latestTurnMetrics.cachedInputTokens ??
    nonNegativeNumber(usage?.cachedInputTokens);
  const cacheHitRate =
    nonNegativeNumber(usage?.cacheHitRate) ??
    latestTurnMetrics.cacheHitRate ??
    computeCacheHitRate(cachedInputTokens, inputTokens ?? positiveNumber(usage?.used)) ??
    computeCacheHitRate(usage?.cachedInputTokens, usage?.inputTokens);

  const outputTokens =
    positiveNumber(usage?.lastOutputTokens) ??
    latestTurnMetrics.outputTokens ??
    (running ? positiveNumber(liveSpeed?.outputTokens60s) : null);

  const durationMs =
    positiveNumber(usage?.lastDurationMs) ?? latestTurnMetrics.durationMs;

  const liveTps = running ? positiveNumber(liveSpeed?.currentTps) : null;
  let tokensPerSecond =
    liveTps ??
    positiveNumber(usage?.tokensPerSecond) ??
    latestTurnMetrics.tokensPerSecond;

  if (
    tokensPerSecond === null &&
    outputTokens !== null &&
    durationMs !== null &&
    durationMs >= 200
  ) {
    const calc = outputTokens / (durationMs / 1000);
    if (Number.isFinite(calc) && calc > 0) {
      tokensPerSecond = Math.round(calc * 10) / 10;
    }
  }

  return {
    inputTokens: inputTokens !== null ? Math.round(inputTokens) : null,
    cachedInputTokens: cachedInputTokens !== null ? Math.round(cachedInputTokens) : null,
    cacheHitRate:
      cacheHitRate !== null && cacheHitRate <= 100
        ? Math.round(cacheHitRate * 10) / 10
        : null,
    outputTokens: outputTokens !== null ? Math.round(outputTokens) : null,
    tokensPerSecond:
      tokensPerSecond !== null ? Math.round(tokensPerSecond * 10) / 10 : null,
    durationMs: durationMs !== null ? Math.round(durationMs) : null,
  };
}
