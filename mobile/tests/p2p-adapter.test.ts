import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_APPLICATION_PAYLOAD_BYTES,
  MAX_NOISE_MESSAGE_BYTES,
  MAX_NOISE_OUTER_FRAME_BYTES,
  P2P_NOISE_PROTOCOL_DOMAIN,
  PRIMARY_TRANSPORT_PROFILE,
  createP2pBindingMaterial,
  createSignalingPhaseBindingMaterial,
  hexToBytes,
  parseCandidateDescriptor,
  parseCandidateTicket,
} from '@sovrel/p2p-transport';
import {
  P2pTransportError,
  P2pWebRtcAdapter,
  buildIceConfiguration,
  buildOfferDescriptionFromSdp,
  createNativeP2pNoiseAuthAdapter,
  createP2pNoiseBinding,
  MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES,
  MOBILE_P2P_MAX_NOISE_OUTER_FRAME_BYTES,
  normalizeP2pError,
  parseCandidateString,
  parseDataOnlySdp,
  resolveP2pNativeBinding,
  toWebRtcCandidateInit,
  validateNativeCapabilities,
  type P2pAdapterStartInput,
  type P2pAttemptCloseResult,
  type P2pAttemptHandle,
  type P2pNoiseBinding,
  type P2pSelfHostedStunServer,
} from '../src/transport/p2p';
import {
  MOBILE_E2EE_EFFECTIVE_MAX_APPLICATION_PAYLOAD,
  MOBILE_E2EE_MAX_NATIVE_FRAME_BYTES,
  createNativeE2eeFactory,
} from '../src/transport/nativeE2eeFactory';
import {
  MOBILE_E2EE_MAX_APPLICATION_PAYLOAD,
  MOBILE_E2EE_MAX_OUTER_FRAME_BYTES,
} from '../src/transport/e2eeContracts';
import {
  FakeNoiseEngine,
  FakeNativeBridge,
  FakePeerConnection,
  FakeTimers,
  FakeWebRtcRuntime,
  GOLDEN_ANSWER,
  GOLDEN_NOW,
  GOLDEN_OFFER,
  GOLDEN_TICKET,
  androidCapabilities,
  decodeFakeNoiseFrame,
  encodeFakeNoiseFrame,
  goldenAnswer,
  goldenAnswerSdp,
  goldenOfferSdp,
  hostCandidate,
  iosCapabilities,
  makeNoiseFrame,
  offerFromSdp,
  sha256Bytes,
  srflxCandidate,
  ticketWithoutStun,
  waitForMicrotasks,
} from './p2p-test-fixtures';

interface HarnessOptions {
  readonly capabilities?: ReturnType<typeof androidCapabilities>;
  readonly runtime?: ConstructorParameters<typeof FakeWebRtcRuntime>[0];
  readonly ticket?: ReturnType<typeof parseCandidateTicket>;
  readonly stunServers?: readonly P2pSelfHostedStunServer[];
  readonly noiseEngine?: FakeNoiseEngine;
  readonly adapter?: Partial<ConstructorParameters<typeof P2pWebRtcAdapter>[0]>;
}

interface Harness {
  readonly adapter: P2pWebRtcAdapter;
  readonly native: FakeNativeBridge;
  readonly runtime: FakeWebRtcRuntime;
  readonly noiseEngine: FakeNoiseEngine;
  readonly timers: FakeTimers;
  readonly events: string[];
  readonly offers: unknown[];
  readonly candidates: unknown[];
  readonly endCounts: number[];
  readonly applicationPayloads: Uint8Array[];
  readonly errors: P2pTransportError[];
  readonly closeResults: P2pAttemptCloseResult[];
  readonly start: () => Promise<{
    handle: P2pAttemptHandle;
    pc: FakePeerConnection;
    dc: NonNullable<FakePeerConnection['channel']>;
  }>;
}

const DEFAULT_STUN = Object.freeze([
  Object.freeze({
    serviceId: 'stun.fixture-1',
    urls: Object.freeze(['stun:stun.fixture-1:3478']),
  }),
]);

function createHarness(options: HarnessOptions = {}): Harness {
  const native = new FakeNativeBridge(options.capabilities ?? androidCapabilities(36));
  const runtime = new FakeWebRtcRuntime(options.runtime ?? {});
  const noiseEngine = options.noiseEngine ?? new FakeNoiseEngine();
  const timers = new FakeTimers();
  const events: string[] = [];
  const offers: unknown[] = [];
  const candidates: unknown[] = [];
  const endCounts: number[] = [];
  const applicationPayloads: Uint8Array[] = [];
  const errors: P2pTransportError[] = [];
  const closeResults: P2pAttemptCloseResult[] = [];
  const ticket = options.ticket ?? GOLDEN_TICKET;
  const adapter = new P2pWebRtcAdapter({
    native,
    runtime,
    noiseEngine,
    timers,
    now: () => GOLDEN_NOW,
    sha256: async (bytes) => sha256Bytes(bytes),
    stunServers: options.stunServers ?? DEFAULT_STUN,
    createAttemptId: (_sessionId, sequence) => `attempt-test-${sequence}`,
    ...options.adapter,
  });
  const callbacks = {
    onOffer: (offer: unknown) => {
      events.push('offer');
      offers.push(offer);
    },
    onLocalCandidate: (candidate: unknown) => {
      events.push('candidate');
      candidates.push(candidate);
    },
    onEndOfCandidates: (count: number) => {
      events.push('end');
      endCounts.push(count);
    },
    onDataChannelOpen: () => events.push('open'),
    onApplicationPayload: (payload: Uint8Array) => {
      events.push('payload');
      applicationPayloads.push(payload);
    },
    onError: (error: Error) => {
      if (error instanceof P2pTransportError) errors.push(error);
    },
    onClosed: (result: P2pAttemptCloseResult) => closeResults.push(result),
    onStateChange: (snapshot: { readonly phase: string }) =>
      events.push(`state:${snapshot.phase}`),
  };
  return {
    adapter,
    native,
    runtime,
    noiseEngine,
    timers,
    events,
    offers,
    candidates,
    endCounts,
    applicationPayloads,
    errors,
    closeResults,
    async start() {
      const handle = await adapter.startAttempt({
        ticket,
        callbacks,
      } satisfies P2pAdapterStartInput);
      const pc = runtime.lastConnection;
      const dc = pc.channel;
      assert.ok(dc);
      return { handle, pc, dc };
    },
  };
}

async function completeGathering(pc: FakePeerConnection): Promise<void> {
  pc.iceGatheringState = 'gathering';
  pc.emit('icegatheringstatechange');
  pc.emit('icecandidate', {
    candidate: {
      candidate:
        'candidate:fixtureF 1 udp 2122260223 192.0.2.10 49160 typ host generation 0',
    },
  });
  pc.iceGatheringState = 'complete';
  pc.emit('icegatheringstatechange');
  await waitForMicrotasks();
}

