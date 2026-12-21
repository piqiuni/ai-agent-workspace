import {
  E2eeAdapterError,
  MOBILE_E2EE_MAX_APPLICATION_PAYLOAD,
  type PlaintextFrameTransport,
  type SecureChannel,
} from './e2eeContracts';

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

  constructor(input: {
    readonly secure: SecureChannel;
    readonly sendFrame: (frame: Uint8Array) => Promise<void>;
    readonly closeUnderlying: () => Promise<void>;
  }) {
    this.#secure = input.secure;
    this.#sendFrame = input.sendFrame;
    this.#closeUnderlying = input.closeUnderlying;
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

  async close(code = 'closed'): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#closeCode = code;
    try {
      await this.#secure.close();
    } catch {
      // Closing the transport must not depend on native cleanup succeeding.
    }
    try {
      await this.#closeUnderlying();
    } catch {
      // Transport close is best effort after the session is closed.
    }
    for (const listener of [...this.#closeListeners]) listener({ code });
  }
}
