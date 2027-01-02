import assert from "node:assert/strict";
import test from "node:test";

import type {
  UsageSpeedSnapshot,
  UsageTpsMetric,
} from "../src/usage/types.js";
import {
  TurnTpsMetricsAccumulator,
  type TpsOrderedEventInput,
  type TpsOrderedEventPayload,
  type TpsOrderedEvent,
} from "../src/usage/trustedTps.js";
import {
  attachTrustedTpsMetrics,
  createTrustedTpsMetricsAdapter,
  resetTrustedTpsMetrics,
  subscribeTrustedTpsMetrics,
  type TrustedTpsReceiptClock,
} from "../src/usage/trustedTpsStore.js";

const IDENTITY = {
  hostId: "host-a",
  providerId: "codex",
  sessionId: "session-a",
  turnId: "turn-a",
  agentGeneration: "generation-a",
  connectionEpoch: "epoch-a",
  connectionEpochOrdinal: 1,
  clientClockDomain: "client-a",
} as const;

function event(
  sequence: number,
  observedAtClientMonotonicMs: number,
  payload: TpsOrderedEventPayload,
): TpsOrderedEvent {
  return {
    ...IDENTITY,
    eventId: `event-${sequence}`,
    sequence,
    observedAtClientMonotonicMs,
    ...payload,
  } as TpsOrderedEvent;
}

function assertMetric(
  metric: UsageTpsMetric,
  expected: {
    value: number | null;
    state: UsageTpsMetric["state"];
    tokens?: number | null;
    windowMs?: number | null;
  },
): void {
  assert.equal(metric.value, expected.value);
  assert.equal(metric.state, expected.state);
  if (expected.tokens !== undefined) assert.equal(metric.tokens, expected.tokens);
  if (expected.windowMs !== undefined) assert.equal(metric.windowMs, expected.windowMs);
}

test("fixed-cadence stream derives distinct provider, display, and E2E TPS", () => {
  const calculator = new TurnTpsMetricsAccumulator();
  calculator.apply(event(1, 0, { type: "dispatch_accepted" }));
  for (let index = 1; index <= 10; index += 1) {
    calculator.apply(event(index + 1, 400 + index * 100, {
      type: "verified_display_tokens",
      cumulativeOutputTokens: index * 10,
    }));
  }
  calculator.apply(event(12, 1_500, {
    type: "verified_provider_usage",
    outputTokens: 100,
    providerClockDomain: "provider-a",
    generationStartedAtProviderMs: 1_000_000,
    generationEndedAtProviderMs: 1_005_000,
  }));
  calculator.apply(event(13, 6_500, {
    type: "terminal_projection",
    status: "completed",
  }));

  const snapshot = calculator.snapshot({
    monotonicMs: 6_500,
    clockDomain: "client-a",
  });
  assertMetric(snapshot.provider, {
    value: 20,
    state: "available",
    tokens: 100,
    windowMs: 5_000,
  });
  assertMetric(snapshot.display, {
    value: 100,
    state: "available",
    tokens: 90,
    windowMs: 900,
  });
  assertMetric(snapshot.endToEnd, {
    value: 15.385,
    state: "available",
    tokens: 100,
    windowMs: 6_500,
  });
  assert.equal(snapshot.provider.source, "provider_usage");
  assert.equal(snapshot.display.source, "client_stream");
  assert.equal(snapshot.endToEnd.source, "client_dispatch_terminal");
  assert.equal(snapshot.provider.clockDomain, "provider-a");
  assert.equal(snapshot.display.clockDomain, "client-a");
});

