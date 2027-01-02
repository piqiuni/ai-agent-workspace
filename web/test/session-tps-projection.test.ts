import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type {
  UsageTpsMetric,
  UsageTrustedTpsMetrics,
} from "../src/lib/api";
import {
  SESSION_PROJECTION_EVENT_SCHEMA,
  SessionProjectionStreamGuard,
  type SessionProjectionEnvelope,
  type SessionProjectionMetadata,
  type SessionProjectionUsageInputs,
} from "../src/lib/sessionProjection";
import {
  SessionTpsProjection,
  type SessionTpsAcceptResult,
} from "../src/lib/sessionTpsProjection";
import {
  beginSessionDispatch,
  clearSessionDispatchesForTests,
} from "../src/lib/sessionDispatch";
import { unavailableTrustedTpsMetrics } from "../src/lib/trustedTps";
import { setLocale } from "../src/i18n/store";
import "../src/i18n/usageCatalogs";

Object.assign(globalThis, { React });
const { SessionUsageInspectorCard } = await import(
  "../src/components/SessionUsageInspectorCard"
);

const USER_ID = "user-a";
const HOST_ID = "remote-host";
const SESSION_ID = "session-1";
const GENERATION_ONE = "agent-generation:v1:one";
const GENERATION_TWO = "agent-generation:v1:two";

function usageInputs(outputTokens: number | null): SessionProjectionUsageInputs {
  return {
    outputTokens,
    totalTokens: null,
    lastDurationMs: 60_000,
    model: "gpt-test",
    sampledAt: 99_000,
  };
}

function envelope(input: {
  sequence: number;
  type: string;
  phase: SessionProjectionEnvelope["phase"];
  epoch?: string;
  ordinal?: number;
  generation?: string;
  turnId?: string | null;
  terminal?: boolean;
  evidence?: string;
  itemType?: string | null;
  usage?: SessionProjectionUsageInputs | null;
  finalOutputTokens?: number | null;
}): SessionProjectionEnvelope {
  const epoch = input.epoch ?? "epoch-1";
  return {
    schemaVersion: SESSION_PROJECTION_EVENT_SCHEMA,
    eventId: `event:${input.generation ?? GENERATION_ONE}:${epoch}:${input.sequence}`,
    userId: USER_ID,
    hostId: HOST_ID,
    providerId: "codex",
    providerInstanceId: "default",
    sessionId: SESSION_ID,
    turnId: input.turnId === undefined ? "turn-1" : input.turnId,
    agentGeneration: input.generation ?? GENERATION_ONE,
    connectionEpoch: epoch,
    connectionEpochOrdinal: input.ordinal ?? 1,
    sequence: input.sequence,
    // Deliberately unrelated to the browser monotonic clock.
    observedAtClientMs: 50_000_000 + input.sequence * 1_000,
    type: input.type,
    phase: input.phase,
    terminal: input.terminal === true,
    terminalEvidence: input.evidence ?? "none",
    itemId: input.itemType ? `item-${input.itemType}` : null,
    itemType: input.itemType ?? null,
    usageInputs: input.usage ?? null,
    finalOutputTokens: input.finalOutputTokens ?? null,
  };
}

function snapshotMetadata(input: {
  epoch?: string;
  ordinal?: number;
  generation?: string;
  watermark?: number;
  phase?: SessionProjectionMetadata["phase"];
  activeTurnId?: string | null;
} = {}): SessionProjectionMetadata {
  return {
    schemaVersion: SESSION_PROJECTION_EVENT_SCHEMA,
    userId: USER_ID,
    hostId: HOST_ID,
    providerId: "codex",
    providerInstanceId: "default",
    sessionId: SESSION_ID,
    agentGeneration: input.generation ?? GENERATION_ONE,
    connectionEpoch: input.epoch ?? "epoch-1",
    connectionEpochOrdinal: input.ordinal ?? 1,
    watermark: input.watermark ?? 1,
    observedAtClientMs: 60_000_000,
    phase: input.phase ?? "idle",
    activeTurnId: input.activeTurnId ?? null,
    hasOlder: false,
    settledTurnIds: [],
    finalAssistantTurnIds: [],
  };
}

function metric(
  overrides: Partial<UsageTpsMetric> &
    Pick<UsageTpsMetric, "source" | "reason">,
): UsageTpsMetric {
  return {
    value: null,
    unit: "tokens_per_second",
    state: "unavailable",
    clockDomain: "client-a",
    clientClockDomain: "client-a",
    observedAtClientMonotonicMs: 0,
    staleAfterMs: 5_000,
    tokens: null,
    windowMs: null,
    ...overrides,
  };
}

