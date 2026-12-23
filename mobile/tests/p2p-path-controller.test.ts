import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_SIGNALING_ENVELOPES,
  MAX_SIGNALING_ENVELOPE_BYTES,
  MAX_SIGNALING_TOTAL_CIPHERTEXT_BYTES,
  MIN_DEGRADE_WINDOWS,
  MIN_PASS_WINDOWS,
  MIN_RETRY_COOLDOWN_MS,
  P2P_QUALITY_POLICY_VERSION,
  P2P_QUALITY_PROBE_VERSION,
  P2P_WIRE_VERSION,
  createSignalingPhaseBindingMaterial,
  deriveOfferDigest,
  type QualityPolicy,
  type QualityReport,
} from '@sovrel/p2p-transport';
import {
  decodeRelayP2PSignalingFrame as decodeRelayServerFrame,
  encodeRelayP2PSignalingEnvelope as encodeRelayServerEnvelope,
  encodeRelayP2PSignalingReject as encodeRelayServerReject,
} from '../../relay/src/p2p/channelFrame';
import { P2pDiagnosticsBuffer, sanitizeDiagnosticInput } from '../src/transport/routes/p2pDiagnostics';
import { disabledP2pHandoffCoordinator } from '../src/transport/routes/p2pHandoffContract';
import {
  DEFAULT_P2P_PATH_TIMEOUTS,
  P2pPathController,
  computeP2pBackoffDelayMs,
} from '../src/transport/routes/p2pPathController';
import type {
  P2pAttemptHandleContract,
  P2pAttemptPolicyInput,
  P2pHandoffCoordinator,
  P2pPathStatusSnapshot,
  P2pPathTimers,
  P2pRelayContext,
  P2pStartAttemptInput,
} from '../src/transport/routes/p2pPathTypes';
import {
  P2pQualityEvaluator,
  bucketRttMicros,
  bucketThroughputBytesPerSec,
  parseAttemptPolicy,
} from '../src/transport/routes/p2pQualityEvaluator';
import {
  P2pRelaySignalingSessionTracker,
  RelayP2pSignalingRejectCode,
  decodeRelayP2pSignalingFrame,
  encodeRelayP2pSignalingEnvelope,
  encodeRelayP2pSignalingReject,
} from '../src/transport/routes/p2pRelaySignaling';
import {
  GOLDEN_NOW,
  GOLDEN_OFFER,
  GOLDEN_TICKET,
  sha256Bytes,
} from './p2p-test-fixtures';

class FakeTimers implements P2pPathTimers {
  now = 1_800_000_000_000;
  #nextId = 1;
  readonly #tasks = new Map<number, { at: number; cb: () => void }>();

  setTimeout(cb: () => void, ms: number): unknown {
    const id = this.#nextId++;
    this.#tasks.set(id, { at: this.now + Math.max(0, ms), cb });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.#tasks.delete(handle as number);
  }

  async flush(ms = 0): Promise<void> {
    const target = this.now + ms;
    for (let guard = 0; guard < 200; guard += 1) {
      let next: { id: number; at: number; cb: () => void } | null = null;
      for (const [id, task] of this.#tasks.entries()) {
        if (task.at <= target && (next === null || task.at < next.at)) {
          next = { id, ...task };
        }
      }
      if (next === null) break;
      this.#tasks.delete(next.id);
      this.now = next.at;
      next.cb();
      for (let k = 0; k < 8; k += 1) await Promise.resolve();
    }
    this.now = target;
    for (let k = 0; k < 8; k += 1) await Promise.resolve();
  }

  get pendingCount(): number {
    return this.#tasks.size;
  }
}

const BINDING_HEX = 'b'.repeat(64);
const NET_HEX_A = 'c'.repeat(64);
const NET_HEX_B = 'd'.repeat(64);
const CAP_HEX_A = '1'.repeat(64);
const CAP_HEX_B = '2'.repeat(64);
const SESSION_ID = GOLDEN_TICKET.p2pSessionId;

function makeQualityPolicy(overrides: Partial<QualityPolicy> = {}): QualityPolicy {
  return {
    v: P2P_WIRE_VERSION,
    policyVersion: P2P_QUALITY_POLICY_VERSION,
    policyRevision: 1,
    killGeneration: 0,
    minRelayValidSamples: 5,
    minDirectValidSamples: 5,
    windowDurationMs: 5_000,
    minRttImprovementBps: 2_000,
    minThroughputGainBps: 2_000,
    maxP95RegressionBps: 500,
    maxFailureRatioBps: 500,
    consecutivePassWindows: MIN_PASS_WINDOWS,
    consecutiveDegradeWindows: MIN_DEGRADE_WINDOWS,
    retryCooldownMs: MIN_RETRY_COOLDOWN_MS,
    ...overrides,
  };
}

function makeAttemptPolicy(
  now: number,
  overrides: Partial<P2pAttemptPolicyInput> = {},
  qualityOverrides: Partial<QualityPolicy> = {},
): P2pAttemptPolicyInput {
  const policyRevision = overrides.policyRevision ?? 1;
  const killGeneration = overrides.killGeneration ?? 0;
  return {
    enabled: true,
    policyRevision,
    killGeneration,
    issuedAt: now - 1_000,
    expiresAt: now + 600_000,
    qualityPolicy: makeQualityPolicy({ policyRevision, killGeneration, ...qualityOverrides }),
    ...overrides,
  };
}

function makeRelayContext(overrides: Partial<P2pRelayContext> = {}): P2pRelayContext {
  return {
    routeKind: 'relay',
    strictRoutePreference: 'auto',
    gatewayId: 'gw-1',
    deviceId: 'dev-1',
    gatewayKeyEpoch: 1,
    deviceKeyEpoch: 1,
    grantRevision: 1,
    routeGeneration: 1,
    capabilitySetDigest: CAP_HEX_A,
    protocolVersion: 1,
    platform: 'android',
    relayHealthy: true,
    connectionEpoch: 'relay-epoch-1',
    ...overrides,
  };
}

function makeReportPair(input: {
  windowIndex: number;
  now: number;
  policyRevision?: number;
  killGeneration?: number;
  routeGeneration?: number;
  sessionId?: string;
  bindingDigest?: string;
  networkDigest?: string;
  directRttP50Micros?: number;
  directRttP95Micros?: number;
  directThroughput?: number;
  relayRttP50Micros?: number;
  relayRttP95Micros?: number;
  relayThroughput?: number;
  directFailedSamples?: number;
}): { relay: QualityReport; direct: QualityReport } {
  const startedAt = input.now - 5_000;
  const base = {
    v: P2P_WIRE_VERSION,
    policyVersion: P2P_QUALITY_POLICY_VERSION,
    policyRevision: input.policyRevision ?? 1,
    killGeneration: input.killGeneration ?? 0,
    routeGeneration: input.routeGeneration ?? 1,
    p2pSessionId: input.sessionId ?? SESSION_ID,
    p2pBindingDigest: input.bindingDigest ?? BINDING_HEX,
    windowIndex: input.windowIndex,
    comparedNetworkStateDigest: input.networkDigest ?? NET_HEX_A,
    probeVersion: P2P_QUALITY_PROBE_VERSION,
    windowStartedAt: startedAt,
    windowEndedAt: input.now,
    completeWindow: true,
    timeoutSamples: 0,
  };
  return {
    relay: {
      ...base,
      path: 'relay',
      validSamples: 10,
      failedSamples: 0,
      rttP50Micros: input.relayRttP50Micros ?? 100_000,
      rttP95Micros: input.relayRttP95Micros ?? 150_000,
      throughputBytesPerSecond: input.relayThroughput ?? 500_000,
    },
    direct: {
      ...base,
      path: 'direct',
      validSamples: 10,
      failedSamples: input.directFailedSamples ?? 0,
      rttP50Micros: input.directRttP50Micros ?? 40_000,
      rttP95Micros: input.directRttP95Micros ?? 60_000,
      throughputBytesPerSecond: input.directThroughput ?? 2_000_000,
    },
  };
}

