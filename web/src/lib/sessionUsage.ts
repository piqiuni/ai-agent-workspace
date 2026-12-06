import type { AcpUsage } from './api';
import { asRecord, readNumber, readString } from './format';
import type { TurnView } from './transcriptStore';

function positiveNumber(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null;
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
  turn: Pick<TurnView, 'startedAt' | 'completedAt' | 'durationMs' | 'outputTokens' | 'tokensPerSecond'>,
): OutputMetricsSummary {
  const outputTokens = positiveNumber(turn.outputTokens);
  const computedDuration =
    positiveNumber(turn.durationMs) ??
    (turn.startedAt && turn.completedAt && turn.completedAt > turn.startedAt
      ? turn.completedAt - turn.startedAt
      : null);
  let tokensPerSecond = positiveNumber(turn.tokensPerSecond);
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
    outputTokens: null,
    tokensPerSecond: null,
    durationMs: null,
  };
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const candidate = resolveTurnOutputMetrics(turns[i]!);
    if (
      candidate.outputTokens !== null ||
      candidate.tokensPerSecond !== null ||
      candidate.durationMs !== null
    ) {
      latestTurnMetrics = candidate;
      break;
    }
  }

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
    outputTokens: outputTokens !== null ? Math.round(outputTokens) : null,
    tokensPerSecond:
      tokensPerSecond !== null ? Math.round(tokensPerSecond * 10) / 10 : null,
    durationMs: durationMs !== null ? Math.round(durationMs) : null,
  };
}
