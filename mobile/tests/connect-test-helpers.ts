import {
  NativeSecurityError,
  createOpaqueKeyHandle,
  type MobileDeviceIdentityView,
  type MobilePairingBootstrap,
  type NativeSecurityAdapter,
  type PairingEnrollmentReceipt,
  type PairingProbeResult,
  type RelayCredentialStatus,
} from '../src/security/contracts';
import {
  E2eeAdapterError,
  ProtocolAdapterError,
  type E2eeChannelBinding,
  type MobileE2eeFactory,
  type MobileE2eeHandshake,
  type MobileProtocolClient,
  type MobileProtocolClientFactory,
  type MobileProtocolStreamOpenInput,
  type MobileProtocolSubscription,
  type PlaintextFrameTransport,
  type SecureChannel,
} from '../src/transport/e2eeContracts';
import {
  RelayTransportError,
  type RelayAcceptedFrame,
  type RelayChannel,
  type RelayCloseEvent,
  type RelayDialer,
  type RelayDialInput,
} from '../src/transport/relay/relayTransport';
import { GatewayConnectionController } from '../src/features/connect/connectionController';
import type { SshRouteDialer } from '../src/features/connect/routeDialer';
import { InMemoryConnectionMetadataStore } from '../src/features/connect/connectionStore';
import { PairingCoordinator } from '../src/features/connect/pairingCoordinator';
import type {
  ApprovedGatewayRecord,
  AutomaticConnectionBlock,
  ConnectionScheduler,
  GatewayProtocolReady,
} from '../src/features/connect/types';

export const NOW = 1_800_000_000_000;
export const GATEWAY_ID = 'gw:v1:11111111-1111-4111-8111-111111111111';
export const INTENT_ID = 'mpi:v1:22222222-2222-4222-8222-222222222222';
export const REQUEST_ID = 'mpr:v1:33333333-3333-4333-8333-333333333333';
export const DEVICE_ID = 'dev:v1:44444444-4444-4444-8444-444444444444';
export const ROUTE_ID = 'route_0123456789abcd';

export function validBootstrap(now = NOW): MobilePairingBootstrap {
  const value: MobilePairingBootstrap = {
    v: 'mobile-pairing-v1',
    intentId: INTENT_ID,
    pairingCode: 'B'.repeat(32),
    expiresAt: now + 5 * 60_000,
    gateway: {
      id: GATEWAY_ID,
      displayName: 'Studio PC',
      keyFingerprint: 'a'.repeat(64),
      publicBundle: {
        version: 'gateway-public-bundle-v1',
        gatewayId: GATEWAY_ID,
        ed25519PublicKey: 'A'.repeat(43),
        x25519PublicKey: 'A'.repeat(43),
        signingAlgorithm: 'Ed25519',
        encryptionAlgorithm: 'X25519',
        keyEpoch: 7,
        createdAt: now - 10_000,
      },
    },
    routes: [{ kind: 'relay', origin: 'wss://relay.example.com', routeId: ROUTE_ID }],
  };
  return Object.freeze(value);
}

export function validBootstrapJson(now = NOW): string {
  return JSON.stringify(validBootstrap(now));
}

export function fakeIdentity(now = NOW): MobileDeviceIdentityView {
  const value: MobileDeviceIdentityView = {
    deviceId: DEVICE_ID,
    platform: 'android',
    displayLabel: 'Sovrel Mobile',
    keyFingerprint: 'b'.repeat(64),
    hardwareBacked: false,
    biometricRequired: false,
    keyProtection: 'os-keystore-wrapped-software',
    keyHandle: createOpaqueKeyHandle('keyh:v1:abcdefghijkl'),
    publicBundle: {
      version: 'device-public-bundle-v1',
      deviceId: DEVICE_ID,
      ed25519PublicKey: 'C'.repeat(43),
      x25519PublicKey: 'C'.repeat(43),
      signingAlgorithm: 'Ed25519',
      encryptionAlgorithm: 'X25519',
      keyEpoch: 3,
      createdAt: now - 5_000,
    },
  };
  return Object.freeze(value);
}