async function connectAttempt(
  handle: P2pAttemptHandle,
  pc: FakePeerConnection,
  dc: NonNullable<FakePeerConnection['channel']>,
  noiseEngine: FakeNoiseEngine,
  authenticate = true,
) {
  await completeGathering(pc);
  const binding = await handle.acceptAnswer(goldenAnswer(), PRIMARY_TRANSPORT_PROFILE);
  pc.iceConnectionState = 'checking';
  pc.emit('iceconnectionstatechange');
  pc.iceConnectionState = 'connected';
  pc.connectionState = 'connected';
  pc.emit('iceconnectionstatechange');
  pc.emit('connectionstatechange');
  dc.readyState = 'open';
  dc.emit('open');
  await waitForMicrotasks();
  if (authenticate) {
    const handshake = noiseEngine.lastHandshake;
    assert.ok(handshake, 'Noise handshake must begin after DataChannel open');
    dc.emit('message', {
      data: Uint8Array.of(0xaa, 0xbb, 0xcc, 0xdd).buffer,
    });
    await waitForMicrotasks();
  }
  return binding;
}

async function waitForCleanup(
  handle: P2pAttemptHandle,
  expected: 'complete' | 'failed' = 'complete',
): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (handle.getSnapshot().cleanup === expected) return;
    await waitForMicrotasks();
  }
  assert.equal(handle.getSnapshot().cleanup, expected);
}

function expectCode(error: unknown, code: string): true {
  assert.ok(error instanceof P2pTransportError, `expected P2pTransportError, got ${String(error)}`);
  assert.equal(error.code, code);
  return true;
}

test('shared Noise boundaries match native E2EE and mobile P2P limits', () => {
  assert.equal(MAX_APPLICATION_PAYLOAD_BYTES, 65_507);
  assert.equal(MAX_NOISE_MESSAGE_BYTES, 65_535);
  assert.equal(MAX_NOISE_OUTER_FRAME_BYTES, 65_539);
  assert.equal(P2P_NOISE_PROTOCOL_DOMAIN, 'SovrelMobileE2EE/p2p/v1\0');
  assert.equal(MOBILE_E2EE_MAX_APPLICATION_PAYLOAD, MAX_APPLICATION_PAYLOAD_BYTES);
  assert.equal(MOBILE_E2EE_MAX_OUTER_FRAME_BYTES, MAX_NOISE_OUTER_FRAME_BYTES);
  assert.equal(MOBILE_E2EE_EFFECTIVE_MAX_APPLICATION_PAYLOAD, MAX_APPLICATION_PAYLOAD_BYTES);
  assert.equal(MOBILE_E2EE_MAX_NATIVE_FRAME_BYTES, MAX_NOISE_OUTER_FRAME_BYTES);
  assert.equal(MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES, MAX_APPLICATION_PAYLOAD_BYTES);
  assert.equal(MOBILE_P2P_MAX_NOISE_OUTER_FRAME_BYTES, MAX_NOISE_OUTER_FRAME_BYTES);
});

test('Expo Go and missing native modules report unavailable without throwing at import time', async () => {
  let optionalModuleTouched = false;
  const expoGo = resolveP2pNativeBinding({
    detectExpoGo: () => true,
    loadOptionalModule: () => {
      optionalModuleTouched = true;
      return null;
    },
  });
  assert.deepEqual(expoGo, { status: 'unavailable', reason: 'expo_go' });
  assert.equal(optionalModuleTouched, false);

  const missing = resolveP2pNativeBinding({
    detectExpoGo: () => false,
    loadOptionalModule: () => null,
  });
  assert.deepEqual(missing, { status: 'unavailable', reason: 'native_module_missing' });

  const adapter = new P2pWebRtcAdapter({
    native: expoGo,
    runtime: null,
    sha256: null,
    now: () => GOLDEN_NOW,
  });
  assert.deepEqual(await adapter.getCapability(), { available: false, reason: 'expo_go' });
  await assert.rejects(
    adapter.startAttempt({
      ticket: GOLDEN_TICKET,
      callbacks: { onOffer: () => undefined },
    }),
    (error) => expectCode(error, 'expo_go_unavailable'),
  );
});

test('ICE configuration is host-only by default and allows only signed self-hosted STUN', () => {
  const hostOnlyTicket = ticketWithoutStun();
  assert.deepEqual(buildIceConfiguration(hostOnlyTicket, undefined).iceServers, []);
  assert.equal(buildIceConfiguration(hostOnlyTicket, undefined).iceTransportPolicy, 'all');
  assert.throws(
    () => buildIceConfiguration(GOLDEN_TICKET, undefined),
    (error) => expectCode(error, 'stun_not_configured'),
  );
  const configured = buildIceConfiguration(GOLDEN_TICKET, DEFAULT_STUN);
  assert.deepEqual(configured.iceServers, [{ urls: 'stun:stun.fixture-1:3478' }]);
  assert.throws(
    () =>
      buildIceConfiguration(GOLDEN_TICKET, [
        { serviceId: 'stun.fixture-1', urls: ['turn:relay.invalid:3478'] },
      ]),
    (error) => expectCode(error, 'turn_forbidden'),
  );
  assert.throws(
    () =>
      buildIceConfiguration(GOLDEN_TICKET, [
        { serviceId: 'stun.fixture-1', urls: ['stuns:stun.fixture-1:5349'] },
      ]),
    (error) => expectCode(error, 'public_stun_forbidden'),
  );
  assert.throws(
    () =>
      buildIceConfiguration(GOLDEN_TICKET, [
        { serviceId: 'stun.other-unsigned', urls: ['stun:stun.other.invalid:3478'] },
      ]),
    (error) => expectCode(error, 'invalid_configuration'),
  );
  assert.throws(
    () => buildIceConfiguration(hostOnlyTicket, DEFAULT_STUN),
    (error) => expectCode(error, 'invalid_configuration'),
  );
});

test('strict data-only SDP and candidate parsing preserve shared contract descriptors', () => {
  const offerSdp = goldenOfferSdp();
  const parsedOffer = parseDataOnlySdp(offerSdp, 'offer');
  assert.equal(parsedOffer.ufrag, GOLDEN_OFFER.iceUfrag);
  assert.equal(parsedOffer.maxMessageSize, 262_144);
  const offer = buildOfferDescriptionFromSdp(offerSdp, GOLDEN_TICKET.candidatePolicy);
  assert.equal(offer.descriptionType, 'offer');
  assert.equal(offer.dtlsRole, 'actpass');

  assert.throws(
    () => parseDataOnlySdp(`${offerSdp}m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n`, 'offer'),
    (error) => expectCode(error, 'invalid_signaling'),
  );
  assert.throws(
    () => parseDataOnlySdp(`${offerSdp}a=candidate:fixtureF 1 udp 1 192.0.2.1 9 typ host\r\n`, 'offer'),
    (error) => expectCode(error, 'invalid_signaling'),
  );
  assert.throws(
    () => parseDataOnlySdp(offerSdp.replace(/a=max-message-size:262144\r\n/u, ''), 'offer'),
    (error) => expectCode(error, 'invalid_signaling'),
  );
  assert.throws(
    () => parseDataOnlySdp(offerSdp.replace('a=setup:actpass', 'a=setup:active'), 'offer'),
    (error) => expectCode(error, 'invalid_signaling'),
  );
  assert.throws(
    () => parseDataOnlySdp(offerSdp.replace('sha-256', 'sha-1'), 'offer'),
    (error) => expectCode(error, 'invalid_signaling'),
  );
  assert.throws(
    () => parseDataOnlySdp(`${offerSdp}${'x'.repeat(49 * 1024)}`, 'offer'),
    (error) => expectCode(error, 'invalid_signaling'),
  );

  const host = parseCandidateString(
    'candidate:fixtureF 1 udp 2122260223 192.0.2.10 49160 typ host generation 0',
  );
  assert.deepEqual(host, hostCandidate());
  assert.deepEqual(toWebRtcCandidateInit(host), {
    candidate: 'candidate:fixtureF 1 udp 2122260223 192.0.2.10 49160 typ host',
    sdpMid: '0',
    sdpMLineIndex: 0,
  });
  const srflx = parseCandidateString(
    'candidate:fixtureS 1 udp 1694495999 198.51.100.20 49161 typ srflx raddr 192.0.2.10 rport 49160',
  );
  assert.deepEqual(srflx, srflxCandidate());
  assert.throws(
    () =>
      parseCandidateString(
        'candidate:fixtureR 1 udp 1 198.51.100.20 49161 typ relay raddr 192.0.2.10 rport 49160',
      ),
    (error) => expectCode(error, 'turn_forbidden'),
  );
  assert.deepEqual(parseCandidateDescriptor(host), host);
  assert.equal(parseCandidateString('candidate:f 2 TCP 1 192.0.2.1 9 typ host').component, 'rtcp');
});

