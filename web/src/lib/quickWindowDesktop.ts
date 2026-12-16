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
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await withTimeout(invoke<T>(command, args), QUICK_WINDOW_IPC_TIMEOUT_MS);
  } catch {
    return null;
  }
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
    const res = await invokeQuickWindow<unknown>('set_quick_window_behavior', input);
    return res !== null;
  },

  async resizeWindow(input: {
    width?: number;
    height?: number;
    anchor?: 'top' | 'center';
    expanded: boolean;
  }): Promise<boolean> {
    const res = await invokeQuickWindow<unknown>('resize_quick_window', {
      width: input.width ?? null,
      height: input.height ?? null,
      anchor: input.anchor ?? 'top',
      expanded: input.expanded,
    });
    return res !== null;
  },

  async resetBounds(): Promise<boolean> {
    const res = await invokeQuickWindow<unknown>('reset_quick_window_bounds');
    return res !== null;
  },

  async openInMainWindow(hostId: string, sessionId: string): Promise<boolean> {
    if (desktopBridge.hasNativeShell) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('open_in_main_window', { hostId, sessionId });
        return true;
      } catch {
        return false;
      }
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