function makeHarness(options: {
  policy?: P2pAttemptPolicyInput | null;
  capability?: { available: true } | { available: false; reason: any };
  handoffCoordinator?: P2pHandoffCoordinator;
  random?: () => number;
  requestTicket?: (input: unknown, signal: AbortSignal) => Promise<unknown>;
  onCancel?: (reason: string) => Promise<{ cleanupFailed?: boolean } | void>;
} = {}) {
  const timers = new FakeTimers();
  let ticketCalls = 0;
  let startCalls = 0;
  const starts: P2pStartAttemptInput[] = [];
  const snapshots: P2pPathStatusSnapshot[] = [];
  const cancelled: string[] = [];

  const controller = new P2pPathController({
    timers,
    now: () => timers.now,
    random: options.random ?? (() => 0.5),
    policy: options.policy === undefined ? makeAttemptPolicy(timers.now) : options.policy,
    handoffCoordinator: options.handoffCoordinator ?? disabledP2pHandoffCoordinator,
    checkCapability: async () => options.capability ?? { available: true },
    requestTicket: async (input, signal) => {
      ticketCalls += 1;
      if (options.requestTicket) return options.requestTicket(input, signal);
      return { p2pSessionId: SESSION_ID };
    },
    startAttempt: async (input) => {
      startCalls += 1;
      starts.push(input);
      const handle: P2pAttemptHandleContract = {
        attemptId: input.attemptId,
        ticketSessionId: SESSION_ID,
        cancel: async (reason) => {
          cancelled.push(`${input.attemptId}:${reason}`);
          return options.onCancel?.(reason);
        },
        close: async (reason) => {
          cancelled.push(`${input.attemptId}:close:${reason ?? 'normal'}`);
        },
      };
      return handle;
    },
    onStateChange: (snapshot) => snapshots.push(snapshot),
  });

  return {
    timers,
    controller,
    starts,
    snapshots,
    cancelled,
    get ticketCalls() {
      return ticketCalls;
    },
    get startCalls() {
      return startCalls;
    },
  };
}

function advanceToAuthenticated(start: P2pStartAttemptInput): void {
  start.callbacks.onCandidateState(start.attemptId, 'complete');
  start.callbacks.onIceState(start.attemptId, 'checking');
  start.callbacks.onIceState(start.attemptId, 'connected');
  start.callbacks.onAuthState(start.attemptId, 'handshaking');
  start.callbacks.onAuthState(start.attemptId, 'authenticated', {
    p2pBindingDigest: BINDING_HEX,
    leaseValid: true,
  });
}

test('Relay-first stays non-blocking and bars attempts when policy/platform/route guards fail', async () => {
  const h = makeHarness({ policy: null });
  h.controller.onRelayReady(makeRelayContext());
  // Synchronous Relay-first readiness before any timer tick.
  assert.equal(h.controller.getSnapshot().effectivePath, 'relay');
  assert.equal(h.controller.getSnapshot().relayReady, true);
  assert.equal(h.controller.getSnapshot().switchState, 'blocked');
  assert.equal(h.ticketCalls, 0);
  await h.timers.flush(0);
  assert.equal(h.ticketCalls, 0);
  assert.equal(h.startCalls, 0);
  assert.equal(h.controller.getSnapshot().stayOnRelayReason, 'policy_unavailable');
  await h.controller.dispose();

  const expiredTimers = new FakeTimers();
  const invalidCases: { policy: P2pAttemptPolicyInput | null; reason: string }[] = [
    { policy: makeAttemptPolicy(expiredTimers.now, { enabled: false }), reason: 'policy_disabled' },
    { policy: makeAttemptPolicy(expiredTimers.now, { expiresAt: expiredTimers.now - 1 }), reason: 'policy_unavailable' },
    { policy: { ...makeAttemptPolicy(expiredTimers.now), qualityPolicy: { v: 99, policyVersion: 'unknown-v99' } }, reason: 'policy_unavailable' },
    { policy: { ...makeAttemptPolicy(expiredTimers.now), qualityPolicy: makeQualityPolicy({ policyRevision: 999 }) }, reason: 'policy_unavailable' },
    { policy: makeAttemptPolicy(expiredTimers.now, { allowedPlatforms: ['ios'] }), reason: 'platform_unsupported' },
  ];
  for (const item of invalidCases) {
    const c = makeHarness({ policy: item.policy });
    c.controller.onRelayReady(makeRelayContext({ platform: 'android' }));
    await c.timers.flush(0);
    assert.equal(c.ticketCalls, 0, item.reason);
    assert.equal(c.startCalls, 0, item.reason);
    assert.equal(c.controller.getSnapshot().stayOnRelayReason, item.reason);
    assert.equal(c.controller.getSnapshot().effectivePath, 'relay');
    await c.controller.dispose();
  }

  for (const reason of ['expo_go', 'native_module_missing', 'permission_denied', 'udp_unavailable'] as const) {
    const c = makeHarness({ capability: { available: false, reason } });
    c.controller.onRelayReady(makeRelayContext());
    await c.timers.flush(0);
    assert.equal(c.ticketCalls, 0, reason);
    assert.equal(c.startCalls, 0, reason);
    assert.equal(c.controller.getSnapshot().effectivePath, 'relay');
    await c.controller.dispose();
  }

  for (const ctx of [
    makeRelayContext({ routeKind: 'ssh' }),
    makeRelayContext({ strictRoutePreference: 'ssh-only' }),
    makeRelayContext({ strictRoutePreference: 'relay-only' }),
    makeRelayContext({ failureCooldownActive: true }),
  ]) {
    const c = makeHarness();
    c.controller.onRelayReady(ctx);
    await c.timers.flush(0);
    assert.equal(c.ticketCalls, 0);
    assert.equal(c.startCalls, 0);
    await c.controller.dispose();
  }
});

test('6-axis state separation blocks out-of-order transitions and stale attemptId callbacks', async () => {
  const h = makeHarness();
  h.controller.onRelayReady(makeRelayContext());
  await h.timers.flush(0);
  assert.equal(h.startCalls, 1);
  const first = h.starts[0]!;

  // Out-of-order transitions are rejected.
  first.callbacks.onIceState(first.attemptId, 'connected');
  assert.equal(h.controller.getSnapshot().iceState, 'not_started');
  first.callbacks.onAuthState(first.attemptId, 'authenticated', { p2pBindingDigest: BINDING_HEX });
  assert.equal(h.controller.getSnapshot().authState, 'not_started');
  first.callbacks.onQualityPair(first.attemptId, makeReportPair({ windowIndex: 0, now: h.timers.now }));
  assert.equal(h.controller.getSnapshot().qualityState, 'not_started');

  // Completing candidates != ICE connected != authenticated != direct.
  first.callbacks.onCandidateState(first.attemptId, 'complete');
  assert.equal(h.controller.getSnapshot().candidateState, 'complete');
  assert.equal(h.controller.getSnapshot().iceState, 'not_started');
  assert.equal(h.controller.getSnapshot().effectivePath, 'relay');

  first.callbacks.onIceState(first.attemptId, 'connected');
  assert.equal(h.controller.getSnapshot().iceState, 'connected');
  assert.equal(h.controller.getSnapshot().authState, 'not_started');
  assert.equal(h.controller.getSnapshot().effectivePath, 'relay');

  first.callbacks.onAuthState(first.attemptId, 'authenticated', {
    p2pBindingDigest: BINDING_HEX,
    leaseValid: true,
  });
  assert.equal(h.controller.getSnapshot().authState, 'authenticated');
  assert.equal(h.controller.getSnapshot().qualityState, 'not_started');
  assert.equal(h.controller.getSnapshot().effectivePath, 'relay');

  // Trigger a second attempt via network change; late callbacks from first attempt are ignored.
  h.controller.onNetworkChanged();
  await h.timers.flush(0);
  assert.equal(h.startCalls, 2);
  const second = h.starts[1]!;
  assert.notEqual(second.attemptId, first.attemptId);

  first.callbacks.onCandidateState(first.attemptId, 'complete');
  first.callbacks.onIceState(first.attemptId, 'connected');
  first.callbacks.onAuthState(first.attemptId, 'authenticated', { p2pBindingDigest: BINDING_HEX });
  first.callbacks.onQualityPair(first.attemptId, makeReportPair({ windowIndex: 1, now: h.timers.now }));
  first.callbacks.onError(first.attemptId, { code: 'ice_failed', retryable: true });
  first.callbacks.onClosed(first.attemptId, { cleanup: 'failed' });

  const snap = h.controller.getSnapshot();
  assert.equal(snap.attemptId, second.attemptId);
  assert.equal(snap.candidateState, 'gathering');
  assert.equal(snap.iceState, 'not_started');
  assert.equal(snap.authState, 'not_started');
  assert.equal(snap.effectivePath, 'relay');
  await h.controller.dispose();
});