test('happy path binds shared digests, runs real Noise handshake state, enforces 65539/65507 and cleans up', async () => {
  const harness = createHarness({
    capabilities: androidCapabilities(37, 'not_determined'),
    runtime: { deferOffer: true },
  });
  harness.native.permissionResult = 'granted';
  const pending = harness.adapter.startAttempt({
    ticket: GOLDEN_TICKET,
    callbacks: {
      onOffer: (offer) => harness.offers.push(offer),
      onLocalCandidate: (candidate, index) => {
        harness.events.push(`candidate:${index}`);
        harness.candidates.push(candidate);
      },
      onEndOfCandidates: (count) => harness.endCounts.push(count),
      onApplicationPayload: (payload) => harness.applicationPayloads.push(payload),
      onError: (error) => harness.errors.push(error as P2pTransportError),
      onClosed: (result) => harness.closeResults.push(result),
    },
  });
  await waitForMicrotasks();
  const pc = harness.runtime.lastConnection;
  assert.equal(harness.native.permissionCalls, 1);
  assert.equal(harness.native.networkCalls >= 1, true);
  assert.deepEqual(pc.configuration.iceServers, [{ urls: 'stun:stun.fixture-1:3478' }]);
  assert.equal(pc.createdChannelLabel, 'sovrel-p2p-v1');
  assert.deepEqual(pc.createdChannelOptions, { ordered: true });

  pc.emit('icecandidate', {
    candidate: {
      candidate:
        'candidate:fixtureF 1 udp 2122260223 192.0.2.10 49160 typ host generation 0',
    },
  });
  assert.equal(harness.candidates.length, 0, 'candidates remain buffered until the offer is delivered');
  pc.resolveOffer();
  const handle = await pending;
  const dc = pc.channel!;
  assert.deepEqual(harness.candidates, [hostCandidate()]);
  assert.equal(harness.offers.length, 1);
  const offer = handle.getOffer();
  assert.equal(offer.iceUfrag, GOLDEN_OFFER.iceUfrag);
  const phaseBinding = handle.getPhaseBinding();
  const contractPhase = createSignalingPhaseBindingMaterial(
    GOLDEN_TICKET,
    offer,
    sha256Bytes,
  );
  assert.equal(phaseBinding.sessionScopeDigest, contractPhase.sessionScopeDigest);
  assert.equal(phaseBinding.offerDigest, contractPhase.offerDigest);
  assert.equal(phaseBinding.signalingBindingDigest, contractPhase.signalingBindingDigest);

  pc.iceGatheringState = 'complete';
  pc.emit('icegatheringstatechange');
  assert.deepEqual(harness.endCounts, [1]);
  const answer = goldenAnswer();
  const binding = await handle.acceptAnswer(answer, PRIMARY_TRANSPORT_PROFILE);
  const contractFinal = createP2pBindingMaterial(
    GOLDEN_TICKET,
    offer,
    answer,
    PRIMARY_TRANSPORT_PROFILE,
    sha256Bytes,
  );
  assert.equal(binding.p2pBindingDigest, contractFinal.p2pBindingDigest);
  assert.deepEqual(handle.getBindingMaterial(), binding);
  assert.equal(pc.remoteDescription?.type, 'answer');
  assert.equal(harness.timers.tasks.size, 1, 'ICE deadline starts after answer acceptance');

  pc.iceConnectionState = 'connected';
  pc.connectionState = 'connected';
  pc.emit('iceconnectionstatechange');
  assert.equal(handle.getSnapshot().iceState, 'checking', 'DataChannel must also be open');
  dc.readyState = 'open';
  dc.emit('open');
  await waitForMicrotasks();
  assert.equal(handle.getSnapshot().iceState, 'connected');
  assert.equal(handle.getSnapshot().phase, 'datachannel_open');
  assert.equal(handle.getSnapshot().authState, 'handshaking');
  assert.deepEqual(harness.timers.deltas(), [5_000], 'ICE deadline clears when DC opens');
  const noiseHandshake = harness.noiseEngine.lastHandshake;
  assert.ok(noiseHandshake);
  assert.deepEqual(
    harness.noiseEngine.bindings.at(-1),
    createP2pNoiseBinding(GOLDEN_TICKET, binding),
  );
  assert.deepEqual(dc.sendCalls.at(-1), Uint8Array.of(0x11, 0x22, 0x33));
  await assert.rejects(
    handle.sendApplicationPayload(new Uint8Array(1)),
    (error) => expectCode(error, 'noise_not_authenticated'),
  );
  assert.equal('markNoiseAuthenticated' in handle, false);

  const responderFrame = Uint8Array.of(0xaa, 0xbb, 0xcc, 0xdd);
  dc.emit('message', { data: responderFrame.buffer.slice(0) });
  await waitForMicrotasks();
  assert.equal(handle.getSnapshot().authState, 'authenticated');
  assert.equal(noiseHandshake.state, 'authenticated');
  assert.deepEqual(noiseHandshake.acceptedFrames, [responderFrame]);
  assert.equal(harness.timers.tasks.size, 0, 'all setup deadlines are cleared after auth');
  const maxPayload = new Uint8Array(MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES).fill(0x5a);
  await handle.sendApplicationPayload(maxPayload);
  const maxFrame = encodeFakeNoiseFrame(maxPayload);
  assert.equal(maxFrame.byteLength, MOBILE_P2P_MAX_NOISE_OUTER_FRAME_BYTES);
  assert.equal(maxFrame.byteLength, 65_539);
  assert.deepEqual(dc.sendCalls.at(-1), maxFrame);
  await assert.rejects(
    handle.sendApplicationPayload(new Uint8Array(MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES + 1)),
    (error) => expectCode(error, 'frame_too_large'),
  );
  dc.emit('message', { data: maxFrame.buffer.slice(0) });
  await waitForMicrotasks();
  assert.deepEqual(harness.applicationPayloads, [maxPayload]);
  assert.notEqual(harness.applicationPayloads[0]?.buffer, maxFrame.buffer);

  await handle.close('normal');
  assert.equal(handle.getSnapshot().cleanup, 'complete');
  assert.equal(handle.getSnapshot().iceState, 'closed');
  assert.equal(handle.getSnapshot().dataChannelState, 'closed');
  assert.equal(pc.closeCalls, 1);
  assert.equal(dc.closeCalls, 1);
  assert.equal(pc.listenerCount(), 0);
  assert.equal(dc.listenerCount(), 0);
  assert.equal(harness.noiseEngine.lastSession?.closeCalls, 1);
  assert.equal(harness.timers.tasks.size, 0);
  assert.deepEqual(harness.closeResults.at(-1), {
    attemptId: 'attempt-test-1',
    p2pSessionId: GOLDEN_TICKET.p2pSessionId,
    reason: 'normal',
    cleanup: 'complete',
  });
});

