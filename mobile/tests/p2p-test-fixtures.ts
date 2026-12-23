import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  bytesToHex,
  parseAnswerDescription,
  parseCandidateTicket,
  parseOfferDescription,
  type AnswerDescription,
  type CandidateDescriptor,
  type CandidateTicket,
  type OfferDescription,
} from '@sovrel/p2p-transport';
import type {
  P2pNativeCapabilities,
  P2pNativeEventListenerHandle,
  P2pNativeModuleBridge,
  P2pNativeNetworkSnapshot,
  P2pNoiseAuthenticationResult,
  P2pNoiseBinding,
  P2pNoiseEngine,
  P2pNoiseHandshake,
  P2pNoiseHandshakeState,
  P2pNoiseSession,
  P2pRtcConfiguration,
  P2pRtcDataChannel,
  P2pRtcPeerConnection,
  P2pRtcSessionDescriptionInit,
  P2pTimers,
  P2pWebRtcRuntime,
} from '../src/transport/p2p';

export interface GoldenComplianceDocument {
  readonly version: string;
  readonly patchSemantics: string;
  readonly derived: Readonly<Record<string, string>>;
  readonly base: Readonly<Record<string, any>>;
  readonly cases: readonly Readonly<Record<string, any>>[];
}

export const GOLDEN_COMPLIANCE = JSON.parse(
  readFileSync(
    new URL('../../packages/p2p-transport/test/golden/p2p-compliance-v1.json', import.meta.url),
    'utf8',
  ),
) as GoldenComplianceDocument;

export const GOLDEN_TICKET = parseCandidateTicket(GOLDEN_COMPLIANCE.base.ticket);
export const GOLDEN_OFFER = parseOfferDescription(GOLDEN_COMPLIANCE.base.offer);
export const GOLDEN_ANSWER = parseAnswerDescription(GOLDEN_COMPLIANCE.base.answer);
export const GOLDEN_CANDIDATE = GOLDEN_COMPLIANCE.base.phaseCandidate.candidate as CandidateDescriptor;
export const GOLDEN_NOW = 1_800_000_001_000;

export function sha256Bytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(bytes).digest());
}

export function sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256Bytes(bytes));
}

export function dataChannelSdp(input: {
  readonly type: 'offer' | 'answer';
  readonly ufrag: string;
  readonly password: string;
  readonly fingerprint: string;
  readonly setup: 'actpass' | 'active' | 'passive';
  readonly maxMessageSize?: number;
}): string {
  const maxMessageSize = input.maxMessageSize ?? 262_144;
  return [
    'v=0',
    'o=- 4614136085805960200 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    `a=fingerprint:sha-256 ${input.fingerprint}`,
    `a=setup:${input.setup}`,
    `a=ice-ufrag:${input.ufrag}`,
    `a=ice-pwd:${input.password}`,
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    'a=mid:0',
    'a=ice-options:trickle',
    'a=sctp-port:5000',
    `a=max-message-size:${maxMessageSize}`,
  ].join('\r\n') + '\r\n';
}

export function goldenOfferSdp(maxMessageSize = 262_144): string {
  return dataChannelSdp({
    type: 'offer',
    ufrag: GOLDEN_OFFER.iceUfrag,
    password: GOLDEN_OFFER.icePassword,
    fingerprint: GOLDEN_OFFER.dtlsFingerprints[0]!.value,
    setup: 'actpass',
    maxMessageSize,
  });
}

export function goldenAnswerSdp(input: {
  readonly maxMessageSize?: number;
  readonly setup?: 'active' | 'passive';
} = {}): string {
  return dataChannelSdp({
    type: 'answer',
    ufrag: GOLDEN_ANSWER.iceUfrag,
    password: GOLDEN_ANSWER.icePassword,
    fingerprint: GOLDEN_ANSWER.dtlsFingerprints[0]!.value,
    setup: input.setup ?? 'active',
    maxMessageSize: input.maxMessageSize ?? 262_144,
  });
}

export function goldenAnswer(input: {
  readonly maxMessageSize?: number;
  readonly setup?: 'active' | 'passive';
} = {}): AnswerDescription {
  return parseAnswerDescription({
    descriptionType: 'answer',
    sdp: goldenAnswerSdp(input),
    iceUfrag: GOLDEN_ANSWER.iceUfrag,
    icePassword: GOLDEN_ANSWER.icePassword,
    dtlsRole: input.setup ?? 'active',
    dtlsFingerprints: GOLDEN_ANSWER.dtlsFingerprints,
    candidatePolicy: GOLDEN_TICKET.candidatePolicy,
  });
}