function fixedCadenceFixture() {
  clearSessionDispatchesForTests();
  beginSessionDispatch(HOST_ID, SESSION_ID, 1_000);
  let now = 1_000;
  let clockCalls = 0;
  let acceptedEnvelopes = 0;
  const guard = new SessionProjectionStreamGuard({
    userId: USER_ID,
    hostId: HOST_ID,
    sessionId: SESSION_ID,
    providerId: "codex",
  });
  const projection = new SessionTpsProjection({
    identity: {
      userId: USER_ID,
      hostId: HOST_ID,
      sessionId: SESSION_ID,
      providerId: "codex",
    },
    clock: {
      clockDomain: "browser:fixed-test",
      nowMonotonicMs: () => {
        clockCalls += 1;
        return now;
      },
    },
  });
  const feed = (
    event: string,
    value: unknown,
  ): { result: ReturnType<SessionProjectionStreamGuard["onEvent"]>; tps: SessionTpsAcceptResult | null } => {
    const result = guard.onEvent(event, value);
    if (!result.accept) return { result, tps: null };
    let tps: SessionTpsAcceptResult | null = null;
    for (const accepted of result.envelopes) {
      acceptedEnvelopes += 1;
      tps = projection.accept(accepted);
    }
    return { result, tps };
  };
  return {
    guard,
    projection,
    feed,
    setNow: (value: number) => {
      now = value;
    },
    clockCalls: () => clockCalls,
    acceptedEnvelopes: () => acceptedEnvelopes,
  };
}

test("guard accepts projection envelopes, browser TPS uses receipt clocks, and stale values are retained", () => {
  const fixture = fixedCadenceFixture();
  const snapshot = envelope({
    sequence: 1,
    type: "snapshot",
    phase: "idle",
    turnId: null,
    usage: usageInputs(0),
  });
  assert.equal(
    fixture.feed("snapshot", {
      projection: snapshotMetadata(),
      projectionEvent: snapshot,
    }).result.accept,
    true,
  );

  fixture.setNow(2_000);
  fixture.feed("turn", {
    projection: envelope({
      sequence: 2,
      type: "turn.started",
      phase: "executing",
    }),
  });
  fixture.setNow(3_000);
  fixture.feed("usage", {
    projection: envelope({
      sequence: 3,
      type: "usage.updated",
      phase: "executing",
      usage: usageInputs(10),
    }),
  });
  fixture.setNow(4_000);
  fixture.feed("usage", {
    projection: envelope({
      sequence: 4,
      type: "usage.updated",
      phase: "executing",
      usage: usageInputs(20),
    }),
  });
  fixture.setNow(5_000);
  fixture.feed("usage", {
    projection: envelope({
      sequence: 5,
      type: "usage.updated",
      phase: "executing",
      usage: usageInputs(30),
    }),
  });

  const live = fixture.projection.snapshot(5_000);
  assert.equal(live.provider.value, null);
  assert.equal(live.provider.reason, "missing_provider_usage");
  assert.equal(live.display.value, 10);
  assert.equal(live.display.tokens, 20);
  assert.equal(live.display.windowMs, 2_000);
  assert.equal(live.display.clientClockDomain, "browser:fixed-test");
  assert.equal(live.endToEnd.value, null);
  assert.equal(live.endToEnd.reason, "missing_terminal");

  const stale = fixture.projection.snapshot(10_050);
  assert.equal(stale.display.value, 10);
  assert.equal(stale.display.tokens, 20);
  assert.equal(stale.display.state, "stale");
  assert.equal(stale.display.reason, "source_stale");

  fixture.setNow(8_000);
  fixture.feed("item", {
    projection: envelope({
      sequence: 6,
      type: "item.completed",
      phase: "finalizing",
      evidence: "final_assistant",
      itemType: "agentMessage",
    }),
  });
  fixture.setNow(8_100);
  fixture.feed("turn", {
    projection: envelope({
      sequence: 7,
      type: "turn.completed",
      phase: "idle",
      terminal: true,
      evidence: "final_assistant",
      finalOutputTokens: 30,
    }),
  });
  fixture.setNow(8_200);
  fixture.feed("session_event", {
    projection: envelope({
      sequence: 8,
      type: "final",
      phase: "idle",
      terminal: true,
      evidence: "final_assistant",
      finalOutputTokens: 30,
    }),
  });
  fixture.feed("status", {
    projection: envelope({
      sequence: 9,
      type: "status",
      phase: "idle",
    }),
  });

  const final = fixture.projection.snapshot(8_200);
  assert.equal(final.display.state, "available");
  assert.equal(final.display.value, 10);
  assert.equal(final.endToEnd.value, 4.225);
  assert.equal(final.endToEnd.tokens, 30);
  assert.equal(final.endToEnd.windowMs, 7_100);
  assert.equal(final.endToEnd.clientClockDomain, "browser:fixed-test");
  assert.equal(final.endToEnd.clockDomain, "browser:fixed-test");
  assert.equal(fixture.clockCalls(), fixture.acceptedEnvelopes());
});