test('local network permission is requested once only for runtime-permission policy and denial keeps Relay', async () => {
  const denied = createHarness({ capabilities: androidCapabilities(37, 'not_determined') });
  denied.native.permissionResult = 'denied';
  let denial: unknown;
  await assert.rejects(
    denied.start(),
    (error) => {
      denial = error;
      return expectCode(error, 'local_network_permission_denied');
    },
  );
  assert.equal((denial as P2pTransportError).retryable, false);
  assert.equal(denied.native.permissionCalls, 1);
  assert.equal(denied.runtime.connections.length, 0);
  await assert.rejects(
    denied.start(),
    (error) => expectCode(error, 'local_network_permission_denied'),
  );
  assert.equal(denied.native.permissionCalls, 1, 'permission denial must not retry-loop');

  const api36 = createHarness({ capabilities: androidCapabilities(36) });
  await api36.start();
  assert.equal(api36.native.permissionCalls, 0);
  assert.equal(api36.runtime.connections.length, 1);
  await api36.adapter.dispose();

  const ios = createHarness({ capabilities: iosCapabilities() });
  await ios.start();
  assert.equal(ios.native.permissionCalls, 0);
  assert.equal(ios.runtime.connections.length, 1);
  await ios.adapter.dispose();
});

test('event subscription and network observer failures make capability unavailable', async () => {
  const capabilities = androidCapabilities(36);
  const withoutListener = {
    contractVersion: 1 as const,
    getCapabilities: async () => capabilities,
    getNetworkSnapshot: async () => ({ online: true, source: 'test' }),
    requestLocalNetworkPermission: async () => 'granted',
  };
  assert.deepEqual(
    resolveP2pNativeBinding({
      detectExpoGo: () => false,
      loadOptionalModule: () => withoutListener,
    }),
    { status: 'unavailable', reason: 'native_module_incompatible' },
  );

  const bridge = new FakeNativeBridge(androidCapabilities(36));
  bridge.failListenerEvent = 'onAppBackgrounded';
  const runtime = new FakeWebRtcRuntime();
  const adapter = new P2pWebRtcAdapter({
    native: bridge,
    runtime,
    noiseEngine: new FakeNoiseEngine(),
    now: () => GOLDEN_NOW,
    sha256: async (bytes) => sha256Bytes(bytes),
  });
  assert.deepEqual(await adapter.getCapability(), {
    available: false,
    reason: 'native_module_incompatible',
  });
  await assert.rejects(
    adapter.startAttempt({
      ticket: GOLDEN_TICKET,
      callbacks: { onOffer: () => undefined },
    }),
    (error) => expectCode(error, 'native_module_incompatible'),
  );
  assert.equal(bridge.removedListenerCalls, 1);
  assert.equal(runtime.connections.length, 0);

  const observerFailed = createHarness({
    capabilities: { ...androidCapabilities(36), networkObserver: 'failed' },
  });
  assert.deepEqual(await observerFailed.adapter.getCapability(), {
    available: false,
    reason: 'network_observer_unavailable',
  });
  await assert.rejects(
    observerFailed.start(),
    (error) => expectCode(error, 'network_observer_unavailable'),
  );

  const noNoise = createHarness({ adapter: { noiseEngine: null } });
  assert.deepEqual(await noNoise.adapter.getCapability(), {
    available: false,
    reason: 'noise_auth_unavailable',
  });
  await assert.rejects(noNoise.start(), (error) => expectCode(error, 'noise_auth_unavailable'));
});

test('backgrounding during a pending permission request cancels preflight without creating native WebRTC state', async () => {
  const native = new FakeNativeBridge(androidCapabilities(37, 'not_determined'));
  const pendingPermission: { resolve: ((value: string) => void) | null } = { resolve: null };
  native.requestLocalNetworkPermission = () => {
    native.permissionCalls += 1;
    return new Promise((resolve) => {
      pendingPermission.resolve = resolve;
    });
  };
  const runtime = new FakeWebRtcRuntime();
  const adapter = new P2pWebRtcAdapter({
    native,
    runtime,
    noiseEngine: new FakeNoiseEngine(),
    now: () => GOLDEN_NOW,
    sha256: async (bytes) => sha256Bytes(bytes),
  });
  const pending = adapter.startAttempt({
    ticket: GOLDEN_TICKET,
    callbacks: { onOffer: () => undefined },
  });
  await waitForMicrotasks();
  assert.equal(native.permissionCalls, 1);
  await adapter.notifyAppBackgrounded();
  await assert.rejects(pending, (error) => expectCode(error, 'app_backgrounded'));
  pendingPermission.resolve?.('granted');
  await waitForMicrotasks();
  assert.equal(runtime.connections.length, 0);
});

test('error normalization discards raw native messages that may contain addresses or secrets', () => {
  const network = normalizeP2pError(
    Object.assign(new Error('candidate 192.0.2.10 SDP secret'), { name: 'NetworkError' }),
  );
  assert.equal(network.code, 'ice_failed');
  assert.equal(network.message, 'ice_failed');
  assert.equal(network.message.includes('192.0.2.10'), false);
  const unknown = normalizeP2pError(
    Object.assign(new Error('token=secret-value'), { code: 'EACCES' }),
  );
  assert.equal(unknown.code, 'native_failure');
  assert.equal(unknown.message, 'native_failure');
  assert.equal(unknown.message.includes('secret'), false);
});

test('offline network snapshots fail before PeerConnection creation', async () => {
  const harness = createHarness();
  harness.native.networkSnapshot = {
    online: false,
    validated: false,
    vpnActive: false,
    proxyConfigured: false,
    source: 'test-fixture',
  };
  await assert.rejects(harness.start(), (error) => expectCode(error, 'network_unavailable'));
  assert.equal(harness.runtime.connections.length, 0);
});