export function ticketWithoutStun(): CandidateTicket {
  const clone = structuredClone(GOLDEN_TICKET);
  return parseCandidateTicket({
    ...clone,
    allowedIceProfiles: [
      {
        id: 'p2p.ice-udp',
        transport: 'udp',
        stunMode: 'none',
        turnEnabled: false,
        publicStunEnabled: false,
      },
    ],
    candidatePolicy: {
      ...clone.candidatePolicy,
      gatherSrflx: false,
    },
  });
}

export function offerFromSdp(sdp: string): OfferDescription {
  return parseOfferDescription({
    descriptionType: 'offer',
    sdp,
    iceUfrag: GOLDEN_OFFER.iceUfrag,
    icePassword: GOLDEN_OFFER.icePassword,
    dtlsRole: 'actpass',
    dtlsFingerprints: GOLDEN_OFFER.dtlsFingerprints,
    candidatePolicy: GOLDEN_TICKET.candidatePolicy,
  });
}

export function makeNoiseFrame(messageLength: number, fill = 0): Uint8Array {
  const frame = new Uint8Array(4 + messageLength);
  frame[0] = (messageLength >>> 24) & 0xff;
  frame[1] = (messageLength >>> 16) & 0xff;
  frame[2] = (messageLength >>> 8) & 0xff;
  frame[3] = messageLength & 0xff;
  frame.fill(fill, 4);
  return frame;
}

export function hostCandidate(port = 49_160): CandidateDescriptor {
  return {
    foundation: 'fixtureF',
    component: 'rtp',
    transport: 'udp',
    address: '192.0.2.10',
    port,
    priority: 2_122_260_223,
    type: 'host',
  };
}

export function srflxCandidate(): CandidateDescriptor {
  return {
    foundation: 'fixtureS',
    component: 'rtp',
    transport: 'udp',
    address: '198.51.100.20',
    port: 49_161,
    priority: 1_694_495_999,
    type: 'srflx',
    relatedAddress: '192.0.2.10',
    relatedPort: 49_160,
  };
}

export function androidCapabilities(
  targetSdk = 36,
  permission?: P2pNativeCapabilities['localNetworkPermission'],
): P2pNativeCapabilities {
  const runtimePermission = targetSdk >= 37;
  return {
    contractVersion: 1,
    runtimeVersion: 'react-native-webrtc@155.0.2',
    nativeDependencyVersion: 'org.jitsi:webrtc:155.0.1',
    platform: 'android',
    dataOnly: true,
    mediaPermissions: false,
    bluetoothPermissions: false,
    overlayPermissions: false,
    wakeLockPermissions: false,
    localNetworkPolicy: runtimePermission ? 'runtime-permission' : 'implicit-internet',
    localNetworkPermission:
      permission ?? (runtimePermission ? 'not_determined' : 'not_required'),
    networkObserver: 'ready',
    androidTargetSdk: targetSdk,
  };
}

export function iosCapabilities(): P2pNativeCapabilities {
  return {
    contractVersion: 1,
    runtimeVersion: 'react-native-webrtc@155.0.2',
    nativeDependencyVersion: 'pod:JitsiWebRTC:155.0.1',
    platform: 'ios',
    dataOnly: true,
    mediaPermissions: false,
    bluetoothPermissions: false,
    overlayPermissions: false,
    wakeLockPermissions: false,
    localNetworkPolicy: 'system-prompt-on-use',
    localNetworkPermission: 'on_use',
    networkObserver: 'ready',
  };
}

export class FakeNativeBridge implements P2pNativeModuleBridge {
  readonly contractVersion = 1 as const;
  readonly capabilities: P2pNativeCapabilities;
  networkSnapshot: P2pNativeNetworkSnapshot = {
    online: true,
    validated: true,
    vpnActive: false,
    proxyConfigured: false,
    source: 'test-fixture',
  };
  permissionResult = 'granted';
  capabilityCalls = 0;
  permissionCalls = 0;
  networkCalls = 0;
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  failListenerEvent: 'onNetworkChanged' | 'onAppBackgrounded' | null = null;
  removedListenerCalls = 0;

  constructor(capabilities: P2pNativeCapabilities = androidCapabilities(36)) {
    this.capabilities = capabilities;
  }