test("an active snapshot adopts the pending browser dispatch when turn.started was missed", () => {
  const fixture = fixedCadenceFixture();
  fixture.feed("snapshot", {
    projection: snapshotMetadata(),
    projectionEvent: envelope({
      sequence: 1,
      type: "snapshot",
      phase: "idle",
      turnId: null,
      usage: usageInputs(0),
    }),
  });
  fixture.setNow(2_000);
  const active = fixture.feed("snapshot", {
    projection: snapshotMetadata({
      watermark: 2,
      phase: "executing",
      activeTurnId: "turn-1",
    }),
    projectionEvent: envelope({
      sequence: 2,
      type: "snapshot",
      phase: "executing",
      usage: usageInputs(0),
    }),
  });
  assert.equal(active.result.accept, true);
  assert.equal(active.result.resync, false);
  assert.equal(fixture.acceptedEnvelopes(), 2);
  fixture.setNow(3_000);
  fixture.feed("usage", {
    projection: envelope({
      sequence: 3,
      type: "usage.updated",
      phase: "executing",
      usage: usageInputs(10),
    }),
  });
  fixture.setNow(4_000);
  fixture.feed("usage", {
    projection: envelope({
      sequence: 4,
      type: "usage.updated",
      phase: "executing",
      usage: usageInputs(20),
    }),
  });
  fixture.setNow(4_500);
  fixture.feed("item", {
    projection: envelope({
      sequence: 5,
      type: "item.completed",
      phase: "finalizing",
      evidence: "final_assistant",
      itemType: "agentMessage",
    }),
  });
  fixture.setNow(5_000);
  fixture.feed("turn", {
    projection: envelope({
      sequence: 6,
      type: "turn.completed",
      phase: "idle",
      terminal: true,
      evidence: "final_assistant",
      finalOutputTokens: 20,
    }),
  });

  const final = fixture.projection.snapshot(5_000);
  assert.equal(final.display.value, 10);
  assert.equal(final.endToEnd.value, 5, JSON.stringify(final.endToEnd));
  assert.equal(final.endToEnd.tokens, 20);
  assert.equal(final.endToEnd.windowMs, 4_000);
});

test("missing terminal usage stays unavailable instead of becoming a verified zero", () => {
  const fixture = fixedCadenceFixture();
  fixture.feed("snapshot", {
    projection: snapshotMetadata(),
    projectionEvent: envelope({
      sequence: 1,
      type: "snapshot",
      phase: "idle",
      turnId: null,
      usage: usageInputs(0),
    }),
  });
  fixture.setNow(2_000);
  fixture.feed("turn", {
    projection: envelope({
      sequence: 2,
      type: "turn.started",
      phase: "executing",
    }),
  });
  fixture.setNow(3_000);
  fixture.feed("item", {
    projection: envelope({
      sequence: 3,
      type: "item.completed",
      phase: "finalizing",
      evidence: "final_assistant",
      itemType: "agentMessage",
    }),
  });
  fixture.setNow(4_000);
  const terminal = fixture.feed("turn", {
    projection: envelope({
      sequence: 4,
      type: "turn.completed",
      phase: "idle",
      terminal: true,
      evidence: "final_assistant",
      finalOutputTokens: null,
      usage: null,
    }),
  });
  const metrics = terminal.tps!.metrics;
  assert.equal(metrics.endToEnd.value, null);
  assert.equal(metrics.endToEnd.tokens, null);
  assert.equal(metrics.endToEnd.reason, "missing_provider_usage");
});

