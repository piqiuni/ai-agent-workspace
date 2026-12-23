import { MAX_NOISE_OUTER_FRAME_BYTES } from '@sovrel/p2p-transport';
import type { SshRouteDescriptor } from '../../security/contracts';
import {
  SshDirectClientError,
  sshDirectClientError,
  type SshDirectChannel,
  type SshDirectNativeByteStream,
} from './contracts';

const MAX_PREAMBLE_BYTES = 4_096;
const MAX_QUEUED_BYTES = 256 * 1024;
const PREAMBLE_MAGIC = [0x53, 0x47, 0x50, 0x31] as const;

export class SshDirectOuterFrameDecoder {
  #buffer = new Uint8Array(0);

  push(chunk: Uint8Array): Uint8Array[] {
    if (chunk.byteLength === 0) return [];
    if (this.#buffer.byteLength + chunk.byteLength > MAX_QUEUED_BYTES) {
      throw sshDirectClientError('ssh_transport_unavailable');
    }
    const next = new Uint8Array(this.#buffer.byteLength + chunk.byteLength);
    next.set(this.#buffer);
    next.set(chunk, this.#buffer.byteLength);
    this.#buffer = next;
    const frames: Uint8Array[] = [];
    while (this.#buffer.byteLength >= 4) {
      const length =
        this.#buffer[0]! * 0x1000000 +
        ((this.#buffer[1]! << 16) >>> 0) +
        (this.#buffer[2]! << 8) +
        this.#buffer[3]!;
      const total = 4 + length;
      if (length <= 0 || total > MAX_NOISE_OUTER_FRAME_BYTES) {
        throw sshDirectClientError('ssh_transport_unavailable');
      }
      if (this.#buffer.byteLength < total) break;
      frames.push(Uint8Array.from(this.#buffer.subarray(0, total)));
      this.#buffer = Uint8Array.from(this.#buffer.subarray(total));
    }
    return frames;
  }
}

export class SshDirectFramedChannel implements SshDirectChannel {
  readonly #stream: SshDirectNativeByteStream;
  readonly #closeTunnel: () => Promise<void>;
  readonly #signal?: AbortSignal;
  readonly #route?: SshRouteDescriptor;
  readonly #invalidateAuthorization?: () => Promise<void>;
  readonly #decoder = new SshDirectOuterFrameDecoder();
  readonly #frameListeners = new Set<(frame: Uint8Array) => void>();
  readonly #closeListeners = new Set<
    (event: { readonly code: number; readonly reason: string }) => void
  >();
  readonly #queued: Uint8Array[] = [];
  #sendChain: Promise<void> = Promise.resolve();
  #closed = false;
  #closeEvent: { readonly code: number; readonly reason: string } | null = null;
  #closePromise: Promise<void> | null = null;
  #stopData: (() => void) | null = null;
  #stopClose: (() => void) | null = null;

  constructor(input: {
    readonly stream: SshDirectNativeByteStream;
    readonly closeTunnel: () => Promise<void>;
    readonly signal?: AbortSignal;
    readonly route?: SshRouteDescriptor;
    readonly invalidateAuthorization?: () => Promise<void>;
  }) {
    this.#stream = input.stream;
    this.#closeTunnel = input.closeTunnel;
    this.#signal = input.signal;
    this.#route = input.route;
    this.#invalidateAuthorization = input.invalidateAuthorization;
    this.#stopData = input.stream.onData((chunk) => {
      if (this.#closed) return;
      try {
        for (const frame of this.#decoder.push(chunk)) {
          this.#deliverFrame(frame);
        }
      } catch {
        void this.close(1002, 'frame_invalid').catch(() => {});
      }
    });
    this.#stopClose = input.stream.onClose((event) => {
      const close = normalizeClose(1006, event.code);
      void this.close(close.code, close.reason).catch(() => {});
    });
    if (input.signal) {
      if (input.signal.aborted) {
        void this.close(1006, 'aborted').catch(() => {});
      } else {
        input.signal.addEventListener(
          'abort',
          () => {
            void this.close(1006, 'aborted').catch(() => {});
          },
          { once: true },
        );
      }
    }
  }

  async send(frame: Uint8Array): Promise<void> {
    if (this.#closed) throw sshDirectClientError('ssh_session_revoked');
    const copy = prepareFrame(Uint8Array.from(frame), this.#route);
    if (copy.byteLength === 0 || copy.byteLength > MAX_NOISE_OUTER_FRAME_BYTES) {
      throw sshDirectClientError('ssh_forward_rejected');
    }
    const operation = this.#sendChain.then(async () => {
      if (this.#closed) throw sshDirectClientError('ssh_session_revoked');
      await this.#stream.write(copy);
    });
    this.#sendChain = operation.catch(() => {});
    await operation;
  }

  onFrame(listener: (frame: Uint8Array) => void): () => void {
    this.#frameListeners.add(listener);
    for (const frame of this.#queued.splice(0)) listener(frame);
    return () => this.#frameListeners.delete(listener);
  }

  onClose(
    listener: (event: { readonly code: number; readonly reason: string }) => void,
  ): () => void {
    this.#closeListeners.add(listener);
    if (this.#closeEvent) listener(this.#closeEvent);
    return () => this.#closeListeners.delete(listener);
  }

  async close(code = 1000, reason = 'closed'): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    this.#closeEvent ??= Object.freeze(normalizeClose(code, reason));
    this.#stopData?.();
    this.#stopClose?.();
    this.#stopData = null;
    this.#stopClose = null;
    const task = this.#performClose(this.#closeEvent);
    this.#closePromise = task;
    try {
      await task;
    } catch (error) {
      if (this.#closePromise === task) this.#closePromise = null;
      throw error;
    }
  }

  async invalidateAuthorization(): Promise<void> {
    let failure: unknown = null;
    try {
      await this.#invalidateAuthorization?.();
    } catch (error) {
      failure = error;
    }
    await this.close(4012, 'authorization_revoked').catch((error) => {
      if (failure === null) failure = error;
    });
    if (failure !== null) throw failure;
  }

  async #performClose(closeEvent: {
    readonly code: number;
    readonly reason: string;
  }): Promise<void> {
    let failure: unknown = null;
    try {
      await this.#stream.close();
    } catch (error) {
      failure = error;
    }
    try {
      await this.#closeTunnel();
    } catch (error) {
      if (failure === null) failure = error;
    }
    for (const listener of [...this.#closeListeners]) {
      try {
        listener(closeEvent);
      } catch {
        // A listener cannot block native cleanup or hide the close failure.
      }
    }
    this.#frameListeners.clear();
    this.#closeListeners.clear();
    this.#queued.length = 0;
    if (failure !== null) {
      throw failure instanceof SshDirectClientError &&
        failure.code === 'ssh_tunnel_close_failed'
        ? failure
        : sshDirectClientError('ssh_tunnel_close_failed');
    }
  }

  #deliverFrame(frame: Uint8Array): void {
    if (this.#frameListeners.size === 0) {
      this.#queued.push(frame);
      return;
    }
    for (const listener of [...this.#frameListeners]) listener(Uint8Array.from(frame));
  }
}

export function isSshDirectClientError(error: unknown): error is SshDirectClientError {
  return error instanceof SshDirectClientError;
}

function prepareFrame(
  frame: Uint8Array,
  route: SshRouteDescriptor | undefined,
): Uint8Array {
  if (
    !route ||
    frame.byteLength < 8 ||
    !PREAMBLE_MAGIC.every((byte, index) => frame[index] === byte)
  ) {
    return frame;
  }
  const declared =
    frame[4]! * 0x1000000 +
    ((frame[5]! << 16) >>> 0) +
    (frame[6]! << 8) +
    frame[7]!;
  if (declared <= 0 || declared > MAX_PREAMBLE_BYTES - 8 || declared !== frame.byteLength - 8) {
    throw sshDirectClientError('ssh_forward_rejected');
  }
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(frame.subarray(8)),
    ) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('invalid preamble');
    }
    body = parsed as Record<string, unknown>;
  } catch {
    throw sshDirectClientError('ssh_forward_rejected');
  }
  const encodedRoute =
    typeof body.route === 'object' && body.route !== null && !Array.isArray(body.route)
      ? (body.route as Record<string, unknown>)
      : null;
  if (
    !encodedRoute ||
    encodedRoute.kind !== 'ssh' ||
    encodedRoute.hostKeyFingerprint !== route.hostKeyFingerprint ||
    encodedRoute.mobileProtocolPort !== route.mobileProtocolPort ||
    route.mobileProtocolPort === 8060 ||
    route.mobileProtocolPort === route.port
  ) {
    throw sshDirectClientError('ssh_policy_invalid');
  }
  body.route = {
    kind: 'ssh',
    host: route.host,
    port: route.port,
    username: route.username,
    hostKeyFingerprint: route.hostKeyFingerprint,
    mobileProtocolPort: route.mobileProtocolPort,
  };
  const payload = new TextEncoder().encode(JSON.stringify(body));
  if (payload.byteLength === 0 || payload.byteLength > MAX_PREAMBLE_BYTES - 8) {
    throw sshDirectClientError('ssh_forward_rejected');
  }
  const output = new Uint8Array(8 + payload.byteLength);
  output.set(PREAMBLE_MAGIC, 0);
  output[4] = (payload.byteLength >>> 24) & 0xff;
  output[5] = (payload.byteLength >>> 16) & 0xff;
  output[6] = (payload.byteLength >>> 8) & 0xff;
  output[7] = payload.byteLength & 0xff;
  output.set(payload, 8);
  return output;
}

function normalizeClose(
  code: number,
  reason: string,
): { readonly code: number; readonly reason: string } {
  if (code === 4012 || /revok|authoriz/i.test(reason)) {
    return { code: 4012, reason: 'authorization_revoked' };
  }
  return { code, reason };
}
