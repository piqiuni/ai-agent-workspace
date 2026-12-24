import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  FragmentReassembler,
  MAX_APPLICATION_PAYLOAD_BYTES,
  MAX_HANDSHAKE_FRAME_BYTES,
  MAX_LOGICAL_MESSAGE_BYTES,
  MAX_NOISE_OUTER_FRAME_BYTES,
  MIN_DEGRADE_WINDOWS,
  MIN_PASS_WINDOWS,
  MIN_RETRY_COOLDOWN_MS,
  P2P_NOISE_PROTOCOL_DOMAIN,
  P2P_QUALITY_POLICY_VERSION,
  P2P_WIRE_VERSION,
  PRIMARY_TRANSPORT_PROFILE,
  WERIFT_ALTERNATE_MAX_APPLICATION_PAYLOAD_BYTES,
  WERIFT_ALTERNATE_MAX_NOISE_OUTER_FRAME_BYTES,
  WERIFT_FALLBACK_TRANSPORT_PROFILE,
  createP2pBindingMaterial,
  encodeFragmentPayload,
  planFragments,
  validateDataChannelNoiseFrame,
  validateNoiseHandshakeFrame,
  type QualityPolicy,
} from '@sovrel/p2p-transport';
import {
  P2pAggregatedDiagnosticsStore,
  parseAggregatedDiagnosticsReport,
} from '../../relay/src/p2p/aggregatedDiagnostics';
import {
  signP2pRolloutPolicy,
  type P2pRolloutPolicyBody,
} from '../../relay/src/p2p/rolloutPolicy';
import {
  createOperationRecoveryJournal,
  type NewRecoveryJournalEntry,
} from '../src/features/recovery/operationJournal';
import type { SecureKeyValueStore } from '../src/security/secureKeyValueStore';
import { buildIceConfiguration, validateCandidateForPolicy } from '../src/transport/p2p/config';
import {
  resolveP2pNativeBinding,
  validateNativeCapabilities,
} from '../src/transport/p2p/nativeCapability';
import { createNativeP2pNoiseAuthAdapter, createP2pNoiseBinding } from '../src/transport/p2p/noiseAuth';
import { P2pNoiseChannel } from '../src/transport/p2p/noiseChannel';
import { P2pDiagnosticsBuffer } from '../src/transport/routes/p2pDiagnostics';
import { P2pDiagnosticsSender } from '../src/transport/routes/p2pDiagnosticsSender';
import type {
  P2pHandoffAuthorityState,
  P2pProtocolSessionHandle,
  P2pSessionRole,
} from '../src/transport/routes/p2pHandoffTypes';
import { P2pPathController } from '../src/transport/routes/p2pPathController';
import type {
  P2pPathTimers,
  P2pRelayContext,
} from '../src/transport/routes/p2pPathTypes';
import {
  P2pRolloutClient,
  parseP2pRolloutPolicyEnvelope,
  type P2pRolloutClientTarget,
} from '../src/transport/routes/p2pRolloutClient';
import {
  decodeRelayP2pSignalingFrame,
  encodeRelayP2pSignalingReject,
  RelayP2pSignalingRejectCode,
} from '../src/transport/routes/p2pRelaySignaling';
import {
  P2pSafeHandoffCoordinator,
  createJournalWriteFenceLedger,
} from '../src/transport/routes/p2pSafeHandoff';
import {
  GOLDEN_ANSWER,
  GOLDEN_OFFER,
  GOLDEN_TICKET,
  makeNoiseFrame,
  sha256Bytes,
  sha256Hex,
  srflxCandidate,
  ticketWithoutStun,
} from './p2p-test-fixtures';

const require = createRequire(import.meta.url);
const ED25519_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);
const SALT = '0123456789abcdef0123456789abcdef';
const CAP = 'a'.repeat(64);
const BINDING_DIGEST = 'b'.repeat(64);
const OP_1 = '11111111-1111-4111-8111-111111111111';
const CANARIES = Object.freeze([
  '203.0.113.77',
  '2001:db8::dead:beef',
  'a=ice-pwd:CANARY_ICE_PWD_999',
  'Bearer CANARY_BEARER_TOKEN_470',
  'CANARY_PROMPT_TEXT_SECRET',
  'Z2F0ZXdheS1iYXNlNjQtc2VjcmV0LWtleS00NzA=',
  'dev:v1:canary-device-470',
  'gw:v1:canary-gateway-470',
  'route_canary_470_secret',
]);

function findRepoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(path.join(dir, 'mobile', 'modules', 'sovrel-p2p', 'plugin', 'withSovrelP2p.js'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('repo_root_not_found');
}

function assertNoCanary(text: string): void {
  for (const canary of CANARIES) {
    assert.equal(text.includes(canary), false, `canary leaked: ${canary}`);
  }
}

function makeKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  return { publicKey, privateKey, rawPublicKey: new Uint8Array(spki.subarray(spki.length - 32)) };
}