test("duplicates, old epochs, and reconnects never double-count; generation changes reset evidence", () => {
  const fixture = fixedCadenceFixture();
  fixture.setNow(1_000);
  fixture.feed("snapshot", {
    projection: snapshotMetadata(),
    projectionEvent: envelope({
      sequence: 1,
      type: "snapshot",
      phase: "idle",
      turnId: null,
      usage: usageInputs(100),
    }),
  });
  fixture.setNow(2_000);
  fixture.feed("turn", {
    projection: envelope({
      sequence: 2,
      type: "turn.started",
      phase: "executing",
    }),
  });
  fixture.setNow(3_000);
  fixture.feed("usage", {
    projection: envelope({
      sequence: 3,
      type: "usage.updated",
      phase: "executing",
      usage: usageInputs(110),
    }),
  });
  fixture.setNow(4_000);
  fixture.feed("usage", {
    projection: envelope({
      sequence: 4,
      type: "usage.updated",
      phase: "executing",
      usage: usageInputs(120),
    }),
  });
  const beforeDuplicate = fixture.projection.snapshot(4_000);
  assert.equal(beforeDuplicate.display.value, 10);
  const callsBeforeDuplicate = fixture.clockCalls();

  const duplicate = fixture.feed("usage", {
    projection: envelope({
      sequence: 4,
      type: "usage.updated",
      phase: "executing",
      usage: usageInputs(120),
    }),
  });
  assert.equal(duplicate.result.accept, false);
  assert.equal(fixture.clockCalls(), callsBeforeDuplicate);
  const reordered = fixture.feed("usage", {
    projection: envelope({
      sequence: 3,
      type: "usage.updated",
      phase: "executing",
      usage: usageInputs(110),
    }),
  });
  assert.equal(reordered.result.accept, false);
  assert.equal(fixture.clockCalls(), callsBeforeDuplicate);

  fixture.setNow(7_000);
  const reconnect = fixture.feed("snapshot", {
    projection: snapshotMetadata({
      epoch: "epoch-2",
      ordinal: 2,
      watermark: 1,
      phase: "executing",
      activeTurnId: "turn-1",
    }),
    projectionEvent: envelope({
      sequence: 1,
      type: "snapshot",
      phase: "executing",
      epoch: "epoch-2",
      ordinal: 2,
      usage: usageInputs(120),
    }),
  });
  assert.equal(reconnect.result.accept, true);
  fixture.setNow(8_000);
  fixture.feed("usage", {
    projection: envelope({
      sequence: 2,
      type: "usage.updated",
      phase: "executing",
      epoch: "epoch-2",
      ordinal: 2,
      usage: usageInputs(130),
    }),
  });
  const reconnected = fixture.projection.snapshot(8_000);
  assert.equal(reconnected.display.tokens, 20);
  assert.equal(reconnected.display.windowMs, 5_000);
  assert.equal(reconnected.display.value, 4);

  const staleEpoch = fixture.feed("usage", {
    projection: envelope({
      sequence: 3,
      type: "usage.updated",
      phase: "executing",
      epoch: "epoch-1",
      ordinal: 1,
      usage: usageInputs(140),
    }),
  });
  assert.equal(staleEpoch.result.accept, false);

  fixture.setNow(9_000);
  const newGeneration = fixture.feed("snapshot", {
    projection: snapshotMetadata({
      generation: GENERATION_TWO,
      epoch: "generation-2-epoch",
      ordinal: 1,
      watermark: 1,
    }),
    projectionEvent: envelope({
      sequence: 1,
      type: "snapshot",
      generation: GENERATION_TWO,
      epoch: "generation-2-epoch",
      ordinal: 1,
      phase: "idle",
      turnId: null,
      usage: usageInputs(0),
    }),
  });
  assert.equal(newGeneration.result.accept, true);
  const reset = fixture.projection.snapshot(9_000);
  assert.equal(reset.display.value, null);
  assert.equal(reset.endToEnd.value, null);
  assert.equal(reset.scope, "active");

  const oldGeneration = fixture.feed("usage", {
    projection: envelope({
      sequence: 5,
      type: "usage.updated",
      phase: "executing",
      generation: GENERATION_ONE,
      usage: usageInputs(999),
    }),
  });
  assert.equal(oldGeneration.result.accept, false);
});