  async getCapabilities(): Promise<unknown> {
    this.capabilityCalls += 1;
    return this.capabilities;
  }

  async getNetworkSnapshot(): Promise<unknown> {
    this.networkCalls += 1;
    return this.networkSnapshot;
  }

  async requestLocalNetworkPermission(): Promise<unknown> {
    this.permissionCalls += 1;
    return this.permissionResult;
  }

  addListener(
    eventName: 'onNetworkChanged' | 'onAppBackgrounded',
    listener: (event: unknown) => void,
  ): P2pNativeEventListenerHandle {
    if (this.failListenerEvent === eventName) {
      throw new Error('listener registration failed');
    }
    const existing = this.listeners.get(eventName) ?? new Set();
    existing.add(listener);
    this.listeners.set(eventName, existing);
    return {
      remove: () => {
        this.removedListenerCalls += 1;
        existing.delete(listener);
        if (existing.size === 0) this.listeners.delete(eventName);
      },
    };
  }

  emit(eventName: 'onNetworkChanged' | 'onAppBackgrounded', payload: unknown = {}): void {
    for (const listener of [...(this.listeners.get(eventName) ?? [])]) listener(payload);
  }
}

export class FakeDataChannel implements P2pRtcDataChannel {
  readonly label: string;
  readonly ordered: boolean;
  readyState = 'connecting';
  binaryType = '';
  sendCalls: Uint8Array[] = [];
  closeCalls = 0;
  sendError: unknown = null;
  closeError: unknown = null;
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(label: string, ordered: boolean) {
    this.label = label;
    this.ordered = ordered;
  }

  send(data: ArrayBuffer | ArrayBufferView): void {
    if (this.sendError !== null) throw this.sendError;
    if (data instanceof ArrayBuffer) {
      this.sendCalls.push(new Uint8Array(data.slice(0)));
    } else {
      const copy = new Uint8Array(data.byteLength);
      copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      this.sendCalls.push(copy);
    }
  }

  close(): void {
    this.closeCalls += 1;
    if (this.closeError !== null) throw this.closeError;
    this.readyState = 'closed';
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const existing = this.listeners.get(type) ?? new Set();
    existing.add(listener);
    this.listeners.set(type, existing);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: unknown = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  listenerCount(): number {
    return [...this.listeners.values()].reduce((total, set) => total + set.size, 0);
  }
}

export interface FakePeerConnectionOptions {
  readonly offerSdp?: string;
  readonly deferOffer?: boolean;
  readonly deferRemoteDescription?: boolean;
  readonly closeError?: unknown;
  readonly createDataChannelError?: unknown;
  readonly setLocalError?: unknown;
  readonly channelCloseError?: unknown;
}

export class FakePeerConnection implements P2pRtcPeerConnection {
  readonly configuration: P2pRtcConfiguration;
  readonly options: FakePeerConnectionOptions;
  localDescription: P2pRtcSessionDescriptionInit | null = null;
  remoteDescription: P2pRtcSessionDescriptionInit | null = null;
  iceGatheringState = 'new';
  iceConnectionState = 'new';
  connectionState = 'new';
  closeCalls = 0;
  closeError: unknown;
  channel: FakeDataChannel | null = null;
  createdChannelLabel: string | null = null;
  createdChannelOptions: unknown = null;
  readonly addedCandidates: unknown[] = [];
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  #resolveOffer: ((description: P2pRtcSessionDescriptionInit) => void) | null = null;
  #resolveRemote: (() => void) | null = null;

  constructor(configuration: P2pRtcConfiguration, options: FakePeerConnectionOptions = {}) {
    this.configuration = configuration;
    this.options = options;
    this.closeError = options.closeError ?? null;
  }

  async createOffer(): Promise<P2pRtcSessionDescriptionInit> {
    const sdp = this.options.offerSdp ?? goldenOfferSdp();
    if (this.options.deferOffer === true) {
      return new Promise((resolve) => {
        this.#resolveOffer = resolve;
      });
    }
    return { type: 'offer', sdp };
  }

  resolveOffer(): void {
    const resolve = this.#resolveOffer;
    this.#resolveOffer = null;
    resolve?.({
      type: 'offer',
      sdp: this.options.offerSdp ?? goldenOfferSdp(),
    });
  }

  async setLocalDescription(description: P2pRtcSessionDescriptionInit): Promise<void> {
    if (this.options.setLocalError !== undefined) throw this.options.setLocalError;
    this.localDescription = description;
  }

