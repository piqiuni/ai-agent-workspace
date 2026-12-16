import assert from 'node:assert/strict';
import test from 'node:test';

import { createTauriDesktopBridge, type KeyValueStore } from '../src/lib/desktop';
import type { NotificationTarget } from '../src/lib/desktop';
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  isValidNotificationTarget,
  loadNotificationSettings,
  notificationBody,
  notificationCapabilities,
  notificationTargetExpired,
  requestBrowserNotificationPermission,
  saveNotificationSettings,
  sendBrowserNotification,
  type NotificationIntent,
} from '../src/lib/notifications';

function memoryStore(): KeyValueStore {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}

function approvalTarget(): NotificationTarget {
  return {
    kind: 'approval',
    hostId: 'host-a',
    sessionId: 'thread-1',
    requestId: '41',
    turnId: null,
    createdAt: 1_700_000_000_000,
  };
}

test('notification settings default off and persist bounded boolean projections', () => {
  const store = memoryStore();
  assert.deepEqual(loadNotificationSettings(store), DEFAULT_NOTIFICATION_SETTINGS);
  saveNotificationSettings(
    {
      enabled: true,
      approvals: false,
      failures: true,
      completions: false,
      showHostName: false,
    },
    store,
  );
  assert.deepEqual(loadNotificationSettings(store), {
    enabled: true,
    approvals: false,
    failures: true,
    completions: false,
    showHostName: false,
  });
  store.setItem('sovrel.notifications.v1', '{broken');
  assert.deepEqual(loadNotificationSettings(store), DEFAULT_NOTIFICATION_SETTINGS);
});

test('notification targets fail closed on arbitrary fields or mismatched identities', () => {
  assert.equal(isValidNotificationTarget(approvalTarget()), true);
  assert.equal(
    isValidNotificationTarget({
      ...approvalTarget(),
      url: 'https://evil.invalid',
    }),
    true,
  );
  assert.equal(isValidNotificationTarget({ ...approvalTarget(), kind: 'other' }), false);
  assert.equal(
    isValidNotificationTarget({
      ...approvalTarget(),
      turnId: 'turn-1',
      requestId: null,
    }),
    false,
  );
  assert.equal(
    isValidNotificationTarget({ ...approvalTarget(), hostId: 'host\n-a' }),
    false,
  );
  assert.equal(isValidNotificationTarget(null), false);
});

test('notification targets expire and content keeps host names optional', () => {
  const target = approvalTarget();
  assert.equal(notificationTargetExpired(target, target.createdAt + 60_000), false);
  assert.equal(
    notificationTargetExpired(target, target.createdAt + 25 * 60 * 60 * 1000),
    true,
  );
  assert.equal(
    notificationBody('approval', 'Build\u0000 host', {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      showHostName: true,
    }),
    'Approval required - Build host',
  );
  assert.equal(
    notificationBody('failure', 'Build host', {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      showHostName: false,
    }),
    'Turn failed',
  );
});

test('native notification bridge maps settings, capability, test, and target commands', async () => {
  const commands: string[] = [];
  const bridge = createTauriDesktopBridge(async (command, args) => {
    commands.push(command);
    if (command === 'notification_settings') {
      return {
        enabled: true,
        approvals: true,
        failures: false,
        completions: true,
        showHostName: true,
      } as never;
    }
    if (command === 'set_notification_settings') {
      assert.deepEqual((args as { settings: unknown }).settings, {
        enabled: false,
        approvals: true,
        failures: false,
        completions: true,
        showHostName: true,
      });
      return (args as { settings: never }).settings;
    }
    if (command === 'notification_capabilities') {
      return {
        desktopSupported: true,
        permission: 'granted',
        platform: 'windows',
        focusAssistHint: true,
        lastError: null,
      } as never;
    }
    if (command === 'send_test_notification') {
      return { ok: true, error: null } as never;
    }
    if (command === 'consume_notification_target') {
      return approvalTarget() as never;
    }
    return null;
  });
  assert.deepEqual(await bridge.notifications.settings(), {
    enabled: true,
    approvals: true,
    failures: false,
    completions: true,
    showHostName: true,
  });
  assert.deepEqual(
    await bridge.notifications.setSettings({
      enabled: false,
      approvals: true,
      failures: false,
      completions: true,
      showHostName: true,
    }),
    {
      enabled: false,
      approvals: true,
      failures: false,
      completions: true,
      showHostName: true,
    },
  );
  assert.deepEqual(await bridge.notifications.capabilities(), {
    desktopSupported: true,
    permission: 'granted',
    platform: 'windows',
    focusAssistHint: true,
    lastError: null,
  });
  assert.deepEqual(await bridge.notifications.sendTest(), {
    ok: true,
    error: null,
  });
  assert.deepEqual(await bridge.notifications.consumeTarget(), approvalTarget());
  assert.deepEqual(commands, [
    'notification_settings',
    'set_notification_settings',
    'notification_capabilities',
    'send_test_notification',
    'consume_notification_target',
  ]);
});

test('browser notifications degrade when permission is denied and route only on click', async () => {
  const instances: FakeNotification[] = [];
  const dispatched: Event[] = [];
  class FakeNotification {
    static permission: NotificationPermission = 'granted';
    static requestPermission = async () => FakeNotification.permission;
    onclick: (() => void) | null = null;
    constructor(
      readonly title: string,
      readonly options: NotificationOptions,
    ) {
      instances.push(this);
    }
    close() {}
  }
  const fakeWindow = {
    Notification: FakeNotification,
    focus() {},
    dispatchEvent(event: Event) {
      dispatched.push(event);
      return true;
    },
    setTimeout,
  };
  Object.defineProperty(globalThis, 'window', {
    value: fakeWindow,
    configurable: true,
  });

  const capabilities = await notificationCapabilities();
  assert.equal(capabilities.permission, 'granted');
  const intent: NotificationIntent = {
    key: 'host-a:41',
    kind: 'approval',
    hostLabel: 'Build host',
    target: approvalTarget(),
  };
  assert.deepEqual(
    await sendBrowserNotification(intent, DEFAULT_NOTIFICATION_SETTINGS),
    { ok: true, error: null },
  );
  assert.equal(instances.length, 1);
  assert.equal(instances[0].title, 'Sovrel');
  assert.match(String(instances[0].options.body), /Approval required/);
  instances[0].onclick?.();
  assert.equal(dispatched.length, 1);

  FakeNotification.permission = 'denied';
  assert.equal(await requestBrowserNotificationPermission(), 'denied');
  assert.deepEqual(
    await sendBrowserNotification(intent, DEFAULT_NOTIFICATION_SETTINGS),
    { ok: false, error: 'browser_notifications_not_granted' },
  );
  delete (globalThis as { window?: unknown }).window;
});