test('exponential backoff, ±20% jitter, 6-failure cap, reset triggers, and non-retryable failures', async () => {
  // Check exact formula progression: 10s, 20s, 40s, 80s, 160s, 300s cap.
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7].map((n) => computeP2pBackoffDelayMs(n, 10_000, 300_000, 0.5)),
    [10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000],
  );
  assert.equal(computeP2pBackoffDelayMs(1, 10_000, 300_000, 0), 8_000);
  assert.equal(computeP2pBackoffDelayMs(1, 10_000, 300_000, 1), 12_000);
  assert.equal(computeP2pBackoffDelayMs(6, 10_000, 300_000, 0), 240_000);
  assert.equal(computeP2pBackoffDelayMs(6, 10_000, 300_000, 1), 360_000);

  const h = makeHarness({
    random: () => 0.5,
    policy: makeAttemptPolicy(1_800_000_000_000, { expiresAt: 1_800_003_600_000 }),
  });
  h.controller.onRelayReady(makeRelayContext());
  await h.timers.flush(0);
  const expectedDelays = [10_000, 20_000, 40_000, 80_000, 160_000];
  for (let i = 0; i < expectedDelays.length; i += 1) {
    const start = h.starts[i]!;
    start.callbacks.onError(start.attemptId, { code: 'ice_failed', retryable: true });
    await h.timers.flush(0);
    assert.equal(h.controller.getSnapshot().consecutiveFailures, i + 1);
    assert.equal(h.controller.getSnapshot().backoffUntil, h.timers.now + expectedDelays[i]!);
    await h.timers.flush(expectedDelays[i]! - 1);
    assert.equal(h.startCalls, i + 1);
    await h.timers.flush(1);
    assert.equal(h.startCalls, i + 2);
  }
  // 6th failure stops auto-retrying permanently until reset trigger.
  const sixth = h.starts[5]!;
  sixth.callbacks.onError(sixth.attemptId, { code: 'ice_failed', retryable: true });
  await h.timers.flush(1_000_000);
  assert.equal(h.startCalls, 6);
  assert.equal(h.controller.getSnapshot().stayOnRelayReason, 'attempt_limit_reached');

  // Repeated onAppForegrounded() while already foreground does NOT reset consecutiveFailures.
  h.controller.onAppForegrounded();
  await h.timers.flush(0);
  assert.equal(h.startCalls, 6);
  assert.equal(h.controller.getSnapshot().consecutiveFailures, 6);

  // Reset via true background -> foreground cycle, Relay reauth, and newer policyRevision.
  h.controller.onAppBackgrounded();
  h.controller.onAppForegrounded();
  await h.timers.flush(0);
  assert.equal(h.startCalls, 7);
  h.controller.onRelayReauthenticated();
  await h.timers.flush(0);
  assert.equal(h.controller.getSnapshot().consecutiveFailures, 0);

  // Newer policyRevision resets limit after exhaustion.
  for (let i = 0; i < 6; i += 1) {
    const s = h.starts[h.starts.length - 1]!;
    s.callbacks.onError(s.attemptId, { code: 'ice_failed', retryable: true });
    await h.timers.flush(i < 5 ? 200_000 : 0);
  }
  assert.equal(h.controller.getSnapshot().stayOnRelayReason, 'attempt_limit_reached');
  const beforeReset = h.startCalls;
  h.controller.setPolicy(makeAttemptPolicy(h.timers.now, { policyRevision: 2 }));
  await h.timers.flush(0);
  assert.equal(h.startCalls, beforeReset + 1);
  await h.controller.dispose();

  // Non-retryable errors never retry.
  for (const code of [
    'revoked',
    'policy_disabled',
    'protocol_incompatible',
    'platform_unsupported',
    'permission_denied',
    'udp_unavailable',
    'cleanup_failed',
    'kill_switched',
  ] as const) {
    const c = makeHarness();
    c.controller.onRelayReady(makeRelayContext());
    await c.timers.flush(0);
    const s = c.starts[0]!;
    s.callbacks.onError(s.attemptId, { code, retryable: true });
    await c.timers.flush(600_000);
    assert.equal(c.startCalls, 1, code);
    assert.equal(c.controller.getSnapshot().effectivePath, 'relay');
    await c.controller.dispose();
  }
});

test('killGeneration monotonicity, authority invalidation, background, network change, and cleanup poisoning', async () => {
  const h = makeHarness();
  h.controller.onRelayReady(makeRelayContext());
  await h.timers.flush(0);
  assert.equal(h.startCalls, 1);

  h.controller.applyKillGeneration(2);
  await h.timers.flush(0);
  assert.equal(h.controller.getSnapshot().killGeneration, 2);
  assert.equal(h.controller.getSnapshot().stayOnRelayReason, 'kill_switched');
  assert.equal(h.cancelled.length, 1);

  // Lower or equal killed generation cannot re-enable P2P.
  h.controller.setPolicy(makeAttemptPolicy(h.timers.now, { policyRevision: 2, killGeneration: 1 }));
  h.controller.setPolicy(makeAttemptPolicy(h.timers.now, { policyRevision: 3, killGeneration: 2 }));
  await h.timers.flush(0);
  assert.equal(h.startCalls, 1);
  assert.equal(h.controller.getSnapshot().killGeneration, 2);

  // Strictly higher generation lifts kill block.
  h.controller.setPolicy(makeAttemptPolicy(h.timers.now, { policyRevision: 4, killGeneration: 3 }));
  await h.timers.flush(0);
  assert.equal(h.startCalls, 2);

  // Authority field changes abort active attempt.
  for (const patch of [
    { gatewayKeyEpoch: 2 },
    { deviceKeyEpoch: 2 },
    { grantRevision: 2 },
    { routeGeneration: 2 },
    { capabilitySetDigest: CAP_HEX_B },
  ]) {
    const prevStarts: number = h.startCalls;
    h.controller.updateAuthority(patch);
    await h.timers.flush(0);
    assert.equal(h.controller.getSnapshot().attemptId, null);
    assert.equal(h.controller.getSnapshot().stayOnRelayReason, 'auth_invalidated');
    // Re-trigger via background -> foreground for next check.
    h.controller.onAppBackgrounded();
    h.controller.onAppForegrounded();
    await h.timers.flush(0);
    assert.equal(h.startCalls, prevStarts + 1);
  }

  // Revocation blocks all further attempts until explicit reauth.
  const startsBeforeRevoke = h.startCalls;
  h.controller.updateAuthority({ revoked: true });
  h.controller.onAppBackgrounded();
  h.controller.onAppForegrounded();
  await h.timers.flush(60_000);
  assert.equal(h.startCalls, startsBeforeRevoke);
  await h.controller.dispose();

  // App background pauses and cancels without retrying until foregrounded.
  const bg = makeHarness();
  bg.controller.onRelayReady(makeRelayContext());
  await bg.timers.flush(0);
  bg.controller.onAppBackgrounded();
  await bg.timers.flush(60_000);
  assert.equal(bg.startCalls, 1);
  assert.equal(bg.controller.getSnapshot().stayOnRelayReason, 'app_backgrounded');
  bg.controller.onAppForegrounded();
  await bg.timers.flush(0);
  assert.equal(bg.startCalls, 2);
  await bg.controller.dispose();

  // Cleanup failure poisons future attempts while keeping Relay healthy.
  const poisoned = makeHarness({
    onCancel: async () => {
      throw new Error('native close hung');
    },
  });
  poisoned.controller.onRelayReady(makeRelayContext());
  await poisoned.timers.flush(0);
  poisoned.controller.onNetworkChanged();
  await poisoned.timers.flush(60_000);
  assert.equal(poisoned.startCalls, 1);
  assert.equal(poisoned.controller.getSnapshot().stayOnRelayReason, 'cleanup_blocked');
  assert.equal(poisoned.controller.getSnapshot().effectivePath, 'relay');
  assert.equal(poisoned.controller.getSnapshot().relayReady, true);
  await poisoned.controller.dispose();
});

