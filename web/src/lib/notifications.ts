import {
  desktopBridge,
  type KeyValueStore,
  type NotificationCapabilities,
  type NotificationKind,
  type NotificationSettings,
  type NotificationTarget,
  type NotificationTestResult,
} from './desktop';

export const NOTIFICATION_SETTINGS_KEY = 'sovrel.notifications.v1';
export const NOTIFICATION_TARGET_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  enabled: false,
  approvals: true,
  failures: true,
  completions: true,
  showHostName: true,
};

export interface NotificationIntent {
  /** Stable Host + native identity; dedupe remains in the attention worker. */
  key: string;
  kind: NotificationKind;
  hostLabel: string;
  target: NotificationTarget;
}

function boolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function sanitizeNotificationSettings(value: unknown): NotificationSettings {
  const record =
    value && typeof value === 'object'
      ? (value as Record<string, unknown>)
      : {};
  return {
    enabled: boolean(record.enabled, DEFAULT_NOTIFICATION_SETTINGS.enabled),
    approvals: boolean(record.approvals, DEFAULT_NOTIFICATION_SETTINGS.approvals),
    failures: boolean(record.failures, DEFAULT_NOTIFICATION_SETTINGS.failures),
    completions: boolean(record.completions, DEFAULT_NOTIFICATION_SETTINGS.completions),
    showHostName: boolean(
      record.showHostName,
      DEFAULT_NOTIFICATION_SETTINGS.showHostName,
    ),
  };
}

export function loadNotificationSettings(
  store: KeyValueStore = desktopBridge.storage,
): NotificationSettings {
  try {
    const raw = store.getItem(NOTIFICATION_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_NOTIFICATION_SETTINGS };
    return sanitizeNotificationSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_NOTIFICATION_SETTINGS };
  }
}

export function saveNotificationSettings(
  settings: NotificationSettings,
  store: KeyValueStore = desktopBridge.storage,
): NotificationSettings {
  const sanitized = sanitizeNotificationSettings(settings);
  try {
    store.setItem(NOTIFICATION_SETTINGS_KEY, JSON.stringify(sanitized));
  } catch {
    // Private mode or a locked-down WebView keeps the current session value.
  }
  return sanitized;
}

export async function loadNotificationSettingsFromShell(): Promise<NotificationSettings> {
  if (!desktopBridge.hasNativeShell) return loadNotificationSettings();
  const remote = await desktopBridge.notifications.settings();
  if (!remote) return loadNotificationSettings();
  return saveNotificationSettings(remote);
}

export async function persistNotificationSettings(
  settings: NotificationSettings,
): Promise<{ settings: NotificationSettings; error: string | null }> {
  const local = saveNotificationSettings(settings);
  if (!desktopBridge.hasNativeShell) return { settings: local, error: null };
  const stored = await desktopBridge.notifications.setSettings(local);
  if (!stored) {
    return {
      settings: local,
      error: 'notification_settings_write_failed',
    };
  }
  return { settings: saveNotificationSettings(stored), error: null };
}

function browserNotificationSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

function browserPermission(): NotificationCapabilities['permission'] {
  if (!browserNotificationSupported()) return 'unsupported';
  const permission = window.Notification.permission;
  if (permission === 'granted' || permission === 'denied') return permission;
  return 'default';
}

export async function notificationCapabilities(): Promise<NotificationCapabilities> {
  if (desktopBridge.hasNativeShell) {
    const native = await desktopBridge.notifications.capabilities();
    if (native) return native;
  }
  return {
    desktopSupported: false,
    permission: browserPermission(),
    platform: desktopBridge.hasNativeShell
      ? 'desktop-unavailable'
      : 'browser',
    focusAssistHint: false,
    lastError: null,
  };
}

export async function requestBrowserNotificationPermission(): Promise<
  NotificationCapabilities['permission']
> {
  if (!browserNotificationSupported()) return 'unsupported';
  if (window.Notification.permission === 'granted') return 'granted';
  if (window.Notification.permission === 'denied') return 'denied';
  try {
    return await window.Notification.requestPermission();
  } catch {
    return 'denied';
  }
}

export function notificationBody(
  kind: NotificationKind,
  hostLabel: string,
  settings: NotificationSettings,
): string {
  const event =
    kind === 'approval'
      ? 'Approval required'
      : kind === 'failure'
        ? 'Turn failed'
        : 'Task completed';
  const host = settings.showHostName
    ? hostLabel.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 80)
    : '';
  return host ? `${event} - ${host}` : event;
}

export function dispatchBrowserNotificationTarget(target: NotificationTarget): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('sovrel:browser-notification-target', { detail: target }),
  );
}

export async function sendBrowserNotification(
  intent: NotificationIntent,
  settings: NotificationSettings = loadNotificationSettings(),
): Promise<NotificationTestResult> {
  if (!browserNotificationSupported()) {
    return { ok: false, error: 'browser_notifications_unsupported' };
  }
  if (window.Notification.permission !== 'granted') {
    return { ok: false, error: 'browser_notifications_not_granted' };
  }
  try {
    const notification = new window.Notification('Sovrel', {
      body: notificationBody(intent.kind, intent.hostLabel, settings),
      tag: intent.key,
      silent: false,
    });
    notification.onclick = () => {
      window.focus();
      dispatchBrowserNotificationTarget(intent.target);
      notification.close();
    };
    return { ok: true, error: null };
  } catch {
    return { ok: false, error: 'browser_notification_failed' };
  }
}

export async function sendTestNotification(): Promise<NotificationTestResult> {
  if (desktopBridge.hasNativeShell) {
    return (
      (await desktopBridge.notifications.sendTest()) ?? {
        ok: false,
        error: 'notification_test_unavailable',
      }
    );
  }
  if (!browserNotificationSupported()) {
    return { ok: false, error: 'browser_notifications_unsupported' };
  }
  const permission = await requestBrowserNotificationPermission();
  if (permission !== 'granted') {
    return { ok: false, error: 'browser_notifications_not_granted' };
  }
  try {
    new window.Notification('Sovrel', {
      body: 'Test notification - notifications are available on this device.',
    });
    return { ok: true, error: null };
  } catch {
    return { ok: false, error: 'browser_notification_failed' };
  }
}

function safeTargetId(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 240 &&
    value.trim() === value &&
    !/[\u0000-\u001f]/.test(value)
  );
}

/** Strict image validation: the WebView never trusts an arbitrary URL/payload. */
export function isValidNotificationTarget(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const target = value as Record<string, unknown>;
  if (
    target.kind !== 'approval' &&
    target.kind !== 'failure' &&
    target.kind !== 'completion'
  ) {
    return false;
  }
  if (
    !safeTargetId(target.hostId) ||
    !safeTargetId(target.sessionId) ||
    typeof target.createdAt !== 'number' ||
    !Number.isFinite(target.createdAt) ||
    target.createdAt <= 0
  ) {
    return false;
  }
  if (target.kind === 'approval') {
    return safeTargetId(target.requestId) && target.turnId === null;
  }
  return safeTargetId(target.turnId) && target.requestId === null;
}

export function notificationTargetExpired(
  target: NotificationTarget,
  now = Date.now(),
): boolean {
  return (
    !Number.isFinite(target.createdAt) ||
    target.createdAt <= 0 ||
    now - target.createdAt > NOTIFICATION_TARGET_MAX_AGE_MS
  );
}

export function notificationKey(kind: NotificationKind, target: NotificationTarget): string {
  if (kind === 'approval') {
    return `${target.hostId}:${target.requestId ?? ''}`;
  }
  return `${target.hostId}:${target.sessionId}:${target.turnId ?? ''}`;
}
