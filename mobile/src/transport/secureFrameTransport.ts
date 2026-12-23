import {
  E2eeAdapterError,
  MOBILE_E2EE_MAX_APPLICATION_PAYLOAD,
  type PlaintextFrameTransport,
  type SecureChannel,
} from './e2eeContracts';

export interface SecureFrameCloseResult {
  readonly ok: boolean;
  readonly secureError?: unknown;
  readonly underlyingError?: unknown;
}

export class SecureFrameTransport implements PlaintextFrameTransport {
  readonly #secure: SecureChannel;
  readonly #sendFrame: (frame: Uint8Array) => Promise<void>;
  readonly #closeUnderlying: () => Promise<void>;
  readonly #frameListeners = new Set<(payload: Uint8Array) => void>();
  readonly #closeListeners = new Set<(event: { readonly code: string }) => void>();
  #sendChain: Promise<void> = Promise.resolve();
  #receiveChain: Promise<void> = Promise.resolve();
  #closed = false;
  #closeCode = 'closed';
  #closePromise: Promise<SecureFrameCloseResult> | null = null;

  constructor(input: {
    readonly secure: SecureChannel;
    readonly sendFrame: (frame: Uint8Array) => Promise<void>;
    readonly closeUnderlying: () => Promise<void>;
  }) {
    this.#secure = input.secure;
    this.#sendFrame = input.sendFrame;
    this.#closeUnderlying = input.closeUnderlying;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  async send(payload: Uint8Array): Promise<void> {
    if (this.#closed) throw new E2eeAdapterError('session_closed');
    if (payload.byteLength > MOBILE_E2EE_MAX_APPLICATION_PAYLOAD) {
      await this.close('application_frame_too_large');
      throw new E2eeAdapterError('record_invalid');
    }
    const copied = Uint8Array.from(payload);
    const operation = this.#sendChain.then(async () => {
      if (this.#closed) throw new E2eeAdapterError('session_closed');
      const ciphertext = await this.#secure.seal(copied);
      if (this.#closed) throw new E2eeAdapterError('session_closed');
      await this.#sendFrame(ciphertext);
    });
    this.#sendChain = operation.catch(() => {});
    await operation;
  }

  acceptRaw(frame: Uint8Array): void {
    if (this.#closed) return;
    const copied = Uint8Array.from(frame);
    this.#receiveChain = this.#receiveChain
      .then(async () => {
        if (this.#closed) return;
        const plaintext = await this.#secure.open(copied);
        if (this.#closed) return;
        for (const listener of [...this.#frameListeners]) listener(plaintext);
      })
      .catch(async () => {
        await this.close('e2ee_record_invalid');
      });
  }

  onFrame(listener: (payload: Uint8Array) => void): () => void {
    this.#frameListeners.add(listener);
    return () => this.#frameListeners.delete(listener);
  }

  onClose(listener: (event: { readonly code: string }) => void): () => void {
    this.#closeListeners.add(listener);
    if (this.#closed) listener({ code: this.#closeCode });
    return () => this.#closeListeners.delete(listener);
  }

  async closeWithResult(code = 'closed'): Promise<SecureFrameCloseResult> {
    if (this.#closePromise !== null) return this.#closePromise;
    this.#closed = true;
    this.#closeCode = code;
    this.#closePromise = (async (): Promise<SecureFrameCloseResult> => {
      let hasSecureError = false;
      let secureError: unknown;
      try {
        await this.#secure.close();
      } catch (error) {
        hasSecureError = true;
        secureError = error;
      }
      let hasUnderlyingError = false;
      let underlyingError: unknown;
      try {
        await this.#closeUnderlying();
      } catch (error) {
        hasUnderlyingError = true;
        underlyingError = error;
      }
      for (const listener of [...this.#closeListeners]) {
        try {
          listener({ code });
        } catch {
          // Close observers must not mask cleanup errors or halt remaining listeners.
        }
      }
      const result: SecureFrameCloseResult = {
        ok: !hasSecureError && !hasUnderlyingError,
        ...(hasSecureError ? { secureError } : {}),
        ...(hasUnderlyingError ? { underlyingError } : {}),
      };
      return Object.freeze(result);
    })();
    return this.#closePromise;
  }

  async close(code = 'closed'): Promise<void> {
    await this.closeWithResult(code);
  }
}
