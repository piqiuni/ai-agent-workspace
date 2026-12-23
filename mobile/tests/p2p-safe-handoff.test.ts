import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MIN_DEGRADE_WINDOWS,
  MIN_PASS_WINDOWS,
  MIN_RETRY_COOLDOWN_MS,
  P2P_QUALITY_POLICY_VERSION,
  P2P_QUALITY_PROBE_VERSION,
  P2P_WIRE_VERSION,
  deriveCommitTokenDigest,
  type QualityPolicy,
  type QualityReport,
} from '@sovrel/p2p-transport';
import {
  createOperationRecoveryJournal,
  type NewRecoveryJournalEntry,
} from '../src/features/recovery/operationJournal';
import type { SecureKeyValueStore } from '../src/security/secureKeyValueStore';
import { closeAttemptHandleWithResult, toSessionCloseResultFromAttemptClose } from '../src/transport/p2p/handoffBoundary';
import { P2pPathController } from '../src/transport/routes/p2pPathController';
import type {
  P2pAttemptHandleContract,
  P2pAttemptPolicyInput,
  P2pPathTimers,
  P2pRelayContext,
  P2pStartAttemptInput,
} from '../src/transport/routes/p2pPathTypes';
import type {
  P2pHandoffAuthorityState,
  P2pHandoffSessionFactory,
  P2pHandoffSnapshot,
  P2pProtocolSessionCommitInput,
  P2pProtocolSessionHandle,
  P2pSessionCloseResult,
  P2pSessionRole,
  P2pWriteFenceLedger,
} from '../src/transport/routes/p2pHandoffTypes';
import {
  P2pSafeHandoffCoordinator,
  createJournalWriteFenceLedger,
} from '../src/transport/routes/p2pSafeHandoff';
import { P2pSessionMultiplexer } from '../src/transport/routes/p2pSessionMultiplexer';
import { SecureFrameTransport } from '../src/transport/secureFrameTransport';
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
      for (let k = 0; k < 10; k += 1) await Promise.resolve();
    }
    this.now = target;
    for (let k = 0; k < 10; k += 1) await Promise.resolve();
  }
}

class MemorySecureStore implements SecureKeyValueStore {
  readonly data = new Map<string, string>();
  failReads = false;
  failWrites = false;

  async getItem(key: string): Promise<string | null> {
    if (this.failReads) throw new Error('store_read_failed');
    return this.data.get(key) ?? null;
  }

  async setItem(key: string, value: string): Promise<void> {
    if (this.failWrites) throw new Error('store_write_failed');
    this.data.set(key, value);
  }

