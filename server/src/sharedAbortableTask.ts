export interface SharedAbortableTask<T> {
  promise: Promise<T>;
  controller: AbortController;
  consumers: number;
  settled: boolean;
}

function abortError(label: string): Error {
  const error = new Error(`${label} cancelled`);
  error.name = "AbortError";
  return error;
}

/**
 * Observes one shared task with independent caller cancellation. A caller
 * disconnect only aborts the underlying work when no other observer remains.
 */
export function observeSharedAbortableTask<T>(
  shared: SharedAbortableTask<T>,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  shared.consumers += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    shared.consumers = Math.max(0, shared.consumers - 1);
    if (shared.consumers === 0 && !shared.settled) {
      shared.controller.abort(abortError(label));
    }
  };
  if (!signal) {
    void shared.promise.then(release, release);
    return shared.promise;
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      release();
      reject(signal.reason ?? abortError(label));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    shared.promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        release();
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        release();
        reject(error);
      },
    );
  });
}