test('quality evaluator enforces >= 3 pass/degrade hysteresis, >= 30s cooldown, freshness, and no global threshold', () => {
  const evaluator = new P2pQualityEvaluator();
  const baseTime = 1_800_000_000_000;

  // No policy fails closed.
  assert.equal(
    evaluator.evaluateWindow({ ...makeReportPair({ windowIndex: 0, now: baseTime }), now: baseTime, isDirectEffective: false }).qualityState,
    'not_started',
  );

  // Thresholds come solely from verified policy: 10% improvement passes 5% policy, fails 50% policy.
  const pair10Pct = makeReportPair({
    windowIndex: 0,
    now: baseTime,
    relayRttP50Micros: 100_000,
    directRttP50Micros: 90_000,
    directRttP95Micros: 110_000,
    relayThroughput: 1_000_000,
    directThroughput: 1_050_000,
  });
  evaluator.setPolicy(makeQualityPolicy({ minRttImprovementBps: 500, minThroughputGainBps: 5_000 }));
  assert.equal(evaluator.evaluateWindow({ ...pair10Pct, now: baseTime, isDirectEffective: false }).evaluation?.accepted, true);

  evaluator.setPolicy(makeQualityPolicy({ policyRevision: 2, minRttImprovementBps: 5_000, minThroughputGainBps: 5_000 }));
  const r50 = evaluator.evaluateWindow({
    ...makeReportPair({
      windowIndex: 0,
      now: baseTime,
      policyRevision: 2,
      relayRttP50Micros: 100_000,
      directRttP50Micros: 90_000,
      directRttP95Micros: 110_000,
      relayThroughput: 1_000_000,
      directThroughput: 1_050_000,
    }),
    now: baseTime,
    isDirectEffective: false,
  });
  assert.equal(r50.accepted, false);

  // 3 consecutive passing windows required; gap resets counter.
  const passPolicy = makeQualityPolicy({ policyRevision: 3 });
  evaluator.setPolicy(passPolicy);
  assert.equal(evaluator.evaluateWindow({ ...makeReportPair({ windowIndex: 0, now: baseTime, policyRevision: 3 }), now: baseTime, isDirectEffective: false }).qualityState, 'sampling');
  assert.equal(evaluator.evaluateWindow({ ...makeReportPair({ windowIndex: 1, now: baseTime + 5_000, policyRevision: 3 }), now: baseTime + 5_000, isDirectEffective: false }).qualityState, 'sampling');
  // Gap (index 3 instead of 2) resets consecutive pass count.
  assert.equal(evaluator.evaluateWindow({ ...makeReportPair({ windowIndex: 3, now: baseTime + 15_000, policyRevision: 3 }), now: baseTime + 15_000, isDirectEffective: false }).consecutivePassWindows, 1);
  // Network digest change resets immediately.
  assert.equal(evaluator.evaluateWindow({ ...makeReportPair({ windowIndex: 4, now: baseTime + 20_000, policyRevision: 3, networkDigest: NET_HEX_B }), now: baseTime + 20_000, isDirectEffective: false }).consecutivePassWindows, 1);
  assert.equal(evaluator.evaluateWindow({ ...makeReportPair({ windowIndex: 5, now: baseTime + 25_000, policyRevision: 3, networkDigest: NET_HEX_B }), now: baseTime + 25_000, isDirectEffective: false }).qualityState, 'sampling');
  const passed = evaluator.evaluateWindow({ ...makeReportPair({ windowIndex: 6, now: baseTime + 30_000, policyRevision: 3, networkDigest: NET_HEX_B }), now: baseTime + 30_000, isDirectEffective: false });
  assert.equal(passed.qualityState, 'passed');

  // Stale window resets.
  assert.equal(evaluator.evaluateWindow({ ...makeReportPair({ windowIndex: 7, now: baseTime + 35_000, policyRevision: 3, networkDigest: NET_HEX_B }), now: baseTime + 60_000, isDirectEffective: true }).qualityState, 'stale');

  // 3 consecutive degrade windows while direct trigger degraded + >= 30s cooldown.
  for (let i = 0; i < 3; i += 1) {
    const res = evaluator.evaluateWindow({
      ...makeReportPair({
        windowIndex: 8 + i,
        now: baseTime + 65_000 + i * 5_000,
        policyRevision: 3,
        networkDigest: NET_HEX_B,
        directRttP50Micros: 200_000,
        directRttP95Micros: 300_000,
        directThroughput: 100_000,
      }),
      now: baseTime + 65_000 + i * 5_000,
      isDirectEffective: true,
    });
    assert.equal(res.qualityState, i < 2 ? 'passed' : 'degraded');
  }
  assert.equal(evaluator.isCooldownActive(baseTime + 75_000 + MIN_RETRY_COOLDOWN_MS - 1), true);
  assert.equal(evaluator.isCooldownActive(baseTime + 75_000 + MIN_RETRY_COOLDOWN_MS), false);

  assert.equal(bucketRttMicros(15_000), 'lt_20ms');
  assert.equal(bucketRttMicros(35_000), '20_50ms');
  assert.equal(bucketRttMicros(90_000), '50_150ms');
  assert.equal(bucketRttMicros(300_000), '150_500ms');
  assert.equal(bucketRttMicros(600_000), 'gt_500ms');
  assert.equal(bucketRttMicros(-1), 'none');
  assert.equal(bucketThroughputBytesPerSec(100_000), 'lt_256k');
  assert.equal(bucketThroughputBytesPerSec(500_000), '256k_1m');
  assert.equal(bucketThroughputBytesPerSec(2_000_000), '1m_5m');
  assert.equal(bucketThroughputBytesPerSec(8_000_000), 'gt_5m');
  assert.equal(parseAttemptPolicy(undefined, { now: baseTime }).ok, false);
});

test('default DisabledP2pHandoffCoordinator stays on Relay; injectable coordinator tests P2P-09 handoff and rollback', async () => {
  // Default production coordinator never auto-switches.
  const prod = makeHarness();
  prod.controller.onRelayReady(makeRelayContext());
  await prod.timers.flush(0);
  const ps = prod.starts[0]!;
  advanceToAuthenticated(ps);
  for (let i = 0; i < 3; i += 1) {
    prod.timers.now += 5_000;
    ps.callbacks.onQualityPair(ps.attemptId, makeReportPair({ windowIndex: i, now: prod.timers.now }));
  }
  await prod.timers.flush(0);
  assert.equal(prod.controller.getSnapshot().qualityState, 'passed');
  assert.equal(prod.controller.getSnapshot().switchState, 'blocked');
  assert.equal(prod.controller.getSnapshot().effectivePath, 'relay');
  assert.equal(prod.controller.getSnapshot().stayOnRelayReason, 'handoff_disabled');
  await prod.controller.dispose();

  // Injectable coordinator: full prepare -> barrier -> committing -> committed -> direct, then degrade -> fallbackToRelay.
  const events: string[] = [];
  const coordinator: P2pHandoffCoordinator = {
    enabled: true,
    async prepare() {
      events.push('prepare');
      return { ok: true, connectionEpoch: 'p2p-epoch-1', prepareToken: 'tok-1' };
    },
    async commit() {
      events.push('commit');
      return { ok: true, connectionEpoch: 'p2p-epoch-1' };
    },
    async rollback() {
      events.push('rollback');
    },
    async fallbackToRelay() {
      events.push('fallback');
    },
  };
  const h = makeHarness({ handoffCoordinator: coordinator });
  h.controller.onRelayReady(makeRelayContext());
  await h.timers.flush(0);
  const s = h.starts[0]!;
  advanceToAuthenticated(s);
  for (let i = 0; i < 3; i += 1) {
    h.timers.now += 5_000;
    s.callbacks.onQualityPair(s.attemptId, makeReportPair({ windowIndex: i, now: h.timers.now }));
  }
  await h.timers.flush(0);
  assert.equal(h.controller.getSnapshot().switchState, 'committed');
  assert.equal(h.controller.getSnapshot().effectivePath, 'direct');
  assert.equal(h.controller.getSnapshot().stayOnRelayReason, 'none');
  assert.deepEqual(events, ['prepare', 'commit']);
  assert.ok(h.snapshots.some((snap) => snap.switchState === 'preparing'));
  assert.ok(h.snapshots.some((snap) => snap.switchState === 'barrier'));
  assert.ok(h.snapshots.some((snap) => snap.switchState === 'committing'));

  // 3 consecutive degraded windows trigger fallbackToRelay.
  for (let i = 0; i < 3; i += 1) {
    h.timers.now += 5_000;
    s.callbacks.onQualityPair(
      s.attemptId,
      makeReportPair({
        windowIndex: 3 + i,
        now: h.timers.now,
        directRttP50Micros: 250_000,
        directRttP95Micros: 350_000,
        directThroughput: 100_000,
      }),
    );
  }
  await h.timers.flush(0);
  assert.equal(h.controller.getSnapshot().effectivePath, 'relay');
  assert.equal(h.controller.getSnapshot().switchState, 'fallback_only');
  assert.ok(events.includes('fallback'));
  await h.controller.dispose();

  // Prepare failure rolls back cleanly and stays on Relay.
  let rolledBack = 0;
  const failPrepare = makeHarness({
    handoffCoordinator: {
      enabled: true,
      async prepare() { return { ok: false, reason: 'direct_unavailable' }; },
      async commit() { return { ok: true, connectionEpoch: 'nope' }; },
      async rollback() { rolledBack += 1; },
      async fallbackToRelay() {},
    },
  });
  failPrepare.controller.onRelayReady(makeRelayContext());
  await failPrepare.timers.flush(0);
  const fp = failPrepare.starts[0]!;
  advanceToAuthenticated(fp);
  for (let i = 0; i < 3; i += 1) {
    failPrepare.timers.now += 5_000;
    fp.callbacks.onQualityPair(fp.attemptId, makeReportPair({ windowIndex: i, now: failPrepare.timers.now }));
  }
  await failPrepare.timers.flush(0);
  assert.equal(rolledBack, 1);
  assert.equal(failPrepare.controller.getSnapshot().switchState, 'rolled_back');
  assert.equal(failPrepare.controller.getSnapshot().effectivePath, 'relay');
  await failPrepare.controller.dispose();

  // Commit timeout rolls back and stays on Relay.
  let commitRolledBack = 0;
  const timeoutCommit = makeHarness({
    handoffCoordinator: {
      enabled: true,
      async prepare() { return { ok: true, connectionEpoch: 'p2p-2', prepareToken: 'tok-2' }; },
      async commit() { return new Promise(() => {}); },
      async rollback() { commitRolledBack += 1; },
      async fallbackToRelay() {},
    },
  });
  timeoutCommit.controller.onRelayReady(makeRelayContext());
  await timeoutCommit.timers.flush(0);
  const tc = timeoutCommit.starts[0]!;
  advanceToAuthenticated(tc);
  for (let i = 0; i < 3; i += 1) {
    timeoutCommit.timers.now += 5_000;
    tc.callbacks.onQualityPair(tc.attemptId, makeReportPair({ windowIndex: i, now: timeoutCommit.timers.now }));
  }
  await timeoutCommit.timers.flush(DEFAULT_P2P_PATH_TIMEOUTS.handoffCommitMs);
  assert.equal(commitRolledBack, 1);
  assert.equal(timeoutCommit.controller.getSnapshot().switchState, 'rolled_back');
  assert.equal(timeoutCommit.controller.getSnapshot().effectivePath, 'relay');
  await timeoutCommit.controller.dispose();
});

