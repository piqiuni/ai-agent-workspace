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

export interface DesktopBridge {
  storage: KeyValueStore;
  copyText(text: string): Promise<void>;
  openExternal(url: string): void;
  gatewayStatus?: () => Promise<GatewayStatus | null>;
  restartGateway?: () => Promise<GatewayStatus | null>;
  hideQuickCompose?: () => Promise<void>;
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
  });
}

export const desktopBridge: DesktopBridge = {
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
};
