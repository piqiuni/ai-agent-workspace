import type {
  UsageTpsMetric,
  UsageTpsMetricSource,
  UsageTpsUnavailableReason,
  UsageTrustedTpsScope,
  UsageTrustedTpsMetrics,
} from "./types.js";

const MAX_SEEN_EVENT_IDS = 4_096;
const MAX_TRACKED_CLIENT_DOMAINS = 32;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export const DEFAULT_PROVIDER_TPS_STALE_MS = 15_000;
export const DEFAULT_DISPLAY_TPS_STALE_MS = 5_000;
export const DEFAULT_E2E_TPS_STALE_MS = 120_000;

export interface TrustedTpsFreshnessOptions {
  providerStaleAfterMs?: number;
  displayStaleAfterMs?: number;
  endToEndStaleAfterMs?: number;
  sourceMode?: "client" | "gateway";
}

export interface TrustedTpsSnapshotClock {
  monotonicMs: number;
  clockDomain: string;
}

export interface TpsOrderedEventIdentity {
  eventId: string;
  hostId: string;
  providerId: string;
  providerInstanceId?: string | null;
  sessionId: string;
  turnId: string;
  agentGeneration: string;
  connectionEpoch: string;
  connectionEpochOrdinal: number;
  sequence: number;
  observedAtClientMonotonicMs: number;
  clientClockDomain: string;
}

export type TpsOrderedEventPayload =
  | { type: "dispatch_accepted" }
  | {
      type: "verified_provider_usage";
      outputTokens: number | null;
      providerClockDomain: string | null;
      generationStartedAtProviderMs: number | null;
      generationEndedAtProviderMs: number | null;
    }
  | {
      type: "verified_display_tokens";
      cumulativeOutputTokens: number | null;
    }
  | {
      type: "terminal_projection";
      status: "completed" | "failed" | "canceled" | "outcome_unknown";
      finalOutputTokens?: number | null;
    };

export type TpsOrderedEvent = TpsOrderedEventIdentity & TpsOrderedEventPayload;

export type TpsOrderedEventInput = Omit<
  TpsOrderedEventIdentity,
  "observedAtClientMonotonicMs" | "clientClockDomain"
> & TpsOrderedEventPayload;

export type TpsIngestRejectReason =
  | "duplicate_event"
  | "out_of_order"
  | "non_monotonic_client_time"
  | "clock_domain_mismatch"
  | "generation_mismatch"
  | "stale_epoch"
  | "epoch_mismatch"
  | "invalid_event";

export type TpsIngestResult =
  | { accepted: true; changed: boolean }
  | { accepted: false; reason: TpsIngestRejectReason };

interface ProviderUsageRecord {
  outputTokens: number | null;
  providerClockDomain: string | null;
  generationStartedAtProviderMs: number | null;
  generationEndedAtProviderMs: number | null;
  observedAtClientMonotonicMs: number;
  clientClockDomain: string;
  intervalValid: boolean;
}

interface DisplayTokenState {
  clockDomain: string;
  baselineTokens: number;
  maxTokens: number;
  firstReceiptMs: number;
  lastReceiptMs: number;
}

function identifier(value: unknown, maxLength = 512): value is string {
  return (
    typeof value === "string"
    && value.length > 0
    && value.length <= maxLength
    && !CONTROL_CHARACTERS.test(value)
  );
}

function clockDomain(value: unknown): value is string {
  return identifier(value, 160);
}

function monotonicTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function nonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function positiveDuration(start: unknown, end: unknown): boolean {
  return (
    typeof start === "number"
    && typeof end === "number"
    && Number.isFinite(start)
    && Number.isFinite(end)
    && end > start
  );
}

function validEventBase(event: TpsOrderedEvent): boolean {
  return (
    identifier(event.eventId)
    && identifier(event.hostId)
    && identifier(event.providerId)
    && (
      event.providerInstanceId == null
      || identifier(event.providerInstanceId, 160)
    )
    && identifier(event.sessionId)
    && identifier(event.turnId)
    && identifier(event.agentGeneration)
    && identifier(event.connectionEpoch)
    && Number.isSafeInteger(event.connectionEpochOrdinal)
    && event.connectionEpochOrdinal > 0
    && clockDomain(event.clientClockDomain)
    && monotonicTimestamp(event.observedAtClientMonotonicMs)
    && Number.isSafeInteger(event.sequence)
    && event.sequence >= 0
  );
}