test('SRP1 frame codec matches relay and server codecs byte-for-byte and enforces signaling session limits', () => {
  const payload = new Uint8Array([1, 2, 3, 4, 250, 255]);
  for (const role of ['gateway', 'mobile'] as const) {
    const mobileEncoded = encodeRelayP2pSignalingEnvelope(role, payload);
    const relayEncoded = encodeRelayServerEnvelope(role, payload);
    assert.deepEqual(Array.from(mobileEncoded), Array.from(relayEncoded));
    // Verify exact 12-byte SRP1 wire header parity with server/src/mobile/p2p/relaySignalingFrame.ts.
    assert.deepEqual(
      Array.from(mobileEncoded.slice(0, 12)),
      [0x53, 0x52, 0x50, 0x31, 1, 1, role === 'gateway' ? 1 : 2, 0, 0, 0, 0, payload.byteLength],
    );

    const decoded = decodeRelayP2pSignalingFrame(mobileEncoded);
    assert.equal(decoded.kind, 'envelope');
    if (decoded.kind === 'envelope') {
      assert.equal(decoded.role, role);
      assert.deepEqual(Array.from(decoded.payload), Array.from(payload));
    }
    assert.equal(decodeRelayServerFrame(Buffer.from(mobileEncoded)).kind, 'envelope');
  }

  for (const code of [1, 2, 3, 4, 5, 6] as const) {
    const mobileReject = encodeRelayP2pSignalingReject('gateway', code);
    const relayReject = encodeRelayServerReject('gateway', code);
    assert.deepEqual(Array.from(mobileReject), Array.from(relayReject));
    const decoded = decodeRelayP2pSignalingFrame(mobileReject);
    assert.deepEqual(decoded, { kind: 'reject', role: 'gateway', code });
  }

  assert.deepEqual(decodeRelayP2pSignalingFrame(new Uint8Array([0x01, 0x02, 0x03])), { kind: 'data' });
  assert.equal(decodeRelayP2pSignalingFrame(new Uint8Array([0x53, 0x52, 0x50, 0x31, 1])).kind, 'invalid');
  const valid = encodeRelayP2pSignalingEnvelope('mobile', payload);
  const badVer = valid.slice(); badVer[4] = 2;
  const badType = valid.slice(); badType[5] = 9;
  const badRole = valid.slice(); badRole[6] = 9;
  const badFlags = valid.slice(); badFlags[7] = 1;
  const trailing = new Uint8Array(valid.length + 1); trailing.set(valid);
  const truncated = valid.slice(0, valid.length - 1);
  assert.equal(decodeRelayP2pSignalingFrame(badVer).kind, 'invalid');
  assert.equal(decodeRelayP2pSignalingFrame(badType).kind, 'invalid');
  assert.equal(decodeRelayP2pSignalingFrame(badRole).kind, 'invalid');
  assert.equal(decodeRelayP2pSignalingFrame(badFlags).kind, 'invalid');
  assert.equal(decodeRelayP2pSignalingFrame(trailing).kind, 'invalid');
  assert.equal(decodeRelayP2pSignalingFrame(truncated).kind, 'invalid');
  assert.throws(() => encodeRelayP2pSignalingEnvelope('mobile', new Uint8Array(0)));
  assert.throws(() => encodeRelayP2pSignalingEnvelope('mobile', new Uint8Array(MAX_SIGNALING_ENVELOPE_BYTES + 1)));

  // Signaling tracker: role separation, monotonic seq, nonce reuse across roles, idempotent duplicate, quota, digest verify.
  const tracker = new P2pRelaySignalingSessionTracker();
  const phase = createSignalingPhaseBindingMaterial(GOLDEN_TICKET, GOLDEN_OFFER, sha256Bytes);
  const offerEnv = {
    v: 1 as const,
    type: 'offer' as const,
    p2pSessionId: GOLDEN_TICKET.p2pSessionId,
    senderRole: 'mobile' as const,
    seq: 1,
    nonce: '1'.repeat(64),
    sentAt: GOLDEN_TICKET.issuedAt + 100,
    expiresAt: GOLDEN_TICKET.expiresAt,
    sessionScopeDigest: phase.sessionScopeDigest,
    signalingBindingDigest: phase.signalingBindingDigest,
    offerDigest: deriveOfferDigest(GOLDEN_OFFER, sha256Bytes),
    webrtcDescription: GOLDEN_OFFER,
  };
  const verification = { ticket: GOLDEN_TICKET, material: phase, sha256: sha256Bytes, nowMs: GOLDEN_NOW };
  const first = tracker.recordOutbound(offerEnv, { ciphertextByteLength: 100, verification });
  assert.equal(first.ok, true);
  // Idempotent duplicate does NOT double count quota or advance seq.
  const dup = tracker.recordOutbound(offerEnv, { ciphertextByteLength: 100, verification });
  assert.equal(dup.ok, true);
  if (dup.ok) {
    assert.equal(dup.status, 'idempotent');
    assert.equal(dup.envelopeCount, 1);
    assert.equal(dup.totalCiphertextBytes, 100);
  }
  // Wrong role rejected.
  const wrongRole = tracker.recordInbound(offerEnv);
  assert.equal(wrongRole.ok, false);
  if (!wrongRole.ok) assert.equal(wrongRole.code, 'signaling_role_mismatch');
  // Nonce reuse across opposite role rejected.
  const reuseNonce = tracker.recordInbound({
    v: 1,
    type: 'close',
    p2pSessionId: GOLDEN_TICKET.p2pSessionId,
    senderRole: 'gateway',
    seq: 1,
    nonce: '1'.repeat(64),
    sentAt: GOLDEN_TICKET.issuedAt + 200,
    expiresAt: GOLDEN_TICKET.expiresAt,
    sessionScopeDigest: phase.sessionScopeDigest,
    signalingBindingDigest: phase.signalingBindingDigest,
    reason: 'normal',
  });
  assert.equal(reuseNonce.ok, false);
  if (!reuseNonce.ok) assert.equal(reuseNonce.code, 'signaling_replay');

  // Enforce 32-envelope and 256 KiB total ciphertext limits.
  const quotaTracker = new P2pRelaySignalingSessionTracker();
  for (let seq = 1; seq <= MAX_SIGNALING_ENVELOPES; seq += 1) {
    const res = quotaTracker.recordInbound({
      v: 1,
      type: 'close',
      p2pSessionId: GOLDEN_TICKET.p2pSessionId,
      senderRole: 'gateway',
      seq,
      nonce: seq.toString(16).padStart(64, '0'),
      sentAt: GOLDEN_TICKET.issuedAt + 100,
      expiresAt: GOLDEN_TICKET.expiresAt,
      sessionScopeDigest: phase.sessionScopeDigest,
      signalingBindingDigest: phase.signalingBindingDigest,
      reason: 'normal',
    }, { ciphertextByteLength: 8_192 });
    assert.equal(res.ok, true);
  }
  assert.equal(quotaTracker.stats.totalCiphertextBytes, MAX_SIGNALING_TOTAL_CIPHERTEXT_BYTES);
  const overflow = quotaTracker.recordInbound({
    v: 1,
    type: 'close',
    p2pSessionId: GOLDEN_TICKET.p2pSessionId,
    senderRole: 'gateway',
    seq: MAX_SIGNALING_ENVELOPES + 1,
    nonce: 'f'.repeat(64),
    sentAt: GOLDEN_TICKET.issuedAt + 100,
    expiresAt: GOLDEN_TICKET.expiresAt,
    sessionScopeDigest: phase.sessionScopeDigest,
    signalingBindingDigest: phase.signalingBindingDigest,
    reason: 'normal',
  }, { ciphertextByteLength: 1 });
  assert.equal(overflow.ok, false);
  if (!overflow.ok) assert.equal(overflow.code, 'signaling_quota');
  // Reject frame delivered to inbound tracker surfaces cleanly.
  const rej = quotaTracker.recordInboundFrame(
    encodeRelayP2pSignalingReject('gateway', RelayP2pSignalingRejectCode.QuotaExceeded),
    () => ({}),
  );
  assert.deepEqual(rej, { kind: 'reject', role: 'gateway', code: RelayP2pSignalingRejectCode.QuotaExceeded });
});

