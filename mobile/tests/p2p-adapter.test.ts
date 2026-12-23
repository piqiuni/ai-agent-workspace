import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PRIMARY_TRANSPORT_PROFILE,
  createP2pBindingMaterial,
  createSignalingPhaseBindingMaterial,
  parseCandidateDescriptor,
  parseCandidateTicket,
} from '@sovrel/p2p-transport';
import {
  P2pTransportError,
  P2pWebRtcAdapter,
  buildIceConfiguration,
  buildOfferDescriptionFromSdp,
  normalizeP2pError,
  parseCandidateString,
  parseDataOnlySdp,
  resolveP2pNativeBinding,
  toWebRtcCandidateInit,
  validateNativeCapabilities,
  type P2pAdapterStartInput,
  type P2pAttemptCloseResult,
  type P2pAttemptHandle,
  type P2pSelfHostedStunServer,
} from '../src/transport/p2p';
import {
  FakeNativeBridge,
  FakePeerConnection,
  FakeTimers,
  FakeWebRtcRuntime,
  GOLDEN_ANSWER,
  GOLDEN_NOW,
  GOLDEN_OFFER,
  GOLDEN_TICKET,
  androidCapabilities,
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
  readonly adapter?: Partial<ConstructorParameters<typeof P2pWebRtcAdapter>[0]>;
}

