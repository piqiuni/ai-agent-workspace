import {
  validateDataChannelNoiseFrame,
  validateNoiseHandshakeFrame,
  type NoiseOuterFrameMetadata,
  type TransportProfile,
} from '@sovrel/p2p-transport';
import { P2pTransportError, normalizeP2pError } from './errors';
import {
  MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES,
  MOBILE_P2P_MAX_NOISE_OUTER_FRAME_BYTES,
} from './limits';
import type {
  P2pNoiseAuthenticationResult,
  P2pNoiseBinding,
  P2pNoiseEngine,
  P2pNoiseHandshake,
  P2pNoiseHandshakeState,
  P2pNoiseSession,
} from './noiseAuth';
import { mapFrameError } from './attemptSupport';
import type { P2pTimers } from './types';

export interface P2pNoiseChannelOptions {
  readonly engine: P2pNoiseEngine;
  readonly binding: P2pNoiseBinding;
  readonly profile: TransportProfile;
  readonly timers: P2pTimers;
  readonly handshakeTimeoutMs: number;
  readonly sendFrame: (frame: Uint8Array) => void;
  readonly onAuthenticated: (result: P2pNoiseAuthenticationResult) => void;
  readonly onPayload: (payload: Uint8Array) => void;
  readonly onFailure: (error: P2pTransportError) => void;
}

type NoiseChannelState =
  | 'idle'
  | 'handshaking'
  | 'authenticated'
  | 'closing'
  | 'closed'
  | 'failed';

function isValidHandshake(value: unknown): value is P2pNoiseHandshake {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.createInitiatorMessage === 'function' &&
    typeof candidate.acceptResponderMessage === 'function' &&
    typeof candidate.finish === 'function' &&
    typeof candidate.abort === 'function' &&
    typeof candidate.state === 'string'
  );
}

function isValidSession(value: unknown): value is P2pNoiseSession {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.seal === 'function' &&
    typeof candidate.open === 'function' &&
    typeof candidate.close === 'function'
  );
}

function validateRecordFrame(
  frame: Uint8Array,
  profile: TransportProfile,
): NoiseOuterFrameMetadata {
  let metadata: NoiseOuterFrameMetadata;
  try {
    metadata = validateDataChannelNoiseFrame(frame, profile);
  } catch (error) {
    throw mapFrameError(error);
  }
  if (
    metadata.outerFrameLength > MOBILE_P2P_MAX_NOISE_OUTER_FRAME_BYTES ||
    metadata.applicationPayloadLength > MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES
  ) {
    throw new P2pTransportError('frame_too_large');
  }
  return metadata;
}

export class P2pNoiseChannel {
  readonly #options: P2pNoiseChannelOptions;
  #state: NoiseChannelState = 'idle';
  #handshake: P2pNoiseHandshake | null = null;
  #session: P2pNoiseSession | null = null;
  #startTask: Promise<void> = Promise.resolve();
  #receiveChain: Promise<void> = Promise.resolve();
  #sendChain: Promise<void> = Promise.resolve();
  #timeoutHandle: unknown = null;
  #initiatorSent = false;
  #responderAccepted = false;
  #closePromise: Promise<void> | null = null;

  constructor(options: P2pNoiseChannelOptions) {
    this.#options = options;
  }

  get state(): NoiseChannelState {
    return this.#state;
  }