test('diagnostics buffer strictly allowlists fields and drops IPs, SDP, tokens, SSIDs, URLs, paths, keys, and extra fields', () => {
  const buffer = new P2pDiagnosticsBuffer(12);
  const poisonedInput = {
    at: 1_800_000_000_000,
    event: 'attempt_failed',
    candidateState: 'complete',
    iceState: 'failed',
    authState: 'not_started',
    qualityState: 'not_started',
    switchState: 'blocked',
    effectivePath: 'relay',
    reason: 'direct_unavailable',
    code: '192.168.1.42:51820 Bearer sk-secret',
    attemptSequence: 2,
    rttBucket: '20_50ms',
    throughputBucket: '1m_5m',
    retryable: true,
    ip: '192.168.1.42',
    ipv6: '2001:db8::1',
    port: 51820,
    ssid: 'Corp-WiFi-5G',
    token: 'eyJhbGciOiJIUzI1NiJ9.secret',
    sdp: 'v=0\r\na=ice-pwd:supersecreticepwd1234',
    candidate: 'candidate:1 1 udp 2122260223 192.168.1.42 51820 typ host',
    icePassword: 'supersecreticepwd1234',
    key: 'deadbeefcafebabe',
    prompt: 'read private diary',
    url: 'https://relay.internal.example/route',
    path: 'C:\\Users\\secret\\file.txt',
  };
  const sanitized = sanitizeDiagnosticInput(poisonedInput);
  assert.ok(sanitized);
  assert.equal(sanitized.code, 'unknown_error');
  buffer.record(poisonedInput);
  const serialized = JSON.stringify(buffer.snapshot());
  for (const forbidden of [
    '192.168.1.42',
    '2001:db8::1',
    '51820',
    'Corp-WiFi-5G',
    'eyJhbGciOiJIUzI1NiJ9',
    'supersecreticepwd1234',
    'candidate:1',
    'deadbeefcafebabe',
    'read private diary',
    'https://relay.internal.example',
    'Users',
    'sk-secret',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `leaked ${forbidden}`);
  }
  assert.deepEqual(Object.keys(sanitized).sort(), [
    'at',
    'attemptSequence',
    'authState',
    'candidateState',
    'code',
    'effectivePath',
    'event',
    'iceState',
    'qualityState',
    'reason',
    'retryable',
    'rttBucket',
    'switchState',
    'throughputBucket',
  ]);

  // Bounded ring buffer evicts oldest entries.
  for (let i = 0; i < 20; i += 1) {
    buffer.record({ ...poisonedInput, at: 1_800_000_000_000 + i, code: 'ice_failed' });
  }
  assert.equal(buffer.snapshot().length, 12);

  // Reject non-plain prototypes and prevent getter TOCTOU swaps between check and copy.
  class CustomEntry {
    at = 1_800_000_000_000;
    attemptSequence = 1;
    event = 'attempt_failed';
    candidateState = 'complete';
    iceState = 'failed';
    authState = 'not_started';
    qualityState = 'not_started';
    switchState = 'blocked';
    effectivePath = 'relay';
  }
  assert.equal(sanitizeDiagnosticInput(new CustomEntry()), null);

  let eventReads = 0;
  const toctou = {
    at: 1_800_000_000_000,
    attemptSequence: 1,
    get event() {
      eventReads += 1;
      return eventReads === 1 ? 'attempt_failed' : '192.168.1.42:51820';
    },
    candidateState: 'complete',
    iceState: 'failed',
    authState: 'not_started',
    qualityState: 'not_started',
    switchState: 'blocked',
    effectivePath: 'relay',
    reason: 'direct_unavailable',
    code: 'ice_failed',
    rttBucket: 'none',
    throughputBucket: 'none',
    retryable: true,
  };
  const captured = sanitizeDiagnosticInput(toctou);
  assert.equal(eventReads, 1);
  assert.equal(captured?.event, 'attempt_failed');
});