test('remote candidates are policy-checked, buffered before answer and added after remote description', async () => {
  const harness = createHarness();
  const { handle, pc } = await harness.start();
  await handle.addRemoteCandidate(hostCandidate(49_160));
  assert.equal(pc.addedCandidates.length, 0);
  assert.equal(handle.getSnapshot().remoteCandidateCount, 1);

  await completeGathering(pc);
  await handle.acceptAnswer(goldenAnswer(), PRIMARY_TRANSPORT_PROFILE);
  assert.equal(pc.addedCandidates.length, 1);
  await handle.addRemoteCandidate(srflxCandidate());
  assert.equal(pc.addedCandidates.length, 2);
  await assert.rejects(
    handle.addRemoteCandidate({
      ...hostCandidate(),
      transport: 'tcp' as const,
    }),
    (error) => expectCode(error, 'invalid_signaling'),
  );
  await waitForCleanup(handle);
});

test('candidate count mismatch closes the attempt', async () => {
  const harness = createHarness();
  const { handle, pc } = await harness.start();
  await handle.addRemoteCandidate(hostCandidate(49_160));
  await completeGathering(pc);
  await handle.acceptAnswer(goldenAnswer(), PRIMARY_TRANSPORT_PROFILE);
  assert.throws(
    () => handle.endRemoteCandidates(2),
    (error) => expectCode(error, 'invalid_signaling'),
  );
  await waitForCleanup(handle);
});

test('end-of-candidates is terminal on both ends and later candidates fail closed', async () => {
  const local = createHarness();
  const localStarted = await local.start();
  await completeGathering(localStarted.pc);
  localStarted.pc.emit('icecandidate', {
    candidate: {
      candidate:
        'candidate:fixtureF 1 udp 2122260223 192.0.2.11 49161 typ host generation 0',
    },
  });
  assert.equal(local.errors.at(-1)?.code, 'invalid_signaling');
  await waitForCleanup(localStarted.handle);

  const remote = createHarness();
  const remoteStarted = await remote.start();
  remoteStarted.handle.endRemoteCandidates(0);
  await assert.rejects(
    remoteStarted.handle.addRemoteCandidate(hostCandidate()),
    (error) => expectCode(error, 'invalid_signaling'),
  );
  await waitForCleanup(remoteStarted.handle);

  const duplicateEnd = createHarness();
  const duplicateStarted = await duplicateEnd.start();
  duplicateStarted.handle.endRemoteCandidates(0);
  assert.throws(
    () => duplicateStarted.handle.endRemoteCandidates(0),
    (error) => expectCode(error, 'invalid_signaling'),
  );
  await waitForCleanup(duplicateStarted.handle);
});

test('protocol violations fail closed, normalize errors without raw messages, and release listeners', async () => {
  const harness = createHarness();
  const { handle, pc, dc } = await harness.start();
  await connectAttempt(handle, pc, dc, harness.noiseEngine);
  dc.emit('message', { data: 'text frames are forbidden' });
  await waitForCleanup(handle);
  assert.equal(harness.errors.at(-1)?.code, 'frame_invalid');
  assert.equal(harness.errors.at(-1)?.message, 'frame_invalid');
  assert.equal(harness.errors.at(-1)?.message.includes('192.0.2.10'), false);
  assert.equal(pc.closeCalls, 1);
  assert.equal(dc.closeCalls, 1);
  assert.equal(pc.listenerCount(), 0);
  assert.equal(dc.listenerCount(), 0);
  assert.equal(harness.closeResults.at(-1)?.reason, 'protocol_error');
});

test('Noise handshake state/result mismatches fail closed before application traffic', async () => {
  for (const options of [
    { wrongDigest: true },
    { resultState: 'failed' as const },
    { finishError: new Error('native finish rejected') },
  ]) {
    const harness = createHarness({ noiseEngine: new FakeNoiseEngine(options) });
    const { handle, pc, dc } = await harness.start();
    await connectAttempt(handle, pc, dc, harness.noiseEngine, false);
    dc.emit('message', { data: Uint8Array.of(0xaa, 0xbb, 0xcc, 0xdd).buffer });
    await waitForCleanup(handle);
    assert.equal(harness.errors.at(-1)?.code, 'noise_handshake_failed');
    assert.equal(handle.getSnapshot().authState, 'failed');
    assert.equal(harness.noiseEngine.lastSession?.closeCalls, 1);
    assert.equal(pc.closeCalls, 1);
    assert.equal(dc.closeCalls, 1);
  }
});

test('concatenated and over-65539 Noise frames fail closed without truncation', async () => {
  for (const mode of ['concatenated', 'application-65508', 'outer-65540'] as const) {
    const harness = createHarness();
    const { handle, pc, dc } = await harness.start();
    await connectAttempt(handle, pc, dc, harness.noiseEngine);
    if (mode === 'concatenated') {
      const combined = new Uint8Array(4 + 100 + 1);
      combined.set(makeNoiseFrame(100));
      dc.emit('message', { data: combined.buffer });
    } else if (mode === 'application-65508') {
      const frame = encodeFakeNoiseFrame(
        new Uint8Array(MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES + 1),
      );
      assert.equal(frame.byteLength, 65_540);
      dc.emit('message', { data: frame.buffer });
    } else {
      const frame = makeNoiseFrame(MAX_NOISE_MESSAGE_BYTES + 1);
      assert.equal(frame.byteLength, 65_540);
      dc.emit('message', { data: frame.buffer });
    }
    await waitForCleanup(handle);
    assert.equal(
      harness.errors.at(-1)?.code,
      mode === 'concatenated' ? 'frame_invalid' : 'frame_too_large',
    );
    assert.equal(harness.noiseEngine.lastSession?.openCalls.length, 0);
    assert.equal(pc.closeCalls, 1);
    assert.equal(dc.closeCalls, 1);
  }
});

test('cancellation, background, network change, abort and timeouts clean up without relay impact', async () => {
  const background = createHarness();
  const started = await background.start();
  background.native.emit('onAppBackgrounded');
  await background.adapter.notifyAppBackgrounded();
  await waitForCleanup(started.handle);
  assert.equal(background.closeResults.at(-1)?.reason, 'app_backgrounded');

  const network = createHarness();
  const networkStarted = await network.start();
  network.native.emit('onNetworkChanged');
  await network.adapter.notifyNetworkChanged();
  await waitForCleanup(networkStarted.handle);
  assert.equal(network.closeResults.at(-1)?.reason, 'network_changed');

  const abortHarness = createHarness({ runtime: { deferOffer: true } });
  const controller = new AbortController();
  const pending = abortHarness.adapter.startAttempt({
    ticket: GOLDEN_TICKET,
    callbacks: { onOffer: () => undefined },
    signal: controller.signal,
  });
  await waitForMicrotasks();
  controller.abort();
  abortHarness.runtime.lastConnection.resolveOffer();
  await assert.rejects(pending, (error) => expectCode(error, 'cancelled'));
  assert.equal(abortHarness.runtime.lastConnection.closeCalls, 1);
  assert.equal(abortHarness.runtime.lastConnection.channel?.closeCalls, 1);

  const iceTimeout = createHarness();
  const iceStarted = await iceTimeout.start();
  await completeGathering(iceStarted.pc);
  await iceStarted.handle.acceptAnswer(goldenAnswer(), PRIMARY_TRANSPORT_PROFILE);
  assert.equal(iceTimeout.timers.runNext(), true);
  assert.equal(iceTimeout.errors.at(-1)?.code, 'ice_timeout');
  await waitForCleanup(iceStarted.handle);

  const noiseTimeout = createHarness();
  const noiseStarted = await noiseTimeout.start();
  await connectAttempt(
    noiseStarted.handle,
    noiseStarted.pc,
    noiseStarted.dc,
    noiseTimeout.noiseEngine,
    false,
  );
  assert.equal(noiseTimeout.timers.runDelta(5_000), true);
  assert.equal(noiseTimeout.errors.at(-1)?.code, 'noise_handshake_timeout');
  await waitForCleanup(noiseStarted.handle);

  const ticketTimeout = createHarness();
  const ticketStarted = await ticketTimeout.start();
  assert.equal(ticketTimeout.timers.tasks.size, 1);
  ticketTimeout.timers.runNext();
  assert.equal(ticketTimeout.errors.at(-1)?.code, 'ticket_expired');
  await waitForCleanup(ticketStarted.handle);
});