  start(): void {
    if (this.#state !== 'idle') return;
    this.#state = 'handshaking';
    this.#armTimeout();
    this.#startTask = this.#initializeHandshake().catch((error) => {
      this.#fail(normalizeP2pError(error, 'noise_handshake_failed'));
    });
  }

  acceptFrame(frame: Uint8Array): void {
    if (this.#state === 'closing' || this.#state === 'closed' || this.#state === 'failed') {
      return;
    }
    const copy = Uint8Array.from(frame);
    this.#receiveChain = this.#receiveChain
      .then(() => this.#processFrame(copy))
      .catch((error) => {
        this.#fail(
          normalizeP2pError(
            error,
            this.#state === 'authenticated' ? 'noise_record_invalid' : 'noise_handshake_failed',
          ),
        );
      });
  }

  async sendPayload(payload: Uint8Array): Promise<void> {
    if (this.#state !== 'authenticated' || this.#session === null) {
      throw new P2pTransportError('noise_not_authenticated');
    }
    if (!(payload instanceof Uint8Array)) {
      throw new P2pTransportError('frame_invalid');
    }
    if (payload.byteLength > MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES) {
      throw new P2pTransportError('frame_too_large');
    }
    const copy = Uint8Array.from(payload);
    const operation = this.#sendChain.then(async () => {
      if (this.#state !== 'authenticated' || this.#session === null) {
        throw new P2pTransportError('noise_not_authenticated');
      }
      let frame: Uint8Array;
      try {
        frame = await this.#session.seal(copy);
      } catch (error) {
        throw normalizeP2pError(error, 'noise_record_invalid');
      }
      if (this.#state !== 'authenticated') {
        throw new P2pTransportError('noise_not_authenticated');
      }
      validateRecordFrame(frame, this.#options.profile);
      this.#options.sendFrame(frame);
    });
    this.#sendChain = operation.catch(() => undefined);
    try {
      await operation;
    } catch (error) {
      const normalized = normalizeP2pError(error, 'noise_record_invalid');
      const state = this.#state as NoiseChannelState;
      if (state !== 'closing' && state !== 'closed') this.#fail(normalized);
      throw normalized;
    }
  }

  async close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    this.#state = 'closing';
    this.#clearTimeout();
    this.#closePromise = this.#closeResources();
    return this.#closePromise;
  }

  async #initializeHandshake(): Promise<void> {
    const handshake = await this.#options.engine.startInitiator({
      binding: this.#options.binding,
    });
    if (!isValidHandshake(handshake)) {
      throw new P2pTransportError('noise_handshake_failed');
    }
    if (this.#state !== 'handshaking') {
      await handshake.abort().catch(() => undefined);
      return;
    }
    this.#handshake = handshake;
    const frame = await handshake.createInitiatorMessage();
    if (this.#state !== 'handshaking') return;
    try {
      validateNoiseHandshakeFrame(frame);
    } catch {
      throw new P2pTransportError('noise_handshake_failed');
    }
    if (handshake.state !== 'initiator_created') {
      throw new P2pTransportError('noise_handshake_failed');
    }
    this.#initiatorSent = true;
    this.#options.sendFrame(Uint8Array.from(frame));
  }

  async #processFrame(bytes: Uint8Array): Promise<void> {
    if (this.#state !== 'handshaking' && this.#state !== 'authenticated') return;
    if (this.#state === 'handshaking') {
      await this.#startTask;
      if (this.#state !== 'handshaking') return;
      if (!this.#initiatorSent || this.#responderAccepted) {
        throw new P2pTransportError('noise_handshake_failed');
      }
      try {
        validateNoiseHandshakeFrame(bytes);
      } catch {
        throw new P2pTransportError('noise_handshake_failed');
      }
      const handshake = this.#handshake;
      if (handshake === null) throw new P2pTransportError('noise_handshake_failed');
      await handshake.acceptResponderMessage(bytes);
      if (this.#state !== 'handshaking') return;
      if (handshake.state !== 'responder_accepted') {
        throw new P2pTransportError('noise_handshake_failed');
      }
      this.#responderAccepted = true;
      const result = await handshake.finish();
      const finalHandshakeState = handshake.state as P2pNoiseHandshakeState;
      if (
        result?.state !== 'authenticated' ||
        finalHandshakeState !== 'authenticated' ||
        result.p2pBindingDigest !== this.#options.binding.p2pBindingDigest ||
        !isValidSession(result.session)
      ) {
        if (isValidSession(result?.session)) {
          await result.session.close().catch(() => undefined);
        }
        throw new P2pTransportError('noise_handshake_failed');
      }
      if (this.#state !== 'handshaking') {
        await result.session.close().catch(() => undefined);
        return;
      }
      this.#session = result.session;
      this.#clearTimeout();
      this.#state = 'authenticated';
      this.#options.onAuthenticated(result);
      return;
    }
    validateRecordFrame(bytes, this.#options.profile);
    const session = this.#session;
    if (session === null) throw new P2pTransportError('noise_not_authenticated');
    let payload: Uint8Array;
    try {
      payload = await session.open(bytes);
    } catch (error) {
      throw normalizeP2pError(error, 'noise_record_invalid');
    }
    if (!(payload instanceof Uint8Array)) {
      throw new P2pTransportError('noise_record_invalid');
    }
    if (this.#state !== 'authenticated') return;
    this.#options.onPayload(Uint8Array.from(payload));
  }

  async #closeResources(): Promise<void> {
    let failed = false;
    const handshake = this.#handshake;
    this.#handshake = null;
    if (handshake !== null && handshake.state !== 'authenticated' && handshake.state !== 'closed') {
      await handshake.abort().catch(() => {
        failed = true;
      });
    }
    const session = this.#session;
    this.#session = null;
    if (session !== null) {
      await session.close().catch(() => {
        failed = true;
      });
    }
    await this.#startTask.catch(() => undefined);
    await this.#receiveChain.catch(() => undefined);
    this.#state = 'closed';
    if (failed) throw new P2pTransportError('resource_cleanup_failed');
  }

  #armTimeout(): void {
    this.#clearTimeout();
    this.#timeoutHandle = this.#options.timers.setTimeout(() => {
      this.#timeoutHandle = null;
      if (this.#state === 'handshaking') {
        this.#fail(new P2pTransportError('noise_handshake_timeout'));
      }
    }, this.#options.handshakeTimeoutMs);
  }

  #clearTimeout(): void {
    if (this.#timeoutHandle === null) return;
    this.#options.timers.clearTimeout(this.#timeoutHandle);
    this.#timeoutHandle = null;
  }

  #fail(error: P2pTransportError): void {
    if (this.#state === 'closing' || this.#state === 'closed' || this.#state === 'failed') {
      return;
    }
    this.#state = 'failed';
    this.#clearTimeout();
    try {
      this.#options.onFailure(error);
    } catch {
      // Attempt cleanup must remain independent from observer failures.
    }
  }
}
