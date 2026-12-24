import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import test from 'node:test';
import {
  MIN_DEGRADE_WINDOWS,
  MIN_PASS_WINDOWS,
  MIN_RETRY_COOLDOWN_MS,
  P2P_QUALITY_POLICY_VERSION,
  P2P_QUALITY_PROBE_VERSION,
  P2P_WIRE_VERSION,
  type QualityPolicy,
  type QualityReport,
} from '@sovrel/p2p-transport';
import {
  P2pAggregatedDiagnosticsStore,
  parseAggregatedDiagnosticsReport,
} from '../../relay/src/p2p/aggregatedDiagnostics';
import {
  P2pRolloutPolicyStore,
  canonicalRolloutJsonBytes as relayCanonicalJsonBytes,
  computeCohortHashHex,
  encodeP2pRolloutPolicyPreimage as relayEncodePreimage,
  signP2pRolloutPolicy,
  type P2pRolloutPolicyBody,
} from '../../relay/src/p2p/rolloutPolicy';
import {
  createOperationRecoveryJournal,
  type NewRecoveryJournalEntry,
} from '../src/features/recovery/operationJournal';
import type { SecureKeyValueStore } from '../src/security/secureKeyValueStore';
import { P2pDiagnosticsBuffer } from '../src/transport/routes/p2pDiagnostics';
import {
  P2pDiagnosticsSender,
  alignBucketStartUtcMs,
  buildAggregatedDiagnosticsReports,
  coarsenAppVersion,
} from '../src/transport/routes/p2pDiagnosticsSender';
import type {
  P2pHandoffAuthorityState,
  P2pProtocolSessionCommitInput,
  P2pProtocolSessionHandle,
  P2pSessionRole,
} from '../src/transport/routes/p2pHandoffTypes';
import { P2pPathController } from '../src/transport/routes/p2pPathController';
import { decidePolicyUpdate } from '../src/transport/routes/p2pPathGuards';
import type {
  P2pAttemptHandleContract,
  P2pPathTimers,
  P2pRelayContext,
  P2pStartAttemptInput,
} from '../src/transport/routes/p2pPathTypes';
import {
  P2pRolloutClient,
  canonicalRolloutJsonBytes as mobileCanonicalJsonBytes,
  encodeP2pRolloutPolicyPreimage as mobileEncodePreimage,
  parseP2pRolloutPolicyEnvelope,
  type P2pRolloutClientTarget,
} from '../src/transport/routes/p2pRolloutClient';
import {
  P2pSafeHandoffCoordinator,
  createJournalWriteFenceLedger,
} from '../src/transport/routes/p2pSafeHandoff';
import { GOLDEN_TICKET, sha256Bytes } from './p2p-test-fixtures';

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
      for (let k = 0; k < 12; k += 1) await Promise.resolve();
    }
    this.now = target;
    for (let k = 0; k < 12; k += 1) await Promise.resolve();
  }
}