interface Harness {
  readonly adapter: P2pWebRtcAdapter;
  readonly native: FakeNativeBridge;
  readonly runtime: FakeWebRtcRuntime;
  readonly timers: FakeTimers;
  readonly events: string[];
  readonly offers: unknown[];
  readonly candidates: unknown[];
  readonly endCounts: number[];
  readonly handshakeFrames: Uint8Array[];
  readonly noiseFrames: Uint8Array[];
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
  const timers = new FakeTimers();
  const events: string[] = [];
  const offers: unknown[] = [];
  const candidates: unknown[] = [];
  const endCounts: number[] = [];
  const handshakeFrames: Uint8Array[] = [];
  const noiseFrames: Uint8Array[] = [];
  const errors: P2pTransportError[] = [];
  const closeResults: P2pAttemptCloseResult[] = [];
  const ticket = options.ticket ?? GOLDEN_TICKET;
  const adapter = new P2pWebRtcAdapter({
    native,
    runtime,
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
    onNoiseHandshakeFrame: (frame: Uint8Array) => {
      events.push('handshake');
      handshakeFrames.push(frame);
    },
    onNoiseFrame: (frame: Uint8Array) => {
      events.push('noise');
      noiseFrames.push(frame);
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
    timers,
    events,
    offers,
    candidates,
    endCounts,
    handshakeFrames,
    noiseFrames,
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
  return binding;
}

function expectCode(error: unknown, code: string): true {
  assert.ok(error instanceof P2pTransportError, `expected P2pTransportError, got ${String(error)}`);
  assert.equal(error.code, code);
  return true;
}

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

test('happy path gathers candidates, binds shared digests, bridges exact Noise frames and cleans up', async () => {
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
      onNoiseHandshakeFrame: (frame) => harness.handshakeFrames.push(frame),
      onNoiseFrame: (frame) => harness.noiseFrames.push(frame),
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
  assert.equal(handle.getSnapshot().iceState, 'connected');
  assert.equal(handle.getSnapshot().phase, 'datachannel_open');

  const handshakeOut = new Uint8Array(4096).fill(7);
  handle.sendNoiseHandshakeFrame(handshakeOut);
  assert.deepEqual(dc.sendCalls.at(-1), handshakeOut);
  const handshakeIn = new Uint8Array(4096).fill(8);
  dc.emit('message', { data: handshakeIn.buffer.slice(0) });
  assert.deepEqual(harness.handshakeFrames, [handshakeIn]);
  assert.throws(
    () => handle.sendNoiseFrame(makeNoiseFrame(100)),
    (error) => expectCode(error, 'noise_not_authenticated'),
  );

  handle.markNoiseAuthenticated(binding.p2pBindingDigest);
  assert.equal(handle.getSnapshot().authState, 'authenticated');
  const maxFrame = makeNoiseFrame(65_535, 0x5a);
  handle.sendNoiseFrame(maxFrame);
  assert.equal(dc.sendCalls.at(-1)?.byteLength, 65_539);
  assert.deepEqual(dc.sendCalls.at(-1), maxFrame);
  const inbound = makeNoiseFrame(65_535, 0x33);
  dc.emit('message', { data: inbound.buffer.slice(0) });
  assert.equal(harness.noiseFrames.length, 1);
  assert.deepEqual(harness.noiseFrames[0], inbound);
  assert.notEqual(harness.noiseFrames[0]?.buffer, inbound.buffer);

  assert.throws(
    () => handle.sendNoiseFrame(makeNoiseFrame(65_535).subarray(0, 65_538)),
    (error) => expectCode(error, 'frame_invalid'),
  );
  await handle.close('normal');
  assert.equal(handle.getSnapshot().cleanup, 'complete');
  assert.equal(handle.getSnapshot().iceState, 'closed');
  assert.equal(handle.getSnapshot().dataChannelState, 'closed');
  assert.equal(pc.closeCalls, 1);
  assert.equal(dc.closeCalls, 1);
  assert.equal(pc.listenerCount(), 0);
  assert.equal(dc.listenerCount(), 0);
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
  await assert.rejects(
    denied.start(),
    (error) => expectCode(error, 'local_network_permission_denied'),
  );
  assert.equal(denied.native.permissionCalls, 1);
  assert.equal(denied.runtime.connections.length, 0);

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
  assert.equal(handle.getSnapshot().cleanup, 'complete');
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
  assert.equal(handle.getSnapshot().cleanup, 'complete');
});

test('protocol violations fail closed, normalize errors without raw messages, and release listeners', async () => {
  const harness = createHarness();
  const { handle, pc, dc } = await harness.start();
  const binding = await connectAttempt(handle, pc, dc);
  handle.markNoiseAuthenticated(binding.p2pBindingDigest);
  dc.emit('message', { data: 'text frames are forbidden' });
  assert.equal(harness.errors.at(-1)?.code, 'frame_invalid');
  assert.equal(harness.errors.at(-1)?.message, 'frame_invalid');
  assert.equal(harness.errors.at(-1)?.message.includes('192.0.2.10'), false);
  assert.equal(pc.closeCalls, 1);
  assert.equal(dc.closeCalls, 1);
  assert.equal(pc.listenerCount(), 0);
  assert.equal(dc.listenerCount(), 0);
  assert.equal(harness.closeResults.at(-1)?.reason, 'protocol_error');
});

test('wrong Noise binding digest, concatenated frames and oversized frames close the attempt', async () => {
  for (const scenario of ['wrong-digest', 'concatenated', 'oversized'] as const) {
    const harness = createHarness();
    const { handle, pc, dc } = await harness.start();
    await connectAttempt(handle, pc, dc);
    if (scenario === 'wrong-digest') {
      assert.throws(
        () => handle.markNoiseAuthenticated('00'.repeat(32)),
        (error) => expectCode(error, 'invalid_signaling'),
      );
    } else {
      const binding = handle.getBindingMaterial();
      assert.ok(binding);
      handle.markNoiseAuthenticated(binding.p2pBindingDigest);
      if (scenario === 'concatenated') {
        const combined = new Uint8Array(4 + 100 + 1);
        combined.set(makeNoiseFrame(100));
        dc.emit('message', { data: combined.buffer });
      } else {
        const tooLong = makeNoiseFrame(65_535);
        const larger = new Uint8Array(tooLong.length + 1);
        larger.set(tooLong);
        larger[3] = 0xff;
        larger[4] = 0xff;
        larger[5] = 0xff;
        dc.emit('message', { data: larger.buffer });
      }
    }
    assert.equal(handle.getSnapshot().cleanup, 'complete');
    assert.equal(pc.closeCalls, 1);
    assert.equal(dc.closeCalls, 1);
  }
});

test('cancellation, background, network change, abort and timeouts clean up without relay impact', async () => {
  const background = createHarness();
  const started = await background.start();
  background.native.emit('onAppBackgrounded');
  await background.adapter.notifyAppBackgrounded();
  assert.equal(started.handle.getSnapshot().cleanup, 'complete');
  assert.equal(background.closeResults.at(-1)?.reason, 'app_backgrounded');

  const network = createHarness();
  const networkStarted = await network.start();
  network.native.emit('onNetworkChanged');
  await waitForMicrotasks();
  assert.equal(networkStarted.handle.getSnapshot().cleanup, 'complete');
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
  assert.equal(iceStarted.handle.getSnapshot().cleanup, 'complete');

  const noiseTimeout = createHarness();
  const noiseStarted = await noiseTimeout.start();
  await connectAttempt(noiseStarted.handle, noiseStarted.pc, noiseStarted.dc);
  assert.equal(noiseTimeout.timers.runDelta(5_000), true);
  assert.equal(noiseTimeout.errors.at(-1)?.code, 'noise_handshake_timeout');
  assert.equal(noiseStarted.handle.getSnapshot().cleanup, 'complete');

  const ticketTimeout = createHarness();
  const ticketStarted = await ticketTimeout.start();
  assert.equal(ticketTimeout.timers.tasks.size, 1);
  ticketTimeout.timers.runNext();
  assert.equal(ticketTimeout.errors.at(-1)?.code, 'ticket_expired');
  assert.equal(ticketStarted.handle.getSnapshot().cleanup, 'complete');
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