test("generation changes and turn switches are fenced by the browser TPS controller", () => {
  let now = 100;
  const controller = new SessionTpsProjection({
    identity: {
      userId: USER_ID,
      hostId: HOST_ID,
      sessionId: SESSION_ID,
      providerId: "codex",
    },
    clock: {
      clockDomain: "browser:direct-test",
      nowMonotonicMs: () => now,
    },
  });
  const first = controller.accept(envelope({
    sequence: 1,
    type: "snapshot",
    phase: "idle",
    turnId: null,
    usage: usageInputs(10),
  }));
  assert.equal(first.accepted, true);
  const staleDuplicate = controller.accept(envelope({
    sequence: 1,
    type: "snapshot",
    phase: "idle",
    turnId: null,
    usage: usageInputs(10),
  }));
  assert.equal(staleDuplicate.accepted, false);
  assert.equal(staleDuplicate.reason, "duplicate_event");

  now = 200;
  controller.accept(envelope({
    sequence: 2,
    type: "turn.started",
    phase: "executing",
    turnId: "turn-1",
  }));
  now = 3_300;
  controller.accept(envelope({
    sequence: 3,
    type: "usage.updated",
    phase: "executing",
    turnId: "turn-1",
    usage: usageInputs(20),
  }));
  now = 4_300;
  controller.accept(envelope({
    sequence: 4,
    type: "usage.updated",
    phase: "executing",
    turnId: "turn-1",
    usage: usageInputs(30),
  }));
  assert.equal(controller.snapshot(4_300).display.value, 10);

  now = 4_400;
  controller.accept(envelope({
    sequence: 5,
    type: "turn.started",
    phase: "executing",
    turnId: "turn-2",
  }));
  const switched = controller.snapshot(4_400);
  assert.equal(controller.currentTurn, "turn-2");
  assert.equal(switched.display.value, null);
  assert.equal(switched.endToEnd.value, null);

  now = 4_500;
  controller.accept(envelope({
    sequence: 1,
    type: "snapshot",
    generation: GENERATION_TWO,
    epoch: "gen-two-epoch",
    ordinal: 1,
    phase: "idle",
    turnId: null,
    usage: usageInputs(0),
  }));
  assert.equal(controller.snapshot(4_500).display.value, null);
  assert.equal(controller.snapshot(4_500).endToEnd.value, null);
  const retired = controller.accept(envelope({
    sequence: 99,
    type: "turn.started",
    generation: GENERATION_ONE,
    phase: "executing",
  }));
  assert.equal(retired.accepted, false);
  assert.equal(retired.reason, "generation_mismatch");
});

test("session inspector shows browser Display/E2E and only borrows Provider from the server", () => {
  setLocale("en-US");
  const fallback = unavailableTrustedTpsMetrics();
  const client: UsageTrustedTpsMetrics = {
    provider: metric({
      source: "provider_usage",
      reason: "missing_provider_usage",
    }),
    display: metric({
      value: 12,
      state: "available",
      source: "client_stream",
      tokens: 24,
      windowMs: 2_000,
      reason: null,
      clockDomain: "browser:ui-test",
      clientClockDomain: "browser:ui-test",
    }),
    endToEnd: metric({
      value: 34,
      state: "available",
      source: "client_dispatch_terminal",
      tokens: 34,
      windowMs: 1_000,
      reason: null,
      clockDomain: "browser:ui-test",
      clientClockDomain: "browser:ui-test",
    }),
    scope: "active",
  };
  const server: UsageTrustedTpsMetrics = {
    provider: metric({
      value: 56,
      state: "available",
      source: "provider_usage",
      tokens: 280,
      windowMs: 5_000,
      reason: null,
      clockDomain: "provider-a",
      clientClockDomain: "gateway-a",
    }),
    display: metric({
      value: 999,
      state: "available",
      source: "client_stream",
      tokens: 999,
      windowMs: 1_000,
      reason: null,
    }),
    endToEnd: metric({
      value: 888,
      state: "available",
      source: "client_dispatch_terminal",
      tokens: 888,
      windowMs: 1_000,
      reason: null,
    }),
  };

  const html = renderToStaticMarkup(
    createElement(SessionUsageInspectorCard, {
      hostId: HOST_ID,
      sessionId: SESSION_ID,
      clientTrustedTps: client,
      initialServerTrustedTps: server,
      autoLoad: false,
    }),
  );
  assert.match(html, /56\.0 tok\/s/);
  assert.match(html, /12\.0 tok\/s/);
  assert.match(html, /34\.0 tok\/s/);
  assert.doesNotMatch(html, /999 tok\/s|999\.0 tok\/s/);
  assert.doesNotMatch(html, /888 tok\/s|888\.0 tok\/s/);

  const unavailable = renderToStaticMarkup(
    createElement(SessionUsageInspectorCard, {
      hostId: HOST_ID,
      sessionId: SESSION_ID,
      clientTrustedTps: null,
      initialServerTrustedTps: server,
      autoLoad: false,
    }),
  );
  assert.match(unavailable, /56\.0 tok\/s/);
  assert.match(
    unavailable,
    /data-testid="trusted-tps-provider"[^>]*data-state="available"/,
  );
  assert.match(
    unavailable,
    /data-testid="trusted-tps-display"[^>]*data-state="unavailable"/,
  );
  assert.match(
    unavailable,
    /data-testid="trusted-tps-endToEnd"[^>]*data-state="unavailable"/,
  );
  assert.equal(fallback.display.value, null);
  assert.doesNotMatch(unavailable, /999|888/);
});