  async setRemoteDescription(description: P2pRtcSessionDescriptionInit): Promise<void> {
    if (this.options.deferRemoteDescription === true) {
      await new Promise<void>((resolve) => {
        this.#resolveRemote = resolve;
      });
    }
    this.remoteDescription = description;
  }

  resolveRemoteDescription(): void {
    const resolve = this.#resolveRemote;
    this.#resolveRemote = null;
    resolve?.();
  }

  async addIceCandidate(candidate: unknown): Promise<void> {
    this.addedCandidates.push(candidate);
  }

  createDataChannel(
    label: string,
    options: Readonly<{ ordered: true }>,
  ): FakeDataChannel {
    if (this.options.createDataChannelError !== undefined) {
      throw this.options.createDataChannelError;
    }
    this.createdChannelLabel = label;
    this.createdChannelOptions = options;
    this.channel = new FakeDataChannel(label, options.ordered);
    this.channel.closeError = this.options.channelCloseError ?? null;
    return this.channel;
  }

  close(): void {
    this.closeCalls += 1;
    if (this.closeError !== null) throw this.closeError;
    this.connectionState = 'closed';
    this.iceConnectionState = 'closed';
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const existing = this.listeners.get(type) ?? new Set();
    existing.add(listener);
    this.listeners.set(type, existing);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: unknown = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  listenerCount(): number {
    return [...this.listeners.values()].reduce((total, set) => total + set.size, 0);
  }
}

export class FakeWebRtcRuntime implements P2pWebRtcRuntime {
  readonly name = 'react-native-webrtc' as const;
  readonly version = '155.0.2' as const;
  readonly options: FakePeerConnectionOptions;
  readonly connections: FakePeerConnection[] = [];

  constructor(options: FakePeerConnectionOptions = {}) {
    this.options = options;
  }

  createPeerConnection(configuration: P2pRtcConfiguration): FakePeerConnection {
    const connection = new FakePeerConnection(configuration, this.options);
    this.connections.push(connection);
    return connection;
  }

  get lastConnection(): FakePeerConnection {
    const connection = this.connections.at(-1);
    if (!connection) throw new Error('No PeerConnection created');
    return connection;
  }
}

interface ScheduledTimer {
  readonly callback: () => void;
  readonly milliseconds: number;
  readonly order: number;
}

export class FakeTimers implements P2pTimers {
  readonly tasks = new Map<number, ScheduledTimer>();
  #nextHandle = 1;
  #nextOrder = 1;

