import {
  MAX_CANDIDATES_PER_END,
  P2P_DATA_CHANNEL_LABEL,
  parseTransportProfile,
  type CandidateDescriptor,
  type CandidateTicket,
  type CloseReason,
  type OfferDescription,
  type P2pBindingMaterial,
  type SignalingPhaseBindingMaterial,
  type TransportProfile,
} from '@sovrel/p2p-transport';
import { createFinalBinding, createSignalingPhaseBinding } from './binding';
import {
  buildIceConfiguration,
  validateCandidateForPolicy,
} from './config';
import {
  P2pTransportError,
  normalizeP2pError,
  type P2pTransportErrorCode,
} from './errors';
import {
  AttemptTimerSet,
  MAX_DISCONNECT_GRACE_MS,
  closeReasonForError,
  copyFrameBytes,
  deliverApplicationPayload,
  isRecord,
  isMatchingNoiseAuthentication,
  registerAttemptListeners,
  removeAttemptListeners,
  type CloseResultReason,
  type RegisteredListener,
  type TimerKind,
} from './attemptSupport';
import {
  candidateDescriptorKey,
  parseDataOnlySdp,
  parseCandidateString,
  toWebRtcCandidateInit,
  validateAnswerDescription,
  buildOfferDescriptionFromSdp,
  canonicalizeLocalOfferSdp,
} from './sdp';
import {
  assertReliableOrderedBinaryChannel,
  asSessionDescription,
} from './webRtcRuntime';
import { P2pNoiseChannel } from './noiseChannel';
import {
  createP2pNoiseBinding,
  type P2pNoiseAuthenticationResult,
  type P2pNoiseEngine,
} from './noiseAuth';
import type {
  P2pAsyncSha256,
  P2pAttemptCallbacks,
  P2pAttemptHandle,
  P2pAttemptSnapshot,
  P2pCandidateState,
  P2pDataChannelState,
  P2pIceState,
  P2pRtcDataChannel,
  P2pRtcIceCandidateEvent,
  P2pRtcMessageEvent,
  P2pRtcPeerConnection,
  P2pSelfHostedStunServer,
  P2pTimers,
  P2pWebRtcRuntime,
} from './types';

interface AttemptDependencies {
  readonly attemptId: string;
  readonly ticket: CandidateTicket;
  readonly runtime: P2pWebRtcRuntime;
  readonly sha256: P2pAsyncSha256;
  readonly timers: P2pTimers;
  readonly now: () => number;
  readonly stunServers: readonly P2pSelfHostedStunServer[] | undefined;
  readonly noiseEngine: P2pNoiseEngine;
  readonly signalingTimeoutMs: number;
  readonly iceTimeoutMs: number;
  readonly noiseHandshakeTimeoutMs: number;
  readonly callbacks: P2pAttemptCallbacks;
  readonly onReleased: (attempt: P2pAttempt, cleanupFailed: boolean) => void;
}

export class P2pAttempt implements P2pAttemptHandle {
  readonly attemptId: string;
  readonly ticketSessionId: string;
  readonly #deps: AttemptDependencies;
  readonly #pc: P2pRtcPeerConnection;
  readonly #channel: P2pRtcDataChannel;
  readonly #listeners: RegisteredListener[];
  readonly #timerSet: AttemptTimerSet;
  readonly #seenLocalCandidates = new Set<string>();
  readonly #seenRemoteCandidates = new Set<string>();
  readonly #pendingLocalCandidates: Array<{ candidate: CandidateDescriptor; index: number }> = [];
  readonly #pendingRemoteCandidates: CandidateDescriptor[] = [];
  #noiseChannel: P2pNoiseChannel | null = null;
  #remoteCandidatesComplete = false;
  #phase: P2pAttemptSnapshot['phase'] = 'creating';
  #candidateState: P2pCandidateState = 'gathering';
  #iceState: P2pIceState = 'not_started';
  #authState: P2pAttemptSnapshot['authState'] = 'not_started';
  #dataChannelState: P2pDataChannelState = 'connecting';
  #cleanup: P2pAttemptSnapshot['cleanup'] = 'not_started';
  #offer: OfferDescription | null = null;
  #phaseBinding: SignalingPhaseBindingMaterial | null = null;
  #bindingMaterial: P2pBindingMaterial | null = null;
  #profile: TransportProfile | null = null;
  #sdpMaxMessageSize: number | null = null;
  #offerMaxMessageSize: number | null = null;
  #remoteMid = '0';
  #offerDelivered = false;
  #localGatheringComplete = false;
  #endOfCandidatesEmitted = false;
  #remoteAnswerSet = false;
  #dataChannelOpen = false;
  #transportConnected = false;
  #iceConnectedEmitted = false;
  #closed = false;
  #closeStarted = false;
  #closePromise: Promise<void> | null = null;
  #lastStateKey = '';
  #localCandidateCount = 0;
  #remoteCandidateCount = 0;
  #lastIceTransportState = 'new';
  #terminalError: P2pTransportError | null = null;