test('fake clock: ICE deadline clears on connected channel and Noise deadline clears on authentication', async () => {
  const harness = createHarness();
  const { handle, pc, dc } = await harness.start();
  await completeGathering(pc);
  await handle.acceptAnswer(goldenAnswer(), PRIMARY_TRANSPORT_PROFILE);
  assert.deepEqual(harness.timers.deltas(), [15_000]);
  pc.iceConnectionState = 'connected';
  pc.connectionState = 'connected';
  pc.emit('iceconnectionstatechange');
  pc.emit('connectionstatechange');
  dc.readyState = 'open';
  dc.emit('open');
  await waitForMicrotasks();
  assert.deepEqual(harness.timers.deltas(), [5_000]);
  assert.equal(handle.getSnapshot().authState, 'handshaking');
  dc.emit('message', {
    data: Uint8Array.of(0xaa, 0xbb, 0xcc, 0xdd).buffer,
  });
  await waitForMicrotasks();
  assert.equal(handle.getSnapshot().authState, 'authenticated');
  assert.equal(harness.timers.tasks.size, 0);
  harness.timers.runAll();
  assert.equal(handle.getSnapshot().phase, 'authenticated');
  assert.equal(harness.errors.length, 0);
  await handle.close('normal');
});

test('cleanup failure poisons new attempts and still closes both channel and PeerConnection', async () => {
  const harness = createHarness({ runtime: { closeError: new Error('native leaked handle') } });
  const { handle, pc, dc } = await harness.start();
  await handle.close('normal');
  assert.equal(handle.getSnapshot().cleanup, 'failed');
  assert.equal(pc.closeCalls, 1);
  assert.equal(dc.closeCalls, 1);
  assert.equal(harness.closeResults.at(-1)?.cleanup, 'failed');
  await assert.rejects(
    harness.start(),
    (error) => expectCode(error, 'resource_cleanup_failed'),
  );
  assert.equal(harness.runtime.connections.length, 1);
});

test('setup-time PeerConnection and channel cleanup failures poison the adapter', async () => {
  for (const runtime of [
    {
      setLocalError: new Error('setLocalDescription failed'),
      closeError: new Error('PeerConnection close failed'),
    },
    {
      setLocalError: new Error('setLocalDescription failed'),
      channelCloseError: new Error('DataChannel close failed'),
    },
  ]) {
    const harness = createHarness({ runtime });
    await assert.rejects(harness.start(), (error) => expectCode(error, 'native_failure'));
    await assert.rejects(
      harness.start(),
      (error) => expectCode(error, 'resource_cleanup_failed'),
    );
    assert.equal(harness.runtime.connections.length, 1);
    assert.equal(harness.runtime.lastConnection.closeCalls, 1);
    assert.equal(harness.runtime.lastConnection.channel?.closeCalls, 1);
  }

  const createFailure = createHarness({
    runtime: {
      createDataChannelError: new Error('createDataChannel failed'),
      closeError: new Error('PeerConnection close failed'),
    },
  });
  await assert.rejects(
    createFailure.start(),
    (error) => expectCode(error, 'resource_cleanup_failed'),
  );
  await assert.rejects(
    createFailure.start(),
    (error) => expectCode(error, 'resource_cleanup_failed'),
  );
  assert.equal(createFailure.runtime.connections.length, 1);
  assert.equal(createFailure.runtime.lastConnection.closeCalls, 1);
});

test('native capability validation rejects media permissions and unpinned native versions', () => {
  assert.equal(validateNativeCapabilities(androidCapabilities(36)).dataOnly, true);
  assert.throws(() => validateNativeCapabilities({
    ...androidCapabilities(36),
    mediaPermissions: true,
  }));
  assert.throws(() => validateNativeCapabilities({
    ...androidCapabilities(36),
    runtimeVersion: 'react-native-webrtc@155.0.3',
  }));
  assert.throws(() => validateNativeCapabilities({
    ...androidCapabilities(36),
    nativeDependencyVersion: 'org.jitsi:webrtc:155.+',
  }));
  assert.throws(() => validateNativeCapabilities({
    ...androidCapabilities(36),
    dataOnly: false,
  }));
  assert.throws(() => validateNativeCapabilities({
    ...androidCapabilities(36),
    networkObserver: 'unknown',
  }));
});

test('cleanup ignores late native callbacks from a closed generation', async () => {
  const harness = createHarness();
  const pending = harness.adapter.startAttempt({
    ticket: GOLDEN_TICKET,
    callbacks: { onOffer: () => undefined },
  });
  await waitForMicrotasks();
  const pc = harness.runtime.lastConnection;
  const lateIceListener = [...(pc.listeners.get('iceconnectionstatechange') ?? [])][0];
  assert.ok(lateIceListener);
  const handle = await pending;
  await handle.close('normal');
  const before = handle.getSnapshot();
  pc.iceConnectionState = 'failed';
  lateIceListener({});
  assert.deepEqual(handle.getSnapshot(), before);
  assert.equal(harness.errors.length, 0);
});

test('offer and answer digest helpers reject mutated answers and broken SHA providers', async () => {
  const offerSdp = goldenOfferSdp();
  const offer = offerFromSdp(offerSdp);
  assert.equal(offer.sdp, offerSdp);
  const phase = await import('../src/transport/p2p').then((module) =>
    module.createSignalingPhaseBinding(GOLDEN_TICKET, offer, async (bytes) => sha256Bytes(bytes)),
  );
  const answer = goldenAnswer();
  const first = await import('../src/transport/p2p').then((module) =>
    module.createFinalBinding(phase, answer, PRIMARY_TRANSPORT_PROFILE, async (bytes) =>
      sha256Bytes(bytes),
    ),
  );
  const second = await import('../src/transport/p2p').then((module) =>
    module.createFinalBinding(
      phase,
      goldenAnswer({ setup: 'passive' }),
      PRIMARY_TRANSPORT_PROFILE,
      async (bytes) => sha256Bytes(bytes),
    ),
  );
  assert.notEqual(first.p2pBindingDigest, second.p2pBindingDigest);
  await assert.rejects(
    import('../src/transport/p2p').then((module) =>
      module.createSignalingPhaseBinding(GOLDEN_TICKET, offer, async () => new Uint8Array(31)),
    ),
    (error) => expectCode(error, 'crypto_unavailable'),
  );
  assert.match(GOLDEN_ANSWER.sdp, /ice-ufrag/u);
  assert.match(goldenAnswerSdp(), /a=max-message-size:262144/u);
});

