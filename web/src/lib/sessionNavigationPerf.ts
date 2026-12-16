export type SessionNavigationPhase = 'cold' | 'hot' | 'stale';

export interface SessionNavigationSample {
  phase: SessionNavigationPhase;
  durationMs: number;
  at: number;
}

export interface SessionNavigationPercentiles {
  count: number;
  p50: number | null;
  p95: number | null;
}

const MAX_SAMPLES = 200;
const samples: SessionNavigationSample[] = [];

export function recordSessionNavigation(
  phase: SessionNavigationPhase,
  durationMs: number,
  now = Date.now(),
): void {
  if (!Number.isFinite(durationMs) || durationMs < 0) return;
  samples.push({
    phase,
    durationMs: Math.round(durationMs * 10) / 10,
    at: now,
  });
  if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES);
}

export function percentile(values: readonly number[], ratio: number): number | null {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((left, right) => left - right);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(ratio * sorted.length) - 1),
  );
  return Math.round(sorted[index]! * 10) / 10;
}

export function summarizeSessionNavigation(): Record<
  SessionNavigationPhase,
  SessionNavigationPercentiles
> {
  const result: Record<SessionNavigationPhase, SessionNavigationPercentiles> = {
    cold: { count: 0, p50: null, p95: null },
    hot: { count: 0, p50: null, p95: null },
    stale: { count: 0, p50: null, p95: null },
  };
  for (const phase of ['cold', 'hot', 'stale'] as const) {
    const values = samples
      .filter((sample) => sample.phase === phase)
      .map((sample) => sample.durationMs);
    result[phase] = {
      count: values.length,
      p50: percentile(values, 0.5),
      p95: percentile(values, 0.95),
    };
  }
  return result;
}

export function sessionNavigationSamples(): SessionNavigationSample[] {
  return samples.slice();
}

export function resetSessionNavigationPerf(): void {
  samples.length = 0;
}

declare global {
  interface Window {
    __SOVREL_SESSION_INDEX_PERF__?: {
      summarize: typeof summarizeSessionNavigation;
      samples: typeof sessionNavigationSamples;
      reset: typeof resetSessionNavigationPerf;
    };
  }
}

if (typeof window !== 'undefined') {
  window.__SOVREL_SESSION_INDEX_PERF__ = {
    summarize: summarizeSessionNavigation,
    samples: sessionNavigationSamples,
    reset: resetSessionNavigationPerf,
  };
}