  async deleteItem(key: string): Promise<void> {
    this.data.delete(key);
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function drainMicrotasks(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

const CAP_DIGEST = 'a'.repeat(64);
const CAP_DIGEST_ALT = 'b'.repeat(64);
const BINDING_DIGEST = 'c'.repeat(64);
const NET_DIGEST = 'd'.repeat(64);
const FINGERPRINT_HEX = 'e'.repeat(64);
const SESSION_ID = GOLDEN_TICKET.p2pSessionId;
const OP_1 = '11111111-1111-4111-8111-111111111111';
const OP_2 = '22222222-2222-4222-8222-222222222222';
const OP_3 = '33333333-3333-4333-8333-333333333333';
const RECOVERY_SCOPE = {
  gatewayId: 'gw-469',
  deviceId: 'dev-469',
  userScope: 'user-scope-469',
} as const;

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

function makeAuthority(overrides: Partial<P2pHandoffAuthorityState> = {}): P2pHandoffAuthorityState {
  return {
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
    ...overrides,
  };
}

interface FakeSession extends P2pProtocolSessionHandle {
  closedCount: number;
  shadowCalls: Array<{ cursor: string | null }>;
  commitCalls: P2pProtocolSessionCommitInput[];
  writes: Array<{ operationId: string; payload: Uint8Array }>;
  statusQueries: string[];
  closeResultOverride?: P2pSessionCloseResult | Error;
  shadowImpl?: (input: { cursor: string | null; signal: AbortSignal }) => Promise<{ cursor: string; capabilitySetDigest: string }>;
  commitImpl?: (input: P2pProtocolSessionCommitInput) => Promise<{ confirmed: boolean; commitTokenDigest: string }>;
  writeImpl?: (input: { operationId: string; payload: Uint8Array; signal?: AbortSignal }) => Promise<{ status: 'accepted' | 'rejected' }>;
  statusImpl?: (input: { operationId: string; signal?: AbortSignal }) => Promise<{ status: 'accepted' | 'rejected' | 'outcome_unknown' | 'not_found' }>;
}

function makeFakeSession(input: {
  sessionId: string;
  role: P2pSessionRole;
  connectionEpoch: string;
  commitConnectionEpoch: number;
  routeGeneration?: number;
  capabilitySetDigest?: string;
}): FakeSession {
  const session: FakeSession = {
    sessionId: input.sessionId,
    role: input.role,
    connectionEpoch: input.connectionEpoch,
    commitConnectionEpoch: input.commitConnectionEpoch,
    routeGeneration: input.routeGeneration ?? 1,
    protocolVersion: 1,
    capabilitySetDigest: input.capabilitySetDigest ?? CAP_DIGEST,
    limits: Object.freeze({ maxLogicalMessageBytes: 524_288 }),
    closedCount: 0,
    shadowCalls: [],
    commitCalls: [],
    writes: [],
    statusQueries: [],
    async shadowResync(args) {
      session.shadowCalls.push({ cursor: args.cursor });
      if (session.shadowImpl) return session.shadowImpl(args);
      return {
        cursor: `${input.role}-cursor-${input.connectionEpoch}`,
        capabilitySetDigest: session.capabilitySetDigest,
      };
    },
    async sendCommit(args) {
      session.commitCalls.push(args);
      if (session.commitImpl) return session.commitImpl(args);
      return { confirmed: true, commitTokenDigest: args.commitTokenDigest };
    },
    async sendBusinessWrite(args) {
      session.writes.push({ operationId: args.operationId, payload: Uint8Array.from(args.payload) });
      if (session.writeImpl) return session.writeImpl(args);
      return { status: 'accepted' };
    },
    async sendOperationStatusQuery(args) {
      session.statusQueries.push(args.operationId);
      if (session.statusImpl) return session.statusImpl(args);
      return { status: 'outcome_unknown' };
    },
    async closeWithResult() {
      session.closedCount += 1;
      if (session.closeResultOverride instanceof Error) throw session.closeResultOverride;
      return session.closeResultOverride ?? { ok: true };
    },
  };
  return session;
}

function makeHarness(overrides?: {
  authority?: Partial<P2pHandoffAuthorityState>;
  ledger?: P2pWriteFenceLedger;
  initialRelay?: FakeSession;
  openStaged?: P2pHandoffSessionFactory['openStagedP2pSession'];
  openFreshRelay?: P2pHandoffSessionFactory['openFreshRelaySession'];
  plannedDrainTimeoutMs?: number;
}) {
  const timers = new FakeTimers();
  const store = new MemorySecureStore();
  const journal = createOperationRecoveryJournal(RECOVERY_SCOPE, { storage: store });
  const ledger =
    overrides?.ledger ??
    createJournalWriteFenceLedger(journal, {
      buildJournalEntry: (entry) => makeJournalEntry(entry.operationId, entry.dispatchedAt),
    });
  let authority = makeAuthority(overrides?.authority);
  let epochSeq = 1;
  const initialRelay =
    overrides?.initialRelay ??
    makeFakeSession({
      sessionId: 'relay-initial',
      role: 'relay',
      connectionEpoch: 'relay-epoch-1',
      commitConnectionEpoch: epochSeq++,
    });
  const stagedSessions: FakeSession[] = [];
  const relaySessions: FakeSession[] = [initialRelay];
  const snapshots: P2pHandoffSnapshot[] = [];

  const sessionFactory: P2pHandoffSessionFactory = {
    async openStagedP2pSession(input) {
      if (overrides?.openStaged) return overrides.openStaged(input);
      const seq = epochSeq++;
      const session = makeFakeSession({
        sessionId: `${input.p2pSessionId}-staged-${seq}`,
        role: 'direct',
        connectionEpoch: `direct-epoch-${seq}`,
        commitConnectionEpoch: seq,
        routeGeneration: input.routeGeneration,
        capabilitySetDigest: authority.capabilitySetDigest,
      });
      stagedSessions.push(session);
      return session;
    },
    async openFreshRelaySession(input) {
      if (overrides?.openFreshRelay) return overrides.openFreshRelay(input);
      const seq = epochSeq++;
      const session = makeFakeSession({
        sessionId: `relay-fresh-${seq}`,
        role: 'relay',
        connectionEpoch: `relay-epoch-${seq}`,
        commitConnectionEpoch: seq,
        routeGeneration: authority.routeGeneration,
        capabilitySetDigest: authority.capabilitySetDigest,
      });
      relaySessions.push(session);
      return session;
    },
  };

  const coordinator = new P2pSafeHandoffCoordinator({
    initialRelaySession: initialRelay,
    sessionFactory,
    writeFenceLedger: ledger,
    getAuthority: () => authority,
    sha256: sha256Bytes,
    timers,
    now: () => timers.now,
    plannedDrainTimeoutMs: overrides?.plannedDrainTimeoutMs ?? 5_000,
    onSnapshot: (snap) => snapshots.push(snap),
  });

  return {
    timers,
    store,
    journal,
    ledger,
    initialRelay,
    stagedSessions,
    relaySessions,
    snapshots,
    coordinator,
    getAuthority: () => authority,
    setAuthority(patch: Partial<P2pHandoffAuthorityState>) {
      authority = { ...authority, ...patch };
    },
  };
}

async function runFullHandoff(h: ReturnType<typeof makeHarness>, p2pSessionId = SESSION_ID) {
  const abort = new AbortController();
  const prep = await h.coordinator.prepare({
    attemptId: 'att-1',
    p2pSessionId,
    routeGeneration: h.getAuthority().routeGeneration,
    p2pBindingDigest: BINDING_DIGEST,
    relayConnectionEpoch: h.coordinator.getSnapshot().activeConnectionEpoch,
    signal: abort.signal,
  });
  assert.equal(prep.ok, true);
  if (!prep.ok) throw new Error('expected prepare ok');
  const commit = await h.coordinator.commit({
    attemptId: 'att-1',
    p2pSessionId,
    routeGeneration: h.getAuthority().routeGeneration,
    p2pBindingDigest: BINDING_DIGEST,
    connectionEpoch: prep.connectionEpoch,
    prepareToken: prep.prepareToken,
    signal: abort.signal,
  });
  assert.equal(commit.ok, true);
  return { prep, commit };
}

test('1. full 4-step handoff uses fresh epoch, exact commitTokenDigest, shadow resync, and puts Relay in standby_control', async () => {
  const h = makeHarness();
  const abort = new AbortController();

  // Warm Relay stays active and serves writes before handoff.
  const preWrite = await h.coordinator.dispatchWrite(OP_1, new Uint8Array([1, 2, 3]));
  assert.deepEqual(preWrite, {
    ok: true,
    operationId: OP_1,
    status: 'accepted',
    path: 'relay',
    connectionEpoch: 'relay-epoch-1',
  });
  assert.equal(h.initialRelay.writes.length, 1);

  const prep = await h.coordinator.prepare({
    attemptId: 'att-1',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    relayConnectionEpoch: 'relay-epoch-1',
    signal: abort.signal,
  });
  assert.equal(prep.ok, true);
  assert.ok(prep.ok);
  const staged = h.stagedSessions[0]!;
  assert.notEqual(staged.connectionEpoch, h.initialRelay.connectionEpoch);
  assert.equal(staged.shadowCalls.length, 1);
  assert.equal(h.initialRelay.closedCount, 0);
  assert.equal(h.coordinator.getSnapshot().effectivePath, 'relay');
  assert.equal(h.coordinator.getSnapshot().directMode, 'staged_quarantined');

  // Quarantined staged session rejects business frames during Prepare.
  assert.deepEqual(
    h.coordinator.classifyInboundFrame({
      sessionId: staged.sessionId,
      role: 'direct',
      connectionEpoch: staged.connectionEpoch,
      routeGeneration: 1,
      sequence: 1,
      isBusinessFrame: true,
      isControlFrame: false,
    }),
    { status: 'rejected', reason: 'quarantined_business_frame' },
  );

  const commit = await h.coordinator.commit({
    attemptId: 'att-1',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    connectionEpoch: prep.connectionEpoch,
    prepareToken: prep.prepareToken,
    signal: abort.signal,
  });
  assert.deepEqual(commit, { ok: true, connectionEpoch: staged.connectionEpoch });

  const expectedDigest = deriveCommitTokenDigest(
    {
      p2pSessionId: SESSION_ID,
      connectionEpoch: staged.commitConnectionEpoch,
      routeGeneration: 1,
      p2pBindingDigest: BINDING_DIGEST,
      writeFenceGeneration: staged.commitCalls[0]!.writeFenceGeneration,
    },
    sha256Bytes,
  );
  assert.equal(staged.commitCalls[0]!.commitTokenDigest, expectedDigest);
  assert.equal(h.coordinator.getSnapshot().phase, 'direct_active');
  assert.equal(h.coordinator.getSnapshot().effectivePath, 'direct');
  assert.equal(h.coordinator.getSnapshot().relayMode, 'standby_control');
  assert.equal(h.coordinator.getSnapshot().directMode, 'active');

  // Standby Relay rejects old-epoch business writes after Activate.
  assert.throws(
    () => h.coordinator.assertCanDispatchBusinessWrite('relay', 'relay-epoch-1'),
    /standby_business_frame/,
  );
  assert.deepEqual(
    h.coordinator.classifyInboundFrame({
      sessionId: h.initialRelay.sessionId,
      role: 'relay',
      connectionEpoch: 'relay-epoch-1',
      routeGeneration: 1,
      sequence: 1,
      isBusinessFrame: false,
      isControlFrame: true,
    }),
    {
      status: 'accepted',
      sequence: 1,
      sessionRole: 'relay',
      connectionEpoch: 'relay-epoch-1',
    },
  );
  assert.ok(h.snapshots.some((s) => s.phase === 'preparing'));
  assert.ok(h.snapshots.some((s) => s.phase === 'barrier'));
  assert.ok(h.snapshots.some((s) => s.phase === 'committing'));
});

test('2 & 3. new user write mid-Prepare and mid-Barrier cancels handoff immediately and dispatches only on warm Relay', async () => {
  // Mid-Prepare cancel during shadowResync.
  const shadowGate = deferred<{ cursor: string; capabilitySetDigest: string }>();
  let midPrepareStaged: FakeSession | null = null;
  const h1 = makeHarness({
    async openStaged(input) {
      const s = makeFakeSession({
        sessionId: 'staged-mid-prep',
        role: 'direct',
        connectionEpoch: 'direct-epoch-9',
        commitConnectionEpoch: 9,
        routeGeneration: input.routeGeneration,
      });
      s.shadowImpl = () => shadowGate.promise;
      midPrepareStaged = s;
      return s;
    },
  });
  const prepPromise = h1.coordinator.prepare({
    attemptId: 'att-mp',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    relayConnectionEpoch: 'relay-epoch-1',
    signal: new AbortController().signal,
  });
  await drainMicrotasks();
  assert.equal(h1.coordinator.getSnapshot().phase, 'preparing');

  const writeRes = await h1.coordinator.dispatchWrite(OP_1, new Uint8Array([9]));
  assert.equal(writeRes.ok, true);
  if (writeRes.ok) assert.equal(writeRes.path, 'relay');
  shadowGate.resolve({ cursor: 'late', capabilitySetDigest: CAP_DIGEST });
  const prepRes = await prepPromise;
  assert.equal(prepRes.ok, false);
  assert.equal(midPrepareStaged!.closedCount, 1);
  assert.equal(midPrepareStaged!.writes.length, 0);
  assert.equal(h1.initialRelay.writes.length, 1);
  assert.equal(h1.coordinator.getSnapshot().effectivePath, 'relay');
  assert.equal(h1.coordinator.getSnapshot().lastAbortReason, 'new_write_started');

  // Mid-Barrier cancel while ledger scan is in flight.
  const ledgerGate = deferred<readonly string[]>();
  let scanCount = 0;
  const h2 = makeHarness({
    ledger: {
      async loadUnknownOperationIds() {
        scanCount += 1;
        return scanCount === 2 ? ledgerGate.promise : [];
      },
      async markOutcomeUnknown() {
        return true;
      },
    },
  });
  const prep2 = await h2.coordinator.prepare({
    attemptId: 'att-mb',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    relayConnectionEpoch: 'relay-epoch-1',
    signal: new AbortController().signal,
  });
  assert.equal(prep2.ok, true);
  assert.ok(prep2.ok);
  const commitPromise = h2.coordinator.commit({
    attemptId: 'att-mb',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    connectionEpoch: prep2.connectionEpoch,
    prepareToken: prep2.prepareToken,
    signal: new AbortController().signal,
  });
  await drainMicrotasks();
  assert.equal(h2.coordinator.getSnapshot().phase, 'barrier');

  const barrierWrite = await h2.coordinator.dispatchWrite(OP_2, new Uint8Array([7]));
  assert.equal(barrierWrite.ok, true);
  if (barrierWrite.ok) assert.equal(barrierWrite.path, 'relay');
  ledgerGate.resolve([]);
  const commitRes = await commitPromise;
  assert.equal(commitRes.ok, false);
  assert.equal(h2.stagedSessions[0]!.closedCount, 1);
  assert.equal(h2.stagedSessions[0]!.commitCalls.length, 0);
  assert.equal(h2.initialRelay.writes.length, 1);
  assert.equal(h2.coordinator.getSnapshot().effectivePath, 'relay');

  // Existing in-flight write during Barrier cancels commit and rolls back staged P2P.
  const relayWriteGate = deferred<{ status: 'accepted' | 'rejected' }>();
  const h3 = makeHarness();
  const prep3 = await h3.coordinator.prepare({
    attemptId: 'att-if',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    relayConnectionEpoch: 'relay-epoch-1',
    signal: new AbortController().signal,
  });
  assert.equal(prep3.ok, true);
  assert.ok(prep3.ok);
  h3.initialRelay.writeImpl = () => relayWriteGate.promise;
  const inflight = h3.coordinator.dispatchWrite(OP_3, new Uint8Array([4]));
  await drainMicrotasks();
  const commit3 = await h3.coordinator.commit({
    attemptId: 'att-if',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    connectionEpoch: prep3.connectionEpoch,
    prepareToken: prep3.prepareToken,
    signal: new AbortController().signal,
  });
  assert.equal(commit3.ok, false);
  relayWriteGate.resolve({ status: 'accepted' });
  assert.equal((await inflight).ok, true);
});

test('4. real #453 OperationRecoveryJournal outcome_unknown and unreadable store fail closed', async () => {
  const hUnknown = makeHarness();
  await hUnknown.journal.begin(makeJournalEntry(OP_1, hUnknown.timers.now));
  assert.equal(await hUnknown.journal.markOutcomeUnknown(OP_1), true);
  const blocked = await hUnknown.coordinator.prepare({
    attemptId: 'att-unk',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    relayConnectionEpoch: 'relay-epoch-1',
    signal: new AbortController().signal,
  });
  assert.equal(blocked.ok, false);
  assert.equal(hUnknown.coordinator.getSnapshot().lastAbortReason, 'write_outcome_unknown');
  assert.equal(hUnknown.coordinator.getSnapshot().phase, 'read_only_reconciliation');
  assert.equal(hUnknown.stagedSessions.length, 0);

  // Replay attempt of OP_1 is strictly blocked.
  const replay = await hUnknown.coordinator.dispatchWrite(OP_1, new Uint8Array([1]));
  assert.deepEqual(replay, {
    ok: false,
    operationId: OP_1,
    status: 'outcome_unknown',
    reason: 'already_unknown',
  });

  // Unreadable store fails closed without opening staged P2P.
  const hFail = makeHarness();
  hFail.store.failReads = true;
  const unreadRes = await hFail.coordinator.prepare({
    attemptId: 'att-readfail',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    relayConnectionEpoch: 'relay-epoch-1',
    signal: new AbortController().signal,
  });
  assert.equal(unreadRes.ok, false);
  assert.equal(hFail.coordinator.getSnapshot().lastAbortReason, 'recovery_unavailable');
  assert.equal(hFail.coordinator.getSnapshot().effectivePath, 'relay');
  assert.equal(hFail.stagedSessions.length, 0);
});

test('5. timeouts, digest mismatch, authority/grant/capability change, revocation, and killGeneration roll back cleanly', async () => {
  // Prepare timeout (5_000ms).
  const hPrepTo = makeHarness({
    openStaged: () => new Promise(() => {}),
  });
  const pTo = hPrepTo.coordinator.prepare({
    attemptId: 'att-pto',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    relayConnectionEpoch: 'relay-epoch-1',
    signal: new AbortController().signal,
  });
  await drainMicrotasks();
  await hPrepTo.timers.flush(5_000);
  const pToRes = await pTo;
  assert.equal(pToRes.ok, false);
  if (!pToRes.ok) assert.equal(pToRes.code, 'handoff_prepare_timeout');
  assert.equal(hPrepTo.coordinator.getSnapshot().effectivePath, 'relay');

  // Commit timeout (5_000ms).
  const hComTo = makeHarness();
  const cPrep = await hComTo.coordinator.prepare({
    attemptId: 'att-cto',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    relayConnectionEpoch: 'relay-epoch-1',
    signal: new AbortController().signal,
  });
  assert.ok(cPrep.ok);
  hComTo.stagedSessions[0]!.commitImpl = () => new Promise(() => {});
  const cTo = hComTo.coordinator.commit({
    attemptId: 'att-cto',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    connectionEpoch: cPrep.connectionEpoch,
    prepareToken: cPrep.prepareToken,
    signal: new AbortController().signal,
  });
  await drainMicrotasks();
  await hComTo.timers.flush(5_000);
  const cToRes = await cTo;
  assert.equal(cToRes.ok, false);
  if (!cToRes.ok) assert.equal(cToRes.code, 'handoff_commit_timeout');
  assert.equal(hComTo.stagedSessions[0]!.closedCount, 1);

  // Commit digest mismatch.
  const hMis = makeHarness();
  const mPrep = await hMis.coordinator.prepare({
    attemptId: 'att-mis',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    relayConnectionEpoch: 'relay-epoch-1',
    signal: new AbortController().signal,
  });
  assert.ok(mPrep.ok);
  hMis.stagedSessions[0]!.commitImpl = async () => ({ confirmed: true, commitTokenDigest: 'f'.repeat(64) });
  const mRes = await hMis.coordinator.commit({
    attemptId: 'att-mis',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    connectionEpoch: mPrep.connectionEpoch,
    prepareToken: mPrep.prepareToken,
    signal: new AbortController().signal,
  });
  assert.equal(mRes.ok, false);
  assert.equal(hMis.coordinator.getSnapshot().lastAbortReason, 'commit_digest_mismatch');
  assert.equal(hMis.stagedSessions[0]!.closedCount, 1);

  // Authority / capability / grant / revocation / killGeneration changes mid-Commit.
  const mutations: Array<{ patch: Partial<P2pHandoffAuthorityState>; expectedAbort: string }> = [
    { patch: { grantRevision: 2 }, expectedAbort: 'authority_changed' },
    { patch: { gatewayKeyEpoch: 2 }, expectedAbort: 'authority_changed' },
    { patch: { capabilitySetDigest: CAP_DIGEST_ALT }, expectedAbort: 'capability_mismatch' },
    { patch: { killGeneration: 1 }, expectedAbort: 'kill_generation' },
    { patch: { revoked: true }, expectedAbort: 'revoked' },
  ];
  for (const item of mutations) {
    const h = makeHarness();
    const prep = await h.coordinator.prepare({
      attemptId: 'att-mut',
      p2pSessionId: SESSION_ID,
      routeGeneration: 1,
      p2pBindingDigest: BINDING_DIGEST,
      relayConnectionEpoch: 'relay-epoch-1',
      signal: new AbortController().signal,
    });
    assert.ok(prep.ok);
    h.stagedSessions[0]!.commitImpl = async (args) => {
      h.setAuthority(item.patch);
      return { confirmed: true, commitTokenDigest: args.commitTokenDigest };
    };
    const res = await h.coordinator.commit({
      attemptId: 'att-mut',
      p2pSessionId: SESSION_ID,
      routeGeneration: 1,
      p2pBindingDigest: BINDING_DIGEST,
      connectionEpoch: prep.connectionEpoch,
      prepareToken: prep.prepareToken,
      signal: new AbortController().signal,
    });
    assert.equal(res.ok, false);
    assert.equal(h.coordinator.getSnapshot().lastAbortReason, item.expectedAbort);
    assert.equal(h.stagedSessions[0]!.closedCount, 1);
    assert.equal(h.coordinator.getSnapshot().effectivePath, 'relay');
  }
});

test('6 & 7. close failures poison cleanup while preserving Relay; late out-of-order closes are ignored', async () => {
  const h = makeHarness();
  const prep = await h.coordinator.prepare({
    attemptId: 'att-closefail',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    relayConnectionEpoch: 'relay-epoch-1',
    signal: new AbortController().signal,
  });
  assert.ok(prep.ok);
  const rolledSession = h.stagedSessions[0]!;
  rolledSession.closeResultOverride = { ok: false, error: new Error('dc_close_boom') };
  await h.coordinator.rollback({
    attemptId: 'att-closefail',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    reason: 'direct_unavailable',
    prepareToken: prep.prepareToken,
  });
  assert.equal(h.coordinator.getSnapshot().cleanupPoisoned, true);
  assert.equal(h.coordinator.getSnapshot().closeFailures.length, 1);
  assert.equal(h.coordinator.getSnapshot().effectivePath, 'relay');
  const blocked = await h.coordinator.prepare({
    attemptId: 'att-after-poison',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    relayConnectionEpoch: 'relay-epoch-1',
    signal: new AbortController().signal,
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.reason, 'cleanup_blocked');

  // Out-of-order late close from retired sessionId never corrupts active Direct session.
  const h2 = makeHarness();
  const firstPrep = await h2.coordinator.prepare({
    attemptId: 'att-old',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    relayConnectionEpoch: 'relay-epoch-1',
    signal: new AbortController().signal,
  });
  assert.ok(firstPrep.ok);
  const retired = h2.stagedSessions[0]!;
  await h2.coordinator.rollback({
    attemptId: 'att-old',
    p2pSessionId: SESSION_ID,
    routeGeneration: 1,
    reason: 'direct_unavailable',
    prepareToken: firstPrep.prepareToken,
  });
  await runFullHandoff(h2);
  const activeDirectId = h2.coordinator.getSnapshot().activeSessionId;
  assert.ok(activeDirectId);
  const late = h2.coordinator.handleSessionClosed(retired.sessionId, { ok: true });
  assert.equal(late.matched, false);
  assert.equal(h2.coordinator.getSnapshot().phase, 'direct_active');
  assert.equal(h2.coordinator.getSnapshot().activeSessionId, activeDirectId);

  // Active Direct close failure during fallback poisons cleanup yet restores fresh Relay.
  const activeDirect = h2.stagedSessions[1]!;
  activeDirect.closeResultOverride = { ok: false, underlyingError: new Error('direct_dc_close_failed') };
  await h2.coordinator.triggerFallback('ice_failed');
  assert.equal(h2.coordinator.getSnapshot().cleanupPoisoned, true);
  assert.equal(h2.coordinator.getSnapshot().closeFailures.length, 1);
  assert.equal(h2.coordinator.getSnapshot().effectivePath, 'relay');
  assert.equal(h2.coordinator.getSnapshot().phase, 'relay_active');
  assert.notEqual(h2.relaySessions[1]!.connectionEpoch, activeDirect.connectionEpoch);
});

test('8. multiplexer rejects stale epoch/generation, staged/standby business frames, handles duplicates and gaps', () => {
  const mux = new P2pSessionMultiplexer();
  const relay = makeFakeSession({
    sessionId: 'r-1',
    role: 'relay',
    connectionEpoch: 're-1',
    commitConnectionEpoch: 1,
    routeGeneration: 2,
  });
  const direct = makeFakeSession({
    sessionId: 'd-1',
    role: 'direct',
    connectionEpoch: 'de-2',
    commitConnectionEpoch: 2,
    routeGeneration: 2,
  });
  mux.installActive(relay);
  mux.installStaged(direct);

  assert.deepEqual(
    mux.classifyFrame({ sessionId: 'd-1', role: 'direct', connectionEpoch: 'de-2', routeGeneration: 2, sequence: 1, isBusinessFrame: true, isControlFrame: false }),
    { status: 'rejected', reason: 'quarantined_business_frame' },
  );
  assert.equal(
    mux.classifyFrame({ sessionId: 'd-1', role: 'direct', connectionEpoch: 'de-2', routeGeneration: 2, sequence: 1, isBusinessFrame: false, isControlFrame: true }).status,
    'accepted',
  );
  assert.deepEqual(
    mux.classifyFrame({ sessionId: 'd-1', role: 'direct', connectionEpoch: 'de-2', routeGeneration: 1, sequence: 2, isBusinessFrame: false, isControlFrame: true }),
    { status: 'rejected', reason: 'stale_generation' },
  );
  assert.deepEqual(
    mux.classifyFrame({ sessionId: 'd-1', role: 'direct', connectionEpoch: 'wrong', routeGeneration: 2, sequence: 2, isBusinessFrame: false, isControlFrame: true }),
    { status: 'rejected', reason: 'stale_epoch' },
  );

  mux.promoteStagedToActive();
  assert.deepEqual(
    mux.classifyFrame({ sessionId: 'r-1', role: 'relay', connectionEpoch: 're-1', routeGeneration: 2, sequence: 1, isBusinessFrame: true, isControlFrame: false }),
    { status: 'rejected', reason: 'standby_business_frame' },
  );
  assert.equal(
    mux.classifyFrame({ sessionId: 'r-1', role: 'relay', connectionEpoch: 're-1', routeGeneration: 2, sequence: 1, isBusinessFrame: false, isControlFrame: true }).status,
    'accepted',
  );
  assert.equal(
    mux.classifyFrame({ sessionId: 'd-1', role: 'direct', connectionEpoch: 'de-2', routeGeneration: 2, sequence: 1, isBusinessFrame: true, isControlFrame: false }).status,
    'accepted',
  );
  assert.deepEqual(
    mux.classifyFrame({ sessionId: 'd-1', role: 'direct', connectionEpoch: 'de-2', routeGeneration: 2, sequence: 1, isBusinessFrame: true, isControlFrame: false }),
    { status: 'duplicate', sequence: 1, sessionRole: 'direct' },
  );
  assert.deepEqual(
    mux.classifyFrame({ sessionId: 'd-1', role: 'direct', connectionEpoch: 'de-2', routeGeneration: 2, sequence: 3, isBusinessFrame: true, isControlFrame: false }),
    { status: 'resync_required', sessionRole: 'direct', expectedSequence: 2, receivedSequence: 3 },
  );
  assert.deepEqual(
    mux.classifyFrame({ sessionId: 'd-1', role: 'direct', connectionEpoch: 'de-2', routeGeneration: 2, sequence: 0, isBusinessFrame: true, isControlFrame: false }),
    { status: 'rejected', reason: 'invalid_sequence' },
  );
  assert.deepEqual(
    mux.classifyFrame({ sessionId: 'ghost', role: 'direct', connectionEpoch: 'de-2', routeGeneration: 2, sequence: 1, isBusinessFrame: true, isControlFrame: false }),
    { status: 'rejected', reason: 'closed_session' },
  );
});

test('9 & 14. planned fallback drains settled write cleanly; unsettled timeout marks durable outcome_unknown and enters read_only_reconciliation', async () => {
  // Clean drain on quality_degraded.
  const h1 = makeHarness();
  await runFullHandoff(h1);
  const direct1 = h1.stagedSessions[0]!;
  const writeGate1 = deferred<{ status: 'accepted' | 'rejected' }>();
  direct1.writeImpl = () => writeGate1.promise;
  const w1 = h1.coordinator.dispatchWrite(OP_1, new Uint8Array([1]));
  await drainMicrotasks();
  assert.equal(h1.coordinator.getSnapshot().writeStatuses[OP_1], 'submitting');

  const fb1 = h1.coordinator.triggerFallback('quality_degraded');
  await drainMicrotasks();
  assert.equal(h1.coordinator.getSnapshot().phase, 'draining_to_relay');
  // New writes rejected while draining.
  const rejectedDuringDrain = await h1.coordinator.dispatchWrite(OP_2, new Uint8Array([2]));
  assert.deepEqual(rejectedDuringDrain, { ok: false, operationId: OP_2, status: 'rejected', reason: 'draining' });

  writeGate1.resolve({ status: 'accepted' });
  await w1;
  await fb1;
  const freshRelay1 = h1.relaySessions[1]!;
  assert.equal(h1.coordinator.getSnapshot().phase, 'relay_active');
  assert.equal(h1.coordinator.getSnapshot().effectivePath, 'relay');
  assert.notEqual(freshRelay1.connectionEpoch, direct1.connectionEpoch);
  assert.notEqual(freshRelay1.connectionEpoch, h1.initialRelay.connectionEpoch);
  assert.equal(freshRelay1.shadowCalls[0]!.cursor, null);
  assert.equal(h1.coordinator.getSnapshot().writeStatuses[OP_1], 'accepted');

  // Unsettled Direct write during kill_generation drain times out -> durable outcome_unknown + read_only_reconciliation.
  const h2 = makeHarness({ plannedDrainTimeoutMs: 5_000 });
  await runFullHandoff(h2);
  const direct2 = h2.stagedSessions[0]!;
  direct2.writeImpl = () => new Promise(() => {});
  void h2.coordinator.dispatchWrite(OP_2, new Uint8Array([2]));
  await drainMicrotasks();

  const fb2 = h2.coordinator.triggerFallback('kill_generation');
  await h2.timers.flush(5_000);
  await fb2;
  assert.equal(h2.coordinator.getSnapshot().phase, 'read_only_reconciliation');
  assert.equal(h2.coordinator.getSnapshot().writeStatuses[OP_2], 'outcome_unknown');
  const persisted = await h2.journal.load();
  assert.equal(persisted.find((e) => e.operationId === OP_2)?.state, 'outcome_unknown');
  // Read-only operation.status query allowed; duplicate/new writes blocked.
  h2.relaySessions[1]!.statusImpl = async () => ({ status: 'outcome_unknown' });
  const qRes = await h2.coordinator.queryOperationStatus(OP_2);
  assert.deepEqual(qRes, { ok: true, operationId: OP_2, status: 'outcome_unknown', path: 'relay' });
  assert.equal((await h2.coordinator.dispatchWrite(OP_2, new Uint8Array([2]))).ok, false);
  assert.equal((await h2.coordinator.dispatchWrite(OP_3, new Uint8Array([3]))).ok, false);
});

test('10. hard fallback persists outcome_unknown without replay; revoked closes both without re-authenticating Relay', async () => {
  const hardReasons = ['udp_blocked', 'ice_failed', 'noise_failed', 'network_changed', 'app_backgrounded', 'lease_expired', 'authority_changed'] as const;
  for (const reason of hardReasons) {
    const h = makeHarness();
    await runFullHandoff(h);
    const direct = h.stagedSessions[0]!;
    direct.writeImpl = () => new Promise(() => {});
    void h.coordinator.dispatchWrite(OP_1, new Uint8Array([5]));
    await drainMicrotasks();
    await h.coordinator.triggerFallback(reason);
    assert.equal(h.coordinator.getSnapshot().phase, 'read_only_reconciliation', reason);
    assert.equal(h.coordinator.getSnapshot().effectivePath, 'relay', reason);
    assert.equal(h.coordinator.getSnapshot().writeStatuses[OP_1], 'outcome_unknown', reason);
    assert.equal(h.relaySessions.length, 2, reason);
    assert.equal(h.relaySessions[1]!.writes.length, 0, reason);
    assert.equal((await h.journal.load()).find((e) => e.operationId === OP_1)?.state, 'outcome_unknown', reason);
  }

  // Revoked closes both Direct and standby Relay without opening a new authenticated Relay.
  const hRev = makeHarness();
  await runFullHandoff(hRev);
  const directRev = hRev.stagedSessions[0]!;
  directRev.writeImpl = () => new Promise(() => {});
  void hRev.coordinator.dispatchWrite(OP_1, new Uint8Array([5]));
  await drainMicrotasks();
  await hRev.coordinator.triggerFallback('revoked');
  assert.equal(hRev.coordinator.getSnapshot().phase, 'revoked');
  assert.equal(hRev.coordinator.getSnapshot().effectivePath, 'none');
  assert.equal(hRev.coordinator.getSnapshot().relayMode, 'closed');
  assert.equal(hRev.coordinator.getSnapshot().directMode, 'closed');
  assert.equal(directRev.closedCount, 1);
  assert.equal(hRev.initialRelay.closedCount, 1);
  assert.equal(hRev.relaySessions.length, 1);
  assert.equal((await hRev.journal.load()).find((e) => e.operationId === OP_1)?.state, 'outcome_unknown');
});

test('11. strict route preferences and failureCooldownActive block handoff', async () => {
  for (const patch of [
    { strictRoutePreference: 'ssh-only' as const },
    { strictRoutePreference: 'relay-only' as const },
    { failureCooldownActive: true },
  ]) {
    const h = makeHarness({ authority: patch });
    const res = await h.coordinator.prepare({
      attemptId: 'att-pref',
      p2pSessionId: SESSION_ID,
      routeGeneration: 1,
      p2pBindingDigest: BINDING_DIGEST,
      relayConnectionEpoch: 'relay-epoch-1',
      signal: new AbortController().signal,
    });
    assert.equal(res.ok, false);
    assert.equal(h.stagedSessions.length, 0);
    assert.equal(h.coordinator.getSnapshot().effectivePath, 'relay');
  }
});

test('12. SecureFrameTransport.closeWithResult and handoffBoundary report cleanup failures without masking', async () => {
  const secErr = new Error('noise_close_failed');
  const undErr = new Error('socket_close_failed');
  const transport = new SecureFrameTransport({
    secure: {
      sendSequence: 0,
      receiveSequence: 0,
      async seal(bytes) { return bytes; },
      async open(bytes) { return bytes; },
      async close() { throw secErr; },
    },
    async sendFrame() {},
    async closeUnderlying() { throw undErr; },
  });
  let closeEventCode: string | null = null;
  transport.onClose((event) => { closeEventCode = event.code; });
  const res = await transport.closeWithResult('test_close');
  assert.equal(res.ok, false);
  assert.equal(res.secureError, secErr);
  assert.equal(res.underlyingError, undErr);
  assert.equal(transport.isClosed, true);
  assert.equal(closeEventCode, 'test_close');
  assert.deepEqual(await transport.closeWithResult('again'), res);

  // Backwards-compatible close() resolves cleanly without throwing.
  await transport.close('compat');

  // Boundary helper translates attempt close failures cleanly.
  assert.deepEqual(
    toSessionCloseResultFromAttemptClose({
      attemptId: 'a-1',
      p2pSessionId: SESSION_ID,
      reason: 'normal',
      cleanup: 'complete',
    }),
    { ok: true },
  );
  const boundaryFail = await closeAttemptHandleWithResult({
    async close() {},
    getSnapshot: () => ({
      attemptId: 'a-1',
      p2pSessionId: SESSION_ID,
      phase: 'closed',
      candidateState: 'complete',
      iceState: 'closed',
      authState: 'failed',
      dataChannelState: 'closed',
      cleanup: 'failed',
      localCandidateCount: 0,
      remoteCandidateCount: 0,
    }),
  });
  assert.equal(boundaryFail.ok, false);
});

function makeQualityPolicy(): QualityPolicy {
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
  };
}

function makeQualityPair(windowIndex: number, now: number, degrade = false): { relay: QualityReport; direct: QualityReport } {
  const base = {
    v: P2P_WIRE_VERSION,
    policyVersion: P2P_QUALITY_POLICY_VERSION,
    policyRevision: 1,
    killGeneration: 0,
    routeGeneration: 1,
    p2pSessionId: SESSION_ID,
    p2pBindingDigest: BINDING_DIGEST,
    windowIndex,
    comparedNetworkStateDigest: NET_DIGEST,
    probeVersion: P2P_QUALITY_PROBE_VERSION,
    windowStartedAt: now - 5_000,
    windowEndedAt: now,
    completeWindow: true,
    timeoutSamples: 0,
  };
  return {
    relay: { ...base, path: 'relay', validSamples: 10, failedSamples: 0, rttP50Micros: 100_000, rttP95Micros: 120_000, throughputBytesPerSecond: 1_000_000 },
    direct: {
      ...base,
      path: 'direct',
      validSamples: 10,
      failedSamples: 0,
      rttP50Micros: degrade ? 180_000 : 40_000,
      rttP95Micros: degrade ? 220_000 : 60_000,
      throughputBytesPerSecond: degrade ? 400_000 : 3_000_000,
    },
  };
}

test('13. end-to-end integration: P2pPathController + P2pSafeHandoffCoordinator handle pass->direct->degrade->fallback and network_changed with outcome_unknown', async () => {
  const h = makeHarness();
  const starts: P2pStartAttemptInput[] = [];
  const policy: P2pAttemptPolicyInput = {
    enabled: true,
    policyRevision: 1,
    killGeneration: 0,
    issuedAt: h.timers.now - 1_000,
    expiresAt: h.timers.now + 600_000,
    qualityPolicy: makeQualityPolicy(),
  };
  const controller = new P2pPathController({
    timers: h.timers,
    now: () => h.timers.now,
    random: () => 0.5,
    policy,
    handoffCoordinator: h.coordinator,
    checkCapability: async () => ({ available: true }),
    requestTicket: async () => ({ p2pSessionId: SESSION_ID }),
    startAttempt: async (input) => {
      starts.push(input);
      const handle: P2pAttemptHandleContract = {
        attemptId: input.attemptId,
        ticketSessionId: SESSION_ID,
        async cancel() {},
        async close() {},
      };
      return handle;
    },
  });
  const relayCtx: P2pRelayContext = {
    routeKind: 'relay',
    strictRoutePreference: 'auto',
    gatewayId: 'gw-469',
    deviceId: 'dev-469',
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

  controller.onRelayReady(relayCtx);
  await h.timers.flush(0);
  const first = starts[0]!;
  first.callbacks.onCandidateState(first.attemptId, 'complete');
  first.callbacks.onIceState(first.attemptId, 'checking');
  first.callbacks.onIceState(first.attemptId, 'connected');
  first.callbacks.onAuthState(first.attemptId, 'authenticated', { p2pBindingDigest: BINDING_DIGEST, leaseValid: true });
  for (let i = 0; i < 3; i += 1) {
    h.timers.now += 5_000;
    first.callbacks.onQualityPair(first.attemptId, makeQualityPair(i, h.timers.now, false));
  }
  await drainMicrotasks(50);
  await h.timers.flush(0);
  assert.equal(controller.getSnapshot().effectivePath, 'direct');
  assert.equal(controller.getSnapshot().switchState, 'committed');
  assert.equal(h.coordinator.getSnapshot().phase, 'direct_active');

  // 3 degrade windows trigger planned fallback back to Relay with a fresh connectionEpoch.
  for (let i = 3; i < 6; i += 1) {
    h.timers.now += 5_000;
    first.callbacks.onQualityPair(first.attemptId, makeQualityPair(i, h.timers.now, true));
  }
  await drainMicrotasks(50);
  await h.timers.flush(0);
  assert.equal(controller.getSnapshot().effectivePath, 'relay');
  assert.equal(h.coordinator.getSnapshot().phase, 'relay_active');
  assert.equal(h.coordinator.getSnapshot().fallbackReason, 'quality_degraded');
  const relay2 = h.relaySessions[1]!;
  assert.notEqual(relay2.connectionEpoch, h.initialRelay.connectionEpoch);

  // Sync the controller with the fresh Relay connectionEpoch produced by fallback.
  controller.onRelayReady({ ...relayCtx, connectionEpoch: relay2.connectionEpoch });

  // Re-establish Direct after cooldown, leave a Direct write unsettled, and fire onNetworkChanged().
  await h.timers.flush(MIN_RETRY_COOLDOWN_MS);
  await drainMicrotasks(20);
  const second = starts[1]!;
  assert.ok(second);
  second.callbacks.onCandidateState(second.attemptId, 'complete');
  second.callbacks.onIceState(second.attemptId, 'checking');
  second.callbacks.onIceState(second.attemptId, 'connected');
  second.callbacks.onAuthState(second.attemptId, 'authenticated', { p2pBindingDigest: BINDING_DIGEST, leaseValid: true });
  for (let i = 0; i < 3; i += 1) {
    h.timers.now += 5_000;
    second.callbacks.onQualityPair(second.attemptId, makeQualityPair(i, h.timers.now, false));
  }
  await drainMicrotasks(50);
  await h.timers.flush(0);
  assert.equal(h.coordinator.getSnapshot().phase, 'direct_active');
  h.stagedSessions[1]!.writeImpl = () => new Promise(() => {});
  void h.coordinator.dispatchWrite(OP_3, new Uint8Array([8]));
  await drainMicrotasks(20);
  controller.onNetworkChanged();
  await drainMicrotasks(50);
  await h.timers.flush(0);
  assert.equal(controller.getSnapshot().effectivePath, 'relay');
  assert.equal(h.coordinator.getSnapshot().phase, 'read_only_reconciliation');
  assert.equal(h.coordinator.getSnapshot().writeStatuses[OP_3], 'outcome_unknown');
  assert.equal((await h.journal.load()).find((e) => e.operationId === OP_3)?.state, 'outcome_unknown');
  await controller.dispose();
});

test('15. [P1 #1] late sendBusinessWrite resolve, recordWriteDispatch unwind, and settleWrite guard never erase durable outcome_unknown', async () => {
  // Late sendBusinessWrite resolve after drain timeout keeps outcome_unknown everywhere.
  const h1 = makeHarness({ plannedDrainTimeoutMs: 5_000 });
  await runFullHandoff(h1);
  const direct1 = h1.stagedSessions[0]!;
  const lateWrite = deferred<{ status: 'accepted' | 'rejected' }>();
  direct1.writeImpl = () => lateWrite.promise;
  const writePromise = h1.coordinator.dispatchWrite(OP_1, new Uint8Array([1]));
  await drainMicrotasks(20);
  const fb = h1.coordinator.triggerFallback('quality_degraded');
  await h1.timers.flush(5_000);
  await fb;
  lateWrite.resolve({ status: 'accepted' });
  const writeOutcome = await writePromise;
  assert.equal(writeOutcome.ok, false);
  assert.equal(writeOutcome.status, 'outcome_unknown');
  assert.equal(h1.coordinator.getSnapshot().writeStatuses[OP_1], 'outcome_unknown');
  assert.equal((await h1.journal.load()).find((e) => e.operationId === OP_1)?.state, 'outcome_unknown');

  // Direct createJournalWriteFenceLedger().settleWrite() refuses to delete outcome_unknown.
  await h1.ledger.settleWrite?.(OP_1, 'accepted');
  assert.equal((await h1.journal.load()).find((e) => e.operationId === OP_1)?.state, 'outcome_unknown');

  // Also test fresh unhydrated ledger refuses to delete pre-existing outcome_unknown.
  const store2 = new MemorySecureStore();
  const journal2 = createOperationRecoveryJournal(RECOVERY_SCOPE, { storage: store2 });
  await journal2.begin(makeJournalEntry(OP_2, 1_800_000_000_000));
  assert.equal(await journal2.markOutcomeUnknown(OP_2), true);
  const unhydratedLedger = createJournalWriteFenceLedger(journal2);
  await unhydratedLedger.settleWrite?.(OP_2, 'rejected');
  assert.equal((await journal2.load()).find((e) => e.operationId === OP_2)?.state, 'outcome_unknown');

  // Fallback during recordWriteDispatch + subsequent throw keeps outcome_unknown without deleting.
  const recGate = deferred<void>();
  let recordCalls = 0;
  const h3 = makeHarness({
    ledger: {
      async loadUnknownOperationIds() { return []; },
      async markOutcomeUnknown() { return true; },
      async recordWriteDispatch() {
        recordCalls += 1;
        await recGate.promise;
        throw new Error('write_outcome_unknown');
      },
      async settleWrite() { throw new Error('must_not_settle_unknown'); },
    },
  });
  await runFullHandoff(h3);
  const w3 = h3.coordinator.dispatchWrite(OP_3, new Uint8Array([3]));
  await drainMicrotasks(10);
  const fb3 = h3.coordinator.triggerFallback('ice_failed');
  await drainMicrotasks(10);
  recGate.resolve();
  const res3 = await w3;
  await fb3;
  assert.equal(recordCalls, 1);
  assert.equal(res3.ok, false);
  assert.equal(res3.status, 'outcome_unknown');
  assert.equal(h3.coordinator.getSnapshot().writeStatuses[OP_3], 'outcome_unknown');
});

test('16. [P1 #2] fresh coordinator hydrates durable outcome_unknown before first dispatchWrite and fails closed if unreadable', async () => {
  const sharedStore = new MemorySecureStore();
  const existingJournal = createOperationRecoveryJournal(RECOVERY_SCOPE, { storage: sharedStore });
  await existingJournal.begin(makeJournalEntry(OP_1, 1_800_000_000_000));
  await existingJournal.markOutcomeUnknown(OP_1);

  const ledger = createJournalWriteFenceLedger(existingJournal, {
    buildJournalEntry: (entry) => makeJournalEntry(entry.operationId, entry.dispatchedAt),
  });
  const relay = makeFakeSession({ sessionId: 'r-hyd', role: 'relay', connectionEpoch: 're-hyd', commitConnectionEpoch: 1 });
  const timers = new FakeTimers();
  const coord = new P2pSafeHandoffCoordinator({
    initialRelaySession: relay,
    sessionFactory: {
      async openStagedP2pSession() { throw new Error('unexpected'); },
      async openFreshRelaySession() { throw new Error('unexpected'); },
    },
    writeFenceLedger: ledger,
    getAuthority: () => makeAuthority(),
    sha256: sha256Bytes,
    timers,
    now: () => timers.now,
  });

  // Concurrent first writes share hydration and both fail closed without dispatching.
  const [r1, r2] = await Promise.all([
    coord.dispatchWrite(OP_1, new Uint8Array([1])),
    coord.dispatchWrite(OP_2, new Uint8Array([2])),
  ]);
  assert.deepEqual(r1, { ok: false, operationId: OP_1, status: 'outcome_unknown', reason: 'already_unknown' });
  assert.deepEqual(r2, { ok: false, operationId: OP_2, status: 'rejected', reason: 'read_only_reconciliation' });
  assert.equal(relay.writes.length, 0);
  assert.equal(coord.getSnapshot().phase, 'read_only_reconciliation');

  // Unreadable store on fresh coordinator fails closed with zero dispatch.
  const hUnreadable = makeHarness();
  hUnreadable.store.failReads = true;
  const blocked = await hUnreadable.coordinator.dispatchWrite(OP_1, new Uint8Array([9]));
  assert.deepEqual(blocked, { ok: false, operationId: OP_1, status: 'rejected', reason: 'read_only_reconciliation' });
  assert.equal(hUnreadable.initialRelay.writes.length, 0);
  assert.equal(hUnreadable.coordinator.getSnapshot().lastAbortReason, 'recovery_unavailable');
});

test('17. [P1 #3] settleWrite failure enters read_only_reconciliation / Direct fallback; post-recordWriteDispatch re-checks state and authority', async () => {
  // Relay settleWrite failure -> read_only_reconciliation.
  const markedRelay: string[] = [];
  const hRelay = makeHarness({
    ledger: {
      async loadUnknownOperationIds() { return []; },
      async markOutcomeUnknown(id) { markedRelay.push(id); return true; },
      async settleWrite() { throw new Error('settle_boom'); },
    },
  });
  const sr = await hRelay.coordinator.dispatchWrite(OP_1, new Uint8Array([1]));
  assert.deepEqual(sr, { ok: false, operationId: OP_1, status: 'outcome_unknown', reason: 'ledger_failed' });
  assert.deepEqual(markedRelay, [OP_1]);
  assert.equal(hRelay.coordinator.getSnapshot().phase, 'read_only_reconciliation');
  assert.equal((await hRelay.coordinator.dispatchWrite(OP_2, new Uint8Array([2]))).ok, false);

  // Direct settleWrite failure -> hard fallback to Relay in read_only_reconciliation.
  const hDirect = makeHarness({
    ledger: {
      async loadUnknownOperationIds() { return []; },
      async markOutcomeUnknown() { return true; },
      async settleWrite() { throw new Error('direct_settle_boom'); },
    },
  });
  await runFullHandoff(hDirect);
  const sd = await hDirect.coordinator.dispatchWrite(OP_1, new Uint8Array([1]));
  await drainMicrotasks(30);
  assert.deepEqual(sd, { ok: false, operationId: OP_1, status: 'outcome_unknown', reason: 'ledger_failed' });
  assert.equal(hDirect.coordinator.getSnapshot().phase, 'read_only_reconciliation');
  assert.equal(hDirect.coordinator.getSnapshot().effectivePath, 'relay');

  // Concurrent Relay write entering read_only_reconciliation while recordWriteDispatch is suspended blocks resuming write.
  const gate1 = deferred<void>();
  let calls = 0;
  const hConc = makeHarness({
    ledger: {
      async loadUnknownOperationIds() { return []; },
      async markOutcomeUnknown() { return true; },
      async recordWriteDispatch() {
        calls += 1;
        if (calls === 1) await gate1.promise;
      },
      async settleWrite() {},
    },
  });
  hConc.initialRelay.writeImpl = async (args) => {
    if (args.operationId === OP_2) throw new Error('relay_ambiguous');
    return { status: 'accepted' };
  };
  const first = hConc.coordinator.dispatchWrite(OP_1, new Uint8Array([1]));
  await drainMicrotasks(10);
  const second = await hConc.coordinator.dispatchWrite(OP_2, new Uint8Array([2]));
  assert.equal(second.status, 'outcome_unknown');
  assert.equal(hConc.coordinator.getSnapshot().phase, 'read_only_reconciliation');
  gate1.resolve();
  const firstRes = await first;
  assert.deepEqual(firstRes, { ok: false, operationId: OP_1, status: 'rejected', reason: 'read_only_reconciliation' });
  assert.equal(hConc.initialRelay.writes.filter((w) => w.operationId === OP_1).length, 0);
});

test('18. [P1 #4] revoked during openFreshRelaySession revokes instead of installing freshRelay; Relay revoke fences synchronously and blocks writes', async () => {
  const openGate = deferred<P2pProtocolSessionHandle>();
  let lateRelay: FakeSession | null = null;
  const h = makeHarness({
    async openFreshRelay() { return openGate.promise; },
  });
  await runFullHandoff(h);
  const fb = h.coordinator.triggerFallback('ice_failed');
  await drainMicrotasks(20);
  const rev = h.coordinator.triggerFallback('revoked');
  lateRelay = makeFakeSession({ sessionId: 'late-relay', role: 'relay', connectionEpoch: 're-late', commitConnectionEpoch: 99 });
  openGate.resolve(lateRelay);
  await Promise.all([fb, rev]);
  assert.equal(h.coordinator.getSnapshot().phase, 'revoked');
  assert.equal(h.coordinator.getSnapshot().effectivePath, 'none');
  assert.equal(lateRelay.closedCount, 1);

  // Relay revocation checks authority.revoked and fences synchronously before awaiting markOutcomeUnknown.
  const markGate = deferred<boolean>();
  const hRel = makeHarness({
    ledger: {
      async loadUnknownOperationIds() { return []; },
      async markOutcomeUnknown() { return markGate.promise; },
    },
  });
  hRel.setAuthority({ revoked: true });
  const blocked = await hRel.coordinator.dispatchWrite(OP_1, new Uint8Array([1]));
  assert.deepEqual(blocked, { ok: false, operationId: OP_1, status: 'rejected', reason: 'revoked' });
  assert.equal(hRel.coordinator.getSnapshot().phase, 'revoked');
  assert.equal(hRel.initialRelay.closedCount, 1);
  markGate.resolve(true);

  // Concurrent Relay revocations serialize and close initialRelay exactly once.
  const hSer = makeHarness();
  await Promise.all([hSer.coordinator.triggerFallback('revoked'), hSer.coordinator.triggerFallback('revoked')]);
  assert.equal(hSer.initialRelay.closedCount, 1);
});

test('19. [P1 #5] concurrent prepare, prepare across revoke, detached close gate, and Relay death mid-Commit all fail closed', async () => {
  // Concurrent prepare() rejected while first prepare awaits ledger scan.
  const ledgerGate = deferred<readonly string[]>();
  const hConc = makeHarness({
    ledger: {
      async loadUnknownOperationIds() { return ledgerGate.promise; },
      async markOutcomeUnknown() { return true; },
    },
  });
  const p1 = hConc.coordinator.prepare({
    attemptId: 'a1', p2pSessionId: SESSION_ID, routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST, relayConnectionEpoch: 'relay-epoch-1', signal: new AbortController().signal,
  });
  const p2 = await hConc.coordinator.prepare({
    attemptId: 'a2', p2pSessionId: SESSION_ID, routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST, relayConnectionEpoch: 'relay-epoch-1', signal: new AbortController().signal,
  });
  assert.equal(p2.ok, false);
  ledgerGate.resolve([]);
  assert.equal((await p1).ok, true);

  // Revoke during openStagedP2pSession preserves lastAbortReason='revoked' and never installs staged.
  const stageGate = deferred<P2pProtocolSessionHandle>();
  const hRev = makeHarness({ openStaged: () => stageGate.promise });
  const pRev = hRev.coordinator.prepare({
    attemptId: 'a-rev', p2pSessionId: SESSION_ID, routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST, relayConnectionEpoch: 'relay-epoch-1', signal: new AbortController().signal,
  });
  await drainMicrotasks(10);
  const revTask = hRev.coordinator.triggerFallback('revoked');
  const lateStaged = makeFakeSession({ sessionId: 'late-st', role: 'direct', connectionEpoch: 'de-late', commitConnectionEpoch: 8 });
  stageGate.resolve(lateStaged);
  const pRevRes = await pRev;
  await revTask;
  assert.equal(pRevRes.ok, false);
  assert.equal(hRev.coordinator.getSnapshot().phase, 'revoked');
  assert.equal(hRev.coordinator.getSnapshot().lastAbortReason, 'revoked');
  assert.equal(lateStaged.closedCount, 1);

  // Relay dying mid-Commit prevents Direct promotion.
  const hDie = makeHarness();
  const prepDie = await hDie.coordinator.prepare({
    attemptId: 'a-die', p2pSessionId: SESSION_ID, routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST, relayConnectionEpoch: 'relay-epoch-1', signal: new AbortController().signal,
  });
  assert.ok(prepDie.ok);
  const stagedDie = hDie.stagedSessions[0]!;
  stagedDie.commitImpl = async (args) => {
    hDie.coordinator.handleSessionClosed(hDie.initialRelay.sessionId, { ok: true });
    return { confirmed: true, commitTokenDigest: args.commitTokenDigest };
  };
  const commitDie = await hDie.coordinator.commit({
    attemptId: 'a-die', p2pSessionId: SESSION_ID, routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST, connectionEpoch: prepDie.connectionEpoch,
    prepareToken: prepDie.prepareToken, signal: new AbortController().signal,
  });
  assert.equal(commitDie.ok, false);
  assert.notEqual(hDie.coordinator.getSnapshot().phase, 'direct_active');
  assert.equal(stagedDie.closedCount, 1);

  // Detached close still in progress blocks overlapping second prepare().
  const closeGate = deferred<P2pSessionCloseResult>();
  const hClose = makeHarness();
  const prepC = await hClose.coordinator.prepare({
    attemptId: 'a-cl', p2pSessionId: SESSION_ID, routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST, relayConnectionEpoch: 'relay-epoch-1', signal: new AbortController().signal,
  });
  assert.ok(prepC.ok);
  hClose.stagedSessions[0]!.closeWithResult = () => closeGate.promise;
  const rb = hClose.coordinator.rollback({ attemptId: 'a-cl', p2pSessionId: SESSION_ID, routeGeneration: 1, reason: 'direct_unavailable', prepareToken: prepC.prepareToken });
  await drainMicrotasks(5);
  const overlapping = await hClose.coordinator.prepare({
    attemptId: 'a-cl2', p2pSessionId: SESSION_ID, routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST, relayConnectionEpoch: 'relay-epoch-1', signal: new AbortController().signal,
  });
  assert.equal(overlapping.ok, false);
  assert.equal(hClose.stagedSessions.length, 1);
  closeGate.resolve({ ok: true });
  await rb;
});

test('20. [P2 #6 & #7] cleanup not_started fails closed; drain close escalates immediately; clean standby close updates relayMode; staged close aborts pending', async () => {
  const notStarted = await closeAttemptHandleWithResult({
    async close() {},
    getSnapshot: () => ({
      attemptId: 'a-ns', p2pSessionId: SESSION_ID, phase: 'closing',
      candidateState: 'complete', iceState: 'connected', authState: 'authenticated',
      dataChannelState: 'open', cleanup: 'not_started', localCandidateCount: 0, remoteCandidateCount: 0,
    }),
  });
  assert.equal(notStarted.ok, false);

  // Active Direct close during planned drain escalates immediately without waiting 5_000ms.
  const hDrain = makeHarness({ plannedDrainTimeoutMs: 5_000 });
  await runFullHandoff(hDrain);
  const d = hDrain.stagedSessions[0]!;
  d.writeImpl = () => new Promise(() => {});
  void hDrain.coordinator.dispatchWrite(OP_1, new Uint8Array([1]));
  await drainMicrotasks(15);
  const fb = hDrain.coordinator.triggerFallback('quality_degraded');
  await drainMicrotasks(10);
  hDrain.coordinator.handleSessionClosed(d.sessionId, { ok: false, error: new Error('mid_drain_boom') });
  await fb;
  assert.equal(hDrain.coordinator.getSnapshot().phase, 'read_only_reconciliation');
  assert.equal(hDrain.coordinator.getSnapshot().cleanupPoisoned, true);
  assert.equal(hDrain.coordinator.getSnapshot().closeFailures.length, 1);

  // Clean standby Relay close updates relayMode and publishes snapshot.
  const hStandby = makeHarness();
  await runFullHandoff(hStandby);
  const beforeCount = hStandby.snapshots.length;
  const stOutcome = hStandby.coordinator.handleSessionClosed(hStandby.initialRelay.sessionId, { ok: true });
  assert.equal(stOutcome.matched, true);
  assert.equal(hStandby.coordinator.getSnapshot().relayMode, 'closed');
  assert.ok(hStandby.snapshots.length > beforeCount);

  // Unexpected staged close aborts pending handoff immediately.
  const hSt = makeHarness();
  const prepSt = await hSt.coordinator.prepare({
    attemptId: 'a-st', p2pSessionId: SESSION_ID, routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST, relayConnectionEpoch: 'relay-epoch-1', signal: new AbortController().signal,
  });
  assert.ok(prepSt.ok);
  const st = hSt.stagedSessions[0]!;
  hSt.coordinator.handleSessionClosed(st.sessionId, { ok: true });
  await drainMicrotasks(10);
  assert.equal(hSt.coordinator.getSnapshot().directMode, 'closed');
  assert.equal((await hSt.coordinator.commit({
    attemptId: 'a-st', p2pSessionId: SESSION_ID, routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST, connectionEpoch: prepSt.connectionEpoch,
    prepareToken: prepSt.prepareToken, signal: new AbortController().signal,
  })).ok, false);
});

test('21. [P2 #8] demoted Relay preserves control sequence, Direct isolates control vs business sequence, and read_only_reconciliation gates frames and promotion', () => {
  const mux = new P2pSessionMultiplexer();
  const relay = makeFakeSession({ sessionId: 'r-seq', role: 'relay', connectionEpoch: 're-s', commitConnectionEpoch: 1, routeGeneration: 1 });
  const direct = makeFakeSession({ sessionId: 'd-seq', role: 'direct', connectionEpoch: 'de-s', commitConnectionEpoch: 2, routeGeneration: 1 });
  mux.installActive(relay);
  mux.installStaged(direct);
  // Control seq 1 on Relay and Direct before promotion.
  assert.equal(mux.classifyFrame({ sessionId: 'r-seq', role: 'relay', connectionEpoch: 're-s', routeGeneration: 1, sequence: 1, isBusinessFrame: false, isControlFrame: true }).status, 'accepted');
  assert.equal(mux.classifyFrame({ sessionId: 'd-seq', role: 'direct', connectionEpoch: 'de-s', routeGeneration: 1, sequence: 1, isBusinessFrame: false, isControlFrame: true }).status, 'accepted');

  mux.promoteStagedToActive();
  // Replay of control seq 1 on demoted Relay AND promoted Direct must return duplicate.
  assert.equal(mux.classifyFrame({ sessionId: 'r-seq', role: 'relay', connectionEpoch: 're-s', routeGeneration: 1, sequence: 1, isBusinessFrame: false, isControlFrame: true }).status, 'duplicate');
  assert.equal(mux.classifyFrame({ sessionId: 'd-seq', role: 'direct', connectionEpoch: 'de-s', routeGeneration: 1, sequence: 1, isBusinessFrame: false, isControlFrame: true }).status, 'duplicate');
  // Business seq 1 on promoted Direct is accepted; replaying it returns duplicate.
  assert.equal(mux.classifyFrame({ sessionId: 'd-seq', role: 'direct', connectionEpoch: 'de-s', routeGeneration: 1, sequence: 1, isBusinessFrame: true, isControlFrame: false }).status, 'accepted');
  assert.equal(mux.classifyFrame({ sessionId: 'd-seq', role: 'direct', connectionEpoch: 'de-s', routeGeneration: 1, sequence: 1, isBusinessFrame: true, isControlFrame: false }).status, 'duplicate');

  // read_only_reconciliation rejects {true,true} and {false,false}, and blocks promoteStagedToActive().
  const roMux = new P2pSessionMultiplexer();
  const roRelay = makeFakeSession({ sessionId: 'ro-r', role: 'relay', connectionEpoch: 'ro-re', commitConnectionEpoch: 1, routeGeneration: 1 });
  const roDirect = makeFakeSession({ sessionId: 'ro-d', role: 'direct', connectionEpoch: 'ro-de', commitConnectionEpoch: 2, routeGeneration: 1 });
  roMux.installActive(roRelay, 'read_only_reconciliation');
  roMux.installStaged(roDirect);
  assert.deepEqual(roMux.classifyFrame({ sessionId: 'ro-r', role: 'relay', connectionEpoch: 'ro-re', routeGeneration: 1, sequence: 1, isBusinessFrame: true, isControlFrame: true }), { status: 'rejected', reason: 'inactive_session' });
  assert.deepEqual(roMux.classifyFrame({ sessionId: 'ro-r', role: 'relay', connectionEpoch: 'ro-re', routeGeneration: 1, sequence: 1, isBusinessFrame: false, isControlFrame: false }), { status: 'rejected', reason: 'inactive_session' });
  assert.throws(() => roMux.promoteStagedToActive(), /read_only_reconciliation/);
  // Retired sessionId cannot be reinstalled.
  roMux.clearStaged();
  assert.throws(() => roMux.installStaged(roDirect), /retired_session_id/);
});

test('22. [P2 #9] invalid ledger return, fallback timeout late close, duplicate commit, stale attempt rollback, observer throw, and reused sessionId', async () => {
  // Invalid ledger return fails closed.
  const hBad = makeHarness({
    ledger: {
      async loadUnknownOperationIds() { return 'not-an-array' as unknown as readonly string[]; },
      async markOutcomeUnknown() { return true; },
    },
  });
  const badRes = await hBad.coordinator.prepare({
    attemptId: 'a-bad', p2pSessionId: SESSION_ID, routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST, relayConnectionEpoch: 'relay-epoch-1', signal: new AbortController().signal,
  });
  assert.equal(badRes.ok, false);
  assert.equal(hBad.coordinator.getSnapshot().lastAbortReason, 'recovery_unavailable');

  // Reused sessionId rejected by validateStagedProtocolSession.
  const hReuse = makeHarness({
    openStaged: async () => makeFakeSession({ sessionId: 'relay-initial', role: 'direct', connectionEpoch: 'de-new', commitConnectionEpoch: 5 }),
  });
  const reuseRes = await hReuse.coordinator.prepare({
    attemptId: 'a-reuse', p2pSessionId: SESSION_ID, routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST, relayConnectionEpoch: 'relay-epoch-1', signal: new AbortController().signal,
  });
  assert.equal(reuseRes.ok, false);
  assert.equal(hReuse.coordinator.getSnapshot().lastAbortReason, 'invalid_session');

  // Fallback timeout aborts signal and closes late-resolving fresh Relay handle.
  const lateOpen = deferred<P2pProtocolSessionHandle>();
  const openSignals: AbortSignal[] = [];
  const hTo = makeHarness({
    openFreshRelay: async (input) => { openSignals.push(input.signal); return lateOpen.promise; },
  });
  await runFullHandoff(hTo);
  const fbTo = hTo.coordinator.triggerFallback('ice_failed');
  await drainMicrotasks(20);
  await hTo.timers.flush(5_000);
  await fbTo;
  assert.equal(openSignals[0]?.aborted, true);
  const lateRelay = makeFakeSession({ sessionId: 'late-fb-relay', role: 'relay', connectionEpoch: 're-late-fb', commitConnectionEpoch: 77 });
  lateOpen.resolve(lateRelay);
  await drainMicrotasks(20);
  assert.equal(lateRelay.closedCount, 1);

  // Duplicate concurrent commit rejected without double sendCommit; stale attemptId rollback ignored.
  const hDup = makeHarness();
  const prepDup = await hDup.coordinator.prepare({
    attemptId: 'a-dup', p2pSessionId: SESSION_ID, routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST, relayConnectionEpoch: 'relay-epoch-1', signal: new AbortController().signal,
  });
  assert.ok(prepDup.ok);
  await hDup.coordinator.rollback({ attemptId: 'wrong-attempt', p2pSessionId: SESSION_ID, routeGeneration: 1, reason: 'direct_unavailable' });
  assert.equal(hDup.coordinator.getSnapshot().phase, 'preparing');
  const commitGate = deferred<{ confirmed: boolean; commitTokenDigest: string }>();
  const stagedDup = hDup.stagedSessions[0]!;
  stagedDup.commitImpl = () => commitGate.promise;
  const c1 = hDup.coordinator.commit({
    attemptId: 'a-dup', p2pSessionId: SESSION_ID, routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST, connectionEpoch: prepDup.connectionEpoch,
    prepareToken: prepDup.prepareToken, signal: new AbortController().signal,
  });
  await drainMicrotasks(10);
  const c2 = await hDup.coordinator.commit({
    attemptId: 'a-dup', p2pSessionId: SESSION_ID, routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST, connectionEpoch: prepDup.connectionEpoch,
    prepareToken: prepDup.prepareToken, signal: new AbortController().signal,
  });
  assert.equal(c2.ok, false);
  assert.equal(stagedDup.commitCalls.length, 1);
  commitGate.resolve({ confirmed: true, commitTokenDigest: stagedDup.commitCalls[0]!.commitTokenDigest });
  assert.equal((await c1).ok, true);

  // Throwing onSnapshot / onFallbackComplete never rolls back committed Activate or fallback.
  const timers = new FakeTimers();
  const store = new MemorySecureStore();
  const journal = createOperationRecoveryJournal(RECOVERY_SCOPE, { storage: store });
  const relayObs = makeFakeSession({ sessionId: 'r-obs', role: 'relay', connectionEpoch: 're-obs', commitConnectionEpoch: 1 });
  let obsSeq = 2;
  const coordObs = new P2pSafeHandoffCoordinator({
    initialRelaySession: relayObs,
    sessionFactory: {
      async openStagedP2pSession(input) {
        const s = obsSeq++;
        return makeFakeSession({ sessionId: `d-obs-${s}`, role: 'direct', connectionEpoch: `de-obs-${s}`, commitConnectionEpoch: s, routeGeneration: input.routeGeneration });
      },
      async openFreshRelaySession() {
        const s = obsSeq++;
        return makeFakeSession({ sessionId: `r-obs-${s}`, role: 'relay', connectionEpoch: `re-obs-${s}`, commitConnectionEpoch: s });
      },
    },
    writeFenceLedger: createJournalWriteFenceLedger(journal),
    getAuthority: () => makeAuthority(),
    sha256: sha256Bytes,
    timers,
    now: () => timers.now,
    onSnapshot() { throw new Error('observer_boom'); },
    onFallbackComplete() { throw new Error('fallback_observer_boom'); },
  });
  const obsPrep = await coordObs.prepare({
    attemptId: 'a-obs', p2pSessionId: SESSION_ID, routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST, relayConnectionEpoch: 're-obs', signal: new AbortController().signal,
  });
  assert.ok(obsPrep.ok);
  const obsCom = await coordObs.commit({
    attemptId: 'a-obs', p2pSessionId: SESSION_ID, routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST, connectionEpoch: obsPrep.connectionEpoch,
    prepareToken: obsPrep.prepareToken, signal: new AbortController().signal,
  });
  assert.equal(obsCom.ok, true);
  assert.equal(coordObs.getSnapshot().phase, 'direct_active');
  await coordObs.triggerFallback('ice_failed');
  assert.equal(coordObs.getSnapshot().phase, 'relay_active');
});