test("reconnect snapshots, duplicate events, and replayed cumulative tokens never double-count", () => {
  const calculator = new TurnTpsMetricsAccumulator();
  calculator.apply(event(1, 0, { type: "dispatch_accepted" }));
  const first = event(2, 100, {
    type: "verified_display_tokens",
    cumulativeOutputTokens: 25,
  });
  assert.deepEqual(calculator.apply(first), { accepted: true, changed: true });
  assert.deepEqual(calculator.apply(first), {
    accepted: false,
    reason: "duplicate_event",
  });
  assert.deepEqual(calculator.apply(event(3, 200, {
    type: "verified_display_tokens",
    cumulativeOutputTokens: 25,
  })), { accepted: true, changed: false });
  assert.deepEqual(calculator.apply({
    ...event(1, 300, {
      type: "verified_display_tokens",
      cumulativeOutputTokens: 25,
    }),
    eventId: "event-b-1",
    connectionEpoch: "epoch-b",
    connectionEpochOrdinal: 2,
  }), { accepted: true, changed: false });
  calculator.apply({
    ...event(2, 400, {
      type: "verified_display_tokens",
      cumulativeOutputTokens: 35,
    }),
    eventId: "event-b-2",
    connectionEpoch: "epoch-b",
    connectionEpochOrdinal: 2,
  });

  calculator.apply({
    ...event(4, 450, {
      type: "verified_provider_usage",
      outputTokens: 35,
      providerClockDomain: "provider-a",
      generationStartedAtProviderMs: 200,
      generationEndedAtProviderMs: 1_200,
    }),
    eventId: "event-b-4",
    connectionEpoch: "epoch-b",
    connectionEpochOrdinal: 2,
  });
  assert.deepEqual(calculator.apply({
    ...event(5, 460, {
      type: "verified_provider_usage",
      outputTokens: 35,
      providerClockDomain: "provider-a",
      generationStartedAtProviderMs: 200,
      generationEndedAtProviderMs: 1_200,
    }),
    eventId: "event-b-5",
    connectionEpoch: "epoch-b",
    connectionEpochOrdinal: 2,
  }), { accepted: true, changed: false });
  calculator.apply({
    ...event(6, 500, {
      type: "terminal_projection",
      status: "completed",
    }),
    eventId: "event-b-6",
    connectionEpoch: "epoch-b",
    connectionEpochOrdinal: 2,
  });

  const snapshot = calculator.snapshot();
  assertMetric(snapshot.display, {
    value: 33.333,
    state: "available",
    tokens: 10,
    windowMs: 300,
  });
  assert.equal(snapshot.provider.value, 35);
  assert.equal(snapshot.provider.tokens, 35);
  assert.equal(snapshot.endToEnd.value, 70);
});

test("provider and client clock domains never subtract across domains", () => {
  const calculator = new TurnTpsMetricsAccumulator();
  calculator.apply(event(1, 10, { type: "dispatch_accepted" }));
  calculator.apply(event(2, 20, {
    type: "verified_display_tokens",
    cumulativeOutputTokens: 5,
  }));
  calculator.apply(event(3, 120, {
    type: "verified_display_tokens",
    cumulativeOutputTokens: 10,
  }));
  assert.deepEqual(calculator.apply({
    ...event(4, 130, {
      type: "verified_display_tokens",
      cumulativeOutputTokens: 15,
    }),
    clientClockDomain: "client-b",
  }), { accepted: false, reason: "clock_domain_mismatch" });
  calculator.apply(event(5, 140, {
    type: "verified_provider_usage",
    outputTokens: 100,
    providerClockDomain: "remote-provider",
    generationStartedAtProviderMs: 9_000_000_000,
    generationEndedAtProviderMs: 9_000_005_000,
  }));
  calculator.apply(event(6, 150, {
    type: "terminal_projection",
    status: "completed",
  }));

  const snapshot = calculator.snapshot();
  assert.equal(snapshot.provider.value, 20);
  assert.equal(snapshot.provider.clockDomain, "remote-provider");
  assert.equal(snapshot.display.value, 50);
  assert.equal(snapshot.display.clockDomain, "client-a");
  assert.equal(snapshot.endToEnd.value, 714.286);
  assert.equal(snapshot.endToEnd.clockDomain, "client-a");

  const mismatched = new TurnTpsMetricsAccumulator();
  mismatched.apply(event(1, 100, { type: "dispatch_accepted" }));
  mismatched.apply({
    ...event(2, 200, {
      type: "terminal_projection",
      status: "completed",
    }),
    clientClockDomain: "browser-b",
  });
  mismatched.apply(event(3, 250, {
    type: "verified_provider_usage",
    outputTokens: 10,
    providerClockDomain: "provider-a",
    generationStartedAtProviderMs: 0,
    generationEndedAtProviderMs: 1_000,
  }));
  const unavailable = mismatched.snapshot().endToEnd;
  assert.equal(unavailable.value, null);
  assert.equal(unavailable.state, "unavailable");
  assert.equal(unavailable.reason, "clock_domain_mismatch");
});

