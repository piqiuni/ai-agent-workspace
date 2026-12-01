export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface GatewayStatus {
  phase: 'starting' | 'ready' | 'failed' | 'stopped';
  message: string | null;
  logPath: string;
  baseUrl: string | null;
  managed: boolean;
}

/**
 * Counts the native shell renders on the tray and broadcasts to the UI. They
 * are projections of Hub snapshots; the shell never derives or answers
 * approvals from them.
 */
export interface AttentionSnapshot {
  approvals: number;
  failures: number;
  completed: number;
  running: number;
  muted: boolean;
}

export interface DesktopBridge {
  storage: KeyValueStore;
  copyText(text: string): Promise<void>;
  openExternal(url: string): void;
  gatewayStatus?: () => Promise<GatewayStatus | null>;
  restartGateway?: () => Promise<GatewayStatus | null>;
  hideQuickCompose?: () => Promise<void>;
  /** Latest native attention snapshot, used to seed the badge after a reload. */
  attentionSnapshot?: () => Promise<AttentionSnapshot | null>;
  setAttentionMuted?: (muted: boolean) => Promise<void>;
  /** Native tray snapshot subscription; resolves to a no-op unsubscriber elsewhere. */
  serveAttention?: (handler: (snapshot: AttentionSnapshot) => void) => Promise<() => void>;
  /** Native Activity menu request; resolves to a no-op unsubscriber elsewhere. */
  serveActivityOpen?: (handler: () => void) => Promise<() => void>;
  /** Consume a native Activity request that may predate the WebView listener. */
  consumeActivityOpen?: () => Promise<boolean>;
}

export function createBrowserDesktopBridge(target?: Window): DesktopBridge {
  const browserWindow = target ?? (typeof window === 'undefined' ? undefined : window);

  return {
    storage: {
      getItem(key) {
        return browserWindow?.localStorage.getItem(key) ?? null;
      },
      setItem(key, value) {
        browserWindow?.localStorage.setItem(key, value);
      },
      removeItem(key) {
        browserWindow?.localStorage.removeItem(key);
      },
    },
    async copyText(text) {
      const clipboard = browserWindow?.navigator.clipboard;
      if (!clipboard) throw new Error('Clipboard is unavailable');
      await clipboard.writeText(text);
    },
    openExternal(url) {
      browserWindow?.open(url, '_blank', 'noopener,noreferrer');
    },
    async serveActivityOpen(handler) {
      return () => {};
    },
    async consumeActivityOpen() {
      return false;
    },
  };
}

let activeDesktopBridge = createBrowserDesktopBridge();

export function configureDesktopBridge(bridge: DesktopBridge): void {
  activeDesktopBridge = bridge;
}

export async function configureDesktopRuntime(): Promise<void> {
  const { invoke, isTauri } = await import('@tauri-apps/api/core');
  if (!isTauri()) return;

  configureDesktopBridge({
    ...createBrowserDesktopBridge(),
    async gatewayStatus() {
      try {
        return await invoke<GatewayStatus>('gateway_status');
      } catch {
        return null;
      }
    },
    async restartGateway() {
      try {
        return await invoke<GatewayStatus>('restart_gateway');
      } catch (cause) {
        return {
          phase: 'failed',
          message: cause instanceof Error ? cause.message : String(cause),
          logPath: '',
          baseUrl: null,
          managed: false,
        };
      }
    },
    async hideQuickCompose() {
      try {
        await invoke('hide_quick_compose');
      } catch {
        // A browser preview has no native Quick Compose window to hide.
      }
    },
    async setAttentionMuted(muted) {
      try {
        await invoke('set_attention_muted', { muted });
      } catch {
        // A browser preview has no native tray to mute.
      }
    },
    async attentionSnapshot() {
      try {
        return await invoke<AttentionSnapshot>('attention_snapshot');
      } catch {
        return null;
      }
    },
    async serveAttention(handler) {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        const unlisten = await listen<AttentionSnapshot>('attention', (event) => {
          handler(event.payload);
        });
        return unlisten;
      } catch {
        return () => {};
      }
    },
    async serveActivityOpen(handler) {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        return await listen('open-activity', () => handler());
      } catch {
        return () => {};
      }
    },
    async consumeActivityOpen() {
      try {
        return await invoke<boolean>('consume_activity_open');
      } catch {
        return false;
      }
    },
  });
}

type DesktopBridgeReady = DesktopBridge & {
  attentionSnapshot: () => Promise<AttentionSnapshot | null>;
  setAttentionMuted: (muted: boolean) => Promise<void>;
  serveAttention: (handler: (snapshot: AttentionSnapshot) => void) => Promise<() => void>;
  serveActivityOpen: (handler: () => void) => Promise<() => void>;
  consumeActivityOpen: () => Promise<boolean>;
};

export const desktopBridge: DesktopBridgeReady = {
  storage: {
    getItem: (key) => activeDesktopBridge.storage.getItem(key),
    setItem: (key, value) => activeDesktopBridge.storage.setItem(key, value),
    removeItem: (key) => activeDesktopBridge.storage.removeItem(key),
  },
  copyText: (text) => activeDesktopBridge.copyText(text),
  openExternal: (url) => activeDesktopBridge.openExternal(url),
  gatewayStatus: () => activeDesktopBridge.gatewayStatus?.() ?? Promise.resolve(null),
  restartGateway: () => activeDesktopBridge.restartGateway?.() ?? Promise.resolve(null),
  hideQuickCompose: () => activeDesktopBridge.hideQuickCompose?.() ?? Promise.resolve(),
  attentionSnapshot: () =>
    activeDesktopBridge.attentionSnapshot?.() ?? Promise.resolve(null),
  setAttentionMuted: (muted) =>
    activeDesktopBridge.setAttentionMuted?.(muted) ?? Promise.resolve(),
  serveAttention: (handler) =>
    activeDesktopBridge.serveAttention?.(handler) ?? Promise.resolve(() => {}),
  serveActivityOpen: (handler) =>
    activeDesktopBridge.serveActivityOpen?.(handler) ?? Promise.resolve(() => {}),
  consumeActivityOpen: () =>
    activeDesktopBridge.consumeActivityOpen?.() ?? Promise.resolve(false),
};
