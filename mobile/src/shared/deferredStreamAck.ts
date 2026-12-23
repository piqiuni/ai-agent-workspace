interface PendingAck<TCursor> {
  readonly cursor: TCursor;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

/**
 * Bridges controller ACKs issued inside synchronous stream callbacks to the
 * protocol runtime's post-callback accepted cursor.
 */
export class DeferredStreamAck<TCursor> {
  readonly #send: (cursor: TCursor) => Promise<void>;
  readonly #pending: Array<PendingAck<TCursor>> = [];
  #inCallback = false;
  #failed: unknown = null;
  #closed = false;

  constructor(send: (cursor: TCursor) => Promise<void>) {
    this.#send = send;
  }

  async deliver(invoke: () => void | Promise<void>): Promise<void> {
    this.#inCallback = true;
    this.#failed = null;
    try {
      await invoke();
    } catch (error) {
      this.#failed = error;
      this.#rejectPending(error);
      throw error;
    } finally {
      this.#inCallback = false;
    }
    for (const pending of this.#pending.splice(0)) {
      this.#schedule(pending.cursor, pending.resolve, pending.reject);
    }
  }

  ack(cursor: TCursor): Promise<void> {
    if (this.#closed) {
      return Promise.reject(new Error('subscription_closed'));
    }
    if (this.#failed !== null) {
      return Promise.reject(this.#failed);
    }
    return new Promise<void>((resolve, reject) => {
      if (this.#inCallback) {
        this.#pending.push({ cursor, resolve, reject });
        return;
      }
      this.#schedule(cursor, resolve, reject);
    });
  }

  close(reason = 'subscription_closed'): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#rejectPending(new Error(reason));
  }

  #schedule(
    cursor: TCursor,
    resolve: () => void,
    reject: (error: unknown) => void,
  ): void {
    // Two microtasks let ProtocolStreamRegistry commit the accepted cursor
    // immediately after awaiting the event callback.
    queueMicrotask(() => {
      queueMicrotask(() => {
        if (this.#closed) {
          reject(new Error('subscription_closed'));
          return;
        }
        void this.#send(cursor).then(resolve, reject);
      });
    });
  }

  #rejectPending(error: unknown): void {
    for (const pending of this.#pending.splice(0)) {
      pending.reject(error);
    }
  }
}
