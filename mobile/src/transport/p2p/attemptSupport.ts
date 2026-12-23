import {
  P2pTransportError,
  type P2pTransportErrorCode,
} from './errors';
import type {
  P2pAttemptCloseResult,
  P2pRtcDataChannel,
  P2pRtcPeerConnection,
  P2pTimers,
} from './types';
import type { P2pNoiseAuthenticationResult } from './noiseAuth';

export type CloseResultReason = P2pAttemptCloseResult['reason'];
export type TimerKind = 'signaling' | 'ice' | 'noise' | 'disconnect';

export interface RegisteredListener {
  readonly target: P2pRtcPeerConnection | P2pRtcDataChannel;
  readonly type: string;
  readonly listener: (event: unknown) => void;
}

export const P2P_ATTEMPT_DEFAULT_TIMEOUTS = Object.freeze({
  signalingTimeoutMs: 15_000,
  iceTimeoutMs: 15_000,
  noiseHandshakeTimeoutMs: 5_000,
});
export const MAX_DISCONNECT_GRACE_MS = 3_000;

export function isMatchingNoiseAuthentication(
  result: P2pNoiseAuthenticationResult,
  expectedBindingDigest: string | null,
): boolean {
  return (
    result.state === 'authenticated' &&
    expectedBindingDigest !== null &&
    result.p2pBindingDigest === expectedBindingDigest
  );
}

export function deliverApplicationPayload(
  listener: ((payload: Uint8Array) => void) | undefined,
  payload: Uint8Array,
): boolean {
  try {
    listener?.(Uint8Array.from(payload));
    return true;
  } catch {
    return false;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function copyFrameBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (ArrayBuffer.isView(data)) {
    const copy = new Uint8Array(data.byteLength);
    copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return copy;
  }
  return null;
}

export function mapFrameError(error: unknown): P2pTransportError {
  if (error instanceof P2pTransportError) return error;
  const code = (error as { code?: string } | null)?.code;
  if (code === 'frame_too_long') return new P2pTransportError('frame_too_large');
  return new P2pTransportError('frame_invalid');
}

export function closeReasonForError(code: P2pTransportErrorCode): CloseResultReason {
  if (
    code === 'app_backgrounded' ||
    code === 'network_changed' ||
    code === 'cancelled' ||
    code === 'revoked' ||
    code === 'policy_changed'
  ) {
    return code;
  }
  if (code === 'ice_timeout' || code === 'noise_handshake_timeout') return 'timeout';
  if (
    code === 'invalid_signaling' ||
    code === 'frame_invalid' ||
    code === 'frame_too_large' ||
    code === 'noise_not_authenticated'
  ) {
    return 'protocol_error';
  }
  return 'failed';
}

export interface AttemptEventHandlers {
  readonly pc: Readonly<{
    iceCandidate: (event: unknown) => void;
    iceGatheringStateChange: () => void;
    iceConnectionStateChange: () => void;
    connectionStateChange: () => void;
    error: () => void;
  }>;
  readonly channel: Readonly<{
    open: () => void;
    message: (event: unknown) => void;
    close: () => void;
    closing: () => void;
    error: () => void;
  }>;
}

export function registerAttemptListeners(
  pc: P2pRtcPeerConnection,
  channel: P2pRtcDataChannel,
  handlers: AttemptEventHandlers,
): RegisteredListener[] {
  const listeners: RegisteredListener[] = [];
  const add = (
    target: P2pRtcPeerConnection | P2pRtcDataChannel,
    type: string,
    listener: (event: unknown) => void,
  ): void => {
    target.addEventListener(type, listener);
    listeners.push({ target, type, listener });
  };
  try {
    add(pc, 'icecandidate', handlers.pc.iceCandidate);
    add(pc, 'icegatheringstatechange', handlers.pc.iceGatheringStateChange);
    add(pc, 'iceconnectionstatechange', handlers.pc.iceConnectionStateChange);
    add(pc, 'connectionstatechange', handlers.pc.connectionStateChange);
    add(pc, 'error', handlers.pc.error);
    add(channel, 'open', handlers.channel.open);
    add(channel, 'message', handlers.channel.message);
    add(channel, 'close', handlers.channel.close);
    add(channel, 'closing', handlers.channel.closing);
    add(channel, 'error', handlers.channel.error);
    return listeners;
  } catch (error) {
    removeAttemptListeners(listeners);
    throw error;
  }
}

export function removeAttemptListeners(listeners: RegisteredListener[]): boolean {
  let failed = false;
  for (const entry of listeners.splice(0)) {
    try {
      entry.target.removeEventListener(entry.type, entry.listener);
    } catch {
      failed = true;
    }
  }
  return failed;
}

export class AttemptTimerSet {
  readonly #timers: P2pTimers;
  readonly #handles = new Map<TimerKind, unknown>();

  constructor(timers: P2pTimers) {
    this.#timers = timers;
  }

  has(kind: TimerKind): boolean {
    return this.#handles.has(kind);
  }

  start(kind: TimerKind, milliseconds: number, onTimeout: () => void): void {
    this.clear(kind);
    const handle = this.#timers.setTimeout(() => {
      this.#handles.delete(kind);
      onTimeout();
    }, milliseconds);
    this.#handles.set(kind, handle);
  }

  clear(kind: TimerKind): void {
    const handle = this.#handles.get(kind);
    if (handle === undefined) return;
    this.#handles.delete(kind);
    this.#timers.clearTimeout(handle);
  }

  clearAll(): void {
    for (const kind of [...this.#handles.keys()]) this.clear(kind);
  }

  size(): number {
    return this.#handles.size;
  }
}