  private constructor(
    deps: AttemptDependencies,
    pc: P2pRtcPeerConnection,
    channel: P2pRtcDataChannel,
  ) {
    this.attemptId = deps.attemptId;
    this.ticketSessionId = deps.ticket.p2pSessionId;
    this.#deps = deps;
    this.#pc = pc;
    this.#channel = channel;
    this.#timerSet = new AttemptTimerSet(deps.timers);
    this.#listeners = registerAttemptListeners(pc, channel, {
      pc: {
        iceCandidate: (event) => this.#handleIceCandidate(event),
        iceGatheringStateChange: () => {
          if (this.#pc.iceGatheringState === 'complete') this.#finishGathering();
        },
        iceConnectionStateChange: () =>
          this.#handleIceConnectionState(this.#pc.iceConnectionState),
        connectionStateChange: () =>
          this.#handleConnectionState(this.#pc.connectionState),
        error: () => this.#fail(new P2pTransportError('native_failure')),
      },
      channel: {
        open: () => this.#handleChannelOpen(),
        message: (event) => this.#handleChannelMessage(event),
        close: () => this.#handleChannelClosed('datachannel_closed'),
        closing: () => this.#handleChannelClosed('datachannel_closed'),
        error: () => this.#handleChannelClosed('datachannel_failed'),
      },
    });
  }

  static async create(
    input: Omit<AttemptDependencies, 'onReleased'> & {
      readonly onReleased: (attempt: P2pAttempt, cleanupFailed: boolean) => void;
      readonly onSetupCleanupFailed: () => void;
    },
  ): Promise<P2pAttempt> {
    const configuration = buildIceConfiguration(input.ticket, input.stunServers);
    let pc: P2pRtcPeerConnection | null = null;
    let channel: P2pRtcDataChannel | null = null;
    try {
      pc = input.runtime.createPeerConnection(configuration);
      channel = pc.createDataChannel(P2P_DATA_CHANNEL_LABEL, { ordered: true });
      assertReliableOrderedBinaryChannel(channel, P2P_DATA_CHANNEL_LABEL);
      const attempt = new P2pAttempt(input, pc, channel);
      return attempt;
    } catch (error) {
      let cleanupFailed = false;
      if (channel !== null) {
        try {
          if (channel.readyState !== 'closed') channel.close();
        } catch {
          cleanupFailed = true;
        }
      }
      if (pc !== null) {
        try {
          pc.close();
        } catch {
          cleanupFailed = true;
        }
      }
      if (cleanupFailed) {
        input.onSetupCleanupFailed();
        throw new P2pTransportError('resource_cleanup_failed');
      }
      throw normalizeP2pError(error, 'native_failure');
    }
  }

  async start(): Promise<void> {
    try {
      this.#phase = 'gathering';
      this.#emitState();
      this.#startSignalingTimeout();
      const rawOffer = await this.#pc.createOffer({
        offerToReceiveAudio: false,
        offerToReceiveVideo: false,
        trickle: true,
      });
      this.#assertOpen();
      if (!isRecord(rawOffer) || rawOffer.type !== 'offer' || typeof rawOffer.sdp !== 'string') {
        throw new P2pTransportError('invalid_configuration');
      }
      const offerSdp = canonicalizeLocalOfferSdp(rawOffer.sdp);
      this.#offerMaxMessageSize = parseDataOnlySdp(offerSdp, 'offer').maxMessageSize;
      const offer = buildOfferDescriptionFromSdp(offerSdp, this.#deps.ticket.candidatePolicy);
      await this.#pc.setLocalDescription(asSessionDescription({ type: 'offer', sdp: offerSdp }));
      this.#assertOpen();
      const phaseBinding = await createSignalingPhaseBinding(
        this.#deps.ticket,
        offer,
        this.#deps.sha256,
      );
      this.#assertOpen();
      this.#offer = offer;
      this.#phaseBinding = phaseBinding;
      this.#phase = 'awaiting_answer';
      this.#emitState();
      this.#deps.callbacks.onOffer(offer, phaseBinding);
      this.#offerDelivered = true;
      this.#flushLocalCandidates();
      if (this.#localGatheringComplete) this.#emitEndOfCandidates();
    } catch (error) {
      this.#failAndThrow(error, 'native_failure');
    }
  }
  getSnapshot(): P2pAttemptSnapshot {
    return Object.freeze({
      attemptId: this.attemptId,
      p2pSessionId: this.ticketSessionId,
      phase: this.#phase,
      candidateState: this.#candidateState,
      iceState: this.#iceState,
      authState: this.#authState,
      dataChannelState: this.#dataChannelState,
      cleanup: this.#cleanup,
      localCandidateCount: this.#localCandidateCount,
      remoteCandidateCount: this.#remoteCandidateCount,
    });
  }
  getOffer(): OfferDescription {
    if (this.#offer === null) throw new P2pTransportError('invalid_signaling');
    return this.#offer;
  }
  getPhaseBinding(): SignalingPhaseBindingMaterial {
    if (this.#phaseBinding === null) throw new P2pTransportError('invalid_signaling');
    return this.#phaseBinding;
  }
  getBindingMaterial(): P2pBindingMaterial | null {
    return this.#bindingMaterial;
  }

  async acceptAnswer(
    input: unknown,
    profileInput: unknown,
  ): Promise<P2pBindingMaterial> {
    try {
      this.#assertOpen();
      if (this.#phaseBinding === null || this.#remoteAnswerSet) {
        throw new P2pTransportError('invalid_signaling');
      }
      if (this.#deps.now() >= this.#deps.ticket.expiresAt) {
        throw new P2pTransportError('ticket_expired');
      }
      const { answer, sdp } = validateAnswerDescription(
        input,
        this.#deps.ticket.candidatePolicy,
      );
      let profile: TransportProfile;
      try {
        profile = parseTransportProfile(profileInput);
      } catch {
        throw new P2pTransportError('invalid_configuration');
      }
      if (
        profile.dataChannelLabel !== P2P_DATA_CHANNEL_LABEL ||
        profile.maxMessageSize > sdp.maxMessageSize ||
        profile.maxNoiseOuterFrameBytes > sdp.maxMessageSize
      ) {
        throw new P2pTransportError('invalid_configuration');
      }
      const binding = await createFinalBinding(
        this.#phaseBinding,
        answer,
        profile,
        this.#deps.sha256,
      );
      this.#assertOpen();
      if (this.#deps.now() >= this.#deps.ticket.expiresAt) {
        throw new P2pTransportError('ticket_expired');
      }
      const negotiatedMaxMessageSize =
        this.#offerMaxMessageSize === null
          ? sdp.maxMessageSize
          : Math.min(this.#offerMaxMessageSize, sdp.maxMessageSize);
      if (
        profile.maxMessageSize > negotiatedMaxMessageSize ||
        profile.maxNoiseOuterFrameBytes > negotiatedMaxMessageSize
      ) {
        throw new P2pTransportError('invalid_configuration');
      }
      this.#profile = profile;
      this.#sdpMaxMessageSize = negotiatedMaxMessageSize;
      this.#remoteMid = sdp.mid;
      this.#timerSet.clear('signaling');
      this.#startTimer('ice', this.#deps.iceTimeoutMs, () =>
        new P2pTransportError(
          this.#candidateState === 'complete'
            ? 'ice_timeout'
            : 'candidate_gathering_failed',
        ),
      );
      await this.#pc.setRemoteDescription(
        asSessionDescription({ type: 'answer', sdp: answer.sdp }),
      );
      this.#assertOpen();
      this.#bindingMaterial = binding;
      this.#remoteAnswerSet = true;
      this.#phase = 'checking';
      for (const candidate of this.#pendingRemoteCandidates.splice(0)) {
        await this.#pc.addIceCandidate(
          toWebRtcCandidateInit(candidate, this.#remoteMid),
        );
        this.#assertOpen();
      }
      this.#recomputeIceState();
      this.#emitState();
      return binding;
    } catch (error) {
      this.#failAndThrow(error, 'invalid_signaling');
    }
  }

  async addRemoteCandidate(input: unknown): Promise<void> {
    try {
      this.#assertOpen();
      if (this.#remoteCandidatesComplete) {
        throw new P2pTransportError('invalid_signaling');
      }
      const candidate = validateCandidateForPolicy(input, this.#deps.ticket);
      const key = candidateDescriptorKey(candidate);
      if (this.#seenRemoteCandidates.has(key)) return;
      const maximum = Math.min(
        MAX_CANDIDATES_PER_END,
        this.#deps.ticket.candidatePolicy.maxCandidatesPerEnd,
        this.#deps.ticket.limits.maxCandidatesPerEnd,
      );
      if (this.#remoteCandidateCount >= maximum) {
        throw new P2pTransportError('invalid_signaling');
      }
      if (this.#remoteAnswerSet) {
        await this.#pc.addIceCandidate(
          toWebRtcCandidateInit(candidate, this.#remoteMid),
        );
        this.#assertOpen();
      } else {
        this.#pendingRemoteCandidates.push(candidate);
      }
      this.#seenRemoteCandidates.add(key);
      this.#remoteCandidateCount += 1;
      this.#emitState();
    } catch (error) {
      this.#failAndThrow(error, 'ice_failed');
    }
  }

  endRemoteCandidates(candidateCount?: number): void {
    try {
      this.#assertOpen();
      if (this.#remoteCandidatesComplete) {
        throw new P2pTransportError('invalid_signaling');
      }
      if (
        candidateCount !== undefined &&
        (!Number.isSafeInteger(candidateCount) ||
          candidateCount < 0 ||
          candidateCount !== this.#remoteCandidateCount)
      ) {
        throw new P2pTransportError('invalid_signaling');
      }
      this.#remoteCandidatesComplete = true;
    } catch (error) {
      this.#failAndThrow(error, 'invalid_signaling');
    }
  }
  async sendApplicationPayload(payload: Uint8Array): Promise<void> {
    if (this.#closed) throw new P2pTransportError('attempt_closed');
    const channel = this.#noiseChannel;
    if (channel === null || this.#authState !== 'authenticated') {
      throw new P2pTransportError('noise_not_authenticated');
    }
    await channel.sendPayload(payload);
  }
  async cancel(
    reason: 'cancelled' | 'app_backgrounded' | 'network_changed' | 'revoked' | 'policy_changed',
  ): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    if (this.#closed) return;
    if (this.#phase !== 'failed') {
      this.#phase = 'closing';
      this.#emitState();
    }
    return this.#finishClose(reason);
  }
  async close(reason: CloseReason = 'normal'): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    if (this.#closed) return;
    if (this.#phase !== 'failed') {
      this.#phase = 'closing';
      this.#emitState();
    }
    return this.#finishClose(reason);
  }
  #assertOpen(): void {
    if (this.#closed || this.#closeStarted || this.#phase === 'failed') {
      throw new P2pTransportError('attempt_closed');
    }
  }

  #handleIceCandidate(event: unknown): void {
    if (this.#closed) return;
    const candidateEvent = isRecord(event)
      ? event as unknown as P2pRtcIceCandidateEvent
      : null;
    const candidate = candidateEvent?.candidate;
    if (candidate === null) {
      this.#finishGathering();
      return;
    }
    if (candidate === undefined) return;
    if (candidate.candidate === undefined || candidate.candidate.length === 0) {
      this.#finishGathering();
      return;
    }
    if (this.#localGatheringComplete) {
      this.#fail(new P2pTransportError('invalid_signaling'));
      return;
    }
    try {
      const parsed = parseCandidateString(candidate.candidate);
      const validated = validateCandidateForPolicy(parsed, this.#deps.ticket);
      const key = candidateDescriptorKey(validated);
      if (this.#seenLocalCandidates.has(key)) return;
      const maximum = Math.min(
        MAX_CANDIDATES_PER_END,
        this.#deps.ticket.candidatePolicy.maxCandidatesPerEnd,
        this.#deps.ticket.limits.maxCandidatesPerEnd,
      );
      if (this.#localCandidateCount >= maximum) {
        throw new P2pTransportError('candidate_gathering_failed');
      }
      this.#seenLocalCandidates.add(key);
      const entry = { candidate: validated, index: this.#localCandidateCount };
      this.#localCandidateCount += 1;
      if (!this.#offerDelivered) {
        this.#pendingLocalCandidates.push(entry);
      } else {
        this.#deps.callbacks.onLocalCandidate?.(validated, entry.index);
      }
      this.#emitState();
    } catch (error) {
      this.#fail(normalizeP2pError(error, 'candidate_gathering_failed'));
    }
  }

  #flushLocalCandidates(): void {
    for (const entry of this.#pendingLocalCandidates.splice(0)) {
      this.#deps.callbacks.onLocalCandidate?.(entry.candidate, entry.index);
    }
  }

  #finishGathering(): void {
    if (this.#closed || this.#localGatheringComplete) return;
    this.#localGatheringComplete = true;
    this.#candidateState = 'complete';
    this.#recomputeIceState();
    this.#emitState();
    if (this.#offerDelivered) this.#emitEndOfCandidates();
  }

  #emitEndOfCandidates(): void {
    if (this.#endOfCandidatesEmitted) return;
    this.#endOfCandidatesEmitted = true;
    this.#deps.callbacks.onEndOfCandidates?.(this.#localCandidateCount);
  }

  #handleIceConnectionState(state: string | undefined): void {
    if (this.#closed || state === undefined) return;
    this.#lastIceTransportState = state;
    if (state === 'failed') {
      this.#fail(new P2pTransportError('ice_failed'));
      return;
    }
    if (state === 'closed') {
      this.#fail(new P2pTransportError('datachannel_closed'));
      return;
    }
    if (state === 'disconnected') {
      this.#startDisconnectGrace();
    } else {
      this.#timerSet.clear('disconnect');
    }
    this.#transportConnected = state === 'connected' || state === 'completed';
    this.#recomputeIceState();
    this.#emitState();
  }

  #handleConnectionState(state: string | undefined): void {
    if (this.#closed || state === undefined) return;
    if (state === 'failed') {
      this.#fail(new P2pTransportError('ice_failed'));
      return;
    }
    if (state === 'closed') {
      this.#fail(new P2pTransportError('datachannel_closed'));
      return;
    }
    if (state === 'disconnected') {
      this.#startDisconnectGrace();
    } else if (state === 'connected') {
      this.#timerSet.clear('disconnect');
      this.#transportConnected = true;
    } else if (state === 'connecting') {
      this.#timerSet.clear('disconnect');
    }
    this.#recomputeIceState();
    this.#emitState();
  }

  #startDisconnectGrace(): void {
    if (this.#closed || this.#timerSet.has('disconnect')) return;
    this.#startTimer('disconnect', Math.min(MAX_DISCONNECT_GRACE_MS, this.#deps.iceTimeoutMs), () =>
      new P2pTransportError('ice_failed'),
    );
  }

  #handleChannelOpen(): void {
    if (this.#closed) return;
    this.#dataChannelOpen = true;
    this.#dataChannelState = 'open';
    this.#recomputeIceState();
    this.#emitState();
  }

  #handleChannelClosed(code: 'datachannel_closed' | 'datachannel_failed'): void {
    if (this.#closed || this.#closeStarted) return;
    this.#dataChannelState = code === 'datachannel_closed' ? 'closed' : 'closing';
    this.#fail(new P2pTransportError(code));
  }

  #handleChannelMessage(event: unknown): void {
    if (this.#closed) return;
    const message = isRecord(event) ? event as unknown as P2pRtcMessageEvent : null;
    const bytes = copyFrameBytes(message?.data);
    if (bytes === null) {
      this.#fail(new P2pTransportError('frame_invalid'));
      return;
    }
    const noise = this.#noiseChannel;
    if (noise === null) {
      this.#fail(new P2pTransportError('frame_invalid'));
      return;
    }
    noise.acceptFrame(bytes);
  }

  #recomputeIceState(): void {
    if (this.#closed) return;
    if (this.#candidateState === 'failed') {
      this.#iceState = 'failed';
      return;
    }
    if (this.#candidateState !== 'complete' || !this.#remoteAnswerSet) {
      this.#iceState = 'not_started';
      return;
    }
    if (
      this.#lastIceTransportState === 'failed' ||
      this.#pc.iceConnectionState === 'failed' ||
      this.#pc.connectionState === 'failed'
    ) {
      this.#iceState = 'failed';
      return;
    }
    if (
      this.#transportConnected &&
      this.#dataChannelOpen &&
      (this.#lastIceTransportState === 'connected' ||
        this.#lastIceTransportState === 'completed' ||
        this.#pc.connectionState === 'connected')
    ) {
      this.#iceState = 'connected';
      this.#timerSet.clear('ice');
      this.#timerSet.clear('disconnect');
      this.#phase = this.#authState === 'authenticated' ? 'authenticated' : 'datachannel_open';
      if (!this.#iceConnectedEmitted) {
        this.#iceConnectedEmitted = true;
        const material = this.#bindingMaterial;
        const profile = this.#profile;
        if (material === null || profile === null) {
          this.#fail(new P2pTransportError('invalid_configuration'));
          return;
        }
        let binding;
        try {
          binding = createP2pNoiseBinding(this.#deps.ticket, material);
        } catch (error) {
          this.#fail(error);
          return;
        }
        this.#authState = 'handshaking';
        const noise = new P2pNoiseChannel({
          engine: this.#deps.noiseEngine,
          binding,
          profile,
          timers: this.#deps.timers,
          handshakeTimeoutMs: this.#deps.noiseHandshakeTimeoutMs,
          sendFrame: (frame) => {
            if (!this.#closed) this.#sendBytes(frame);
          },
          onAuthenticated: (result) => this.#handleNoiseAuthenticated(result),
          onPayload: (payload) => this.#handleApplicationPayload(payload),
          onFailure: (error) => this.#fail(error),
        });
        this.#noiseChannel = noise;
        noise.start();
        this.#emitState();
        try {
          this.#deps.callbacks.onDataChannelOpen?.();
        } catch {
          this.#fail(new P2pTransportError('native_failure'));
        }
      }
      return;
    }
    if (
      this.#lastIceTransportState === 'checking' ||
      this.#lastIceTransportState === 'connected' ||
      this.#lastIceTransportState === 'completed' ||
      this.#pc.connectionState === 'connecting' ||
      this.#pc.connectionState === 'connected'
    ) {
      this.#iceState = 'checking';
    }
  }

  #handleNoiseAuthenticated(result: P2pNoiseAuthenticationResult): void {
    if (this.#closed) return;
    if (!isMatchingNoiseAuthentication(result, this.#bindingMaterial?.p2pBindingDigest ?? null)) {
      this.#fail(new P2pTransportError('noise_handshake_failed'));
      return;
    }
    this.#timerSet.clear('ice');
    this.#authState = 'authenticated';
    this.#phase = 'authenticated';
    this.#emitState();
  }

  #handleApplicationPayload(payload: Uint8Array): void {
    if (this.#closed) return;
    if (!deliverApplicationPayload(this.#deps.callbacks.onApplicationPayload, payload)) {
      this.#fail(new P2pTransportError('native_failure'));
    }
  }

  #sendBytes(frame: Uint8Array): void {
    try {
      const copy = new Uint8Array(frame.byteLength);
      copy.set(frame);
      this.#channel.send(copy.buffer);
    } catch (error) {
      const normalized = normalizeP2pError(error, 'send_failed');
      this.#fail(normalized);
      throw normalized;
    }
  }

  #startSignalingTimeout(): void {
    const remainingTicket = Math.max(1, this.#deps.ticket.expiresAt - this.#deps.now());
    const timeout = Math.min(this.#deps.signalingTimeoutMs, remainingTicket);
    this.#startTimer('signaling', timeout, () => new P2pTransportError('ticket_expired'));
  }

  #startTimer(kind: TimerKind, milliseconds: number, errorFactory: () => P2pTransportError): void {
    this.#timerSet.start(kind, milliseconds, () => {
      if (!this.#closed) this.#fail(errorFactory());
    });
  }

  #fail(error: unknown): void {
    if (this.#closed || this.#closeStarted) return;
    const normalized = normalizeP2pError(error, 'native_failure');
    if (this.#terminalError === null) this.#terminalError = normalized;
    if (this.#candidateState !== 'complete') this.#candidateState = 'failed';
    this.#iceState = 'failed';
    this.#authState = 'failed';
    this.#phase = 'failed';
    this.#emitState();
    try {
      this.#deps.callbacks.onError?.(normalized);
    } catch {
      // User callbacks cannot prevent native resource cleanup.
    }
    void this.#finishClose(closeReasonForError(normalized.code));
  }

  #failAndThrow(error: unknown, fallback: P2pTransportErrorCode): never {
    const normalized = normalizeP2pError(error, fallback);
    if (this.#terminalError !== null && this.#closed) {
      throw this.#terminalError;
    }
    this.#fail(normalized);
    throw normalized;
  }

  #finishClose(reason: CloseResultReason): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    if (this.#closeStarted) return Promise.resolve();
    this.#closeStarted = true;
    this.#closed = true;
    this.#timerSet.clearAll();
    let cleanupFailed = removeAttemptListeners(this.#listeners);
    const noise = this.#noiseChannel;
    this.#noiseChannel = null;
    this.#emitState();
    this.#closePromise = (async () => {
      if (noise !== null) {
        await noise.close().catch(() => {
          cleanupFailed = true;
        });
      }
      try {
        if (this.#channel.readyState !== 'closed') this.#channel.close();
      } catch {
        cleanupFailed = true;
      }
      try {
        this.#pc.close();
      } catch {
        cleanupFailed = true;
      }
      this.#dataChannelState = 'closed';
      this.#cleanup = cleanupFailed ? 'failed' : 'complete';
      this.#iceState = cleanupFailed && this.#iceState !== 'failed' ? 'failed' : 'closed';
      if (this.#phase !== 'failed') this.#phase = 'closed';
      this.#emitState();
      const result = Object.freeze({
        attemptId: this.attemptId,
        p2pSessionId: this.ticketSessionId,
        reason,
        cleanup: this.#cleanup,
      });
      try {
        this.#deps.callbacks.onClosed?.(result);
      } catch {
        // Cleanup completion is already captured in the snapshot.
      }
      this.#deps.onReleased(this, cleanupFailed);
    })();
    return this.#closePromise;
  }

  #emitState(): void {
    const snapshot = this.getSnapshot();
    const key = [
      snapshot.phase,
      snapshot.candidateState,
      snapshot.iceState,
      snapshot.authState,
      snapshot.dataChannelState,
      snapshot.cleanup,
      snapshot.localCandidateCount,
      snapshot.remoteCandidateCount,
    ].join('|');
    if (key === this.#lastStateKey) return;
    this.#lastStateKey = key;
    try {
      this.#deps.callbacks.onStateChange?.(snapshot);
    } catch {
      // State observers cannot keep native resources alive.
    }
  }
}

export { P2P_ATTEMPT_DEFAULT_TIMEOUTS } from './attemptSupport';