export class FakeNativeSecurityAdapter implements NativeSecurityAdapter {
  verifyCalls = 0;
  identityCalls = 0;
  enrollmentCalls = 0;
  submittedCalls = 0;
  decisionCalls = 0;
  relayCredentialStatusCalls = 0;
  credentialRefreshCalls = 0;
  readonly appliedCredentialRefreshes: Array<{
    readonly routeId: string;
    readonly deviceId: string;
    readonly decision: Readonly<Record<string, unknown>>;
    readonly signature: string;
  }> = [];
  revokeCalls = 0;
  enrollmentTransportState: 'submitted' | 'prepared_not_submitted' = 'submitted';
  relayCredentialStatus: RelayCredentialStatus = {
    state: 'missing',
    epoch: 0,
    expiresAt: 0,
    recoveryEpoch: 0,
    recoveryExpiresAt: 0,
  };
  verifyFailure: Error | null = null;
  probeResult: PairingProbeResult | null = null;
  readonly #now: () => number;

  constructor(now: () => number) {
    this.#now = now;
  }

  async getOrCreateDeviceIdentity(
    _input: Parameters<NativeSecurityAdapter['getOrCreateDeviceIdentity']>[0],
  ): Promise<MobileDeviceIdentityView> {
    this.identityCalls += 1;
    return fakeIdentity(this.#now());
  }

  async verifyGatewayIdentity(
    _input: Parameters<NativeSecurityAdapter['verifyGatewayIdentity']>[0],
  ): Promise<void> {
    this.verifyCalls += 1;
    if (this.verifyFailure) throw this.verifyFailure;
  }

  async beginPairingEnrollment(
    _input: Parameters<NativeSecurityAdapter['beginPairingEnrollment']>[0],
  ): Promise<PairingEnrollmentReceipt> {
    this.enrollmentCalls += 1;
    const identity = fakeIdentity(this.#now());
    return {
      requestId: REQUEST_ID,
      keyFingerprint: identity.keyFingerprint,
      displayLabel: identity.displayLabel,
      status: 'pending_owner_confirmation',
      transportState: this.enrollmentTransportState,
      nonce: 'e'.repeat(43),
      enrollmentSignature: 'f'.repeat(86),
      bootstrapDigest: 'c'.repeat(64),
      submittedAt: this.#now(),
    };
  }

  async probePairing(
    _input: Parameters<NativeSecurityAdapter['probePairing']>[0],
  ): Promise<PairingProbeResult> {
    return this.probeResult ?? { requestId: REQUEST_ID, status: 'pending_owner_confirmation' };
  }

  async revokeDevice(): Promise<void> {
    this.revokeCalls += 1;
  }

  async getRelayCredentialStatus(): Promise<RelayCredentialStatus> {
    this.relayCredentialStatusCalls += 1;
    return this.relayCredentialStatus;
  }

  async applyRelayCredentialRefresh(input: {
    readonly routeId: string;
    readonly deviceId: string;
    readonly decision: Readonly<Record<string, unknown>>;
    readonly signature: string;
  }): Promise<void> {
    this.credentialRefreshCalls += 1;
    this.appliedCredentialRefreshes.push(input);
    this.relayCredentialStatus = {
      state: 'valid',
      epoch: input.decision.epoch as number,
      expiresAt: input.decision.expiresAt as number,
      recoveryEpoch: input.decision.recoveryEpoch as number,
      recoveryExpiresAt: input.decision.recoveryExpiresAt as number,
    };
  }

  async markPairingSubmitted(_requestId: string): Promise<void> {
    this.submittedCalls += 1;
    this.enrollmentTransportState = 'submitted';
  }

  async applyPairingDecision(input: {
    readonly requestId: string;
    readonly decision: Readonly<Record<string, unknown>>;
    readonly signature: string;
  }): Promise<void> {
    this.decisionCalls += 1;
    const status = input.decision.status;
    if (
      status === 'approved' ||
      status === 'denied' ||
      status === 'expired' ||
      status === 'burned' ||
      status === 'revoked'
    ) {
      this.probeResult = {
        requestId: input.requestId,
        status,
        ...(status === 'approved'
          ? {
              approvedGrants: input.decision.approvedGrants as PairingProbeResult['approvedGrants'],
              approvedRoutes: input.decision.approvedRoutes as PairingProbeResult['approvedRoutes'],
              grantRevision: input.decision.grantRevision as number,
              capabilitySetDigest: input.decision.capabilitySetDigest as string,
              decidedAt: input.decision.issuedAt as number,
            }
          : {}),
      };
    }
  }
}

export async function approvedRecord(
  security: FakeNativeSecurityAdapter,
  store: InMemoryConnectionMetadataStore,
  now: () => number,
): Promise<ApprovedGatewayRecord> {
  const coordinator = new PairingCoordinator({
    security,
    store,
    platform: 'android',
    gatewayHttpPort: undefined,
    now,
  });
  const session = await coordinator.start(validBootstrapJson(now()));
  const approvedGrants = session.requestedGrants;
  security.probeResult = {
    requestId: REQUEST_ID,
    status: 'approved',
    approvedGrants,
    approvedRoutes: session.bootstrap.routes,
    grantRevision: 1,
    capabilitySetDigest: 'd'.repeat(64),
    decidedAt: now() + 100,
  };
  const outcome = await coordinator.probe(session);
  if (outcome.status !== 'approved') throw new Error('expected approved');
  return outcome.record;
}

const ACCEPTED: RelayAcceptedFrame = Object.freeze({
  role: 'mobile',
  connectionId: '55555555-5555-4555-8555-555555555555',
  maxFrameBytes: 65_536,
  maxQueuedBytes: 131_072,
});

export class FakeRelayChannel implements RelayChannel {
  readonly accepted = ACCEPTED;
  readonly sent: Uint8Array[] = [];
  readonly closeCalls: Array<{ code: number; reason: string }> = [];
  closeFailure: Error | null = null;
  hangingClose = false;
  readonly #frameListeners = new Set<(frame: Uint8Array) => void>();
  readonly #closeListeners = new Set<(event: RelayCloseEvent) => void>();
  #closed = false;

  async send(frame: Uint8Array): Promise<void> {
    if (this.#closed) throw new RelayTransportError('transport_offline');
    const copy = Uint8Array.from(frame);
    this.sent.push(copy);
    queueMicrotask(() => {
      if (this.#closed) return;
      if (copy[0] === 0x01) {
        this.emit(Uint8Array.of(0x42));
      } else if (copy[0] === 0xa5) {
        this.emit(Uint8Array.of(0xa5, 0x80));
      }
    });
  }

  onFrame(listener: (frame: Uint8Array) => void): () => void {
    this.#frameListeners.add(listener);
    return () => this.#frameListeners.delete(listener);
  }

  onClose(listener: (event: RelayCloseEvent) => void): () => void {
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  async close(code = 1000, reason = 'client_close'): Promise<void> {
    this.closeCalls.push({ code, reason });
    if (this.hangingClose) return new Promise<void>(() => {});
    if (this.closeFailure) throw this.closeFailure;
    this.serverClose({ code, reason });
  }

  serverClose(event: RelayCloseEvent): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const listener of [...this.#closeListeners]) listener(event);
  }

  emit(frame: Uint8Array): void {
    if (this.#closed) return;
    for (const listener of [...this.#frameListeners]) listener(Uint8Array.from(frame));
  }
}

export class FakeRelayDialer implements RelayDialer {
  dialCalls = 0;
  readonly dialInputs: RelayDialInput[] = [];
  readonly channels: FakeRelayChannel[] = [];
  failuresRemaining = 0;
  failure: Error = new RelayTransportError('counterpart_offline');
  deferredDial = false;
  #resolveDeferredDial: ((channel: RelayChannel) => void) | null = null;

  async dial(input: RelayDialInput): Promise<RelayChannel> {
    this.dialCalls += 1;
    this.dialInputs.push(input);
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      throw this.failure;
    }
    const channel = new FakeRelayChannel();
    this.channels.push(channel);
    if (this.deferredDial) {
      this.deferredDial = false;
      return new Promise((resolve) => {
        this.#resolveDeferredDial = resolve;
      });
    }
    return channel;
  }

  resolveDeferredDial(): void {
    const channel = this.channels.at(-1);
    const resolve = this.#resolveDeferredDial;
    this.#resolveDeferredDial = null;
    if (channel) resolve?.(channel);
  }
}

class FakeSecureChannel implements SecureChannel {
  sendSequence = 0;
  receiveSequence = 0;
  closed = false;

  async seal(payload: Uint8Array): Promise<Uint8Array> {
    if (this.closed) throw new E2eeAdapterError('session_closed');
    this.sendSequence += 1;
    return Uint8Array.of(0xa5, ...payload);
  }

  async open(frame: Uint8Array): Promise<Uint8Array> {
    if (this.closed || frame[0] !== 0xa5) {
      this.closed = true;
      throw new E2eeAdapterError('record_invalid');
    }
    this.receiveSequence += 1;
    return Uint8Array.from(frame.subarray(1));
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export class FakeE2eeFactory implements MobileE2eeFactory {
  starts = 0;
  readonly bindings: E2eeChannelBinding[] = [];
  failFinish: Error | null = null;

  async startInitiator(input: {
    readonly binding: E2eeChannelBinding;
  }): Promise<MobileE2eeHandshake> {
    this.starts += 1;
    this.bindings.push(input.binding);
    const secure = new FakeSecureChannel();
    const failFinish = this.failFinish;
    return {
      async createInitiatorMessage() {
        return Uint8Array.of(0x01, 0x02, 0x03);
      },
      async acceptResponderMessage(frame) {
        if (frame[0] !== 0x42) throw new E2eeAdapterError('handshake_failed');
      },
      async finish() {
        if (failFinish) throw failFinish;
        return secure;
      },
      async abort() {
        await secure.close();
      },
    };
  }
}

export const READY_PROTOCOL: Awaited<
  ReturnType<MobileProtocolClient['handshake']>
> = Object.freeze({
  protocolVersion: 1,
  connectionId: '55555555-5555-4555-8555-555555555555',
  connectionEpoch: 'connection-epoch-1',
  capabilitySetDigest: 'd'.repeat(64),
  userScope: `usr:v1:${'e'.repeat(64)}`,
  limits: Object.freeze({
    maxControlBytes: 65_536,
    maxSnapshotPageBytes: 262_144,
    maxBinaryFrameBytes: 524_288,
    maxInFlightRequests: 32,
    maxSubscriptions: 16,
    maxUnackedEvents: 128,
    maxReplayEvents: 200,
    maxReplayBytes: 4_194_304,
  }),
  gatewayVersion: '0.1.73',
  features: Object.freeze(['mobile.v1']),
  capabilities: Object.freeze([
    Object.freeze({
      id: 'core.sessions',
      revision: 1,
      support: 'supported' as const,
      methods: Object.freeze([
        Object.freeze({ name: 'sessions.list', revision: 1, safety: 'read' as const }),
        Object.freeze({ name: 'sessions.follow', revision: 1, safety: 'stream' as const }),
        Object.freeze({ name: 'sessions.send', revision: 1, safety: 'operation' as const }),
      ]),
    }),
  ]),
});

interface FakeProtocolRequest {
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly options?: { readonly operationId?: string };
}

type FakeProtocolHandshake = () => Promise<Awaited<ReturnType<MobileProtocolClient['handshake']>>>;

class FakeProtocolClient implements MobileProtocolClient {
  readonly #transport: PlaintextFrameTransport;
  readonly #error: Error | null;
  readonly #request: (request: FakeProtocolRequest) => unknown;
  readonly #sendBinary: (payload: Uint8Array) => Promise<void>;
  readonly #handshakeOverride: FakeProtocolHandshake | null;
  #unsubscribe: (() => void) | null = null;

  constructor(
    transport: PlaintextFrameTransport,
    error: Error | null,
    request: (request: FakeProtocolRequest) => unknown,
    sendBinary: (payload: Uint8Array) => Promise<void>,
    openStream: (input: MobileProtocolStreamOpenInput) => Promise<MobileProtocolSubscription>,
    handshakeOverride: FakeProtocolHandshake | null,
  ) {
    this.#transport = transport;
    this.#error = error;
    this.#request = request;
    this.#sendBinary = sendBinary;
    this.#openStream = openStream;
    this.#handshakeOverride = handshakeOverride;
  }

  readonly #openStream: (
    input: MobileProtocolStreamOpenInput,
  ) => Promise<MobileProtocolSubscription>;

  async handshake(): Promise<Awaited<ReturnType<MobileProtocolClient['handshake']>>> {
    if (this.#error) throw this.#error;
    if (this.#handshakeOverride) {
      return this.#handshakeOverride();
    }
    const response = new Promise<Uint8Array>((resolve) => {
      this.#unsubscribe = this.#transport.onFrame((payload) => {
        if (payload[0] === 0x80) resolve(payload);
      });
    });
    await this.#transport.send(Uint8Array.of(0x01));
    await response;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    return READY_PROTOCOL;
  }

  async request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { readonly operationId?: string },
  ): Promise<unknown> {
    if (this.#error) throw this.#error;
    return this.#request({ method, params, options });
  }

  async sendBinary(payload: Uint8Array): Promise<void> {
    if (this.#error) throw this.#error;
    await this.#sendBinary(payload);
  }

  async openStream(
    input: MobileProtocolStreamOpenInput,
  ): Promise<MobileProtocolSubscription> {
    if (this.#error) throw this.#error;
    return this.#openStream(input);
  }

  async close(): Promise<void> {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
  }
}

export class FakeProtocolFactory implements MobileProtocolClientFactory {
  error: Error | null = null;
  creates = 0;
  readonly createsWith: Array<{
    readonly gatewayId: string;
    readonly deviceId: string;
    readonly approvedGrants: readonly string[];
    readonly platform?: 'ios' | 'android';
  }> = [];
  readonly requests: FakeProtocolRequest[] = [];
  readonly binaryPayloads: Uint8Array[] = [];
  readonly failureHandlers: Array<(error: ProtocolAdapterError) => void> = [];
  handshakeHandler: FakeProtocolHandshake | null = null;
  requestHandler: ((request: FakeProtocolRequest) => unknown) | null = null;
  binaryHandler: ((payload: Uint8Array) => Promise<void> | void) | null = null;
  streamHandler:
    | ((input: MobileProtocolStreamOpenInput) => Promise<MobileProtocolSubscription>)
    | null = null;

  create(input: {
    readonly gatewayId: string;
    readonly deviceId: string;
    readonly transport: PlaintextFrameTransport;
    readonly approvedGrants: readonly string[];
    readonly platform?: 'ios' | 'android';
    readonly onFailure?: (error: ProtocolAdapterError) => void;
  }): MobileProtocolClient {
    this.creates += 1;
    this.createsWith.push({
      gatewayId: input.gatewayId,
      deviceId: input.deviceId,
      approvedGrants: input.approvedGrants,
      platform: input.platform,
    });
    if (input.onFailure) this.failureHandlers.push(input.onFailure);
    return new FakeProtocolClient(
      input.transport,
      this.error,
      (request) => {
        this.requests.push(request);
        return this.requestHandler ? this.requestHandler(request) : Object.freeze({});
      },
      async (payload) => {
        this.binaryPayloads.push(Uint8Array.from(payload));
        if (this.binaryHandler) await this.binaryHandler(payload);
      },
      async (streamInput) => {
        if (!this.streamHandler) {
          throw new ProtocolAdapterError('protocol_failed', {
            protocolCode: 'unsupported_capability',
            safeToRetrySameOperation: false,
          });
        }
        return this.streamHandler(streamInput);
      },
      this.handshakeHandler,
    );
  }

  fail(error: ProtocolAdapterError): void {
    for (const handler of [...this.failureHandlers]) handler(error);
  }
}

export class FakeScheduler implements ConnectionScheduler {
  readonly pending: Array<{
    readonly handle: number;
    readonly delay: number;
    readonly handler: () => void;
    cancelled: boolean;
  }> = [];
  #next = 1;
  readonly #clock: FakeClock;

  constructor(clock: FakeClock) {
    this.#clock = clock;
  }

  schedule(handler: () => void, delayMs: number): unknown {
    const handle = this.#next++;
    this.pending.push({ handle, delay: delayMs, handler, cancelled: false });
    return handle;
  }

  cancel(handle: unknown): void {
    const entry = this.pending.find((candidate) => candidate.handle === handle);
    if (entry) entry.cancelled = true;
  }

  runNext(advanceClock = true): boolean {
    const index = this.pending.findIndex((entry) => !entry.cancelled);
    if (index < 0) return false;
    const [entry] = this.pending.splice(index, 1);
    if (!entry) return false;
    if (advanceClock) this.#clock.advance(entry.delay);
    entry.handler();
    return true;
  }
}

export class FakeClock {
  value: number;

  constructor(start = NOW) {
    this.value = start;
  }

  now = (): number => this.value;

  advance(ms: number): void {
    this.value += ms;
  }
}

export function controllerFor(
  record: ApprovedGatewayRecord,
  security: FakeNativeSecurityAdapter,
  relay: FakeRelayDialer,
  e2ee: FakeE2eeFactory,
  protocol: FakeProtocolFactory,
  scheduler: FakeScheduler,
  clock: FakeClock,
  store: InMemoryConnectionMetadataStore,
  onMetadataError?: () => void,
  sshRoute?: SshRouteDialer,
  automaticConnectionBlock?: () => AutomaticConnectionBlock | null |
    Promise<AutomaticConnectionBlock | null>,
): GatewayConnectionController {
  return new GatewayConnectionController(record, {
    security,
    relay,
    sshRoute,
    e2ee,
    protocol,
    store,
    platform: 'android',
    now: clock.now,
    randomBytes: (length) => Uint8Array.from({ length }, (_, index) => index + 1),
    scheduler,
    handshakeTimeoutMs: 100,
    reconnectPolicy: { maxAttempts: 3, baseDelayMs: 700, maxDelayMs: 10_000 },
    onMetadataError,
    automaticConnectionBlock,
  });
}
