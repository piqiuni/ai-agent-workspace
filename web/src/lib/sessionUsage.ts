import type { AcpUsage } from './api';
import { asRecord, readNumber, readString } from './format';
import type { TurnView } from './transcriptStore';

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
  return rate >= 100 ? '100' : rate.toFixed(1);
}

/** Shared reader for ACP `usage` events and Codex rollout usage projections. */
export function readUsage(data: unknown): AcpUsage | null {
  const record = asRecord(data);
  if (!record) return null;
  const used = readNumber(record, 'used');
  const size = readNumber(record, 'size');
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