test("missing provider usage is unavailable rather than zero, while verified zero remains zero", () => {
  const calculator = new TurnTpsMetricsAccumulator();
  calculator.apply(event(1, 0, { type: "dispatch_accepted" }));
  calculator.apply(event(2, 100, {
    type: "verified_display_tokens",
    cumulativeOutputTokens: 5,
  }));
  calculator.apply(event(3, 600, {
    type: "verified_display_tokens",
    cumulativeOutputTokens: 10,
  }));
  calculator.apply(event(4, 700, {
    type: "terminal_projection",
    status: "completed",
  }));
  const missing = calculator.snapshot();
  assertMetric(missing.provider, {
    value: null,
    state: "unavailable",
    tokens: null,
    windowMs: null,
  });
  assert.equal(missing.provider.reason, "missing_provider_usage");
  assert.equal(missing.endToEnd.reason, "missing_provider_usage");
  assert.equal(missing.display.value, 10);

  const zero = new TurnTpsMetricsAccumulator();
  zero.apply(event(1, 0, { type: "dispatch_accepted" }));
  zero.apply(event(2, 500, {
    type: "verified_provider_usage",
    outputTokens: 0,
    providerClockDomain: "provider-a",
    generationStartedAtProviderMs: 10,
    generationEndedAtProviderMs: 20,
  }));
  zero.apply(event(3, 1_000, {
    type: "terminal_projection",
    status: "completed",
  }));
  assert.equal(zero.snapshot().provider.value, 0);
  assert.equal(zero.snapshot().provider.state, "available");
  assert.equal(zero.snapshot().endToEnd.value, 0);
});

test("stale live display keeps the last trustworthy value", () => {
  const calculator = new TurnTpsMetricsAccumulator({
    displayStaleAfterMs: 500,
    providerStaleAfterMs: 500,
  });
  calculator.apply(event(1, 0, { type: "dispatch_accepted" }));
  calculator.apply(event(2, 100, {
    type: "verified_display_tokens",
    cumulativeOutputTokens: 10,
  }));
  calculator.apply(event(3, 600, {
    type: "verified_display_tokens",
    cumulativeOutputTokens: 20,
  }));
  const stale = calculator.snapshot({
    monotonicMs: 1_200,
    clockDomain: "client-a",
  });
  assert.equal(stale.display.value, 20);
  assert.equal(stale.display.state, "stale");
  assert.equal(stale.display.reason, "source_stale");
  assert.equal(stale.display.tokens, 10);
  assert.equal(stale.display.windowMs, 500);
});

test("usage snapshot adapter exposes per-session and aggregate trusted TPS", () => {
  resetTrustedTpsMetrics();
  let now = 0;
  const clock: TrustedTpsReceiptClock = {
    clockDomain: "client-a",
    nowMonotonicMs: () => now,
  };
  const adapter = createTrustedTpsMetricsAdapter("user-a", clock);
  let notifications = 0;
  const unsubscribe = subscribeTrustedTpsMetrics("user-a", () => {
    notifications += 1;
  });
  const accept = (value: TpsOrderedEventInput) => {
    now = value.sequence * 1_000;
    return adapter.accept(value);
  };
  accept({
    eventId: "a-1",
    sequence: 1,
    ...IDENTITY,
    type: "dispatch_accepted",
  });
  accept({
    eventId: "a-2",
    sequence: 2,
    ...IDENTITY,
    type: "verified_display_tokens",
    cumulativeOutputTokens: 10,
  });
  accept({
    eventId: "a-3",
    sequence: 3,
    ...IDENTITY,
    type: "verified_display_tokens",
    cumulativeOutputTokens: 20,
  });
  accept({
    eventId: "a-4",
    sequence: 4,
    ...IDENTITY,
    type: "verified_provider_usage",
    outputTokens: 20,
    providerClockDomain: "provider-a",
    generationStartedAtProviderMs: 0,
    generationEndedAtProviderMs: 2_000,
  });
  accept({
    eventId: "a-5",
    sequence: 5,
    ...IDENTITY,
    type: "terminal_projection",
    status: "completed",
  });
  assert.equal(notifications, 5);

  const base: UsageSpeedSnapshot = {
    generatedAt: 500,
    activeConcurrency: 1,
    streamingConcurrency: 0,
    thinkingConcurrency: 1,
    currentTps: 0,
    peakTps60s: 0,
    avgTps60s: 0,
    outputTokens60s: 20,
    totalTokens60s: 20,
    slowdownDetected: false,
    slowdownReason: null,
    sparkline: [],
    byHost: [{
      hostId: "host-a",
      hostName: "Host A",
      activeConcurrency: 1,
      currentTps: 0,
      outputTokens60s: 20,
      totalTokens60s: 20,
      providers: ["codex"],
    }],
    activeSessions: [{
      hostId: "host-a",
      hostName: "Host A",
      provider: "codex",
      sessionId: "session-a",
      model: "gpt-test",
      active: true,
      currentTps: 0,
      outputTokens60s: 20,
      totalTokens60s: 20,
      lastEventAt: 500,
    }],
  };
  const decorated = attachTrustedTpsMetrics("user-a", base, { clock });
  assert.equal(decorated.trustedTps?.provider.value, 10);
  assert.equal(decorated.trustedTps?.display.value, 10);
  assert.equal(decorated.trustedTps?.scope, "active");
  assert.equal(decorated.activeSessions[0]?.trustedTps?.endToEnd.value, 5);
  assert.equal(decorated.byHost[0]?.trustedTps?.display.value, 10);

  now = 6_000;
  accept({
    eventId: "b-1",
    sequence: 1,
    ...IDENTITY,
    turnId: "turn-b",
    connectionEpoch: "epoch-b",
    type: "dispatch_accepted",
  });
  const replaced = attachTrustedTpsMetrics("user-a", base, { clock });
  assert.equal(replaced.trustedTps?.provider.value, 10);
  assert.equal(replaced.trustedTps?.provider.state, "stale");
  assert.equal(replaced.activeSessions[0]?.trustedTps?.endToEnd.value, 5);
  assert.equal(replaced.activeSessions[0]?.trustedTps?.endToEnd.state, "stale");
  const terminalOnly = attachTrustedTpsMetrics("user-a", {
    ...base,
    activeConcurrency: 0,
    activeSessions: base.activeSessions.map((item) => ({ ...item, active: false })),
  }, { clock });
  assert.equal(terminalOnly.trustedTps?.scope, "terminal");
  unsubscribe();
  resetTrustedTpsMetrics();
});

