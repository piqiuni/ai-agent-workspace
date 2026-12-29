import type { InvokeCommand } from './desktop';

export type NotificationKind = 'approval' | 'failure' | 'completion';

export interface NotificationSettings {
  enabled: boolean;
  approvals: boolean;
  failures: boolean;
  completions: boolean;
  showHostName: boolean;
}

/**
 * A navigation intent returned by a native toast. It is validated as an image
 * of the fixed schema by the WebView; it is never an authorization token.
 */
export interface NotificationTarget {
  kind: NotificationKind;
  hostId: string;
  sessionId: string;
  requestId: string | null;
  turnId: string | null;
  createdAt: number;
}

export interface NotificationCapabilities {
  desktopSupported: boolean;
  permission: 'granted' | 'denied' | 'default' | 'unsupported';
  platform: string;
  focusAssistHint: boolean;
  lastError: string | null;
}

export interface NotificationTestResult {
  ok: boolean;
  error: string | null;
}

export interface DesktopNotificationBridge {
  settings(): Promise<NotificationSettings | null>;
  setSettings(settings: NotificationSettings): Promise<NotificationSettings | null>;
  capabilities(): Promise<NotificationCapabilities | null>;
  sendTest(): Promise<NotificationTestResult | null>;
  serveTarget(handler: (target: NotificationTarget) => void): Promise<() => void>;
  consumeTarget(): Promise<NotificationTarget | null>;
}

export function createBrowserNotificationBridge(): DesktopNotificationBridge {
  return {
    async settings() {
      return null;
    },
    async setSettings() {
      return null;
    },
    async capabilities() {
      return null;
    },
    async sendTest() {
      return null;
    },
    async serveTarget() {
      return () => {};
    },
    async consumeTarget() {
      return null;
    },
  };
}

export function createTauriNotificationBridge(
  invoke: InvokeCommand,
): DesktopNotificationBridge {
  return {
    async settings() {
      try {
        return await invoke<NotificationSettings>('notification_settings');
      } catch {
        return null;
      }
    },
    async setSettings(settings) {
      try {
        return await invoke<NotificationSettings>('set_notification_settings', {
          settings,
        });
      } catch {
        return null;
      }
    },
    async capabilities() {
      try {
        return await invoke<NotificationCapabilities>('notification_capabilities');
      } catch {
        return null;
      }
    },
    async sendTest() {
      try {
        return await invoke<NotificationTestResult>('send_test_notification');
      } catch (cause) {
        const message =
          cause instanceof Error && cause.message
            ? cause.message
            : typeof cause === 'string' && cause.trim()
              ? cause.trim()
              : 'notification_ipc_failed';
        return { ok: false, error: message };
      }
    },
    async serveTarget(handler) {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        return await listen<NotificationTarget>(
          'sovrel:open-notification-target',
          (event) => handler(event.payload),
        );
      } catch {
        return () => {};
      }
    },
    async consumeTarget() {
      try {
        return await invoke<NotificationTarget | null>(
          'consume_notification_target',
        );
      } catch {
        return null;
      }
    },
  };
}
