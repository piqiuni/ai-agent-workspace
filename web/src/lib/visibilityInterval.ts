export interface VisibilityDocumentLike {
  hidden?: boolean;
  visibilityState?: string;
  hasFocus?: () => boolean;
  addEventListener: (type: 'visibilitychange', listener: () => void) => void;
  removeEventListener: (type: 'visibilitychange', listener: () => void) => void;
}

export interface VisibilityWindowLike {
  addEventListener: (type: 'focus' | 'blur', listener: () => void) => void;
  removeEventListener: (type: 'focus' | 'blur', listener: () => void) => void;
  setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (handle: ReturnType<typeof setInterval>) => void;
}

export interface VisibilityIntervalOptions {
  pauseOnBlur?: boolean;
  immediate?: boolean;
  onResume?: () => void;
  documentRef?: VisibilityDocumentLike | null;
  windowRef?: VisibilityWindowLike | null;
}

/**
 * Visibility- and optional focus-aware interval helper.
 * Pauses timers when hidden (or blurred when `pauseOnBlur: true`) and invokes
 * one catch-up callback immediately when returning to the active foreground.
 */
export function startVisibilityInterval(
  callback: () => void,
  intervalMs: number,
  options: VisibilityIntervalOptions = {},
): () => void {
  const doc: VisibilityDocumentLike | null =
    options.documentRef !== undefined
      ? options.documentRef
      : typeof document !== 'undefined'
        ? document
        : null;
  const win: VisibilityWindowLike | null =
    options.windowRef !== undefined
      ? options.windowRef
      : typeof window !== 'undefined'
        ? window
        : null;

  const setTimer = win
    ? (fn: () => void, ms: number) => win.setInterval(fn, ms)
    : (fn: () => void, ms: number) => globalThis.setInterval(fn, ms);
  const clearTimer = win
    ? (handle: ReturnType<typeof setInterval>) => win.clearInterval(handle)
    : (handle: ReturnType<typeof setInterval>) => globalThis.clearInterval(handle);

  const pauseOnBlur = Boolean(options.pauseOnBlur);
  let disposed = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let paused = false;
  let windowFocused = doc?.hasFocus ? doc.hasFocus() : true;

  const isDocHidden = () =>
    Boolean(doc && (doc.hidden === true || doc.visibilityState === 'hidden'));
  const shouldPause = () => isDocHidden() || (pauseOnBlur && !windowFocused);

  const stopTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const startTimer = () => {
    if (disposed || timer !== null || intervalMs <= 0 || shouldPause()) return;
    timer = setTimer(() => {
      if (disposed || shouldPause()) {
        paused = true;
        stopTimer();
        return;
      }
      callback();
    }, intervalMs);
  };

  const sync = (fromEvent: boolean) => {
    if (disposed) return;
    if (shouldPause()) {
      paused = true;
      stopTimer();
      return;
    }
    const wasPaused = paused;
    paused = false;
    if (fromEvent && wasPaused) {
      (options.onResume ?? callback)();
    }
    startTimer();
  };

  const onVisibilityChange = () => sync(true);
  const onFocus = () => {
    windowFocused = true;
    sync(true);
  };
  const onBlur = () => {
    windowFocused = false;
    sync(true);
  };

  doc?.addEventListener('visibilitychange', onVisibilityChange);
  if (pauseOnBlur) {
    win?.addEventListener('focus', onFocus);
    win?.addEventListener('blur', onBlur);
  }

  if (shouldPause()) {
    paused = true;
  } else {
    if (options.immediate !== false) callback();
    startTimer();
  }

  return () => {
    if (disposed) return;
    disposed = true;
    stopTimer();
    doc?.removeEventListener('visibilitychange', onVisibilityChange);
    if (pauseOnBlur) {
      win?.removeEventListener('focus', onFocus);
      win?.removeEventListener('blur', onBlur);
    }
  };
}