function roundTps(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

function normalizedStaleMs(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && (value as number) > 0 ? value! : fallback;
}

function boundedMapSet<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= limit) {
    const oldest = map.keys().next().value as K | undefined;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function createUnavailableTpsMetric(
  source: UsageTpsMetricSource,
  staleAfterMs: number,
  reason: UsageTpsUnavailableReason | null = null,
): UsageTpsMetric {
  return {
    value: null,
    unit: "tokens_per_second",
    state: "unavailable",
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
    provider: createUnavailableTpsMetric(
      "provider_usage",
      DEFAULT_PROVIDER_TPS_STALE_MS,
      "missing_provider_usage",
    ),
    display: createUnavailableTpsMetric(
      "client_stream",
      DEFAULT_DISPLAY_TPS_STALE_MS,
      "missing_display_samples",
    ),
    endToEnd: createUnavailableTpsMetric(
      "client_dispatch_terminal",
      DEFAULT_E2E_TPS_STALE_MS,
      "missing_dispatch",
    ),
    scope: "active",
  };
}

export class TurnTpsMetricsAccumulator {
  private readonly seenEventIds = new Set<string>();
  private readonly lastClientTimeByDomain = new Map<string, number>();

  private agentGeneration: string | null = null;
  private activeEpoch: string | null = null;
  private activeEpochOrdinal = 0;
  private lastSequence = -1;
  private dispatch: { monotonicMs: number; clockDomain: string } | null = null;
  private providerUsage: ProviderUsageRecord | null = null;
  private providerTokens: number | null = null;
  private display: DisplayTokenState | null = null;
  private terminal: {
    monotonicMs: number;
    clockDomain: string;
    status: string;
    finalOutputTokens: number | null;
  } | null = null;
  private lastObservedClientMonotonicMs: number | null = null;
  private lastObservedClientClockDomain: string | null = null;
  private readonly providerStaleAfterMs: number;
  private readonly displayStaleAfterMs: number;
  private readonly endToEndStaleAfterMs: number;
  private readonly displaySource: UsageTpsMetricSource;
  private readonly endToEndSource: UsageTpsMetricSource;

  constructor(options: TrustedTpsFreshnessOptions = {}) {
    this.providerStaleAfterMs = normalizedStaleMs(
      options.providerStaleAfterMs,
      DEFAULT_PROVIDER_TPS_STALE_MS,
    );
    this.displayStaleAfterMs = normalizedStaleMs(
      options.displayStaleAfterMs,
      DEFAULT_DISPLAY_TPS_STALE_MS,
    );
    this.endToEndStaleAfterMs = normalizedStaleMs(
      options.endToEndStaleAfterMs,
      DEFAULT_E2E_TPS_STALE_MS,
    );
    this.displaySource =
      options.sourceMode === "gateway" ? "gateway_stream" : "client_stream";
    this.endToEndSource =
      options.sourceMode === "gateway"
        ? "gateway_dispatch_terminal"
        : "client_dispatch_terminal";
  }

  get latestObservedClientMonotonicMs(): number | null {
    return this.lastObservedClientMonotonicMs;
  }

  get latestObservedClientClockDomain(): string | null {
    return this.lastObservedClientClockDomain;
  }

  get finalStatus(): string | null {
    return this.terminal?.status ?? null;
  }

  apply(event: TpsOrderedEvent): TpsIngestResult {
    if (!validEventBase(event)) return { accepted: false, reason: "invalid_event" };
    if (
      event.type === "terminal_projection"
      && event.finalOutputTokens !== null
      && event.finalOutputTokens !== undefined
      && !nonNegativeInteger(event.finalOutputTokens)
    ) {
      return { accepted: false, reason: "invalid_event" };
    }
    if (this.seenEventIds.has(event.eventId)) {
      return { accepted: false, reason: "duplicate_event" };
    }
    if (this.agentGeneration !== null && event.agentGeneration !== this.agentGeneration) {
      return { accepted: false, reason: "generation_mismatch" };
    }
    if (
      event.type === "verified_display_tokens"
      && this.display
      && event.clientClockDomain !== this.display.clockDomain
    ) {
      return { accepted: false, reason: "clock_domain_mismatch" };
    }

    if (this.activeEpoch !== null) {
      if (event.connectionEpochOrdinal < this.activeEpochOrdinal) {
        return { accepted: false, reason: "stale_epoch" };
      }
      if (event.connectionEpochOrdinal === this.activeEpochOrdinal) {
        if (event.connectionEpoch !== this.activeEpoch) {
          return { accepted: false, reason: "epoch_mismatch" };
        }
        if (event.sequence <= this.lastSequence) {
          return { accepted: false, reason: "out_of_order" };
        }
      } else if (event.connectionEpoch === this.activeEpoch) {
        return { accepted: false, reason: "epoch_mismatch" };
      }
    }
    const priorClientTime = this.lastClientTimeByDomain.get(event.clientClockDomain);
    if (
      priorClientTime !== undefined
      && event.observedAtClientMonotonicMs < priorClientTime
    ) {
      return { accepted: false, reason: "non_monotonic_client_time" };
    }

    this.rememberEvent(event.eventId);
    this.agentGeneration ??= event.agentGeneration;
    this.activeEpoch = event.connectionEpoch;
    this.activeEpochOrdinal = event.connectionEpochOrdinal;
    this.lastSequence = event.sequence;
    boundedMapSet(
      this.lastClientTimeByDomain,
      event.clientClockDomain,
      event.observedAtClientMonotonicMs,
      MAX_TRACKED_CLIENT_DOMAINS,
    );
    this.lastObservedClientMonotonicMs = event.observedAtClientMonotonicMs;
    this.lastObservedClientClockDomain = event.clientClockDomain;

    let changed = false;
    if (event.type === "dispatch_accepted") {
      if (!this.dispatch) {
        this.dispatch = {
          monotonicMs: event.observedAtClientMonotonicMs,
          clockDomain: event.clientClockDomain,
        };
        changed = true;
      }
    } else if (event.type === "verified_provider_usage") {
      const tokensValid = event.outputTokens === null || nonNegativeInteger(event.outputTokens);
      const intervalValid = positiveDuration(
        event.generationStartedAtProviderMs,
        event.generationEndedAtProviderMs,
      );
      if (tokensValid && event.outputTokens !== null) {
        const previousProviderDomain = this.providerUsage?.providerClockDomain ?? null;
        const nextProviderDomain =
          clockDomain(event.providerClockDomain) ? event.providerClockDomain : null;
        const nextIntervalValid = intervalValid && nextProviderDomain !== null;
        const sameUsage =
          this.providerUsage?.outputTokens === event.outputTokens
          && this.providerUsage.providerClockDomain === nextProviderDomain
          && this.providerUsage.generationStartedAtProviderMs
            === event.generationStartedAtProviderMs
          && this.providerUsage.generationEndedAtProviderMs
            === event.generationEndedAtProviderMs
          && this.providerUsage.intervalValid === nextIntervalValid;
        const previousIntervalValid = this.providerUsage?.intervalValid === true;
        if (
          !sameUsage
          && !(previousIntervalValid && !nextIntervalValid)
          && (
            !previousProviderDomain
            || previousProviderDomain === nextProviderDomain
            || !this.providerUsage?.intervalValid
          )
        ) {
          this.providerUsage = {
            outputTokens: event.outputTokens,
            providerClockDomain: nextProviderDomain,
            generationStartedAtProviderMs:
              typeof event.generationStartedAtProviderMs === "number"
              && Number.isFinite(event.generationStartedAtProviderMs)
                ? event.generationStartedAtProviderMs
                : null,
            generationEndedAtProviderMs:
              typeof event.generationEndedAtProviderMs === "number"
              && Number.isFinite(event.generationEndedAtProviderMs)
                ? event.generationEndedAtProviderMs
                : null,
            observedAtClientMonotonicMs: event.observedAtClientMonotonicMs,
            clientClockDomain: event.clientClockDomain,
            intervalValid: nextIntervalValid,
          };
          this.providerTokens = event.outputTokens;
          changed = true;
        }
      }
    } else if (event.type === "verified_display_tokens") {
      if (event.cumulativeOutputTokens !== null && nonNegativeInteger(event.cumulativeOutputTokens)) {
        const cumulative = event.cumulativeOutputTokens;
        if (!this.display) {
          if (cumulative > 0) {
            this.display = {
              clockDomain: event.clientClockDomain,
              baselineTokens: cumulative,
              maxTokens: cumulative,
              firstReceiptMs: event.observedAtClientMonotonicMs,
              lastReceiptMs: event.observedAtClientMonotonicMs,
            };
            changed = true;
          }
        } else if (cumulative > this.display.maxTokens) {
          this.display = {
            ...this.display,
            maxTokens: cumulative,
            lastReceiptMs: event.observedAtClientMonotonicMs,
          };
          changed = true;
        }
      }
    } else if (!this.terminal) {
      this.terminal = {
        monotonicMs: event.observedAtClientMonotonicMs,
        clockDomain: event.clientClockDomain,
        status: event.status,
        finalOutputTokens: event.finalOutputTokens ?? null,
      };
      changed = true;
    } else if (
      this.terminal.finalOutputTokens === null
      && event.finalOutputTokens !== null
      && event.finalOutputTokens !== undefined
    ) {
      this.terminal = {
        ...this.terminal,
        finalOutputTokens: event.finalOutputTokens,
      };
      changed = true;
    }

    return { accepted: true, changed };
  }

  snapshot(now?: TrustedTpsSnapshotClock): UsageTrustedTpsMetrics {
    const provider = this.providerMetric(now);
    const display = this.displayMetric(now);
    const endToEnd = this.endToEndMetric(now);
    return { provider, display, endToEnd };
  }

  private providerMetric(now?: TrustedTpsSnapshotClock): UsageTpsMetric {
    const record = this.providerUsage;
    if (!record || record.outputTokens === null) {
      return createUnavailableTpsMetric(
        "provider_usage",
        this.providerStaleAfterMs,
        "missing_provider_usage",
      );
    }
    if (
      !record.intervalValid
      || record.providerClockDomain === null
      || record.generationStartedAtProviderMs === null
      || record.generationEndedAtProviderMs === null
    ) {
      return createUnavailableTpsMetric(
        "provider_usage",
        this.providerStaleAfterMs,
        "invalid_provider_interval",
      );
    }
    const windowMs =
      record.generationEndedAtProviderMs - record.generationStartedAtProviderMs;
    return this.withFreshness(
      {
        value: roundTps(record.outputTokens / (windowMs / 1_000)),
        unit: "tokens_per_second",
        state: "available",
        source: "provider_usage",
        clockDomain: record.providerClockDomain,
        clientClockDomain: record.clientClockDomain,
        observedAtClientMonotonicMs: record.observedAtClientMonotonicMs,
        staleAfterMs: this.providerStaleAfterMs,
        tokens: record.outputTokens,
        windowMs,
        reason: null,
      },
      now,
    );
  }

  private displayMetric(now?: TrustedTpsSnapshotClock): UsageTpsMetric {
    const display = this.display;
    if (!display) {
      return createUnavailableTpsMetric(
        this.displaySource,
        this.displayStaleAfterMs,
        "missing_display_samples",
      );
    }
    const tokens = display.maxTokens - display.baselineTokens;
    const windowMs = display.lastReceiptMs - display.firstReceiptMs;
    if (tokens <= 0 || windowMs <= 0) {
      return {
        ...createUnavailableTpsMetric(
          this.displaySource,
          this.displayStaleAfterMs,
          "insufficient_display_interval",
        ),
        clockDomain: display.clockDomain,
        clientClockDomain: display.clockDomain,
        observedAtClientMonotonicMs: display.lastReceiptMs,
        tokens: Math.max(0, tokens),
        windowMs: Math.max(0, windowMs),
      };
    }
    return this.withFreshness(
      {
        value: roundTps(tokens / (windowMs / 1_000)),
        unit: "tokens_per_second",
        state: "available",
        source: this.displaySource,
        clockDomain: display.clockDomain,
        clientClockDomain: display.clockDomain,
        observedAtClientMonotonicMs: display.lastReceiptMs,
        staleAfterMs: this.displayStaleAfterMs,
        tokens,
        windowMs,
        reason: null,
      },
      now,
    );
  }

  private endToEndMetric(now?: TrustedTpsSnapshotClock): UsageTpsMetric {
    if (!this.dispatch) {
      return createUnavailableTpsMetric(
        this.endToEndSource,
        this.endToEndStaleAfterMs,
        "missing_dispatch",
      );
    }
    if (!this.terminal) {
      return createUnavailableTpsMetric(
        this.endToEndSource,
        this.endToEndStaleAfterMs,
        "missing_terminal",
      );
    }
    const finalTokens = this.terminal.finalOutputTokens ?? this.providerTokens;
    if (finalTokens === null) {
      return createUnavailableTpsMetric(
        this.endToEndSource,
        this.endToEndStaleAfterMs,
        "missing_provider_usage",
      );
    }
    if (this.terminal.clockDomain !== this.dispatch.clockDomain) {
      return createUnavailableTpsMetric(
        this.endToEndSource,
        this.endToEndStaleAfterMs,
        "clock_domain_mismatch",
      );
    }
    const windowMs = this.terminal.monotonicMs - this.dispatch.monotonicMs;
    if (windowMs <= 0) {
      return createUnavailableTpsMetric(
        this.endToEndSource,
        this.endToEndStaleAfterMs,
        "invalid_timing",
      );
    }
    return this.withFreshness(
      {
        value: roundTps(finalTokens / (windowMs / 1_000)),
        unit: "tokens_per_second",
        state: "available",
        source: this.endToEndSource,
        clockDomain: this.dispatch.clockDomain,
        clientClockDomain: this.dispatch.clockDomain,
        observedAtClientMonotonicMs: this.terminal.monotonicMs,
        staleAfterMs: this.endToEndStaleAfterMs,
        tokens: finalTokens,
        windowMs,
        reason: null,
      },
      now,
    );
  }

  private withFreshness(
    metric: UsageTpsMetric,
    now?: TrustedTpsSnapshotClock,
  ): UsageTpsMetric {
    if (!now || this.terminal || metric.value === null) return metric;
    if (
      metric.clientClockDomain === null
      || metric.observedAtClientMonotonicMs === null
      || now.clockDomain !== metric.clientClockDomain
    ) {
      return {
        ...metric,
        state: "stale",
        reason: "clock_domain_mismatch",
      };
    }
    const age = now.monotonicMs - metric.observedAtClientMonotonicMs;
    if (age < 0) {
      return { ...metric, state: "stale", reason: "invalid_timing" };
    }
    if (age > metric.staleAfterMs) {
      return { ...metric, state: "stale", reason: "source_stale" };
    }
    return metric;
  }

  private rememberEvent(eventId: string): void {
    if (this.seenEventIds.size >= MAX_SEEN_EVENT_IDS) {
      const oldest = this.seenEventIds.values().next().value as string | undefined;
      if (oldest) this.seenEventIds.delete(oldest);
    }
    this.seenEventIds.add(eventId);
  }
}

function aggregateMetric(
  metrics: readonly UsageTpsMetric[],
  source: UsageTpsMetricSource,
  fallbackStaleAfterMs: number,
  unavailableReason: UsageTpsUnavailableReason,
): UsageTpsMetric {
  const contributors = metrics.filter((metric) => metric.value !== null);
  if (contributors.length === 0) {
    return {
      ...createUnavailableTpsMetric(
        metrics[0]?.source ?? source,
        fallbackStaleAfterMs,
        unavailableReason,
      ),
      contributingTurns: 0,
    };
  }
  const clockDomains = new Set(
    contributors
      .map((metric) => metric.clockDomain)
      .filter((domain): domain is string => Boolean(domain)),
  );
  const clientDomains = new Set(
    contributors
      .map((metric) => metric.clientClockDomain)
      .filter((domain): domain is string => Boolean(domain)),
  );
  const stale = contributors.some((metric) => metric.state === "stale");
  const sources = new Set(contributors.map((metric) => metric.source));
  const sameClientDomain = clientDomains.size === 1;
  const observedTimes = contributors
    .map((metric) => metric.observedAtClientMonotonicMs)
    .filter((value): value is number => typeof value === "number");
  const tokensKnown = contributors.every((metric) => metric.tokens !== null);
  return {
    value: roundTps(
      contributors.reduce((sum, metric) => sum + (metric.value ?? 0), 0),
    ),
    unit: "tokens_per_second",
    state: stale ? "stale" : "available",
    source: sources.size === 1 ? [...sources][0]! : source,
    clockDomain: clockDomains.size === 1 ? [...clockDomains][0]! : clockDomains.size > 1 ? "mixed" : null,
    clientClockDomain:
      clientDomains.size === 1
        ? [...clientDomains][0]!
        : clientDomains.size > 1
          ? "mixed"
          : null,
    observedAtClientMonotonicMs:
      sameClientDomain && observedTimes.length === contributors.length
        ? Math.max(...observedTimes)
        : null,
    staleAfterMs: Math.min(
      ...contributors.map((metric) => metric.staleAfterMs),
      fallbackStaleAfterMs,
    ),
    tokens: tokensKnown
      ? contributors.reduce((sum, metric) => sum + (metric.tokens ?? 0), 0)
      : null,
    windowMs: contributors.length === 1 ? contributors[0]!.windowMs : null,
    reason: stale ? "source_stale" : null,
    contributingTurns: contributors.length,
  };
}

export function aggregateTrustedTpsMetrics(
  metrics: readonly UsageTrustedTpsMetrics[],
  scope: UsageTrustedTpsScope = "active",
): UsageTrustedTpsMetrics {
  return {
    provider: aggregateMetric(
      metrics.map((metric) => metric.provider),
      "provider_usage",
      DEFAULT_PROVIDER_TPS_STALE_MS,
      "missing_provider_usage",
    ),
    display: aggregateMetric(
      metrics.map((metric) => metric.display),
      "client_stream",
      DEFAULT_DISPLAY_TPS_STALE_MS,
      "missing_display_samples",
    ),
    endToEnd: aggregateMetric(
      metrics.map((metric) => metric.endToEnd),
      "client_dispatch_terminal",
      DEFAULT_E2E_TPS_STALE_MS,
      "missing_dispatch",
    ),
    scope,
  };
}
