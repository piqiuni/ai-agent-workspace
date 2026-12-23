import {
  SshDirectNativeError,
  type SshDirectNativeAdapter,
  type SshDirectNativeByteStream,
  type SshDirectNativeFailureCode,
  type SshDirectNativeRequest,
  type SshDirectNativeTunnel,
} from './contracts';
import {
  assertSshDirectNativeRequest,
  normalizeLocalSshGatewayUrl,
} from './nativeAdapter';

const HANDLE_PATTERN = /^sshfwd:v1:[A-Za-z0-9_-]{8,96}$/;
const MAX_POLL_BYTES = 65_535 + 8;
const NATIVE_ERROR_CODES = new Set<SshDirectNativeFailureCode>([
  'ssh_host_key_mismatch',
  'ssh_credential_rejected',
  'ssh_credential_unavailable',
  'ssh_forward_rejected',
  'ssh_transport_unavailable',
  'ssh_native_connect_failed',
]);

export type NativeSshBytePayload =
  | ArrayBuffer
  | ArrayBufferView
  | readonly number[];

export interface NativeSshOpenResult {
  readonly handleId: string;
  readonly localGatewayUrl?: string | null;
}

export type NativeSshPollResult =
  | { readonly kind: 'timeout' }
  | { readonly kind: 'data'; readonly bytes: NativeSshBytePayload }
  | { readonly kind: 'closed'; readonly code?: string };

/**
 * Narrow boundary a production SSH native module must implement. This branch
 * ships no native SSH bridge or JavaScript fallback, so the default production
 * runtime remains unavailable until a platform implementation and credential
 * lifecycle are supplied.
 */
export interface SshDirectNativeBridge {
  readonly contractVersion: 1;
  sshOpenFixedForward(
    request: Readonly<SshDirectNativeRequest>,
  ): Promise<NativeSshOpenResult>;
  sshPoll(handleId: string, timeoutMs: number): Promise<NativeSshPollResult>;
  sshSend(handleId: string, frame: NativeSshBytePayload): Promise<void>;
  sshClose(handleId: string): Promise<void>;
}

export function isSshDirectNativeBridge(value: unknown): value is SshDirectNativeBridge {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.contractVersion === 1 &&
    typeof candidate.sshOpenFixedForward === 'function' &&
    typeof candidate.sshPoll === 'function' &&
    typeof candidate.sshSend === 'function' &&
    typeof candidate.sshClose === 'function'
  );
}

export function createNativeSshDirectAdapter(
  bridge: SshDirectNativeBridge,
): SshDirectNativeAdapter {
  if (!isSshDirectNativeBridge(bridge)) {
    throw new TypeError('native_ssh_bridge_incompatible');
  }
  return Object.freeze({
    async connectFixedForward(request: Readonly<SshDirectNativeRequest>) {
      try {
        assertSshDirectNativeRequest(request);
      } catch {
        throw new SshDirectNativeError('ssh_native_connect_failed');
      }
      let opened: NativeSshOpenResult;
      try {
        opened = await bridge.sshOpenFixedForward(request);
      } catch (error) {
        throw translateNativeError(error);
      }
      if (!opened || typeof opened.handleId !== 'string' || !HANDLE_PATTERN.test(opened.handleId)) {
        if (typeof opened?.handleId === 'string' && HANDLE_PATTERN.test(opened.handleId)) {
          await bridge.sshClose(opened.handleId).catch(() => {});
        }
        throw new SshDirectNativeError('ssh_native_connect_failed');
      }
      let localGatewayUrl: string | null = null;
      if (opened.localGatewayUrl !== undefined && opened.localGatewayUrl !== null) {
        try {
          localGatewayUrl = normalizeLocalSshGatewayUrl(opened.localGatewayUrl);
        } catch {
          await bridge.sshClose(opened.handleId).catch(() => {});
          throw new SshDirectNativeError('ssh_native_connect_failed');
        }
      }
      return new NativeSshTunnel(bridge, opened.handleId, localGatewayUrl);
    },
  });
}

class NativeSshTunnel implements SshDirectNativeTunnel {
  readonly localGatewayUrl: string | null;
  readonly #bridge: SshDirectNativeBridge;
  readonly #handleId: string;
  #closed = false;
  #streamOpened = false;
  #stream: NativeSshByteStream | null = null;
  #closePromise: Promise<void> | null = null;

  constructor(
    bridge: SshDirectNativeBridge,
    handleId: string,
    localGatewayUrl: string | null,
  ) {
    this.#bridge = bridge;
    this.#handleId = handleId;
    this.localGatewayUrl = localGatewayUrl;
  }

