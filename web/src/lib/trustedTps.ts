import type {
  UsageSpeedSnapshot,
  UsageTpsMetric,
  UsageTpsMetricSource,
  UsageTpsUnavailableReason,
  UsageTrustedTpsScope,
  UsageTrustedTpsMetrics,
} from './api';

const PROVIDER_STALE_MS = 15_000;
const DISPLAY_STALE_MS = 5_000;
const E2E_STALE_MS = 120_000;

function unavailable(
  source: UsageTpsMetricSource,
  staleAfterMs: number,
  reason: UsageTpsUnavailableReason,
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
  };
}

export function unavailableTrustedTpsMetrics(): UsageTrustedTpsMetrics {
  return {
    provider: unavailable('provider_usage', PROVIDER_STALE_MS, 'missing_provider_usage'),
    display: unavailable('client_stream', DISPLAY_STALE_MS, 'missing_display_samples'),
    endToEnd: unavailable(
      'client_dispatch_terminal',
      E2E_STALE_MS,
      'missing_dispatch',
    ),
    scope: 'active',
  };
}

function roundTps(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

function aggregateMetric(
  metrics: readonly UsageTpsMetric[],
  source: UsageTpsMetricSource,
  staleAfterMs: number,
  reason: UsageTpsUnavailableReason,
): UsageTpsMetric {
  const values = metrics.filter((metric) => metric.value !== null);
  if (values.length === 0) {
    return { ...unavailable(source, staleAfterMs, reason), contributingTurns: 0 };
  }
  const clockDomains = new Set(
    values.map((metric) => metric.clockDomain).filter((domain): domain is string => Boolean(domain)),
  );
  const clientDomains = new Set(
    values
      .map((metric) => metric.clientClockDomain)
      .filter((domain): domain is string => Boolean(domain)),
  );
  const stale = values.some((metric) => metric.state === 'stale');
  const observed = values
    .map((metric) => metric.observedAtClientMonotonicMs)
    .filter((value): value is number => typeof value === 'number');
  const sameClientDomain = clientDomains.size === 1 && observed.length === values.length;
  const tokensKnown = values.every((metric) => metric.tokens !== null);
  return {
    value: roundTps(values.reduce((sum, metric) => sum + (metric.value ?? 0), 0)),
    unit: 'tokens_per_second',
    state: stale ? 'stale' : 'available',
    source,
    clockDomain:
      clockDomains.size === 1
        ? [...clockDomains][0]!
        : clockDomains.size > 1
          ? 'mixed'
          : null,
    clientClockDomain:
      clientDomains.size === 1
        ? [...clientDomains][0]!
        : clientDomains.size > 1
          ? 'mixed'
          : null,
    observedAtClientMonotonicMs: sameClientDomain ? Math.max(...observed) : null,
    staleAfterMs: Math.min(...values.map((metric) => metric.staleAfterMs), staleAfterMs),
    tokens: tokensKnown
      ? values.reduce((sum, metric) => sum + (metric.tokens ?? 0), 0)
      : null,
    windowMs: values.length === 1 ? values[0]!.windowMs : null,
    reason: stale ? 'source_stale' : null,
    contributingTurns: values.length,
  };
}

export function aggregateTrustedTpsMetrics(
  metrics: readonly (UsageTrustedTpsMetrics | null | undefined)[],
  scope: UsageTrustedTpsScope = 'active',
): UsageTrustedTpsMetrics {
  const present = metrics.filter((metric): metric is UsageTrustedTpsMetrics => Boolean(metric));
  return {
    provider: aggregateMetric(
      present.map((metric) => metric.provider),
      'provider_usage',
      PROVIDER_STALE_MS,
      'missing_provider_usage',
    ),
    display: aggregateMetric(
      present.map((metric) => metric.display),
      'client_stream',
      DISPLAY_STALE_MS,
      'missing_display_samples',
    ),
    endToEnd: aggregateMetric(
      present.map((metric) => metric.endToEnd),
      'client_dispatch_terminal',
      E2E_STALE_MS,
      'missing_dispatch',
    ),
    scope,
  };
}

/**
 * Client Display/E2E evidence is authoritative for the session inspector.
 * Server snapshots may only supply Provider TPS, which is the one metric whose
 * calculation stays entirely inside a Provider clock domain.
 */
export function mergeTrustedTpsWithServerProvider(
  client: UsageTrustedTpsMetrics | null | undefined,
  server: UsageTrustedTpsMetrics | null | undefined,
): UsageTrustedTpsMetrics {
  const fallback = unavailableTrustedTpsMetrics();
  return {
    provider: server?.provider ?? client?.provider ?? fallback.provider,
    display: client?.display ?? fallback.display,
    endToEnd: client?.endToEnd ?? fallback.endToEnd,
    scope: client?.scope,
  };
}

export function pickSessionTrustedTps(
  snapshot: UsageSpeedSnapshot | null | undefined,
  hostId: string | null | undefined,
  sessionId: string | null | undefined,
): UsageTrustedTpsMetrics | null {
  if (!snapshot || !hostId || !sessionId) return null;
  return snapshot.activeSessions.find(
    (entry) => entry.hostId === hostId && entry.sessionId === sessionId,
  )?.trustedTps ?? null;
}