test("stale epochs and generation changes are rejected after fencing", () => {
  const calculator = new TurnTpsMetricsAccumulator();
  calculator.apply(event(1, 0, { type: "dispatch_accepted" }));
  calculator.apply({
    ...event(2, 100, {
      type: "verified_display_tokens",
      cumulativeOutputTokens: 10,
    }),
    eventId: "epoch-b-1",
    connectionEpoch: "epoch-b",
    connectionEpochOrdinal: 2,
  });
  assert.deepEqual(calculator.apply({
    ...event(3, 200, {
      type: "verified_display_tokens",
      cumulativeOutputTokens: 20,
    }),
    eventId: "late-epoch-a",
  }), { accepted: false, reason: "stale_epoch" });
  assert.deepEqual(calculator.apply({
    ...event(4, 300, {
      type: "verified_display_tokens",
      cumulativeOutputTokens: 30,
    }),
    eventId: "wrong-generation",
    agentGeneration: "generation-b",
    connectionEpoch: "epoch-b",
    connectionEpochOrdinal: 2,
  }), { accepted: false, reason: "generation_mismatch" });
});

test("provider tokens update atomically and terminal finalOutputTokens decouple E2E", () => {
  const calculator = new TurnTpsMetricsAccumulator();
  calculator.apply(event(1, 0, { type: "dispatch_accepted" }));
  calculator.apply(event(2, 1_000, {
    type: "verified_provider_usage",
    outputTokens: 100,
    providerClockDomain: "provider-a",
    generationStartedAtProviderMs: 0,
    generationEndedAtProviderMs: 1_000,
  }));
  calculator.apply(event(3, 2_000, {
    type: "verified_provider_usage",
    outputTokens: 999,
    providerClockDomain: "provider-b",
    generationStartedAtProviderMs: 0,
    generationEndedAtProviderMs: 1_000,
  }));
  calculator.apply(event(4, 3_000, {
    type: "terminal_projection",
    status: "completed",
  }));
  assert.equal(calculator.snapshot().provider.value, 100);
  assert.equal(calculator.snapshot().endToEnd.tokens, 100);

  const finalOnly = new TurnTpsMetricsAccumulator();
  finalOnly.apply(event(1, 0, { type: "dispatch_accepted" }));
  finalOnly.apply(event(2, 1_000, {
    type: "terminal_projection",
    status: "completed",
    finalOutputTokens: 40,
  }));
  const snapshot = finalOnly.snapshot();
  assert.equal(snapshot.provider.state, "unavailable");
  assert.equal(snapshot.endToEnd.state, "available");
  assert.equal(snapshot.endToEnd.tokens, 40);
  assert.equal(snapshot.endToEnd.value, 40);
});
