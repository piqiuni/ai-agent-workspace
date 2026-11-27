export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface DesktopBridge {
  storage: KeyValueStore;
  copyText(text: string): Promise<void>;
  openExternal(url: string): void;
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

export const desktopBridge: DesktopBridge = {
  storage: {
    getItem: (key) => activeDesktopBridge.storage.getItem(key),
    setItem: (key, value) => activeDesktopBridge.storage.setItem(key, value),
    removeItem: (key) => activeDesktopBridge.storage.removeItem(key),
  },
  copyText: (text) => activeDesktopBridge.copyText(text),
  openExternal: (url) => activeDesktopBridge.openExternal(url),
};