class MemorySecureStore implements SecureKeyValueStore {
  readonly data = new Map<string, string>();
  async getItem(key: string): Promise<string | null> { return this.data.get(key) ?? null; }
  async setItem(key: string, value: string): Promise<void> { this.data.set(key, value); }
  async deleteItem(key: string): Promise<void> { this.data.delete(key); }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function drainMicrotasks(rounds = 32): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

async function waitForCondition(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${label}`);
}

const SALT = '0123456789abcdef0123456789abcdef';
const CAP_DIGEST = 'a'.repeat(64);
const BINDING_DIGEST = 'b'.repeat(64);
const NET_DIGEST = 'c'.repeat(64);
const FINGERPRINT_HEX = 'e'.repeat(64);
const SESSION_ID = GOLDEN_TICKET.p2pSessionId;
const OP_1 = '11111111-1111-4111-8111-111111111111';
const OP_2 = '22222222-2222-4222-8222-222222222222';
const RECOVERY_SCOPE = { gatewayId: 'gw-471', deviceId: 'dev-471', userScope: 'user-471' } as const;
const ED25519_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

function makeKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPublicKey = new Uint8Array(spki.subarray(spki.length - 32));
  return { publicKey, privateKey, rawPublicKey };
}

function verifyEd25519(publicKey: Uint8Array, preimage: Uint8Array, signature: Uint8Array): boolean {
  const spki = new Uint8Array(ED25519_SPKI_PREFIX.length + publicKey.byteLength);
  spki.set(ED25519_SPKI_PREFIX, 0);
  spki.set(publicKey, ED25519_SPKI_PREFIX.length);
  const keyObj = createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' });
  return cryptoVerify(null, preimage, keyObj, signature);
}

function sha256Cohort(salt: string, cohortSeed: string): string {
  return createHash('sha256')
    .update('sovrel-p2p-cohort-v1\0', 'utf8')
    .update(salt, 'utf8')
    .update('\0', 'utf8')
    .update(cohortSeed, 'utf8')
    .digest('hex');
}

function makeQualityPolicy(policyRevision = 1, killGeneration = 0): QualityPolicy {
  return {
    v: P2P_WIRE_VERSION,
    policyVersion: P2P_QUALITY_POLICY_VERSION,
    policyRevision,
    killGeneration,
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
  };
}

function makeBody(now: number, overrides: Partial<P2pRolloutPolicyBody> = {}): P2pRolloutPolicyBody {
  const policyRevision = overrides.policyRevision ?? 1;
  const killGeneration = overrides.killGeneration ?? 0;
  return {
    policyRevision,
    killGeneration,
    enabled: true,
    remoteDisabled: false,
    issuedAt: now - 1_000,
    expiresAt: now + 3_600_000,
    supportedProtocolVersions: ['mobile-protocol-v1'],
    rolloutPercent: 100,
    cohortSalt: SALT,
    allowedPlatforms: ['ios', 'android'],
    disabledPlatforms: [],
    minAppVersion: '1.2.0',
    disabledAppVersions: [],
    disabledNetworkClasses: [],
    disabledCohortHashes: [],
    qualityPolicy: makeQualityPolicy(policyRevision, killGeneration),
    ...overrides,
  };
}

function makeTarget(overrides: Partial<P2pRolloutClientTarget> = {}): P2pRolloutClientTarget {
  return {
    platform: 'android',
    appVersion: '1.2.3',
    protocolVersion: 'mobile-protocol-v1',
    networkClass: 'wifi',
    cohortSeed: 'mobile-device-seed-471',
    deviceRevoked: false,
    leaseValid: true,
    protocolCompatible: true,
    ...overrides,
  };
}

function makeRelayContext(): P2pRelayContext {
  return {
    routeKind: 'relay',
    strictRoutePreference: 'auto',
    gatewayId: 'gw-471',
    deviceId: 'dev-471',
    gatewayKeyEpoch: 1,
    deviceKeyEpoch: 1,
    grantRevision: 1,
    routeGeneration: 1,
    capabilitySetDigest: CAP_DIGEST,
    protocolVersion: 1,
    platform: 'android',
    relayHealthy: true,
    connectionEpoch: 'relay-epoch-1',
  };
}

function makeJournalEntry(operationId: string, recordedAt: number): NewRecoveryJournalEntry {
  return {
    domain: 'composer',
    operationId,
    method: 'prompt.send',
    targetId: 'chat-1',
    fingerprint: FINGERPRINT_HEX,
    phase: 'dispatch',
    promptId: null,
    promptOperationIds: [],
    createOperationId: null,
    chatId: 'chat-1',
    attemptId: null,
    recordedAt,
  };
}

interface FakeSession extends P2pProtocolSessionHandle {
  closedCount: number;
  writes: string[];
  statusQueries: string[];
  writeImpl?: (args: { operationId: string; payload: Uint8Array }) => Promise<{ status: 'accepted' | 'rejected' }>;
}

function makeSession(input: {
  sessionId: string;
  role: P2pSessionRole;
  connectionEpoch: string;
  commitConnectionEpoch: number;
}): FakeSession {
  const session: FakeSession = {
    sessionId: input.sessionId,
    role: input.role,
    connectionEpoch: input.connectionEpoch,
    commitConnectionEpoch: input.commitConnectionEpoch,
    routeGeneration: 1,
    protocolVersion: 1,
    capabilitySetDigest: CAP_DIGEST,
    limits: Object.freeze({ maxLogicalMessageBytes: 524_288 }),
    closedCount: 0,
    writes: [],
    statusQueries: [],
    async shadowResync() {
      return { cursor: `cursor-${input.connectionEpoch}`, capabilitySetDigest: CAP_DIGEST };
    },
    async sendCommit(args: P2pProtocolSessionCommitInput) {
      return { confirmed: true, commitTokenDigest: args.commitTokenDigest };
    },
    async sendBusinessWrite(args) {
      session.writes.push(args.operationId);
      if (session.writeImpl) return session.writeImpl(args);
      return { status: 'accepted' };
    },
    async sendOperationStatusQuery(args) {
      session.statusQueries.push(args.operationId);
      return { status: 'outcome_unknown' };
    },
    async closeWithResult() {
      session.closedCount += 1;
      return { ok: true };
    },
  };
  return session;
}

function makeQualityPair(now: number, windowIndex: number, policyRevision: number, killGeneration: number) {
  const base: Omit<QualityReport, 'path' | 'rttP50Micros' | 'rttP95Micros' | 'throughputBytesPerSecond'> = {
    v: P2P_WIRE_VERSION,
    policyVersion: P2P_QUALITY_POLICY_VERSION,
    policyRevision,
    killGeneration,
    routeGeneration: 1,
    p2pSessionId: SESSION_ID,
    p2pBindingDigest: BINDING_DIGEST,
    windowIndex,
    comparedNetworkStateDigest: NET_DIGEST,
    probeVersion: P2P_QUALITY_PROBE_VERSION,
    windowStartedAt: now - 5_000,
    windowEndedAt: now,
    completeWindow: true,
    validSamples: 10,
    failedSamples: 0,
    timeoutSamples: 0,
  };
  return {
    now,
    relay: { ...base, path: 'relay' as const, rttP50Micros: 100_000, rttP95Micros: 140_000, throughputBytesPerSecond: 1_000_000 },
    direct: { ...base, path: 'direct' as const, rttP50Micros: 30_000, rttP95Micros: 45_000, throughputBytesPerSecond: 3_000_000 },
  };
}

function setupIntegratedStack(options: {
  kp: ReturnType<typeof makeKeyPair>;
  trustedKeys?: ReadonlyMap<number, Uint8Array>;
  plannedDrainTimeoutMs?: number;
}) {
  const timers = new FakeTimers();
  const store = new MemorySecureStore();
  const journal = createOperationRecoveryJournal(RECOVERY_SCOPE, { storage: store });
  const ledger = createJournalWriteFenceLedger(journal, {
    buildJournalEntry: (entry) => makeJournalEntry(entry.operationId, entry.dispatchedAt),
  });
  let epochSeq = 1;
  const initialRelay = makeSession({
    sessionId: 'relay-init',
    role: 'relay',
    connectionEpoch: 'relay-epoch-1',
    commitConnectionEpoch: epochSeq++,
  });
  const directSessions: FakeSession[] = [];
  const relaySessions: FakeSession[] = [initialRelay];
  const authority: P2pHandoffAuthorityState = {
    relayHealthy: true,
    routeGeneration: 1,
    grantRevision: 1,
    gatewayKeyEpoch: 1,
    deviceKeyEpoch: 1,
    capabilitySetDigest: CAP_DIGEST,
    policyRevision: 1,
    killGeneration: 0,
    leaseValid: true,
    revoked: false,
    strictRoutePreference: 'auto',
    failureCooldownActive: false,
  };
  const handoff = new P2pSafeHandoffCoordinator({
    initialRelaySession: initialRelay,
    sessionFactory: {
      async openStagedP2pSession(input) {
        const seq = epochSeq++;
        const s = makeSession({
          sessionId: `${input.p2pSessionId}-d-${seq}`,
          role: 'direct',
          connectionEpoch: `direct-epoch-${seq}`,
          commitConnectionEpoch: seq,
        });
        directSessions.push(s);
        return s;
      },
      async openFreshRelaySession() {
        const seq = epochSeq++;
        const s = makeSession({
          sessionId: `relay-fresh-${seq}`,
          role: 'relay',
          connectionEpoch: `relay-epoch-${seq}`,
          commitConnectionEpoch: seq,
        });
        relaySessions.push(s);
        return s;
      },
    },
    writeFenceLedger: ledger,
    getAuthority: () => authority,
    sha256: sha256Bytes,
    timers,
    now: () => timers.now,
    plannedDrainTimeoutMs: options.plannedDrainTimeoutMs ?? 5_000,
  });

  const cancelledReasons: string[] = [];
  let startCount = 0;
  let ticketCount = 0;
  let lastCallbacks: P2pStartAttemptInput['callbacks'] | null = null;
  let lastAttemptId: string | null = null;
  const controller = new P2pPathController({
    timers,
    now: () => timers.now,
    random: () => 0.5,
    handoffCoordinator: handoff,
    checkCapability: async () => ({ available: true }),
    requestTicket: async () => {
      ticketCount += 1;
      return { p2pSessionId: SESSION_ID };
    },
    startAttempt: async (input): Promise<P2pAttemptHandleContract> => {
      startCount += 1;
      lastCallbacks = input.callbacks;
      lastAttemptId = input.attemptId;
      return {
        attemptId: input.attemptId,
        ticketSessionId: SESSION_ID,
        async cancel(reason) { cancelledReasons.push(reason); },
        async close() {},
      };
    },
  });

  const client = new P2pRolloutClient({
    trustedPublicKeys: options.trustedKeys ?? new Map([[1, options.kp.rawPublicKey]]),
    verifyEd25519Signature: verifyEd25519,
    sha256Cohort,
    now: () => timers.now,
    pathController: controller,
    handoffCoordinator: handoff,
  });

  return {
    timers, store, journal, ledger, handoff, controller, client,
    directSessions, relaySessions, cancelledReasons,
    getStartCount: () => startCount,
    getTicketCount: () => ticketCount,
    getLastCallbacks: () => lastCallbacks,
    getLastAttemptId: () => lastAttemptId,
  };
}

test('byte-exact canonical JSON and preimage parity between Relay and Mobile', () => {
  const now = 1_800_000_000_000;
  const bodyA = makeBody(now, {
    qualityPolicy: { ...makeQualityPolicy(1, 0), extensions: { 'b.key': 'hello-世界', 'a.key': 0 } },
  });
  // Same keys inserted in reverse order must emit identical bytes on both sides.
  const bodyB: Record<string, unknown> = {};
  for (const key of Object.keys(bodyA).reverse()) {
    bodyB[key] = (bodyA as unknown as Record<string, unknown>)[key];
  }
  const relayCanonical = relayCanonicalJsonBytes(bodyA);
  const mobileCanonical = mobileCanonicalJsonBytes(bodyB);
  assert.deepEqual(mobileCanonical, relayCanonical);

  const relayPreimage = relayEncodePreimage(bodyA);
  const mobilePreimage = mobileEncodePreimage(bodyB as unknown as P2pRolloutPolicyBody);
  assert.deepEqual(mobilePreimage, relayPreimage);
});

test('1. missing, expired, future-dated, corrupted, tampered-signature, and unknown-version fail closed without raising killGeneration', async () => {
  const kp = makeKeyPair();
  const stack = setupIntegratedStack({ kp });
  stack.controller.onRelayReady(makeRelayContext());
  const signer = { signerKeyEpoch: 1, privateKey: kp.privateKey };
  const target = makeTarget();

  const cases: Array<[unknown, string]> = [
    [null, 'policy_missing'],
    [undefined, 'policy_missing'],
    [{ garbage: true }, 'policy_malformed'],
    [
      { ...signP2pRolloutPolicy(makeBody(stack.timers.now, { killGeneration: 50 }), signer), v: 2 },
      'policy_version_unsupported',
    ],
    [
      signP2pRolloutPolicy(
        makeBody(stack.timers.now, {
          killGeneration: 50,
          issuedAt: stack.timers.now - 10_000,
          expiresAt: stack.timers.now - 1,
        }),
        signer,
      ),
      'policy_expired',
    ],
    [
      signP2pRolloutPolicy(
        makeBody(stack.timers.now, {
          killGeneration: 50,
          issuedAt: stack.timers.now + 5_000,
          expiresAt: stack.timers.now + 65_000,
        }),
        signer,
      ),
      'policy_future_dated',
    ],
    [
      signP2pRolloutPolicy(makeBody(stack.timers.now, { killGeneration: 50 }), {
        signerKeyEpoch: 99,
        privateKey: kp.privateKey,
      }),
      'signer_unknown',
    ],
    [
      (() => {
        const valid = signP2pRolloutPolicy(makeBody(stack.timers.now, { killGeneration: 50 }), signer);
        return { ...valid, body: { ...valid.body, rolloutPercent: 42 } };
      })(),
      'signature_invalid',
    ],
  ];

  for (const [env, expectedReason] of cases) {
    const res = await stack.client.applyEnvelope(env, target);
    assert.equal(res.enabled, false);
    assert.equal(res.reason, expectedReason);
    assert.equal(stack.client.getState().highestKillGeneration, null);
    assert.equal(stack.controller.getSnapshot().effectivePath, 'relay');
  }
  await stack.timers.flush(60_000);
  assert.equal(stack.getTicketCount(), 0);
  await stack.controller.dispose();
});

test('2. remote disable during attempting suppresses gathering, retries, and switching with zero reconnect storm', async () => {
  const kp = makeKeyPair();
  const stack = setupIntegratedStack({ kp });
  const policyStore = new P2pRolloutPolicyStore();
  const signer = { signerKeyEpoch: 1, privateKey: kp.privateKey };

  stack.controller.onRelayReady(makeRelayContext());
  const enableEnv = policyStore.publish(makeBody(stack.timers.now, { policyRevision: 1, killGeneration: 0 }), signer);
  const enableRes = await stack.client.applyEnvelope(enableEnv, makeTarget());
  assert.equal(enableRes.enabled, true);

  await stack.timers.flush(0);
  assert.equal(stack.getTicketCount(), 1);
  assert.equal(stack.getStartCount(), 1);
  assert.equal(stack.controller.getSnapshot().effectivePath, 'relay');

  // Remote disable arrives mid-attempt
  const killEnv = policyStore.emergencyDisable({ nowMs: stack.timers.now }, signer);
  const killRes = await stack.client.applyEnvelope(killEnv, makeTarget());
  assert.equal(killRes.enabled, false);
  assert.equal(killRes.reason, 'remote_disabled');
  assert.deepEqual(stack.cancelledReasons, ['policy_changed']);

  // Advance well past retry/backoff windows: zero new tickets or attempts!
  await stack.timers.flush(600_000);
  assert.equal(stack.getTicketCount(), 1);
  assert.equal(stack.getStartCount(), 1);
  assert.equal(stack.controller.getSnapshot().effectivePath, 'relay');
  await stack.controller.dispose();
});

test('3a. remote disable during active Direct with in-flight write drains cleanly at safe write boundary', async () => {
  const kp = makeKeyPair();
  const stack = setupIntegratedStack({ kp });
  const policyStore = new P2pRolloutPolicyStore();
  const signer = { signerKeyEpoch: 1, privateKey: kp.privateKey };

  stack.controller.onRelayReady(makeRelayContext());
  await stack.client.applyEnvelope(policyStore.publish(makeBody(stack.timers.now), signer), makeTarget());
  await stack.timers.flush(0);

  const cb = stack.getLastCallbacks()!;
  const attemptId = stack.getLastAttemptId()!;
  cb.onCandidateState(attemptId, 'complete');
  cb.onIceState(attemptId, 'connected');
  cb.onAuthState(attemptId, 'authenticated', { p2pBindingDigest: BINDING_DIGEST, leaseValid: true });
  for (let i = 0; i < MIN_PASS_WINDOWS; i += 1) {
    cb.onQualityPair(attemptId, makeQualityPair(stack.timers.now + i * 5_000, i, 1, 0));
    await drainMicrotasks();
  }
  await waitForCondition(
    () => stack.controller.getSnapshot().effectivePath === 'direct' && stack.handoff.getSnapshot().phase === 'direct_active',
    'direct_active in 3a',
  );
  assert.equal(stack.controller.getSnapshot().effectivePath, 'direct');
  assert.equal(stack.handoff.getSnapshot().phase, 'direct_active');

  // Start an in-flight write on Direct
  const writeGate = deferred<{ status: 'accepted' | 'rejected' }>();
  const activeDirect = stack.directSessions[0]!;
  activeDirect.writeImpl = () => writeGate.promise;
  const writePromise = stack.handoff.dispatchWrite(OP_1, Uint8Array.from([1, 2, 3]));
  await waitForCondition(
    () => stack.handoff.getSnapshot().inFlightOperationIds.includes(OP_1),
    'OP_1 in flight',
  );
  assert.deepEqual(stack.handoff.getSnapshot().inFlightOperationIds, [OP_1]);

  // Trigger remote disable while write is in-flight: must drain cleanly, NOT force-switch mid-write!
  const killEnv = policyStore.emergencyDisable({ nowMs: stack.timers.now }, signer);
  let killResolved = false;
  const killPromise = stack.client.applyEnvelope(killEnv, makeTarget()).then((r) => {
    killResolved = true;
    return r;
  });
  await waitForCondition(
    () => stack.handoff.getSnapshot().phase === 'draining_to_relay',
    'draining_to_relay in 3a',
  );
  assert.equal(killResolved, false);
  assert.equal(stack.handoff.getSnapshot().phase, 'draining_to_relay');
  assert.equal(activeDirect.closedCount, 0);

  // Settle in-flight write cleanly; drain completes and switches back to Relay with zero outcome_unknown
  writeGate.resolve({ status: 'accepted' });
  const writeOutcome = await writePromise;
  const killRes = await killPromise;
  assert.equal(writeOutcome.status, 'accepted');
  assert.equal(killRes.reason, 'remote_disabled');
  assert.equal(activeDirect.closedCount, 1);
  assert.equal(stack.handoff.getSnapshot().phase, 'relay_active');
  assert.deepEqual(stack.handoff.getSnapshot().unknownOperationIds, []);
  assert.equal(stack.controller.getSnapshot().effectivePath, 'relay');

  // No restart storm after disable
  await stack.timers.flush(600_000);
  assert.equal(stack.getTicketCount(), 1);
  await stack.controller.dispose();
});

test('3b. hard-fail mid-drain during remote disable preserves durable #453 outcome_unknown with zero replay', async () => {
  const kp = makeKeyPair();
  const stack = setupIntegratedStack({ kp });
  const policyStore = new P2pRolloutPolicyStore();
  const signer = { signerKeyEpoch: 1, privateKey: kp.privateKey };

  stack.controller.onRelayReady(makeRelayContext());
  await stack.client.applyEnvelope(policyStore.publish(makeBody(stack.timers.now), signer), makeTarget());
  await stack.timers.flush(0);

  const cb = stack.getLastCallbacks()!;
  const attemptId = stack.getLastAttemptId()!;
  cb.onCandidateState(attemptId, 'complete');
  cb.onIceState(attemptId, 'connected');
  cb.onAuthState(attemptId, 'authenticated', { p2pBindingDigest: BINDING_DIGEST, leaseValid: true });
  for (let i = 0; i < MIN_PASS_WINDOWS; i += 1) {
    cb.onQualityPair(attemptId, makeQualityPair(stack.timers.now + i * 5_000, i, 1, 0));
    await drainMicrotasks();
  }
  await waitForCondition(
    () => stack.handoff.getSnapshot().phase === 'direct_active',
    'direct_active in 3b',
  );
  assert.equal(stack.handoff.getSnapshot().phase, 'direct_active');

  const writeGate = deferred<{ status: 'accepted' | 'rejected' }>();
  const activeDirect = stack.directSessions[0]!;
  activeDirect.writeImpl = () => writeGate.promise;
  const writePromise = stack.handoff.dispatchWrite(OP_2, Uint8Array.from([9, 8, 7]));
  await waitForCondition(
    () => stack.handoff.getSnapshot().inFlightOperationIds.includes(OP_2),
    'OP_2 in flight',
  );

  const killEnv = policyStore.emergencyDisable({ nowMs: stack.timers.now }, signer);
  const killPromise = stack.client.applyEnvelope(killEnv, makeTarget());
  await waitForCondition(
    () => stack.handoff.getSnapshot().phase === 'draining_to_relay',
    'draining_to_relay in 3b',
  );
  assert.equal(stack.handoff.getSnapshot().phase, 'draining_to_relay');

  // Direct transport hard-fails mid-drain!
  writeGate.reject(new Error('direct_socket_reset'));
  const writeOutcome = await writePromise;
  const killRes = await killPromise;
  assert.equal(writeOutcome.status, 'outcome_unknown');
  assert.equal(killRes.reason, 'remote_disabled');
  assert.equal(stack.handoff.getSnapshot().phase, 'read_only_reconciliation');
  assert.deepEqual(stack.handoff.getSnapshot().unknownOperationIds, [OP_2]);
  assert.deepEqual(await stack.ledger.loadUnknownOperationIds(), [OP_2]);

  // Verify fresh Relay session NEVER replays OP_2; read-only status query is allowed.
  const freshRelay = stack.relaySessions[stack.relaySessions.length - 1]!;
  assert.deepEqual(freshRelay.writes, []);
  const replayAttempt = await stack.handoff.dispatchWrite(OP_2, Uint8Array.from([9, 8, 7]));
  assert.equal(replayAttempt.status, 'outcome_unknown');
  assert.equal(replayAttempt.ok, false);
  const statusQuery = await stack.handoff.queryOperationStatus(OP_2);
  assert.equal(statusQuery.ok, true);
  assert.deepEqual(freshRelay.statusQueries, [OP_2]);
  await stack.controller.dispose();
});

test('4. monotonic (killGeneration, policyRevision) rejects stale and conflicting payloads and serializes concurrent calls', async () => {
  const kp = makeKeyPair();
  const stack = setupIntegratedStack({ kp });
  const signer = { signerKeyEpoch: 1, privateKey: kp.privateKey };

  const disabledAt25 = signP2pRolloutPolicy(
    makeBody(stack.timers.now, { policyRevision: 5, killGeneration: 2, enabled: false, remoteDisabled: true }),
    signer,
  );
  const conflictingEnabledAt25 = signP2pRolloutPolicy(
    makeBody(stack.timers.now, { policyRevision: 5, killGeneration: 2, enabled: true, remoteDisabled: false }),
    signer,
  );
  const staleRevAt24 = signP2pRolloutPolicy(
    makeBody(stack.timers.now, { policyRevision: 4, killGeneration: 2, enabled: true, remoteDisabled: false }),
    signer,
  );
  const staleKillAt19 = signP2pRolloutPolicy(
    makeBody(stack.timers.now, { policyRevision: 9, killGeneration: 1, enabled: true, remoteDisabled: false }),
    signer,
  );

  // Dispatch concurrently: ordering is serialized so disabledAt25 wins and conflicts/stales are rejected!
  const [r1, r2, r3, r4] = await Promise.all([
    stack.client.applyEnvelope(disabledAt25, makeTarget()),
    stack.client.applyEnvelope(conflictingEnabledAt25, makeTarget()),
    stack.client.applyEnvelope(staleRevAt24, makeTarget()),
    stack.client.applyEnvelope(staleKillAt19, makeTarget()),
  ]);
  assert.equal(r1.reason, 'remote_disabled');
  assert.equal(r2.reason, 'policy_conflict');
  assert.equal(r3.reason, 'policy_revision_stale');
  assert.equal(r4.reason, 'kill_generation_stale');
  assert.equal(stack.controller.getSnapshot().effectivePath, 'none');
  await stack.controller.dispose();
});

test('5. rollout scope cannot bypass deviceRevoked, expired lease, or incompatible protocol version', async () => {
  const kp = makeKeyPair();
  const stack = setupIntegratedStack({ kp });
  const signer = { signerKeyEpoch: 1, privateKey: kp.privateKey };
  const cohortHash = computeCohortHashHex(SALT, 'mobile-device-seed-471');
  const env = signP2pRolloutPolicy(
    makeBody(stack.timers.now, { rolloutPercent: 100, allowedCohortHashes: [cohortHash] }),
    signer,
  );

  assert.equal(
    (await stack.client.applyEnvelope(env, makeTarget({ deviceRevoked: true }))).reason,
    'device_revoked',
  );
  assert.equal(
    (await stack.client.applyEnvelope(env, makeTarget({ leaseValid: false }))).reason,
    'lease_invalid',
  );
  assert.equal(
    (await stack.client.applyEnvelope(env, makeTarget({ protocolCompatible: false }))).reason,
    'protocol_incompatible',
  );
  // Missing qualityPolicy on enabled envelope refuses to enable Direct thresholds
  const noQuality = signP2pRolloutPolicy(
    makeBody(stack.timers.now, { policyRevision: 2, killGeneration: 1, qualityPolicy: undefined }),
    signer,
  );
  assert.equal((await stack.client.applyEnvelope(noQuality, makeTarget())).reason, 'quality_policy_missing');
  await stack.controller.dispose();
});

test('6. diagnostics sender to Relay ingestor round-trip strips PII/TOCTOU, caps sampling, evicts expired, and isolates failures', async () => {
  const baseMs = 1_800_000_000_000;
  const bucketMs = 300_000;
  const aligned = alignBucketStartUtcMs(baseMs, bucketMs);
  assert.equal(coarsenAppVersion('1.4.9+build42'), '1.4.x');
  assert.equal(coarsenAppVersion('dev-sha-abcdef'), 'other');

  const buf = new P2pDiagnosticsBuffer(20);
  // Attempt to sneak PII + getter TOCTOU into diagnostic entries
  const sneaky: Record<string, unknown> = {
    at: aligned + 12_345,
    event: 'fallback_to_relay',
    candidateState: 'complete',
    iceState: 'connected',
    authState: 'authenticated',
    qualityState: 'passed',
    switchState: 'fallback_only',
    effectivePath: 'relay',
    code: 'kill_switched',
    attemptSequence: 1,
    rttBucket: '20_50ms',
    throughputBucket: '1m_5m',
    retryable: false,
    deviceId: 'SECRET-DEVICE-ID',
    ip: '198.51.100.7',
    sdp: 'v=0 o=- 123 IN IP4 10.0.0.1',
    token: 'tok-secret',
  };
  let reads = 0;
  Object.defineProperty(sneaky, 'reason', {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? 'kill_switched' : '10.0.0.1';
    },
  });
  buf.record(sneaky);
  assert.equal(reads, 1);

  const relayStore = new P2pAggregatedDiagnosticsStore({ retentionMs: 600_000 });
  let failMode = true;
  let sendCalls = 0;
  const sender = new P2pDiagnosticsSender({
    platform: 'android',
    appVersion: '1.4.9+build42',
    networkClass: 'wifi',
    bucketDurationMs: bucketMs,
    retentionMs: 600_000,
    windowMs: 60_000,
    maxReportsPerWindow: 2,
    backoffBaseMs: 30_000,
    maxBackoffMs: 120_000,
    now: () => aligned + 20_000,
    sendReport: async (report) => {
      sendCalls += 1;
      if (failMode) throw new Error('relay_offline');
      const ingestRes = relayStore.ingest(report, aligned + 60_000);
      assert.equal(ingestRes.accepted, true);
      return true;
    },
  });

  const enq1 = sender.enqueueFromBuffer(buf, { policyRevision: 3, killGeneration: 1 }, aligned + 20_000);
  assert.deepEqual(enq1, { enqueued: 1, dropped: 0, capped: false });
  const enq2 = sender.enqueueFromBuffer(buf, { policyRevision: 3, killGeneration: 1 }, aligned + 20_000);
  assert.equal(enq2.enqueued, 1);
  // 3rd enqueue in same window is sampling-capped
  const enq3 = sender.enqueueFromBuffer(buf, { policyRevision: 3, killGeneration: 1 }, aligned + 20_000);
  assert.equal(enq3.capped, true);

  // Verify outbound report passes strict Relay schema allowlist with zero PII
  const queued = sender.getQueueSnapshot()[0]!;
  assert.equal(parseAggregatedDiagnosticsReport(queued).ok, true);
  assert.equal(queued.appVersionBucket, '1.4.x');
  assert.equal(queued.counters.fallbacks, 1);
  assert.equal(queued.counters.remoteDisabledFallbacks, 1);
  assert.doesNotMatch(JSON.stringify(queued), /SECRET-DEVICE-ID|198\.51\.100\.7|tok-secret|v=0/);

  // Failure isolation: throwing sendReport backs off cleanly with zero retry storm!
  const f1 = await sender.flush(aligned + 20_000);
  assert.deepEqual(f1, { sent: 0, failed: 1, deferred: true, purged: 0 });
  assert.equal(sendCalls, 1);
  const fDeferred = await sender.flush(aligned + 30_000);
  assert.deepEqual(fDeferred, { sent: 0, failed: 0, deferred: true, purged: 0 });
  assert.equal(sendCalls, 1);

  // Once Relay recovers after backoff window, reports ingest cleanly
  failMode = false;
  const fOk = await sender.flush(aligned + 60_000);
  assert.deepEqual(fOk, { sent: 2, failed: 0, deferred: false, purged: 0 });
  const summary = relayStore.exportSummary(aligned + 60_000);
  assert.equal(summary.totals.counters.remoteDisabledFallbacks, 2);

  // Retention expiry purges both Relay store and mobile queue
  assert.equal(relayStore.purgeExpired(aligned + 600_000), 1);
  sender.enqueueFromBuffer(buf, { policyRevision: 3, killGeneration: 1 }, aligned + 60_000);
  assert.equal(sender.purgeExpired(aligned + 600_000), 1);
});

test('7. isolated Relay P2pRolloutPolicyStore toggle and rollback end-to-end with Mobile P2pRolloutClient', async () => {
  const kp = makeKeyPair();
  const stack = setupIntegratedStack({ kp });
  const policyStore = new P2pRolloutPolicyStore();
  const signer = { signerKeyEpoch: 1, privateKey: kp.privateKey };

  stack.controller.onRelayReady(makeRelayContext());
  const rev1 = policyStore.publish(makeBody(stack.timers.now, { policyRevision: 1, killGeneration: 0, rolloutPercent: 100 }), signer);
  assert.equal((await stack.client.applyEnvelope(rev1, makeTarget())).enabled, true);
  assert.equal(stack.controller.getSnapshot().policyRevision, 1);

  stack.timers.now += 1_000;
  const killed = policyStore.emergencyDisable({ nowMs: stack.timers.now }, signer);
  assert.equal(killed.body.killGeneration, 1);
  assert.equal(killed.body.policyRevision, 2);
  const killRes = await stack.client.applyEnvelope(killed, makeTarget());
  assert.equal(killRes.enabled, false);
  assert.equal(killRes.reason, 'remote_disabled');

  // Rollback wraps rev1 in a NEW strictly higher policyRevision=3 and killGeneration=1 (>= current)
  stack.timers.now += 1_000;
  const rolledBack = policyStore.rollbackToPrevious(signer, stack.timers.now, 1);
  assert.equal(rolledBack.body.policyRevision, 3);
  assert.equal(rolledBack.body.killGeneration, 1);
  const rbRes = await stack.client.applyEnvelope(rolledBack, makeTarget());
  assert.equal(rbRes.enabled, true);
  assert.equal(stack.controller.getSnapshot().policyRevision, 3);
  assert.equal(stack.controller.getSnapshot().killGeneration, 1);

  // Old killed envelope cannot replay after rollback
  const replayKill = await stack.client.applyEnvelope(killed, makeTarget());
  assert.equal(replayKill.enabled, false);
  assert.equal(replayKill.reason, 'policy_revision_stale');
  await stack.controller.dispose();
});

test('regression: urgent non-bypass escalations bypass #applyQueue during active kill drain', async () => {
  const kp = makeKeyPair();
  const signer = { signerKeyEpoch: 1, privateKey: kp.privateKey };

  for (const [override, expectedFallback, expectedReason] of [
    [{ deviceRevoked: true }, 'revoked', 'device_revoked'],
    [{ leaseValid: false }, 'lease_expired', 'lease_invalid'],
    [{ protocolCompatible: false }, 'protocol_error', 'protocol_incompatible'],
  ] as const) {
    const stack = setupIntegratedStack({ kp });
    const policyStore = new P2pRolloutPolicyStore();
    stack.controller.onRelayReady(makeRelayContext());
    await stack.client.applyEnvelope(policyStore.publish(makeBody(stack.timers.now), signer), makeTarget());
    await stack.timers.flush(0);
    const cb = stack.getLastCallbacks()!;
    const attemptId = stack.getLastAttemptId()!;
    cb.onCandidateState(attemptId, 'complete');
    cb.onIceState(attemptId, 'connected');
    cb.onAuthState(attemptId, 'authenticated', { p2pBindingDigest: BINDING_DIGEST, leaseValid: true });
    for (let i = 0; i < MIN_PASS_WINDOWS; i += 1) {
      cb.onQualityPair(attemptId, makeQualityPair(stack.timers.now + i * 5_000, i, 1, 0));
      await drainMicrotasks();
    }
    await waitForCondition(() => stack.handoff.getSnapshot().phase === 'direct_active', 'direct_active');

    const writeGate = deferred<{ status: 'accepted' | 'rejected' }>();
    stack.directSessions[0]!.writeImpl = () => writeGate.promise;
    const writePromise = stack.handoff.dispatchWrite(OP_1, Uint8Array.from([1]));
    await waitForCondition(() => stack.handoff.getSnapshot().inFlightOperationIds.includes(OP_1), 'OP_1 in flight');

    const killEnv = policyStore.emergencyDisable({ nowMs: stack.timers.now }, signer);
    const killPromise = stack.client.applyEnvelope(killEnv, makeTarget());
    await waitForCondition(() => stack.handoff.getSnapshot().phase === 'draining_to_relay', 'draining_to_relay');

    // Urgent escalation arrives while kill_generation drain is still blocked on writeGate!
    const urgentPromise = stack.client.applyEnvelope(killEnv, makeTarget(override));
    await waitForCondition(
      () => stack.handoff.getSnapshot().fallbackReason === expectedFallback,
      `immediate escalation to ${expectedFallback}`,
    );
    writeGate.resolve({ status: 'accepted' });
    await writePromise;
    await killPromise;
    const urgentRes = await urgentPromise;
    assert.equal(urgentRes.reason, expectedReason);
    assert.equal(stack.handoff.getSnapshot().fallbackReason, expectedFallback);
    await stack.controller.dispose();
  }
});

test('regression: omitted getSnapshot and sync triggerFallback throw still disable pathController; scoped disable drains ios; NaN clock and extension control chars fail closed', async () => {
  const kp = makeKeyPair();
  const signer = { signerKeyEpoch: 1, privateKey: kp.privateKey };
  const now = 1_800_000_000_000;
  const fallbackReasons: string[] = [];
  const appliedPolicies: Array<{ enabled: boolean } | null> = [];
  let throwSync = true;
  const client = new P2pRolloutClient({
    trustedPublicKeys: new Map([[1, kp.rawPublicKey]]),
    verifyEd25519Signature: verifyEd25519,
    sha256Cohort,
    now: () => now,
    handoffCoordinator: {
      triggerFallback(reason) {
        fallbackReasons.push(reason);
        if (throwSync) throw new Error('sync_boom');
        return Promise.resolve();
      },
    },
    pathController: {
      getSnapshot: () => ({ effectivePath: 'relay' }),
      setPolicy(policy) {
        appliedPolicies.push(policy === null ? null : { enabled: policy.enabled });
      },
    },
  });

  // Omitted getSnapshot still calls triggerFallback('kill_generation'), and sync throw still runs setPolicy(disabled)
  const store = new P2pRolloutPolicyStore();
  const enabledEnv = store.publish(makeBody(now, { policyRevision: 1, killGeneration: 0 }), signer);
  await client.applyEnvelope(enabledEnv, makeTarget({ platform: 'ios' }));
  const scopedKill = store.emergencyDisable(
    { nowMs: now, remoteDisabled: false, disabledPlatforms: ['ios'] },
    signer,
  );
  const scopedRes = await client.applyEnvelope(scopedKill, makeTarget({ platform: 'ios' }));
  assert.equal(scopedRes.reason, 'platform_disabled');
  assert.deepEqual(fallbackReasons, ['kill_generation']);
  assert.deepEqual(appliedPolicies[appliedPolicies.length - 1], { enabled: false });

  // Extension control characters rejected identically on Mobile
  throwSync = false;
  const ctrlEnv = signP2pRolloutPolicy(
    makeBody(now, { policyRevision: 3, killGeneration: 1 }),
    signer,
  );
  const tamperedCtrl = {
    ...ctrlEnv,
    body: {
      ...ctrlEnv.body,
      qualityPolicy: { ...ctrlEnv.body.qualityPolicy!, extensions: { 'a.key': 'bad\nvalue' } },
    },
  };
  assert.equal((await client.applyEnvelope(tamperedCtrl, makeTarget())).reason, 'policy_malformed');

  // NaN clock fails closed with policy_malformed
  const nanClient = new P2pRolloutClient({
    trustedPublicKeys: new Map([[1, kp.rawPublicKey]]),
    verifyEd25519Signature: verifyEd25519,
    sha256Cohort,
    now: () => Number.NaN,
    pathController: {
      getSnapshot: () => ({ effectivePath: 'direct' }),
      setPolicy(policy) { appliedPolicies.push(policy === null ? null : { enabled: policy.enabled }); },
    },
  });
  const nanRes = await nanClient.applyEnvelope(enabledEnv, makeTarget());
  assert.equal(nanRes.enabled, false);
  assert.equal(nanRes.reason, 'policy_malformed');
  assert.equal(appliedPolicies[appliedPolicies.length - 1], null);
});

test('regression: diagnostics sender bucket allowlist, throwing getters, clock skew/NaN, 30d cap, and flush eviction safety', async () => {
  const baseMs = 1_800_000_000_000;
  const bucketMs = 300_000;
  const aligned = alignBucketStartUtcMs(baseMs, bucketMs);

  // Non-allowlisted bucketDurationMs rejected
  assert.throws(
    () =>
      new P2pDiagnosticsSender({
        platform: 'android',
        appVersion: '1.2.3',
        bucketDurationMs: 60_001,
        sendReport: async () => true,
      }),
    RangeError,
  );

  // Throwing getter passed to buildAggregatedDiagnosticsReports is dropped cleanly
  const throwingEntry: Record<string, unknown> = {};
  Object.defineProperty(throwingEntry, 'at', {
    enumerable: true,
    get() { throw new Error('getter_boom'); },
  });
  assert.deepEqual(
    buildAggregatedDiagnosticsReports({
      entries: [throwingEntry],
      platform: 'android',
      appVersion: '1.2.3',
      networkClass: 'wifi',
      policyRevision: 1,
      killGeneration: 0,
      bucketDurationMs: bucketMs,
    }),
    [],
  );

  const makeRawEntry = (at: number) => ({
    at,
    event: 'attempt_started',
    candidateState: 'gathering',
    iceState: 'not_started',
    authState: 'not_started',
    qualityState: 'not_started',
    switchState: 'blocked',
    effectivePath: 'relay',
    reason: 'checking_direct',
    code: 'none',
    attemptSequence: 1,
    rttBucket: 'none',
    throughputBucket: 'none',
    retryable: false,
  });

  // Backward clock skew, NaN nowMs, future skew > 300_000ms, and 30d expiry cap
  const clockSender = new P2pDiagnosticsSender({
    platform: 'android',
    appVersion: '1.2.3',
    bucketDurationMs: bucketMs,
    retentionMs: 30 * 24 * 60 * 60 * 1_000,
    windowMs: 60_000,
    maxReportsPerWindow: 1,
    sendReport: async () => true,
  });
  assert.equal(clockSender.enqueueEntries([makeRawEntry(aligned)], { policyRevision: 1, killGeneration: 0 }, Number.NaN).enqueued, 0);
  assert.equal((await clockSender.flush(Number.NaN)).sent, 0);
  assert.equal(clockSender.enqueueEntries([makeRawEntry(aligned + 600_000)], { policyRevision: 1, killGeneration: 0 }, aligned).dropped, 1);
  assert.equal(clockSender.enqueueEntries([makeRawEntry(aligned + bucketMs)], { policyRevision: 1, killGeneration: 0 }, aligned).enqueued, 1);
  // Backward skew must NOT reset sampling cap
  assert.equal(clockSender.enqueueEntries([makeRawEntry(aligned)], { policyRevision: 1, killGeneration: 0 }, aligned - 120_000).capped, true);
  // Slightly-future bucket expires at nowMs + 30d (zero overrun)
  assert.equal(clockSender.purgeExpired(aligned + 30 * 24 * 60 * 60 * 1_000), 1);

  // Concurrent enqueueEntries evicting #queue[0] during flush() must NOT drop the next unsent report
  const sendGate = deferred<boolean>();
  const deliveredStarts: number[] = [];
  const evictSender = new P2pDiagnosticsSender({
    platform: 'ios',
    appVersion: '2.0.1',
    bucketDurationMs: bucketMs,
    maxQueuedReports: 2,
    maxReportsPerWindow: 10,
    sendReport: async (report) => {
      deliveredStarts.push(report.bucketStartUtcMs);
      if (deliveredStarts.length === 1) return sendGate.promise;
      return true;
    },
  });
  evictSender.enqueueEntries([makeRawEntry(aligned)], { policyRevision: 1, killGeneration: 0 }, aligned);
  evictSender.enqueueEntries([makeRawEntry(aligned + bucketMs)], { policyRevision: 1, killGeneration: 0 }, aligned + bucketMs);

  const flushPromise = evictSender.flush(aligned + bucketMs);
  await waitForCondition(() => deliveredStarts.length === 1, 'first report in flight');
  // Enqueue a 3rd report mid-flight, evicting #queue[0] (aligned)
  evictSender.enqueueEntries([makeRawEntry(aligned + 2 * bucketMs)], { policyRevision: 1, killGeneration: 0 }, aligned + 2 * bucketMs);
  sendGate.resolve(true);
  await flushPromise;
  // Both remaining unsent reports (bucket 1 and bucket 2) must be delivered!
  assert.deepEqual(deliveredStarts, [aligned, aligned + bucketMs, aligned + 2 * bucketMs]);
});

test('P2-2: policy_disabled locks equal (K, rev) even across setPolicy(null), while local_scope allows re-enable', async () => {
  const kp = makeKeyPair();
  const signer = { signerKeyEpoch: 1, privateKey: kp.privateKey };

  // Direct controller lock for explicit disableScope='policy' and omitted default.
  for (const scopePatch of [{ disableScope: 'policy' as const }, {}]) {
    const timers = new FakeTimers();
    const ctrl = new P2pPathController({ timers, now: () => timers.now });
    const base = {
      policyRevision: 5, killGeneration: 2, issuedAt: timers.now - 1_000,
      expiresAt: timers.now + 60_000, qualityPolicy: makeQualityPolicy(5, 2),
    };
    ctrl.setPolicy({ ...base, enabled: false, ...scopePatch });
    // Invalid disableScope and local_scope must NOT downgrade an existing policy lock.
    ctrl.setPolicy({ ...base, enabled: false, disableScope: 'bogus' as never });
    assert.equal(ctrl.getSnapshot().diagnostics.at(-1)?.code, 'policy_invalid');
    ctrl.setPolicy({ ...base, enabled: false, disableScope: 'local_scope' });
    ctrl.setPolicy(null);
    ctrl.setPolicy({ ...base, enabled: true });
    assert.equal(ctrl.getSnapshot().policyRevision, null);
    assert.equal(ctrl.getSnapshot().diagnostics.at(-1)?.code, 'policy_invalid');
    // Newer policyRevision or killGeneration lifts the lock.
    ctrl.setPolicy({ ...base, enabled: true, policyRevision: 6, qualityPolicy: makeQualityPolicy(6, 2) });
    assert.equal(ctrl.getSnapshot().policyRevision, 6);
    ctrl.setPolicy({ ...base, enabled: false, policyRevision: 7, killGeneration: 2, qualityPolicy: makeQualityPolicy(7, 2) });
    ctrl.setPolicy(null);
    ctrl.setPolicy({ ...base, enabled: true, policyRevision: 7, killGeneration: 2, qualityPolicy: makeQualityPolicy(7, 2) });
    assert.equal(ctrl.getSnapshot().policyRevision, null);
    ctrl.setPolicy({ ...base, enabled: true, policyRevision: 1, killGeneration: 3, qualityPolicy: makeQualityPolicy(1, 3) });
    assert.equal(ctrl.getSnapshot().policyRevision, 1);
    assert.equal(ctrl.getSnapshot().killGeneration, 3);
    await ctrl.dispose();
  }

  // RolloutClient: cellular (local_scope) -> wifi with identical signed (K, rev) re-enables cleanly.
  const scopeStack = setupIntegratedStack({ kp });
  scopeStack.controller.onRelayReady(makeRelayContext());
  const envScope = signP2pRolloutPolicy(
    makeBody(scopeStack.timers.now, { policyRevision: 4, killGeneration: 2, disabledNetworkClasses: ['cellular'] }),
    signer,
  );
  assert.equal((await scopeStack.client.applyEnvelope(envScope, makeTarget({ networkClass: 'cellular' }))).reason, 'network_class_disabled');
  assert.equal(scopeStack.controller.getSnapshot().policyRevision, null);
  assert.equal((await scopeStack.client.applyEnvelope(envScope, makeTarget({ networkClass: 'wifi' }))).enabled, true);
  assert.equal(scopeStack.controller.getSnapshot().policyRevision, 4);
  await scopeStack.controller.dispose();

  // RolloutClient: remoteDisabled=true and enabled=false lock pathController against direct bypass.
  for (const flags of [{ enabled: false, remoteDisabled: true }, { enabled: false, remoteDisabled: false }]) {
    const lockStack = setupIntegratedStack({ kp });
    const envDis = signP2pRolloutPolicy(makeBody(lockStack.timers.now, { policyRevision: 5, killGeneration: 2, ...flags }), signer);
    await lockStack.client.applyEnvelope(envDis, makeTarget());
    lockStack.controller.setPolicy(null);
    lockStack.controller.setPolicy({
      enabled: true, policyRevision: 5, killGeneration: 2,
      issuedAt: lockStack.timers.now - 1_000, expiresAt: lockStack.timers.now + 60_000,
      qualityPolicy: makeQualityPolicy(5, 2),
    });
    assert.equal(lockStack.controller.getSnapshot().policyRevision, null);
    assert.equal(lockStack.controller.getSnapshot().diagnostics.at(-1)?.code, 'policy_invalid');
    await lockStack.controller.dispose();
  }

  // RolloutClient: quality_policy_missing locks equal (K, rev) as policy disable; (K, rev+1) enables.
  const qMissStack = setupIntegratedStack({ kp });
  qMissStack.controller.onRelayReady(makeRelayContext());
  const qMissEnv = signP2pRolloutPolicy(makeBody(qMissStack.timers.now, { policyRevision: 8, killGeneration: 2, qualityPolicy: undefined }), signer);
  assert.equal((await qMissStack.client.applyEnvelope(qMissEnv, makeTarget())).reason, 'quality_policy_missing');
  qMissStack.controller.setPolicy(null);
  qMissStack.controller.setPolicy({
    enabled: true, policyRevision: 8, killGeneration: 2,
    issuedAt: qMissStack.timers.now - 1_000, expiresAt: qMissStack.timers.now + 60_000,
    qualityPolicy: makeQualityPolicy(8, 2),
  });
  assert.equal(qMissStack.controller.getSnapshot().policyRevision, null);
  assert.equal(qMissStack.controller.getSnapshot().diagnostics.at(-1)?.code, 'policy_invalid');
  qMissStack.controller.setPolicy({
    enabled: true, policyRevision: 9, killGeneration: 2,
    issuedAt: qMissStack.timers.now - 1_000, expiresAt: qMissStack.timers.now + 60_000,
    qualityPolicy: makeQualityPolicy(9, 2),
  });
  assert.equal(qMissStack.controller.getSnapshot().policyRevision, 9);
  await qMissStack.controller.dispose();

  // Direct decidePolicyUpdate checks: undefined policyRevision under local_scope preserves lock,
  // and stale killGeneration wins ahead of invalid disableScope.
  const locked = Object.freeze({ killGeneration: 2, policyRevision: 5 });
  const keepLockDecision = decidePolicyUpdate({
    raw: { enabled: false, disableScope: 'local_scope', policyRevision: 5, killGeneration: 2, expiresAt: 100, qualityPolicy: null },
    parsed: { ok: false, reason: 'policy_disabled', code: 'policy_disabled', envelopeValid: true, killGeneration: 2 },
    highestKillGeneration: 2, killBlockedUntilAbove: -1, lastAcceptedPolicyRevision: 5,
    currentPolicyRevision: null, disabledAtRevision: locked,
  });
  assert.equal(keepLockDecision.kind === 'clear' && keepLockDecision.nextDisabledAtRevision === locked, true);
  const staleScopeDecision = decidePolicyUpdate({
    raw: { enabled: false, disableScope: 'bogus' as never, policyRevision: 9, killGeneration: 1, expiresAt: 100, qualityPolicy: null },
    parsed: { ok: false, reason: 'policy_disabled', code: 'policy_disabled', envelopeValid: true, policyRevision: 9, killGeneration: 1 },
    highestKillGeneration: 2, killBlockedUntilAbove: -1, lastAcceptedPolicyRevision: 5,
    currentPolicyRevision: null, disabledAtRevision: locked,
  });
  assert.deepEqual(staleScopeDecision, { kind: 'ignore_stale', code: 'kill_generation_stale' });

  // Throwing getter inside qualityPolicy.extensions fails closed as structured policy_malformed.
  const extCanary = 'CANARY_EXT_THROW_534';
  const badExt = Object.defineProperty({}, 'app.note', { get() { throw new Error(extCanary); }, enumerable: true });
  const extBody = makeBody(1_800_000_000_000, { qualityPolicy: { ...makeQualityPolicy(1, 0), extensions: badExt } });
  assert.throws(
    () => parseP2pRolloutPolicyEnvelope({ v: 1, policyVersion: 'p2p-rollout-policy-v1', body: extBody, authContext: { algorithm: 'ed25519', signerKeyEpoch: 1, signature: '0'.repeat(128) } }),
    (err: unknown) => (err as { code?: string; message?: string }).code === 'policy_malformed' && !(err as Error).message.includes(extCanary),
  );
});

test('P2-3: applyEnvelope captures rollout target once and fails closed on throwing target getters', async () => {
  const kp = makeKeyPair();
  const signer = { signerKeyEpoch: 1, privateKey: kp.privateKey };
  const stack = setupIntegratedStack({ kp });
  const env = signP2pRolloutPolicy(makeBody(stack.timers.now, { policyRevision: 1, killGeneration: 0 }), signer);

  let revokedReads = 0;
  let leaseReads = 0;
  let compatReads = 0;
  const mutatingTarget: P2pRolloutClientTarget = {
    platform: 'android', appVersion: '1.2.3', protocolVersion: 'mobile-protocol-v1',
    networkClass: 'wifi', cohortSeed: 'seed-p2-3',
    get deviceRevoked() { revokedReads += 1; return revokedReads !== 1; },
    get leaseValid() { leaseReads += 1; return leaseReads === 1; },
    get protocolCompatible() { compatReads += 1; return compatReads === 1; },
  };
  const mutRes = await stack.client.applyEnvelope(env, mutatingTarget);
  assert.equal(mutRes.enabled, true);
  assert.equal(revokedReads, 1);
  assert.equal(leaseReads, 1);
  assert.equal(compatReads, 1);

  const urgentReasons: string[] = [];
  const throwingClient = new P2pRolloutClient({
    trustedPublicKeys: new Map([[1, kp.rawPublicKey]]),
    verifyEd25519Signature: verifyEd25519,
    sha256Cohort,
    now: () => stack.timers.now,
    handoffCoordinator: { async triggerFallback(reason) { urgentReasons.push(reason); } },
  });
  const canary = 'CANARY_TARGET_THROW_534';
  const throwingTarget: P2pRolloutClientTarget = {
    ...makeTarget(),
    get deviceRevoked(): boolean { throw new Error(canary); },
  };
  const thrownRes = await throwingClient.applyEnvelope(env, throwingTarget);
  assert.equal(thrownRes.enabled, false);
  assert.equal(thrownRes.reason, 'device_revoked');
  assert.equal(urgentReasons.includes('revoked'), true);
  assert.equal(JSON.stringify(thrownRes).includes(canary), false);
  await stack.controller.dispose();
});