test('review regressions: relayLost cleanup, direct stale fallback, noise timer, handoff guards, policy rollback, signaling pinning', async () => {
  // #1: onRelayLost cancels active handle, falls back direct, and poisons cleanup if cancel throws.
  let fallbacks = 0;
  const lost = makeHarness({
    handoffCoordinator: {
      enabled: true,
      async prepare() { return { ok: true, connectionEpoch: 'p2p-1', prepareToken: 'tok-1' }; },
      async commit() { return { ok: true, connectionEpoch: 'p2p-1' }; },
      async rollback() {},
      async fallbackToRelay() { fallbacks += 1; },
    },
    onCancel: async () => { throw new Error('cancel boom'); },
  });
  lost.controller.onRelayReady(makeRelayContext());
  await lost.timers.flush(0);
  const ls = lost.starts[0]!;
  advanceToAuthenticated(ls);
  for (let i = 0; i < 3; i += 1) {
    lost.timers.now += 5_000;
    ls.callbacks.onQualityPair(ls.attemptId, makeReportPair({ windowIndex: i, now: lost.timers.now }));
  }
  await lost.timers.flush(0);
  assert.equal(lost.controller.getSnapshot().effectivePath, 'direct');
  lost.controller.onRelayLost();
  assert.equal(ls.signal.aborted, true);
  await lost.timers.flush(0);
  assert.equal(lost.cancelled.length, 1);
  assert.equal(fallbacks, 1);
  assert.equal(lost.controller.getSnapshot().stayOnRelayReason, 'cleanup_blocked');
  await lost.controller.dispose();

  // #2: stale quality window while direct immediately falls back without retry.
  let staleFallbacks = 0;
  const stale = makeHarness({
    handoffCoordinator: {
      enabled: true,
      async prepare() { return { ok: true, connectionEpoch: 'p2p-s', prepareToken: 'tok-s' }; },
      async commit() { return { ok: true, connectionEpoch: 'p2p-s' }; },
      async rollback() {},
      async fallbackToRelay() { staleFallbacks += 1; },
    },
  });
  stale.controller.onRelayReady(makeRelayContext());
  await stale.timers.flush(0);
  const ss = stale.starts[0]!;
  advanceToAuthenticated(ss);
  for (let i = 0; i < 3; i += 1) {
    stale.timers.now += 5_000;
    ss.callbacks.onQualityPair(ss.attemptId, makeReportPair({ windowIndex: i, now: stale.timers.now }));
  }
  await stale.timers.flush(0);
  assert.equal(stale.controller.getSnapshot().effectivePath, 'direct');
  stale.timers.now += 60_000;
  ss.callbacks.onQualityPair(ss.attemptId, makeReportPair({ windowIndex: 3, now: stale.timers.now - 30_000 }));
  await stale.timers.flush(60_000);
  assert.equal(staleFallbacks, 1);
  assert.equal(stale.controller.getSnapshot().effectivePath, 'relay');
  assert.equal(stale.controller.getSnapshot().switchState, 'fallback_only');
  assert.equal(stale.startCalls, 1);
  await stale.controller.dispose();

  // #3: iceState=connected starts 5s Noise timer immediately and repeated handshaking does not extend it.
  const noise = makeHarness();
  noise.controller.onRelayReady(makeRelayContext());
  await noise.timers.flush(0);
  const ns = noise.starts[0]!;
  ns.callbacks.onCandidateState(ns.attemptId, 'complete');
  ns.callbacks.onIceState(ns.attemptId, 'checking');
  await noise.timers.flush(2_000);
  ns.callbacks.onIceState(ns.attemptId, 'checking');
  ns.callbacks.onIceState(ns.attemptId, 'connected');
  await noise.timers.flush(3_000);
  ns.callbacks.onAuthState(ns.attemptId, 'handshaking');
  await noise.timers.flush(1_999);
  assert.equal(noise.controller.getSnapshot().attemptId, ns.attemptId);
  await noise.timers.flush(1);
  assert.equal(noise.controller.getSnapshot().attemptId, null);
  await noise.controller.dispose();

  // #4: duplicate/rejected quality window after passed while relay does NOT call prepare().
  let prepareCalls = 0;
  const dupQ = makeHarness({
    handoffCoordinator: {
      enabled: true,
      async prepare() { prepareCalls += 1; return { ok: false, reason: 'direct_unavailable' }; },
      async commit() { return { ok: true, connectionEpoch: 'x' }; },
      async rollback() {},
      async fallbackToRelay() {},
    },
  });
  dupQ.controller.onRelayReady(makeRelayContext());
  await dupQ.timers.flush(0);
  const dq = dupQ.starts[0]!;
  advanceToAuthenticated(dq);
  for (let i = 0; i < 3; i += 1) {
    dupQ.timers.now += 5_000;
    dq.callbacks.onQualityPair(dq.attemptId, makeReportPair({ windowIndex: i, now: dupQ.timers.now }));
  }
  await dupQ.timers.flush(0);
  assert.equal(prepareCalls, 1);
  dq.callbacks.onQualityPair(dq.attemptId, makeReportPair({ windowIndex: 2, now: dupQ.timers.now }));
  await dupQ.timers.flush(0);
  assert.equal(prepareCalls, 1);
  await dupQ.controller.dispose();

  // #5: regression guards, onAuthState('not_started'), and lowercase hex digest check.
  const reg = makeHarness();
  reg.controller.onRelayReady(makeRelayContext());
  await reg.timers.flush(0);
  const rs = reg.starts[0]!;
  rs.callbacks.onCandidateState(rs.attemptId, 'complete');
  rs.callbacks.onCandidateState(rs.attemptId, 'gathering');
  assert.equal(reg.controller.getSnapshot().candidateState, 'complete');
  rs.callbacks.onIceState(rs.attemptId, 'connected');
  rs.callbacks.onIceState(rs.attemptId, 'checking');
  assert.equal(reg.controller.getSnapshot().iceState, 'connected');
  rs.callbacks.onAuthState(rs.attemptId, 'not_started');
  assert.equal(reg.controller.getSnapshot().authState, 'not_started');
  rs.callbacks.onAuthState(rs.attemptId, 'authenticated', { p2pBindingDigest: 'B'.repeat(64) });
  await reg.timers.flush(0);
  assert.equal(reg.controller.getSnapshot().attemptId, null);
  await reg.controller.dispose();

  const authMismatch = makeHarness();
  authMismatch.controller.onRelayReady(makeRelayContext());
  await authMismatch.timers.flush(0);
  const am = authMismatch.starts[0]!;
  advanceToAuthenticated(am);
  am.callbacks.onAuthState(am.attemptId, 'not_started');
  assert.equal(authMismatch.controller.getSnapshot().authState, 'authenticated');
  am.callbacks.onAuthState(am.attemptId, 'authenticated', { p2pBindingDigest: 'e'.repeat(64) });
  await authMismatch.timers.flush(0);
  assert.equal(authMismatch.controller.getSnapshot().attemptId, null);
  await authMismatch.controller.dispose();

  // #6: post-degrade fallback respects >= 30s quality cooldown and then resumes auto-retry.
  const deg = makeHarness({
    policy: makeAttemptPolicy(1_800_000_000_000, { expiresAt: 1_800_003_600_000 }),
    handoffCoordinator: {
      enabled: true,
      async prepare() { return { ok: true, connectionEpoch: 'p2p-d', prepareToken: 'tok-d' }; },
      async commit() { return { ok: true, connectionEpoch: 'p2p-d' }; },
      async rollback() {},
      async fallbackToRelay() {},
    },
  });
  deg.controller.onRelayReady(makeRelayContext());
  await deg.timers.flush(0);
  const ds = deg.starts[0]!;
  advanceToAuthenticated(ds);
  for (let i = 0; i < 3; i += 1) {
    deg.timers.now += 5_000;
    ds.callbacks.onQualityPair(ds.attemptId, makeReportPair({ windowIndex: i, now: deg.timers.now }));
  }
  await deg.timers.flush(0);
  for (let i = 0; i < 3; i += 1) {
    deg.timers.now += 5_000;
    ds.callbacks.onQualityPair(ds.attemptId, makeReportPair({
      windowIndex: 3 + i, now: deg.timers.now,
      directRttP50Micros: 250_000, directRttP95Micros: 350_000, directThroughput: 100_000,
    }));
  }
  await deg.timers.flush(0);
  assert.equal(deg.startCalls, 1);
  await deg.timers.flush(MIN_RETRY_COOLDOWN_MS - 1);
  assert.equal(deg.startCalls, 1);
  await deg.timers.flush(1);
  assert.equal(deg.startCalls, 2);
  await deg.controller.dispose();

  // #7: poisonCleanup aborts & calls fallbackToRelay when direct.
  let poisonFallback = 0;
  const pz = makeHarness({
    handoffCoordinator: {
      enabled: true,
      async prepare() { return { ok: true, connectionEpoch: 'p2p-p', prepareToken: 'tok-p' }; },
      async commit() { return { ok: true, connectionEpoch: 'p2p-p' }; },
      async rollback() {},
      async fallbackToRelay() { poisonFallback += 1; },
    },
  });
  pz.controller.onRelayReady(makeRelayContext());
  await pz.timers.flush(0);
  const ps = pz.starts[0]!;
  advanceToAuthenticated(ps);
  for (let i = 0; i < 3; i += 1) {
    pz.timers.now += 5_000;
    ps.callbacks.onQualityPair(ps.attemptId, makeReportPair({ windowIndex: i, now: pz.timers.now }));
  }
  await pz.timers.flush(0);
  ps.callbacks.onClosed(ps.attemptId, { cleanup: 'failed' });
  await pz.timers.flush(0);
  assert.equal(ps.signal.aborted, true);
  assert.equal(poisonFallback, 1);
  assert.equal(pz.controller.getSnapshot().stayOnRelayReason, 'cleanup_blocked');
  await pz.controller.dispose();

  // #7b: late-startAttempt handle whose cancel throws poisons cleanup and publishes snapshot.
  let releaseLateStart!: () => void;
  const lateCancelGate = new Promise<void>((resolve) => { releaseLateStart = resolve; });
  const lateSnapshots: P2pPathStatusSnapshot[] = [];
  const lateTimers = new FakeTimers();
  const lateCtrl = new P2pPathController({
    timers: lateTimers,
    now: () => lateTimers.now,
    policy: makeAttemptPolicy(lateTimers.now),
    checkCapability: async () => ({ available: true }),
    requestTicket: async () => ({ p2pSessionId: SESSION_ID }),
    startAttempt: async (input) => {
      await lateCancelGate;
      return {
        attemptId: input.attemptId,
        ticketSessionId: SESSION_ID,
        cancel: async () => { throw new Error('late cancel boom'); },
        close: async () => {},
      };
    },
    onStateChange: (s) => lateSnapshots.push(s),
  });
  lateCtrl.onRelayReady(makeRelayContext());
  await lateTimers.flush(0);
  lateCtrl.onAppBackgrounded();
  releaseLateStart();
  await lateTimers.flush(0);
  assert.equal(lateCtrl.getSnapshot().stayOnRelayReason, 'cleanup_blocked');
  assert.equal(lateSnapshots[lateSnapshots.length - 1]?.stayOnRelayReason, 'cleanup_blocked');
  await lateCtrl.dispose();

  // #8: post-prepare abort passes prepareToken and re-checks canContinue after barrier and committing.
  const { runP2pHandoffSequence } = await import('../src/transport/routes/p2pHandoffContract');
  for (const abortPhase of ['barrier', 'committing'] as const) {
    let valid = true;
    const seqTokens: (string | undefined)[] = [];
    let seqCommits = 0;
    const seqOut = await runP2pHandoffSequence({
      coordinator: {
        enabled: true,
        async prepare() { return { ok: true, connectionEpoch: 'e', prepareToken: `tok-${abortPhase}` }; },
        async commit() { seqCommits += 1; return { ok: true, connectionEpoch: 'e' }; },
        async rollback(input) { seqTokens.push(input.prepareToken); },
        async fallbackToRelay() {},
      },
      timers: new FakeTimers(),
      attemptId: 'a-1',
      p2pSessionId: SESSION_ID,
      routeGeneration: 1,
      p2pBindingDigest: BINDING_HEX,
      relayConnectionEpoch: 'r-1',
      signal: new AbortController().signal,
      prepareTimeoutMs: 5_000,
      commitTimeoutMs: 5_000,
      canContinue: () => valid,
      onSwitchPhase: (phase) => { if (phase === abortPhase) valid = false; },
    });
    assert.equal(seqOut.status, 'aborted', abortPhase);
    assert.equal(seqCommits, 0, abortPhase);
    assert.deepEqual(seqTokens, [`tok-${abortPhase}`], abortPhase);
  }

  // Note: relayHealthy flip triggers authority change cancellation.
  const { relayContextAuthorityChanged } = await import('../src/transport/routes/p2pPathGuards');
  assert.equal(
    relayContextAuthorityChanged(makeRelayContext({ relayHealthy: true }), makeRelayContext({ relayHealthy: false })),
    true,
  );

  // #9: setPolicy rejects revision rollback at same killGeneration and ignores invalid/expired killGeneration bumps.
  const pol = makeHarness({ policy: makeAttemptPolicy(1_800_000_000_000, { policyRevision: 5, killGeneration: 1 }) });
  pol.controller.setPolicy(makeAttemptPolicy(pol.timers.now, { policyRevision: 4, killGeneration: 1 }));
  assert.equal(pol.controller.getSnapshot().policyRevision, 5);
  pol.controller.setPolicy({
    ...makeAttemptPolicy(pol.timers.now, { policyRevision: 6, killGeneration: 99 }),
    qualityPolicy: { invalid: true },
  });
  assert.equal(pol.controller.getSnapshot().killGeneration, 1);
  pol.controller.setPolicy(makeAttemptPolicy(pol.timers.now, {
    policyRevision: 7, killGeneration: 88, expiresAt: pol.timers.now - 1,
  }));
  assert.equal(pol.controller.getSnapshot().killGeneration, 1);
  // Fail-closed when allowedPlatforms / minProtocolVersion set and context omits them.
  assert.equal(parseAttemptPolicy(makeAttemptPolicy(pol.timers.now, { allowedPlatforms: ['ios'] }), { now: pol.timers.now }).ok, false);
  assert.equal(parseAttemptPolicy(makeAttemptPolicy(pol.timers.now, { minProtocolVersion: 2 }), { now: pol.timers.now }).ok, false);
  await pol.controller.dispose();

  // #9b: valid policy_disabled with higher killGeneration advances floor and rejects older enabled policies.
  const dis = makeHarness({ policy: makeAttemptPolicy(1_800_000_000_000, { policyRevision: 1, killGeneration: 1 }) });
  dis.controller.onRelayReady(makeRelayContext());
  await dis.timers.flush(0);
  assert.equal(dis.startCalls, 1);
  dis.controller.setPolicy(makeAttemptPolicy(dis.timers.now, { enabled: false, policyRevision: 2, killGeneration: 2 }));
  await dis.timers.flush(0);
  assert.equal(dis.controller.getSnapshot().killGeneration, 2);
  assert.equal(dis.controller.getSnapshot().policyRevision, null);
  assert.equal(dis.controller.getSnapshot().stayOnRelayReason, 'policy_disabled');
  // Cached lower killGeneration and same-generation older policyRevision are both rejected.
  dis.controller.setPolicy(makeAttemptPolicy(dis.timers.now, { enabled: true, policyRevision: 1, killGeneration: 1 }));
  assert.equal(dis.controller.getSnapshot().policyRevision, null);
  dis.controller.setPolicy(makeAttemptPolicy(dis.timers.now, { enabled: true, policyRevision: 1, killGeneration: 2 }));
  assert.equal(dis.controller.getSnapshot().policyRevision, null);
  // Malformed or expired envelopes with kill=999 still do NOT advance killGeneration.
  dis.controller.setPolicy({ ...makeAttemptPolicy(dis.timers.now, { policyRevision: 9, killGeneration: 999 }), qualityPolicy: { invalid: true } });
  dis.controller.setPolicy(makeAttemptPolicy(dis.timers.now, { policyRevision: 9, killGeneration: 999, expiresAt: dis.timers.now - 1 }));
  assert.equal(dis.controller.getSnapshot().killGeneration, 2);
  // Fresh strictly higher generation is accepted and aborts cleanly on future killAdvance.
  dis.controller.setPolicy(makeAttemptPolicy(dis.timers.now, { enabled: true, policyRevision: 3, killGeneration: 3 }));
  await dis.timers.flush(0);
  assert.equal(dis.controller.getSnapshot().policyRevision, 3);
  assert.equal(dis.controller.getSnapshot().killGeneration, 3);
  assert.equal(dis.startCalls, 2);
  // Same policyRevision with strictly higher killGeneration aborts active attempt.
  dis.controller.setPolicy(makeAttemptPolicy(dis.timers.now, { enabled: true, policyRevision: 3, killGeneration: 4 }));
  await dis.timers.flush(0);
  assert.equal(dis.controller.getSnapshot().killGeneration, 4);
  assert.equal(dis.startCalls, 3);
  await dis.controller.dispose();

  // #9c: stale disabled envelope with lower killGeneration must not clear a newer active policy.
  const staleDis = makeHarness({ policy: makeAttemptPolicy(1_800_000_000_000, { enabled: true, policyRevision: 1, killGeneration: 2 }) });
  staleDis.controller.setPolicy(makeAttemptPolicy(staleDis.timers.now, { enabled: false, policyRevision: 1, killGeneration: 1 }));
  assert.equal(staleDis.controller.getSnapshot().policyRevision, 1);
  assert.equal(staleDis.controller.getSnapshot().killGeneration, 2);
  await staleDis.controller.dispose();

  // #10b: duplicate onIceState('connected') after authenticated must NOT re-arm Noise timer on relay or direct.
  const dupIceRelay = makeHarness();
  dupIceRelay.controller.onRelayReady(makeRelayContext());
  await dupIceRelay.timers.flush(0);
  const dir = dupIceRelay.starts[0]!;
  advanceToAuthenticated(dir);
  dir.callbacks.onIceState(dir.attemptId, 'connected');
  await dupIceRelay.timers.flush(15_000);
  assert.equal(dupIceRelay.controller.getSnapshot().attemptId, dir.attemptId);
  assert.equal(dupIceRelay.controller.getSnapshot().authState, 'authenticated');
  assert.equal(dupIceRelay.controller.getSnapshot().diagnostics.some((d) => d.code === 'noise_timeout'), false);
  await dupIceRelay.controller.dispose();

  const dupIceDirect = makeHarness({
    handoffCoordinator: {
      enabled: true,
      async prepare() { return { ok: true, connectionEpoch: 'p2p-dup', prepareToken: 'tok-dup' }; },
      async commit() { return { ok: true, connectionEpoch: 'p2p-dup' }; },
      async rollback() {},
      async fallbackToRelay() {},
    },
  });
  dupIceDirect.controller.onRelayReady(makeRelayContext());
  await dupIceDirect.timers.flush(0);
  const did = dupIceDirect.starts[0]!;
  advanceToAuthenticated(did);
  for (let i = 0; i < 3; i += 1) {
    dupIceDirect.timers.now += 5_000;
    did.callbacks.onQualityPair(did.attemptId, makeReportPair({ windowIndex: i, now: dupIceDirect.timers.now }));
  }
  await dupIceDirect.timers.flush(0);
  assert.equal(dupIceDirect.controller.getSnapshot().effectivePath, 'direct');
  did.callbacks.onIceState(did.attemptId, 'connected');
  await dupIceDirect.timers.flush(15_000);
  assert.equal(dupIceDirect.controller.getSnapshot().effectivePath, 'direct');
  assert.equal(dupIceDirect.controller.getSnapshot().authState, 'authenticated');
  assert.equal(dupIceDirect.controller.getSnapshot().diagnostics.some((d) => d.code === 'noise_timeout'), false);
  await dupIceDirect.controller.dispose();

  // #11: roleToByte rejects invalid roles; tracker pins p2pSessionId without verification.
  assert.throws(() => encodeRelayP2pSignalingEnvelope('relay' as never, new Uint8Array([1])), RangeError);
  assert.throws(() => encodeRelayP2pSignalingReject('relay' as never, RelayP2pSignalingRejectCode.InvalidFrame), RangeError);
  const pinTracker = new P2pRelaySignalingSessionTracker();
  const phase = createSignalingPhaseBindingMaterial(GOLDEN_TICKET, GOLDEN_OFFER, sha256Bytes);
  assert.equal(pinTracker.recordInbound({
    v: 1, type: 'close', p2pSessionId: GOLDEN_TICKET.p2pSessionId, senderRole: 'gateway', seq: 1,
    nonce: 'a'.repeat(64), sentAt: GOLDEN_TICKET.issuedAt + 100, expiresAt: GOLDEN_TICKET.expiresAt,
    sessionScopeDigest: phase.sessionScopeDigest, signalingBindingDigest: phase.signalingBindingDigest, reason: 'normal',
  }).ok, true);
  const wrongSession = pinTracker.recordInbound({
    v: 1, type: 'close', p2pSessionId: '22222222-2222-4222-8222-222222222222', senderRole: 'gateway', seq: 2,
    nonce: 'b'.repeat(64), sentAt: GOLDEN_TICKET.issuedAt + 100, expiresAt: GOLDEN_TICKET.expiresAt,
    sessionScopeDigest: phase.sessionScopeDigest, signalingBindingDigest: phase.signalingBindingDigest, reason: 'normal',
  });
  assert.deepEqual(wrongSession, { ok: false, code: 'signaling_invalid' });
});
