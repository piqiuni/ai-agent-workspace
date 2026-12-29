import { desktopBridge, type QuickComposeShortcutStatus } from './desktop';

export interface QuickWindowNativeState {
  shortcutStatus: QuickComposeShortcutStatus;
  enabled: boolean;
  shortcut: string;
  lastHotkeyError?: string | null;
  lastHotkeyAt?: number | null;
  pinned: boolean;
  visible: boolean;
  expanded: boolean;
  hideOnBlurWhenUnpinned: boolean;
  rememberBounds: boolean;
  startCompact: boolean;
}

export interface QuickWindowOpenSessionEvent {
  hostId: string;
  sessionId: string;
}

export const QUICK_WINDOW_OPEN_CHANNEL = 'sovrel-quick-window-open-session';
export const QUICK_WINDOW_DOM_EVENT = 'sovrel:quick-window-open-session';
export const QUICK_WINDOW_PREPARE_SHOW_EVENT = 'sovrel:quick-window-prepare-show';

const QUICK_WINDOW_IPC_TIMEOUT_MS = 3_000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, timeoutMs);
    promise
      .then((value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      })
      .catch(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(null);
      });
  });
}

async function invokeQuickWindow<T>(command: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!desktopBridge.hasNativeShell) return null;
  return withTimeout(
    import('@tauri-apps/api/core').then(({ invoke }) => invoke<T>(command, args)),
    QUICK_WINDOW_IPC_TIMEOUT_MS,
  );
}

/** Tauri serializes a successful Result<(), String> as null, also our timeout sentinel. */
export async function runQuickWindowAction(action: Promise<unknown>): Promise<boolean> {
  return (await withTimeout(action.then(() => true), QUICK_WINDOW_IPC_TIMEOUT_MS)) === true;
}

function invokeAction(command: string, args?: Record<string, unknown>): Promise<boolean> {
  if (!desktopBridge.hasNativeShell) return Promise.resolve(false);
  return runQuickWindowAction(
    import('@tauri-apps/api/core').then(({ invoke }) => invoke(command, args)),
  );
}

export const quickWindowDesktop = {
  async getState(): Promise<QuickWindowNativeState | null> {
    return invokeQuickWindow<QuickWindowNativeState>('get_quick_window_state');
  },

  async updateShortcut(shortcut: string | null, enabled: boolean): Promise<QuickComposeShortcutStatus | null> {
    return invokeQuickWindow<QuickComposeShortcutStatus>('update_quick_window_shortcut', {
      shortcut,
      enabled,
    });
  },

  async setPinned(pinned: boolean): Promise<boolean | null> {
    return invokeQuickWindow<boolean>('set_quick_window_pinned', { pinned });
  },

  async setBehavior(input: {
    hideOnBlurWhenUnpinned: boolean;
    rememberBounds: boolean;
    startCompact: boolean;
  }): Promise<boolean> {
    return invokeAction('set_quick_window_behavior', input);
  },

  async resizeWindow(input: {
    width?: number;
    height?: number;
    anchor?: 'top' | 'center';
    expanded: boolean;
  }): Promise<boolean> {
    return invokeAction('resize_quick_window', {
      width: input.width ?? null,
      height: input.height ?? null,
      anchor: input.anchor ?? 'top',
      expanded: input.expanded,
    });
  },

  async resetBounds(): Promise<boolean> {
    return invokeAction('reset_quick_window_bounds');
  },

  async confirmReady(seq?: number | null): Promise<boolean> {
    return invokeAction('confirm_quick_window_ready', { seq: seq ?? null });
  },

  async listenPrepareShow(onPrepare: (seq: number) => void): Promise<() => void> {
    if (!desktopBridge.hasNativeShell) return () => {};
    try {
      const { listen } = await import('@tauri-apps/api/event');
      return await listen<number>(QUICK_WINDOW_PREPARE_SHOW_EVENT, (event) => {
        if (typeof event.payload === 'number' && Number.isFinite(event.payload)) {
          onPrepare(event.payload);
        }
      });
    } catch {
      return () => {};
    }
  },

  async openInMainWindow(hostId: string, sessionId: string): Promise<boolean> {
    if (desktopBridge.hasNativeShell) {
      return invokeAction('open_in_main_window', { hostId, sessionId });
    }
    if (typeof window !== 'undefined') {
      try {
        if ('BroadcastChannel' in window) {
          const ch = new BroadcastChannel(QUICK_WINDOW_OPEN_CHANNEL);
          ch.postMessage({ hostId, sessionId });
          ch.close();
        }
      } catch {
        /* best effort in non-desktop browser */
      }
      window.dispatchEvent(
        new CustomEvent<QuickWindowOpenSessionEvent>(QUICK_WINDOW_DOM_EVENT, {
          detail: { hostId, sessionId },
        }),
      );
    }
    return false;
  },

  async listenOpenInMainWindow(
    onOpen: (payload: QuickWindowOpenSessionEvent) => void,
  ): Promise<() => void> {
    const cleanups: Array<() => void> = [];
    if (typeof window !== 'undefined') {
      const domHandler = (event: Event) => {
        const detail = (event as CustomEvent<QuickWindowOpenSessionEvent>).detail;
        if (detail?.hostId && detail?.sessionId) onOpen(detail);
      };
      window.addEventListener(QUICK_WINDOW_DOM_EVENT, domHandler);
      cleanups.push(() => window.removeEventListener(QUICK_WINDOW_DOM_EVENT, domHandler));

      try {
        if ('BroadcastChannel' in window) {
          const ch = new BroadcastChannel(QUICK_WINDOW_OPEN_CHANNEL);
          ch.onmessage = (event) => {
            const data = event.data as Partial<QuickWindowOpenSessionEvent> | null;
            if (data?.hostId && data?.sessionId) {
              onOpen({ hostId: data.hostId, sessionId: data.sessionId });
            }
          };
          cleanups.push(() => ch.close());
        }
      } catch {
        /* ignore */
      }
    }
    if (desktopBridge.hasNativeShell) {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        const unlisten = await listen<QuickWindowOpenSessionEvent>(
          'quick-window-open-session',
          (event) => {
            const payload = event.payload;
            if (payload?.hostId && payload?.sessionId) onOpen(payload);
          },
        );
        cleanups.push(unlisten);
      } catch {
        /* ignore */
      }
    }
    return () => {
      for (const fn of cleanups) {
        try {
          fn();
        } catch {
          /* ignore */
        }
      }
    };
  },
};