function bytesFromNative(value: unknown): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return Uint8Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  throw new Error('unexpected native bytes');
}

function createFakeNoiseNativeBridge() {
  let state = 'new';
  let handle = 'e2ee:v1:nativehandle0001';
  const calls: Array<{ readonly name: string; readonly input?: unknown }> = [];
  const bridge = {
    async e2eeStartInitiator(input: { readonly binding: { readonly route: { readonly kind: string } } }) {
      calls.push({ name: 'startInitiator', input });
      state = 'started';
      return handle;
    },
    async e2eeCreateInitiatorMessage(handleId: string) {
      assert.equal(handleId, handle);
      calls.push({ name: 'createInitiatorMessage', input: handleId });
      return Uint8Array.of(0x11, 0x22, 0x33);
    },
    async e2eeAcceptResponderMessage(handleId: string, frame: unknown) {
      assert.equal(handleId, handle);
      calls.push({ name: 'acceptResponderMessage', input: bytesFromNative(frame) });
      state = 'responder_accepted';
    },
    async e2eeFinishInitiator(handleId: string, expectedKey: unknown) {
      assert.equal(handleId, handle);
      assert.equal(bytesFromNative(expectedKey).byteLength, 32);
      if (state !== 'responder_accepted') throw new Error('handshake not ready');
      state = 'authenticated';
      calls.push({ name: 'finishInitiator', input: handleId });
    },
    async e2eeSeal(handleId: string, payload: unknown) {
      assert.equal(handleId, handle);
      if (state !== 'authenticated') throw new Error('session closed');
      const bytes = bytesFromNative(payload);
      calls.push({ name: 'seal', input: bytes.byteLength });
      return encodeFakeNoiseFrame(bytes);
    },
    async e2eeOpen(handleId: string, frame: unknown) {
      assert.equal(handleId, handle);
      if (state !== 'authenticated') throw new Error('session closed');
      const bytes = bytesFromNative(frame);
      calls.push({ name: 'open', input: bytes.byteLength });
      return decodeFakeNoiseFrame(bytes);
    },
    async e2eeClose(handleId: string) {
      assert.equal(handleId, handle);
      state = 'closed';
      calls.push({ name: 'close', input: handleId });
    },
  } as unknown as Parameters<typeof createNativeP2pNoiseAuthAdapter>[0]['bridge'];
  return { bridge, calls, state: () => state };
}

test('actual native Noise bridge adapter enforces handshake state and 65539/65507 boundary', async () => {
  const native = createFakeNoiseNativeBridge();
  const keyHandle = {
    kind: 'opaque-key-handle' as const,
    id: 'keyh:v1:native-key-0001',
  };
  const material = createP2pBindingMaterial(
    GOLDEN_TICKET,
    GOLDEN_OFFER,
    GOLDEN_ANSWER,
    PRIMARY_TRANSPORT_PROFILE,
    sha256Bytes,
  );
  const binding = createP2pNoiseBinding(GOLDEN_TICKET, material);
  const engine = createNativeP2pNoiseAuthAdapter({
    bridge: native.bridge,
    keyHandle,
    gatewayX25519PublicKey: new Uint8Array(32).fill(7),
  });
  const handshake = await engine.startInitiator({ binding });
  assert.equal(native.state(), 'started');
  assert.equal(handshake.state, 'started');
  const startInput = native.calls[0]?.input as {
    readonly keyHandle: unknown;
    readonly binding: {
      readonly route: {
        readonly kind: string;
        readonly p2pBindingDigest: string;
        readonly sessionScopeDigest: string;
      };
    };
  };
  assert.deepEqual(startInput.keyHandle, keyHandle);
  assert.equal(startInput.binding.route.kind, 'p2p');
  assert.equal(startInput.binding.route.p2pBindingDigest, binding.p2pBindingDigest);
  assert.equal(startInput.binding.route.sessionScopeDigest, binding.sessionScopeDigest);

  await assert.rejects(
    handshake.finish(),
    (error) => expectCode(error, 'noise_handshake_failed'),
  );
  const initiator = await handshake.createInitiatorMessage();
  assert.deepEqual(initiator, Uint8Array.of(0x11, 0x22, 0x33));
  assert.equal(handshake.state, 'initiator_created');
  await handshake.acceptResponderMessage(Uint8Array.of(0xaa, 0xbb));
  assert.equal(handshake.state, 'responder_accepted');
  const result = await handshake.finish();
  assert.equal(result.state, 'authenticated');
  assert.equal(result.p2pBindingDigest, binding.p2pBindingDigest);
  assert.equal(native.state(), 'authenticated');
  const maxPayload = new Uint8Array(MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES).fill(9);
  const sealed = await result.session.seal(maxPayload);
  assert.equal(sealed.byteLength, MOBILE_P2P_MAX_NOISE_OUTER_FRAME_BYTES);
  assert.equal(sealed.byteLength, 65_539);
  assert.deepEqual(await result.session.open(sealed), maxPayload);
  await assert.rejects(
    result.session.seal(new Uint8Array(MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES + 1)),
    (error) => expectCode(error, 'frame_too_large'),
  );
  await assert.rejects(
    result.session.open(
      encodeFakeNoiseFrame(new Uint8Array(MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES + 1)),
    ),
    (error) => expectCode(error, 'frame_invalid'),
  );
  await result.session.close();
  assert.equal(native.state(), 'closed');
  assert.ok(native.calls.some((call) => call.name === 'finishInitiator'));
});

test('native P2P Noise route rejection fails closed instead of substituting relay or SSH', async () => {
  const native = createFakeNoiseNativeBridge();
  (native.bridge as unknown as { e2eeStartInitiator: () => Promise<string> }).e2eeStartInitiator =
    async () => {
      throw { code: 'invalid_binding' };
    };
  const material = createP2pBindingMaterial(
    GOLDEN_TICKET,
    GOLDEN_OFFER,
    GOLDEN_ANSWER,
    PRIMARY_TRANSPORT_PROFILE,
    sha256Bytes,
  );
  const engine = createNativeP2pNoiseAuthAdapter({
    bridge: native.bridge,
    keyHandle: { kind: 'opaque-key-handle', id: 'keyh:v1:native-key-0001' },
    gatewayX25519PublicKey: new Uint8Array(32).fill(7),
  });
  await assert.rejects(
    engine.startInitiator({
      binding: createP2pNoiseBinding(GOLDEN_TICKET, material),
    }),
    (error) => expectCode(error, 'noise_auth_unavailable'),
  );
});