function verifyEd25519(publicKey: Uint8Array, preimage: Uint8Array, sig: Uint8Array): boolean {
  const spki = new Uint8Array(ED25519_SPKI_PREFIX.length + publicKey.byteLength);
  spki.set(ED25519_SPKI_PREFIX, 0);
  spki.set(publicKey, ED25519_SPKI_PREFIX.length);
  return cryptoVerify(null, preimage, createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' }), sig);
}

function sha256Cohort(salt: string, seed: string): string {
  return createHash('sha256')
    .update('sovrel-p2p-cohort-v1\0', 'utf8')
    .update(salt, 'utf8')
    .update('\0', 'utf8')
    .update(seed, 'utf8')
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

function makeRolloutBody(now: number, overrides: Partial<P2pRolloutPolicyBody> = {}): P2pRolloutPolicyBody {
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
    cohortSeed: 'audit-470-seed',
    deviceRevoked: false,
    leaseValid: true,
    protocolCompatible: true,
    ...overrides,
  };
}

class MemorySecureStore implements SecureKeyValueStore {
  readonly data = new Map<string, string>();
  async getItem(key: string): Promise<string | null> { return this.data.get(key) ?? null; }
  async setItem(key: string, value: string): Promise<void> { this.data.set(key, value); }
  async deleteItem(key: string): Promise<void> { this.data.delete(key); }
}

class FakeTimers implements P2pPathTimers {
  now = 1_800_000_000_000;
  #nextId = 1;
  readonly #tasks = new Map<number, { at: number; cb: () => void }>();
  setTimeout(cb: () => void, ms: number): unknown {
    const id = this.#nextId++;
    this.#tasks.set(id, { at: this.now + Math.max(0, ms), cb });
    return id;
  }
  clearTimeout(handle: unknown): void { this.#tasks.delete(handle as number); }
  async flush(ms = 0): Promise<void> {
    const target = this.now + ms;
    for (let i = 0; i < 100; i += 1) {
      let next: { id: number; at: number; cb: () => void } | null = null;
      for (const [id, t] of this.#tasks.entries()) {
        if (t.at <= target && (next === null || t.at < next.at)) next = { id, ...t };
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

function makeJournalEntry(operationId: string, recordedAt: number): NewRecoveryJournalEntry {
  return {
    domain: 'composer',
    operationId,
    method: 'prompt.send',
    targetId: 'chat-470',
    fingerprint: 'e'.repeat(64),
    phase: 'dispatch',
    promptId: null,
    promptOperationIds: [],
    createOperationId: null,
    chatId: 'chat-470',
    attemptId: null,
    recordedAt,
  };
}

function makeSession(input: {
  role: P2pSessionRole;
  sessionId: string;
  epoch: string;
  commitEpoch: number;
  writeImpl?: (opId: string) => Promise<{ status: 'accepted' | 'rejected' }>;
  closeImpl?: () => Promise<{ ok: boolean; error?: unknown }>;
}): P2pProtocolSessionHandle & { writes: string[]; queries: string[]; closed: number } {
  const session: P2pProtocolSessionHandle & { writes: string[]; queries: string[]; closed: number } = {
    role: input.role,
    protocolVersion: 1,
    sessionId: input.sessionId,
    connectionEpoch: input.epoch,
    commitConnectionEpoch: input.commitEpoch,
    routeGeneration: 1,
    capabilitySetDigest: CAP,
    limits: Object.freeze({ maxLogicalMessageBytes: 524_288 }),
    writes: [],
    queries: [],
    closed: 0,
    async shadowResync() { return { cursor: `cur-${input.epoch}`, capabilitySetDigest: CAP }; },
    async sendCommit(args) { return { confirmed: true, commitTokenDigest: args.commitTokenDigest }; },
    async sendBusinessWrite({ operationId }) {
      session.writes.push(operationId);
      if (input.writeImpl) return input.writeImpl(operationId);
      return { status: 'accepted' };
    },
    async sendOperationStatusQuery({ operationId }) {
      session.queries.push(operationId);
      return { status: 'outcome_unknown' };
    },
    async closeWithResult() {
      session.closed += 1;
      return input.closeImpl ? input.closeImpl() : { ok: true };
    },
  };
  return session;
}

test('adversarial framing & fragmentation: 65,539/65,536 boundaries, concatenation, and allocate-after-check', () => {
  const primaryMax = makeNoiseFrame(MAX_NOISE_OUTER_FRAME_BYTES - 4, 1);
  assert.equal(validateDataChannelNoiseFrame(primaryMax, PRIMARY_TRANSPORT_PROFILE).applicationPayloadLength, MAX_APPLICATION_PAYLOAD_BYTES);
  assert.throws(() => validateDataChannelNoiseFrame(makeNoiseFrame(MAX_NOISE_OUTER_FRAME_BYTES - 3, 1), PRIMARY_TRANSPORT_PROFILE));
  const weriftMax = makeNoiseFrame(WERIFT_ALTERNATE_MAX_NOISE_OUTER_FRAME_BYTES - 4, 1);
  assert.equal(validateDataChannelNoiseFrame(weriftMax, WERIFT_FALLBACK_TRANSPORT_PROFILE).applicationPayloadLength, WERIFT_ALTERNATE_MAX_APPLICATION_PAYLOAD_BYTES);
  assert.throws(() => validateDataChannelNoiseFrame(makeNoiseFrame(WERIFT_ALTERNATE_MAX_NOISE_OUTER_FRAME_BYTES - 3, 1), WERIFT_FALLBACK_TRANSPORT_PROFILE));

  // Two Noise frames concatenated in one DataChannel message must be rejected.
  const single = makeNoiseFrame(40, 2);
  const doubled = new Uint8Array(single.length * 2);
  doubled.set(single, 0);
  doubled.set(single, single.length);
  assert.throws(() => validateDataChannelNoiseFrame(doubled, PRIMARY_TRANSPORT_PROFILE));
  assert.throws(() => validateNoiseHandshakeFrame(new Uint8Array(0)));
  assert.throws(() => validateNoiseHandshakeFrame(new Uint8Array(MAX_HANDSHAKE_FRAME_BYTES + 1)));

  // 512 KiB in 16 fragments reassembles; oversize/gap/interleave/bad-digest poison reassembler.
  const payload = new Uint8Array(MAX_LOGICAL_MESSAGE_BYTES);
  payload.fill(0x5a);
  const digest = sha256Hex(payload);
  const frags = planFragments('binary', 1, payload, digest, 16);
  assert.equal(frags.length, 16);
  const reassembler = new FragmentReassembler({
    verifyLogicalMessageSha256: (msg, expected) => sha256Hex(msg) === expected,
  });
  let assembled: Uint8Array | undefined;
  for (const frag of frags) assembled = reassembler.push(frag.bytes)?.logicalMessage;
  assert.equal(assembled?.byteLength, MAX_LOGICAL_MESSAGE_BYTES);
  assert.throws(() => planFragments('binary', 2, new Uint8Array(MAX_LOGICAL_MESSAGE_BYTES + 1), digest));
  assert.throws(() => planFragments('binary', 2, payload, digest, 17));

  const badReasm = new FragmentReassembler({
    verifyLogicalMessageSha256: (msg, expected) => sha256Hex(msg) === expected,
  });
  const poisonedFrag = encodeFragmentPayload(
    {
      version: 1, kind: 'binary', messageSeq: 1, fragmentIndex: 0, fragmentCount: 2,
      logicalLength: 20, fragmentOffset: 0, logicalMessageSha256: digest,
    },
    new Uint8Array(10),
  ).bytes;
  badReasm.push(poisonedFrag);
  assert.throws(() => badReasm.push(poisonedFrag)); // duplicate poisons session
  assert.equal(badReasm.failed, true);

  // Oversize logicalLength rejected before allocation.
  const spoofedLen = new Uint8Array(poisonedFrag);
  new DataView(spoofedLen.buffer).setUint32(24, MAX_LOGICAL_MESSAGE_BYTES + 1, false);
  const freshReasm = new FragmentReassembler({ verifyLogicalMessageSha256: () => true });
  assert.throws(() => freshReasm.push(spoofedLen));
  assert.equal(freshReasm.failed, true);

  // SRP1 reject frame decoding parity with Relay.
  const badReject = encodeRelayP2pSignalingReject('mobile', RelayP2pSignalingRejectCode.RoleMismatch);
  assert.equal(decodeRelayP2pSignalingFrame(badReject).kind, 'reject');
  const unknownVer = new Uint8Array(badReject);
  unknownVer[4] = 9;
  assert.deepEqual(decodeRelayP2pSignalingFrame(unknownVer), { kind: 'invalid', reason: 'version_invalid' });
  const badFlags = new Uint8Array(badReject);
  badFlags[7] = 1;
  assert.deepEqual(decodeRelayP2pSignalingFrame(badFlags), { kind: 'invalid', reason: 'flags_invalid' });
});

test('adversarial crypto & candidate poisoning: STUN-only, domain separation, full binding sensitivity, and DTLS!=auth', async () => {
  for (const forbidden of ['turn:relay.example:3478', 'turns:relay.example:5349', 'stuns:stun.example:5349']) {
    assert.throws(() => buildIceConfiguration(GOLDEN_TICKET, [{ serviceId: 'stun.fixture', urls: [forbidden] }]));
  }
  assert.throws(() => validateCandidateForPolicy(srflxCandidate(), ticketWithoutStun()));

  // Domain separation between P2P and Relay/SSH verified in both TS contract and Rust core.
  assert.equal(P2P_NOISE_PROTOCOL_DOMAIN, 'SovrelMobileE2EE/p2p/v1\0');
  const rustBinding = readFileSync(path.join(findRepoRoot(), 'packages', 'mobile-e2ee', 'src', 'binding.rs'), 'utf8');
  assert.match(rustBinding, /PROTOCOL_DOMAIN:\s*&\[u8\]\s*=\s*b"SovrelMobileE2EE\/v1\\0"/);
  assert.match(rustBinding, /P2P_PROTOCOL_DOMAIN:\s*&\[u8\]\s*=\s*b"SovrelMobileE2EE\/p2p\/v1\\0"/);

  // Every binding identity field change must alter final p2pBindingDigest.
  const baseMaterial = createP2pBindingMaterial(GOLDEN_TICKET, GOLDEN_OFFER, GOLDEN_ANSWER, PRIMARY_TRANSPORT_PROFILE, sha256Bytes);
  const baseDigest = baseMaterial.p2pBindingDigest;
  const ticketMutations: Array<Record<string, unknown>> = [
    { gatewayId: 'gateway.other' },
    { deviceId: 'device.other' },
    { gatewayKeyEpoch: GOLDEN_TICKET.gatewayKeyEpoch + 1 },
    { deviceKeyEpoch: GOLDEN_TICKET.deviceKeyEpoch + 1 },
    { grantRevision: GOLDEN_TICKET.grantRevision + 1 },
    { capabilitySetDigest: 'f'.repeat(64) },
    { p2pPolicyRevision: GOLDEN_TICKET.p2pPolicyRevision + 1 },
    { killGeneration: GOLDEN_TICKET.killGeneration + 1 },
    { routeGeneration: GOLDEN_TICKET.routeGeneration + 1 },
    { p2pSessionId: '99999999-9999-4999-8999-999999999999' },
    { bootstrapDigest: '1'.repeat(64) },
    { connectionNonce: '2'.repeat(64) },
  ];
  for (const patch of ticketMutations) {
    const mutated = createP2pBindingMaterial({ ...GOLDEN_TICKET, ...patch }, GOLDEN_OFFER, GOLDEN_ANSWER, PRIMARY_TRANSPORT_PROFILE, sha256Bytes);
    assert.notEqual(mutated.p2pBindingDigest, baseDigest);
  }
  assert.notEqual(
    createP2pBindingMaterial(GOLDEN_TICKET, GOLDEN_OFFER, GOLDEN_ANSWER, WERIFT_FALLBACK_TRANSPORT_PROFILE, sha256Bytes).p2pBindingDigest,
    baseDigest,
  );

  // Native noise auth adapter must fail closed on invalid_binding (never fall back to relay/ssh).
  const adapter = createNativeP2pNoiseAuthAdapter({
    bridge: {
      e2eeStartInitiator: async () => { throw { code: 'invalid_binding' }; },
      e2eeCreateInitiatorMessage: async () => new Uint8Array([1]),
      e2eeAcceptResponderMessage: async () => undefined,
      e2eeFinishInitiator: async () => undefined,
      e2eeSeal: async () => new Uint8Array([1]),
      e2eeOpen: async () => new Uint8Array([1]),
      e2eeClose: async () => undefined,
    } as never,
    keyHandle: { kind: 'opaque-key-handle', id: 'keyh:v1:audit470handle' } as never,
    gatewayX25519PublicKey: new Uint8Array(32).fill(7),
  });
  const fullBinding = createP2pNoiseBinding(GOLDEN_TICKET, baseMaterial);
  await assert.rejects(() => adapter.startInitiator({ binding: fullBinding }), { code: 'noise_auth_unavailable' });

  // P2pNoiseChannel closes leaked session if handshake finish() returns wrong p2pBindingDigest.
  let closedSession = 0;
  let failedCode: string | null = null;
  const channel = new P2pNoiseChannel({
    engine: {
      async startInitiator() {
        let state: 'started' | 'initiator_created' | 'responder_accepted' | 'authenticated' | 'closed' = 'started';
        return {
          get state() { return state; },
          async createInitiatorMessage() { state = 'initiator_created'; return new Uint8Array([1, 2, 3]); },
          async acceptResponderMessage() { state = 'responder_accepted'; },
          async finish() {
            state = 'authenticated';
            return {
              state: 'authenticated',
              p2pBindingDigest: '0'.repeat(64),
              session: {
                seal: async (p) => p,
                open: async (f) => f,
                close: async () => { closedSession += 1; },
              },
            };
          },
          async abort() { state = 'closed'; },
        };
      },
    },
    binding: { p2pBindingDigest: baseDigest } as never,
    profile: PRIMARY_TRANSPORT_PROFILE,
    timers: new FakeTimers(),
    handshakeTimeoutMs: 5_000,
    sendFrame: () => undefined,
    onAuthenticated: () => assert.fail('must never authenticate mismatched binding'),
    onPayload: () => assert.fail('must never emit payload before auth'),
    onFailure: (err) => { failedCode = err.code; },
  });
  channel.start();
  channel.acceptFrame(new Uint8Array([4, 5, 6]));
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(failedCode, 'noise_handshake_failed');
  assert.equal(closedSession, 1);
});

test('adversarial cross-layer: urgent revocation preempts slow rollout queue and preserves #453 outcome_unknown', async () => {
  const timers = new FakeTimers();
  const keys = makeKeyPair();
  const journal = createOperationRecoveryJournal(
    {
      gatewayId: 'gw-470',
      deviceId: 'dev-470',
      userScope: 'user-470',
    },
    { storage: new MemorySecureStore() },
  );
  const ledger = createJournalWriteFenceLedger(journal, {
    buildJournalEntry: (entry) => makeJournalEntry(entry.operationId, entry.dispatchedAt),
  });
  let rejectWrite!: (err: Error) => void;
  const relay1 = makeSession({ role: 'relay', sessionId: 'r-1', epoch: 'rel-1', commitEpoch: 1 });
  const direct1 = makeSession({
    role: 'direct',
    sessionId: 'd-1',
    epoch: 'dir-1',
    commitEpoch: 2,
    writeImpl: () => new Promise((_, reject) => { rejectWrite = reject; }),
  });
  const relay2 = makeSession({ role: 'relay', sessionId: 'r-2', epoch: 'rel-2', commitEpoch: 3 });
  let auth: P2pHandoffAuthorityState = {
    routeGeneration: 1,
    grantRevision: 1,
    gatewayKeyEpoch: 1,
    deviceKeyEpoch: 1,
    capabilitySetDigest: CAP,
    policyRevision: 1,
    killGeneration: 0,
    leaseValid: true,
    revoked: false,
    strictRoutePreference: 'auto',
    failureCooldownActive: false,
    relayHealthy: true,
  };
  const handoff = new P2pSafeHandoffCoordinator({
    initialRelaySession: relay1,
    sessionFactory: {
      openStagedP2pSession: async () => direct1,
      openFreshRelaySession: async () => relay2,
    },
    writeFenceLedger: ledger,
    getAuthority: () => auth,
    sha256: sha256Bytes,
    timers,
    now: () => timers.now,
  });
  const prep = await handoff.prepare({
    attemptId: 'a-1',
    p2pSessionId: GOLDEN_TICKET.p2pSessionId,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    relayConnectionEpoch: 'rel-1',
    signal: new AbortController().signal,
  });
  assert.equal(prep.ok, true);
  if (!prep.ok) return;
  const committed = await handoff.commit({
    attemptId: 'a-1',
    p2pSessionId: GOLDEN_TICKET.p2pSessionId,
    routeGeneration: 1,
    p2pBindingDigest: BINDING_DIGEST,
    connectionEpoch: prep.connectionEpoch,
    prepareToken: prep.prepareToken,
    signal: new AbortController().signal,
  });
  assert.equal(committed.ok, true);

  const writePromise = handoff.dispatchWrite(OP_1, new Uint8Array([1, 2, 3]));
  await new Promise<void>((r) => setImmediate(r));

  // Block #applyQueue behind a stalled signature verification.
  let releaseVerify!: (ok: boolean) => void;
  const client = new P2pRolloutClient({
    trustedPublicKeys: new Map([[1, keys.rawPublicKey]]),
    verifyEd25519Signature: (pk, msg, sig) =>
      releaseVerify === undefined
        ? new Promise<boolean>((resolve) => { releaseVerify = resolve; })
        : verifyEd25519(pk, msg, sig),
    sha256Cohort,
    now: () => timers.now,
    handoffCoordinator: handoff,
  });
  const env1 = signP2pRolloutPolicy(makeRolloutBody(timers.now, { policyRevision: 1, killGeneration: 0 }), { signerKeyEpoch: 1, privateKey: keys.privateKey });
  const slowApply = client.applyEnvelope(env1, makeTarget());
  await new Promise<void>((r) => setImmediate(r));

  // Fire urgent lease expiry while slowApply is STILL stuck in #applyQueue.
  const urgentLease = client.applyEnvelope(null, makeTarget({ leaseValid: false }));
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  assert.equal(handoff.getSnapshot().phase, 'read_only_reconciliation');
  assert.equal(handoff.getSnapshot().activeConnectionEpoch, 'rel-2');
  assert.equal(relay2.writes.length, 0);

  // Settle the orphaned transport promise after hard fallback already fenced it.
  rejectWrite(new Error('direct_transport_closed'));
  const writeResult = await writePromise;
  assert.equal(writeResult.status, 'outcome_unknown');

  // Unknown write MUST NEVER be replayed; read-only status query remains allowed.
  const replay = await handoff.dispatchWrite(OP_1, new Uint8Array([1, 2, 3]));
  assert.deepEqual(replay, { ok: false, operationId: OP_1, status: 'outcome_unknown', reason: 'already_unknown' });
  const statusRes = await handoff.queryOperationStatus(OP_1);
  assert.deepEqual(statusRes, { ok: true, operationId: OP_1, status: 'outcome_unknown', path: 'relay' });

  // Device revocation must also preempt #applyQueue and close relay2 immediately.
  const urgentRevoke = client.applyEnvelope(null, makeTarget({ deviceRevoked: true }));
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
  assert.equal(handoff.getSnapshot().phase, 'revoked');
  assert.equal(relay2.closed, 1);

  releaseVerify(true);
  await slowApply;
  const urgentRes = await urgentLease;
  assert.equal(urgentRes.reason, 'lease_invalid');
  assert.equal((await urgentRevoke).reason, 'device_revoked');
  // Durable #453 journal retains outcome_unknown.
  assert.ok((await journal.load()).some((e) => e.operationId === OP_1 && e.state === 'outcome_unknown'));
});

test('adversarial rollout & path control: conflict at equal (K,rev) and cleanup poison', async () => {
  const timers = new FakeTimers();
  const keys = makeKeyPair();
  const client = new P2pRolloutClient({
    trustedPublicKeys: new Map([[1, keys.rawPublicKey]]),
    verifyEd25519Signature: verifyEd25519,
    sha256Cohort,
    now: () => timers.now,
  });
  const disabled = signP2pRolloutPolicy(makeRolloutBody(timers.now, { policyRevision: 5, killGeneration: 2, enabled: false }), { signerKeyEpoch: 1, privateKey: keys.privateKey });
  const conflictingEnabled = signP2pRolloutPolicy(makeRolloutBody(timers.now, { policyRevision: 5, killGeneration: 2, enabled: true }), { signerKeyEpoch: 1, privateKey: keys.privateKey });
  const staleKill = signP2pRolloutPolicy(makeRolloutBody(timers.now, { policyRevision: 99, killGeneration: 1, enabled: true }), { signerKeyEpoch: 1, privateKey: keys.privateKey });
  const forwardRollback = signP2pRolloutPolicy(makeRolloutBody(timers.now, { policyRevision: 6, killGeneration: 2, enabled: true }), { signerKeyEpoch: 1, privateKey: keys.privateKey });
  assert.equal((await client.applyEnvelope(disabled, makeTarget())).reason, 'policy_disabled');
  assert.equal((await client.applyEnvelope(conflictingEnabled, makeTarget())).reason, 'policy_conflict');
  assert.equal((await client.applyEnvelope(staleKill, makeTarget())).reason, 'kill_generation_stale');
  assert.equal((await client.applyEnvelope(forwardRollback, makeTarget())).enabled, true);

  // Control characters inside qualityPolicy.extensions must fail closed via @sovrel/p2p-transport.
  const ctrlBad = makeRolloutBody(timers.now, {
    policyRevision: 7,
    killGeneration: 2,
    qualityPolicy: { ...makeQualityPolicy(7, 2), extensions: { 'app.note': 'bad\nvalue' } },
  });
  assert.equal((await client.applyEnvelope({ v: 1, policyVersion: 'p2p-rollout-policy-v1', body: ctrlBad, authContext: { algorithm: 'ed25519', signerKeyEpoch: 1, signature: '0'.repeat(128) } }, makeTarget())).reason, 'policy_malformed');

  // Info-2: direct parseP2pRolloutPolicyEnvelope throws structured policy_malformed without leaking getter canary.
  const throwingEnv = Object.defineProperty(
    { v: 1, policyVersion: 'p2p-rollout-policy-v1', body: ctrlBad, authContext: { algorithm: 'ed25519', signerKeyEpoch: 1, signature: '0'.repeat(128) } },
    'body',
    { get() { throw new Error(CANARIES[4]); }, enumerable: true },
  );
  assert.throws(
    () => parseP2pRolloutPolicyEnvelope(throwingEnv),
    (err: unknown) => (err as { code?: string; message?: string }).code === 'policy_malformed' && !(err as Error).message.includes(CANARIES[4]!),
  );

  // Cleanup failure poisons future attempts while Relay remains active.
  let starts = 0;
  const ctx: P2pRelayContext = {
    routeKind: 'relay', strictRoutePreference: 'auto', gatewayId: 'gw-470', deviceId: 'dev-470',
    gatewayKeyEpoch: 1, deviceKeyEpoch: 1, grantRevision: 1, routeGeneration: 1,
    capabilitySetDigest: CAP, protocolVersion: 1, platform: 'android', relayHealthy: true, connectionEpoch: 'rel-1',
  };
  const controller = new P2pPathController({
    timers,
    now: () => timers.now,
    random: () => 0.5,
    policy: {
      enabled: true, policyRevision: 1, killGeneration: 0, issuedAt: timers.now - 1_000,
      expiresAt: timers.now + 60_000, qualityPolicy: makeQualityPolicy(1, 0),
    },
    checkCapability: async () => ({ available: true }),
    requestTicket: async () => ({ p2pSessionId: GOLDEN_TICKET.p2pSessionId }),
    startAttempt: async (input) => {
      starts += 1;
      return {
        attemptId: input.attemptId,
        ticketSessionId: GOLDEN_TICKET.p2pSessionId,
        cancel: async () => ({ cleanupFailed: true }),
        close: async () => ({ cleanupFailed: true }),
      };
    },
  });
  controller.onRelayReady(ctx);
  await timers.flush(10);
  assert.equal(starts, 1);
  controller.onAppBackgrounded();
  await timers.flush(10);
  controller.onAppForegrounded();
  await timers.flush(10_000);
  assert.equal(starts, 1);
  assert.equal(controller.getSnapshot().effectivePath, 'relay');
  assert.equal(controller.getSnapshot().stayOnRelayReason, 'cleanup_blocked');
  await controller.dispose();
});

test('adversarial privacy: canary PII, throwing/mutating getters, and clock skew across mobile diagnostics + Relay', async () => {
  const buf = new P2pDiagnosticsBuffer(16);
  const baseEntry = {
    at: 1_800_000_000_000,
    event: 'attempt_skipped',
    candidateState: 'not_requested',
    iceState: 'not_started',
    authState: 'not_started',
    qualityState: 'not_started',
    switchState: 'blocked',
    effectivePath: 'relay',
    reason: 'policy_disabled',
    code: 'policy_disabled',
    attemptSequence: 1,
    rttBucket: 'none',
    throughputBucket: 'none',
    retryable: false,
  };
  const poisoned: Record<string, unknown> = { ...baseEntry };
  CANARIES.forEach((c, i) => { poisoned[`leak_${i}`] = c; });
  buf.record(poisoned);
  buf.record({ ...baseEntry, reason: CANARIES[2], code: CANARIES[3] });
  assertNoCanary(JSON.stringify(buf.snapshot()));

  // Mutating TOCTOU getter must be read once and never leak its swapped canary value.
  let reasonReads = 0;
  const toctouEntry = Object.defineProperty({ ...baseEntry }, 'reason', {
    get() { reasonReads += 1; return reasonReads === 1 ? 'policy_disabled' : CANARIES[2]; },
    enumerable: true,
  });
  assert.equal(buf.record(toctouEntry)?.reason, 'policy_disabled');
  assert.equal(reasonReads, 1);
  assertNoCanary(JSON.stringify(buf.snapshot()));

  // P2-1 regression check: both P2pDiagnosticsSender and direct P2pDiagnosticsBuffer.record fail closed.
  const throwingEntry = Object.defineProperty({ ...baseEntry }, 'at', {
    get() { throw new Error(CANARIES[4]); },
    enumerable: true,
  });
  const relayStore = new P2pAggregatedDiagnosticsStore();
  const sender = new P2pDiagnosticsSender({
    platform: 'android',
    appVersion: CANARIES[5]!,
    networkClass: 'wifi',
    maxReportsPerWindow: 1,
    now: () => 1_800_000_000_000,
    sendReport: async (report) => {
      assert.equal(parseAggregatedDiagnosticsReport(report).ok, true);
      assert.equal(relayStore.ingest(report, 1_800_000_000_000).accepted, true);
    },
  });
  assert.equal(sender.enqueueEntries([throwingEntry], { policyRevision: 1, killGeneration: 0 }, 1_800_000_000_000).enqueued, 0);
  assert.equal(buf.record(throwingEntry), null); // P2-1: direct buffer call returns null without throwing
  assertNoCanary(JSON.stringify(buf.snapshot()));
  assert.equal(sender.enqueueEntries(buf.snapshot(), { policyRevision: 1, killGeneration: 0 }, 1_800_000_000_000).enqueued, 1);
  // Backward clock skew must not reset sampling cap.
  assert.equal(sender.enqueueEntries(buf.snapshot(), { policyRevision: 1, killGeneration: 0 }, 1_799_999_999_000).capped, true);
  assert.equal(sender.enqueueEntries(buf.snapshot(), { policyRevision: 1, killGeneration: 0 }, Number.NaN).enqueued, 0);
  assert.equal((await sender.flush(1_800_000_000_000)).sent, 1);
  assertNoCanary(relayStore.renderPrometheus(1_800_000_000_000));
});

test('platform, API 36/37, Expo Go, fail-closed nodeRuntime, ConnectionProvider defaults, and SBOM pinning', () => {
  const root = findRepoRoot();
  const plugin = require(path.join(root, 'mobile', 'modules', 'sovrel-p2p', 'plugin', 'withSovrelP2p.js')) as {
    BLOCKED_ANDROID_PERMISSIONS: readonly string[];
    LOCAL_NETWORK_PERMISSION: string;
    WEBRTC_MEDIA_PROJECTION_SERVICE: string;
    applyManifestPolicy(m: Record<string, any>, sdk: number): void;
    applyInfoPlistPolicy(p: Record<string, any>): void;
    applyGradlePolicy(s: string): string;
    applyPodfilePolicy(s: string): string;
  };
  const makeManifest = (): Record<string, any> => ({ manifest: { $: {}, application: [{ $: { 'android:name': '.MainApplication' } }] } });
  const m36 = makeManifest();
  const m37 = makeManifest();
  plugin.applyManifestPolicy(m36, 36);
  plugin.applyManifestPolicy(m37, 37);
  const perms = (m: Record<string, any>) => new Map((m.manifest['uses-permission'] as Array<Record<string, any>>).map((e) => [e.$['android:name'], e.$['tools:node'] ?? 'allow']));
  assert.equal(perms(m36).get(plugin.LOCAL_NETWORK_PERMISSION), 'remove');
  assert.equal(perms(m37).get(plugin.LOCAL_NETWORK_PERMISSION), 'allow');
  assert.equal(plugin.BLOCKED_ANDROID_PERMISSIONS.length, 14);
  for (const p of plugin.BLOCKED_ANDROID_PERMISSIONS) {
    assert.equal(perms(m36).get(p), 'remove');
    assert.equal(perms(m37).get(p), 'remove');
  }
  for (const manifest of [m36, m37]) {
    assert.equal(manifest.manifest.application[0].service[0].$['android:name'], plugin.WEBRTC_MEDIA_PROJECTION_SERVICE);
    assert.equal(manifest.manifest.application[0].service[0].$['tools:node'], 'remove');
  }
  const plist: Record<string, any> = { NSCameraUsageDescription: 'x', NSMicrophoneUsageDescription: 'y', NSBluetoothAlwaysUsageDescription: 'z', NSBluetoothPeripheralUsageDescription: 'w' };
  plugin.applyInfoPlistPolicy(plist);
  assert.equal(plist.NSCameraUsageDescription, undefined);
  assert.equal(plist.NSMicrophoneUsageDescription, undefined);
  assert.equal(plist.NSBluetoothAlwaysUsageDescription, undefined);
  assert.equal(plist.NSBluetoothPeripheralUsageDescription, undefined);
  assert.ok(typeof plist.NSLocalNetworkUsageDescription === 'string' && plist.NSLocalNetworkUsageDescription.length > 0);
  assert.match(plugin.applyGradlePolicy(''), /details\.useVersion '155\.0\.1'/);
  assert.match(plugin.applyPodfilePolicy("target 'app' do\nend\n"), /pod 'JitsiWebRTC', '155\.0\.1'/);

  // Expo Go, missing native module, and spoofed capabilities fail closed.
  assert.deepEqual(resolveP2pNativeBinding({ detectExpoGo: () => true }), { status: 'unavailable', reason: 'expo_go' });
  assert.deepEqual(resolveP2pNativeBinding({ detectExpoGo: () => false, loadOptionalModule: () => null }), { status: 'unavailable', reason: 'native_module_missing' });
  assert.throws(() => validateNativeCapabilities({
    contractVersion: 1, runtimeVersion: 'react-native-webrtc@155.0.2', nativeDependencyVersion: 'org.jitsi:webrtc:155.0.1',
    platform: 'android', dataOnly: true, mediaPermissions: false, bluetoothPermissions: false, overlayPermissions: false,
    wakeLockPermissions: false, localNetworkPolicy: 'runtime-permission', localNetworkPermission: 'granted',
    networkObserver: 'ready', androidTargetSdk: 36,
  }));

  // Production defaults: ConnectionProvider keeps policy: null and disabledP2pHandoffCoordinator; nodeRuntime keeps getReliability() => null.
  const connProvider = readFileSync(path.join(root, 'mobile', 'src', 'features', 'connect', 'ConnectionProvider.tsx'), 'utf8');
  assert.match(connProvider, /handoffCoordinator:\s*disabledP2pHandoffCoordinator/);
  assert.match(connProvider, /policy:\s*null/);
  const nodeRuntime = readFileSync(path.join(root, 'server', 'src', 'mobile', 'p2p', 'nodeRuntime.ts'), 'utf8');
  assert.match(nodeRuntime, /getReliability:\s*\(\)\s*=>\s*verifier\?\.\(channel\)\s*\?\?\s*null/);

  // Exact dependency pins & SBOM files.
  const mobilePkg = JSON.parse(readFileSync(path.join(root, 'mobile', 'package.json'), 'utf8')) as Record<string, any>;
  const relayPkg = JSON.parse(readFileSync(path.join(root, 'relay', 'package.json'), 'utf8')) as Record<string, any>;
  const rootPkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as Record<string, any>;
  assert.equal(mobilePkg.dependencies['react-native-webrtc'], '155.0.2');
  assert.equal(relayPkg.dependencies.ws, '8.23.4');
  assert.equal(rootPkg.dependencies['node-datachannel'], '0.33.7');
  assert.equal(existsSync(path.join(root, 'mobile', 'modules', 'sovrel-p2p', 'compliance', 'sbom.cdx.json')), true);
  assert.equal(existsSync(path.join(root, 'server', 'src', 'mobile', 'p2p', 'compliance', 'node-datachannel.sbom.cdx.json')), true);
});