  async openMobileProtocolStream(): Promise<SshDirectNativeByteStream> {
    if (this.#closed || this.#streamOpened) {
      throw new SshDirectNativeError('ssh_transport_unavailable');
    }
    this.#streamOpened = true;
    const stream = new NativeSshByteStream(this.#bridge, this.#handleId);
    this.#stream = stream;
    return stream;
  }

  async close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    const stream = this.#stream;
    this.#stream = null;
    const task = stream
      ? stream.close()
      : Promise.resolve().then(() => this.#bridge.sshClose(this.#handleId));
    this.#closePromise = task;
    await task;
  }
}

class NativeSshByteStream implements SshDirectNativeByteStream {
  readonly #bridge: SshDirectNativeBridge;
  readonly #handleId: string;
  readonly #dataListeners = new Set<(chunk: Uint8Array) => void>();
  readonly #closeListeners = new Set<(event: { readonly code: string }) => void>();
  #closed = false;
  #polling = false;
  #closePromise: Promise<void> | null = null;

  constructor(bridge: SshDirectNativeBridge, handleId: string) {
    this.#bridge = bridge;
    this.#handleId = handleId;
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (this.#closed) throw new SshDirectNativeError('ssh_transport_unavailable');
    try {
      await this.#bridge.sshSend(this.#handleId, Uint8Array.from(bytes));
    } catch (error) {
      await this.close('write_failed');
      throw translateNativeError(error);
    }
  }

  onData(listener: (chunk: Uint8Array) => void): () => void {
    this.#dataListeners.add(listener);
    if (!this.#closed) this.#ensurePolling();
    return () => this.#dataListeners.delete(listener);
  }

  onClose(listener: (event: { readonly code: string }) => void): () => void {
    this.#closeListeners.add(listener);
    if (this.#closed) listener({ code: 'closed' });
    return () => this.#closeListeners.delete(listener);
  }

  async close(code = 'closed'): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    this.#polling = false;
    const task = Promise.resolve().then(() => this.#bridge.sshClose(this.#handleId));
    this.#closePromise = task;
    try {
      await task;
    } finally {
      const listeners = [...this.#closeListeners];
      this.#dataListeners.clear();
      this.#closeListeners.clear();
      for (const listener of listeners) {
        try {
          listener({ code });
        } catch {
          // A listener cannot suppress a native close failure.
        }
      }
    }
  }

  #ensurePolling(): void {
    if (this.#polling || this.#closed) return;
    this.#polling = true;
    void this.#pollLoop();
  }

  async #pollLoop(): Promise<void> {
    while (this.#polling && !this.#closed) {
      let result: NativeSshPollResult;
      try {
        result = await this.#bridge.sshPoll(this.#handleId, 250);
      } catch (error) {
        await this.close(translateNativeError(error).code).catch(() => {});
        return;
      }
      if (this.#closed || !this.#polling) return;
      if (result.kind === 'timeout') {
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
        continue;
      }
      if (result.kind === 'closed') {
        await this.close(result.code ?? 'closed').catch(() => {});
        return;
      }
      const chunk = copyNativeBytes(result.bytes);
      if (!chunk) {
        await this.close('invalid_frame').catch(() => {});
        return;
      }
      for (const listener of [...this.#dataListeners]) listener(chunk);
    }
  }
}

function translateNativeError(error: unknown): SshDirectNativeError {
  if (error instanceof SshDirectNativeError) return error;
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { readonly code?: unknown }).code
      : null;
  if (typeof code === 'string' && NATIVE_ERROR_CODES.has(code as SshDirectNativeFailureCode)) {
    return new SshDirectNativeError(code as SshDirectNativeFailureCode);
  }
  return new SshDirectNativeError('ssh_native_connect_failed');
}

function copyNativeBytes(value: NativeSshBytePayload): Uint8Array | null {
  try {
    let bytes: Uint8Array;
    if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value.slice(0));
    } else if (ArrayBuffer.isView(value)) {
      bytes = Uint8Array.from(
        new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
      );
    } else if (
      Array.isArray(value) &&
      value.length <= MAX_POLL_BYTES &&
      value.every((entry) => Number.isSafeInteger(entry) && entry >= 0 && entry <= 255)
    ) {
      bytes = Uint8Array.from(value);
    } else {
      return null;
    }
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_POLL_BYTES) return null;
    return bytes;
  } catch {
    return null;
  }
}