test('actual native E2EE factory rejects 65540-byte output and accepts 65539-byte output', async () => {
  const native = createFakeNoiseNativeBridge();
  const binding = {
    protocol: 'Noise_IK_25519_ChaChaPoly_BLAKE2s',
    protocolVersion: 1,
    gatewayId: 'gw:v1:00000000-0000-4000-8000-000000000001',
    deviceId: 'dev:v1:00000000-0000-4000-8000-000000000002',
    gatewayKeyEpoch: 1,
    deviceKeyEpoch: 1,
    capabilitySetDigest: new Uint8Array(32).fill(1),
    route: { kind: 'relay' as const, routeId: 'route-1234567890abcdef' },
    bootstrapDigest: new Uint8Array(32).fill(2),
    connectionNonce: new Uint8Array(32).fill(3),
  } as const;
  const startChannel = async (
    bridge: Parameters<typeof createNativeE2eeFactory>[0],
  ) => {
    const handshake = await createNativeE2eeFactory(bridge).startInitiator({
      keyHandle: { kind: 'opaque-key-handle', id: 'keyh:v1:native-key-0001' },
      gatewayX25519PublicKey: new Uint8Array(32).fill(7),
      binding,
    });
    await handshake.createInitiatorMessage();
    await handshake.acceptResponderMessage(Uint8Array.of(1, 2, 3));
    return handshake.finish(new Uint8Array(32).fill(7));
  };
  const channel = await startChannel(native.bridge);
  assert.equal(MOBILE_E2EE_EFFECTIVE_MAX_APPLICATION_PAYLOAD, 65_507);
  assert.equal(MOBILE_E2EE_MAX_NATIVE_FRAME_BYTES, 65_539);
  const accepted = await channel.seal(new Uint8Array(MOBILE_E2EE_EFFECTIVE_MAX_APPLICATION_PAYLOAD));
  assert.equal(accepted.byteLength, 65_539);
  await assert.rejects(
    channel.seal(new Uint8Array(MOBILE_E2EE_EFFECTIVE_MAX_APPLICATION_PAYLOAD + 1)),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'record_invalid',
  );
  await channel.close();

  const oversizedNative = createFakeNoiseNativeBridge();
  (
    oversizedNative.bridge as unknown as {
      e2eeSeal: () => Promise<Uint8Array>;
    }
  ).e2eeSeal = async () =>
    encodeFakeNoiseFrame(new Uint8Array(MAX_APPLICATION_PAYLOAD_BYTES + 1));
  const oversizedChannel = await startChannel(oversizedNative.bridge);
  await assert.rejects(
    oversizedChannel.seal(Uint8Array.of(4)),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'record_invalid',
  );
});

test('native E2EE factory forwards P2P route binding without route substitution', async () => {
  const native = createFakeNoiseNativeBridge();
  const material = createP2pBindingMaterial(
    GOLDEN_TICKET,
    GOLDEN_OFFER,
    GOLDEN_ANSWER,
    PRIMARY_TRANSPORT_PROFILE,
    sha256Bytes,
  );
  const p2p = createP2pNoiseBinding(GOLDEN_TICKET, material);
  const route = {
    kind: 'p2p' as const,
    bindingVersion: p2p.bindingVersion,
    grantRevision: p2p.grantRevision,
    p2pPolicyRevision: p2p.p2pPolicyRevision,
    killGeneration: p2p.killGeneration,
    routeGeneration: p2p.routeGeneration,
    p2pSessionId: p2p.p2pSessionId,
    sessionScopeDigest: p2p.sessionScopeDigest,
    offerDigest: p2p.offerDigest,
    answerDigest: p2p.answerDigest,
    transportProfileDigest: p2p.transportProfileDigest,
    p2pBindingDigest: p2p.p2pBindingDigest,
  };
  const handshake = await createNativeE2eeFactory(native.bridge).startInitiator({
    keyHandle: { kind: 'opaque-key-handle', id: 'keyh:v1:native-key-0001' },
    gatewayX25519PublicKey: new Uint8Array(32).fill(7),
    binding: {
      protocol: 'Noise_IK_25519_ChaChaPoly_BLAKE2s',
      protocolVersion: 1,
      gatewayId: p2p.gatewayId,
      deviceId: p2p.deviceId,
      gatewayKeyEpoch: p2p.gatewayKeyEpoch,
      deviceKeyEpoch: p2p.deviceKeyEpoch,
      capabilitySetDigest: hexToBytes(p2p.capabilitySetDigest),
      route,
      bootstrapDigest: hexToBytes(p2p.bootstrapDigest),
      connectionNonce: hexToBytes(p2p.connectionNonce),
    },
  });
  const input = native.calls[0]?.input as {
    readonly binding: { readonly route: unknown };
  };
  assert.deepEqual(input.binding.route, route);
  await handshake.abort();
});

test('transport authenticates only after the native auth adapter finishes the Noise handshake', async () => {
  const nativeNoise = createFakeNoiseNativeBridge();
  const noiseEngine = createNativeP2pNoiseAuthAdapter({
    bridge: nativeNoise.bridge,
    keyHandle: { kind: 'opaque-key-handle', id: 'keyh:v1:native-key-0001' },
    gatewayX25519PublicKey: new Uint8Array(32).fill(7),
  });
  const native = new FakeNativeBridge(androidCapabilities(36));
  const runtime = new FakeWebRtcRuntime();
  const timers = new FakeTimers();
  const payloads: Uint8Array[] = [];
  const adapter = new P2pWebRtcAdapter({
    native,
    runtime,
    noiseEngine,
    timers,
    now: () => GOLDEN_NOW,
    sha256: async (bytes) => sha256Bytes(bytes),
    stunServers: DEFAULT_STUN,
  });
  const handle = await adapter.startAttempt({
    ticket: GOLDEN_TICKET,
    callbacks: {
      onOffer: () => undefined,
      onApplicationPayload: (payload) => payloads.push(payload),
    },
  });
  const pc = runtime.lastConnection;
  const dc = pc.channel!;
  await completeGathering(pc);
  await handle.acceptAnswer(goldenAnswer(), PRIMARY_TRANSPORT_PROFILE);
  const expectedBinding = createP2pNoiseBinding(
    GOLDEN_TICKET,
    handle.getBindingMaterial()!,
  );
  pc.iceConnectionState = 'connected';
  pc.connectionState = 'connected';
  pc.emit('iceconnectionstatechange');
  pc.emit('connectionstatechange');
  dc.readyState = 'open';
  dc.emit('open');
  await waitForMicrotasks();
  assert.equal(handle.getSnapshot().authState, 'handshaking');
  assert.deepEqual(dc.sendCalls.at(-1), Uint8Array.of(0x11, 0x22, 0x33));
  dc.emit('message', { data: Uint8Array.of(0xaa, 0xbb).buffer });
  await waitForMicrotasks();
  assert.equal(handle.getSnapshot().authState, 'authenticated');
  assert.equal(nativeNoise.state(), 'authenticated');
  assert.equal(
    (nativeNoise.calls.find((call) => call.name === 'startInitiator')?.input as {
      binding: { route: { p2pBindingDigest: string } };
    }).binding.route.p2pBindingDigest,
    expectedBinding.p2pBindingDigest,
  );
  const payload = new Uint8Array(MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES).fill(4);
  await handle.sendApplicationPayload(payload);
  assert.equal(dc.sendCalls.at(-1)?.byteLength, 65_539);
  await handle.close('normal');
  assert.equal(nativeNoise.state(), 'closed');
  assert.equal(payloads.length, 0);
});
