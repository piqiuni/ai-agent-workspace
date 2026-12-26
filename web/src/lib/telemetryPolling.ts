export interface TelemetryPollerDocumentLike {
  visibilityState: string;
  addEventListener: (type: 'visibilitychange', listener: () => void) => void;
  removeEventListener: (type: 'visibilitychange', listener: () => void) => void;
}

export interface TelemetryPollerOptions {
  /** Polling interval in ms, or null when paused / manual-only. */
  intervalMs: number | null;
  /** Async single-tick sampling callback. Never overlapped by the poller. */
  poll: () => Promise<void> | void;
  /** Run one immediate sample on start if the document is visible. Defaults to true. */
  immediate?: boolean;
  documentRef?: TelemetryPollerDocumentLike | null;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface TelemetryPollerHandle {
  /** Trigger an explicit single-flight tick (ignored if hidden or already in-flight). */
  triggerNow: () => void;
  isInFlight: () => boolean;
  dispose: () => void;
}

/**
 * Visibility-aware, single-flight telemetry polling controller.
 * - Enforces single-flight: never overlaps or queues multiple in-flight requests.
 * - Pauses automatically when `document.visibilityState === 'hidden'`.
 * - Resumes immediately when returning to a visible tab.
 */
export function createTelemetryPoller(options: TelemetryPollerOptions): TelemetryPollerHandle {
  const doc: TelemetryPollerDocumentLike | null =
    options.documentRef !== undefined
      ? options.documentRef
      : typeof document !== 'undefined'
        ? document
        : null;
  const scheduleTimer =
    options.setTimeoutFn ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const cancelTimer =
    options.clearTimeoutFn ?? ((handle: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(handle));

  let disposed = false;
  let inFlight: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const isHidden = () => Boolean(doc && doc.visibilityState === 'hidden');

  const clearScheduled = () => {
    if (timer !== null) {
      cancelTimer(timer);
      timer = null;
    }
  };

  const scheduleNext = () => {
    clearScheduled();
    if (disposed || options.intervalMs === null || options.intervalMs <= 0 || isHidden()) {
      return;
    }
    timer = scheduleTimer(() => {
      timer = null;
      runTick();
    }, options.intervalMs);
  };

  const runTick = () => {
    if (disposed || isHidden()) return;
    if (inFlight) return;
    clearScheduled();
    const task = Promise.resolve()
      .then(() => options.poll())
      .catch(() => {
        /* caller handles per-host errors */
      })
      .finally(() => {
        if (inFlight === task) {
          inFlight = null;
        }
        if (!disposed) {
          scheduleNext();
        }
      });
    inFlight = task;
  };

  const onVisibilityChange = () => {
    if (disposed) return;
    if (isHidden()) {
      clearScheduled();
      return;
    }
    if (options.intervalMs !== null && options.intervalMs > 0) {
      runTick();
    }
  };

  doc?.addEventListener('visibilitychange', onVisibilityChange);

  if (options.immediate !== false) {
    if (!isHidden()) {
      runTick();
    }
  } else {
    scheduleNext();
  }

  return {
    triggerNow: () => runTick(),
    isInFlight: () => inFlight !== null,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearScheduled();
      doc?.removeEventListener('visibilitychange', onVisibilityChange);
    },
  };
}