  setTimeout(callback: () => void, milliseconds: number): unknown {
    const handle = this.#nextHandle++;
    this.tasks.set(handle, { callback, milliseconds, order: this.#nextOrder++ });
    return handle;
  }

  clearTimeout(handle: unknown): void {
    this.tasks.delete(handle as number);
  }

  runNext(): boolean {
    const entry = [...this.tasks.entries()].sort(
      (left, right) => left[1].order - right[1].order,
    )[0];
    if (!entry) return false;
    this.tasks.delete(entry[0]);
    entry[1].callback();
    return true;
  }

  runAll(): void {
    while (this.runNext()) {
      // Drain timers scheduled by callbacks as well.
    }
  }

  deltas(): number[] {
    return [...this.tasks.values()].map((task) => task.milliseconds).sort((a, b) => a - b);
  }

  runDelta(milliseconds: number): boolean {
    const entry = [...this.tasks.entries()].find(
      ([, task]) => task.milliseconds === milliseconds,
    );
    if (!entry) return false;
    this.tasks.delete(entry[0]);
    entry[1].callback();
    return true;
  }
}

export function encodeFakeNoiseFrame(payload: Uint8Array): Uint8Array {
  const messageLength = 12 + payload.byteLength + 16;
  const frame = new Uint8Array(4 + messageLength);
  frame[0] = (messageLength >>> 24) & 0xff;
  frame[1] = (messageLength >>> 16) & 0xff;
  frame[2] = (messageLength >>> 8) & 0xff;
  frame[3] = messageLength & 0xff;
  frame.set(payload, 16);
  return frame;
}

export function decodeFakeNoiseFrame(frame: Uint8Array): Uint8Array {
  if (frame.byteLength < 32) throw new Error('invalid fixture noise frame');
  const messageLength =
    frame[0]! * 0x1000000 +
    ((frame[1]! << 16) >>> 0) +
    (frame[2]! << 8) +
    frame[3]!;
  if (messageLength + 4 !== frame.byteLength) throw new Error('invalid fixture frame length');
  return Uint8Array.from(frame.slice(16, frame.byteLength - 16));
}

export interface FakeNoiseOptions {
  readonly startError?: unknown;
  readonly createError?: unknown;
  readonly acceptError?: unknown;
  readonly finishError?: unknown;
  readonly abortError?: unknown;
  readonly closeError?: unknown;
  readonly sealError?: unknown;
  readonly openError?: unknown;
  readonly wrongDigest?: boolean;
  readonly resultState?: 'authenticated' | 'failed';
}

export class FakeNoiseSession implements P2pNoiseSession {
  readonly options: FakeNoiseOptions;
  state: 'open' | 'closed' = 'open';
  sealCalls: Uint8Array[] = [];
  openCalls: Uint8Array[] = [];
  closeCalls = 0;

  constructor(options: FakeNoiseOptions = {}) {
    this.options = options;
  }

  async seal(payload: Uint8Array): Promise<Uint8Array> {
    if (this.state !== 'open') throw new Error('session closed');
    if (this.options.sealError !== undefined) throw this.options.sealError;
    this.sealCalls.push(Uint8Array.from(payload));
    return encodeFakeNoiseFrame(payload);
  }

  async open(frame: Uint8Array): Promise<Uint8Array> {
    if (this.state !== 'open') throw new Error('session closed');
    if (this.options.openError !== undefined) throw this.options.openError;
    this.openCalls.push(Uint8Array.from(frame));
    return decodeFakeNoiseFrame(frame);
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    this.state = 'closed';
    if (this.options.closeError !== undefined) throw this.options.closeError;
  }
}

export class FakeNoiseHandshake implements P2pNoiseHandshake {
  readonly binding: P2pNoiseBinding;
  readonly options: FakeNoiseOptions;
  readonly session: FakeNoiseSession;
  state: P2pNoiseHandshakeState = 'started';
  acceptedFrames: Uint8Array[] = [];
  abortCalls = 0;

  constructor(binding: P2pNoiseBinding, options: FakeNoiseOptions = {}) {
    this.binding = binding;
    this.options = options;
    this.session = new FakeNoiseSession(options);
  }

  async createInitiatorMessage(): Promise<Uint8Array> {
    if (this.options.createError !== undefined) throw this.options.createError;
    this.state = 'initiator_created';
    return Uint8Array.of(0x11, 0x22, 0x33);
  }

  async acceptResponderMessage(frame: Uint8Array): Promise<void> {
    if (this.state !== 'initiator_created') throw new Error('protocol error');
    if (this.options.acceptError !== undefined) throw this.options.acceptError;
    this.acceptedFrames.push(Uint8Array.from(frame));
    this.state = 'responder_accepted';
  }

  async finish(): Promise<P2pNoiseAuthenticationResult> {
    if (this.state !== 'responder_accepted') throw new Error('protocol error');
    if (this.options.finishError !== undefined) throw this.options.finishError;
    this.state = 'authenticated';
    return {
      state: this.options.resultState ?? 'authenticated',
      p2pBindingDigest: this.options.wrongDigest
        ? '00'.repeat(32)
        : this.binding.p2pBindingDigest,
      session: this.session,
    } as unknown as P2pNoiseAuthenticationResult;
  }

  async abort(): Promise<void> {
    this.abortCalls += 1;
    this.state = 'closed';
    if (this.session.state === 'open') {
      await this.session.close().catch(() => undefined);
    }
    if (this.options.abortError !== undefined) throw this.options.abortError;
  }
}

export class FakeNoiseEngine implements P2pNoiseEngine {
  readonly options: FakeNoiseOptions;
  readonly bindings: P2pNoiseBinding[] = [];
  readonly handshakes: FakeNoiseHandshake[] = [];

  constructor(options: FakeNoiseOptions = {}) {
    this.options = options;
  }

  async startInitiator(input: { readonly binding: P2pNoiseBinding }) {
    this.bindings.push(input.binding);
    if (this.options.startError !== undefined) throw this.options.startError;
    const handshake = new FakeNoiseHandshake(input.binding, this.options);
    this.handshakes.push(handshake);
    return handshake;
  }

  get lastHandshake(): FakeNoiseHandshake | null {
    return this.handshakes.at(-1) ?? null;
  }

  get lastSession(): FakeNoiseSession | null {
    return this.lastHandshake?.session ?? null;
  }
}

export function waitForMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
