import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixturePreferenceStorage } from '../src/features/settings/fixtureStorage';
import { MobileSettingsController } from '../src/features/settings/settingsController';
import {
  applyMobilePreferencePatch,
  resolveMobileLocale,
  serializeMobilePreferences,
  validateMobilePreferences,
  validatePreferencePatch,
} from '../src/features/settings/settingsPolicy';
import {
  DEFAULT_MOBILE_PREFERENCES,
  MOBILE_PREFERENCES_SCHEMA_VERSION,
  type MobilePreferenceStorage,
  type MobilePreferences,
} from '../src/features/settings/types';

const WINDOWS_PATH = ['C:', 'Users', 'Alice', 'project', 'file.txt'].join('\\');
const POSIX_PATH = ['', 'home', 'alice', 'project', 'file.txt'].join('/');
const SYNTHETIC_KEY = ['sk', 'synthetic123456'].join('-');
const SYNTHETIC_PRIVATE_KEY = [
  '-----BEGIN',
  'OPENSSH PRIVATE KEY-----',
  'synthetic-body',
  '-----END',
  'OPENSSH PRIVATE KEY-----',
].join(' ');

test('mobile preferences persist only allowlisted theme, language, and opaque connection choices', async () => {
  const storage = createFixturePreferenceStorage();
  const controller = new MobileSettingsController(storage);
  await controller.load();
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().preferences, DEFAULT_MOBILE_PREFERENCES);

  const updated = await controller.update({
    theme: 'dark',
    language: 'zh',
    connection: { gatewayId: 'gw:v1:abc-123', preferredRoute: 'relay' },
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.preferences.theme, 'dark');
  assert.equal(updated.preferences.language, 'zh');
  assert.equal(updated.preferences.connection.gatewayId, 'gw:v1:abc-123');
  assert.equal(updated.preferences.connection.preferredRoute, 'relay');

  const serialized = storage.peek();
  assert.ok(serialized);
  const raw = JSON.parse(serialized) as Record<string, unknown>;
  assert.deepEqual(Object.keys(raw), [
    'schemaVersion',
    'theme',
    'language',
    'connection',
    'hideNotificationPreviews',
  ]);
  assert.equal(raw.hideNotificationPreviews, false);
  assert.deepEqual(Object.keys(raw.connection as Record<string, unknown>), [
    'gatewayId',
    'preferredRoute',
  ]);
  assert.equal(raw.schemaVersion, MOBILE_PREFERENCES_SCHEMA_VERSION);

  const reloaded = new MobileSettingsController(storage);
  await reloaded.load();
  assert.deepEqual(reloaded.getState().preferences, updated.preferences);

  const routeOnly = await reloaded.update({ connection: { preferredRoute: 'ssh' } });
  assert.equal(routeOnly.ok, true);
  assert.equal(routeOnly.preferences.connection.gatewayId, 'gw:v1:abc-123');
  assert.equal(routeOnly.preferences.connection.preferredRoute, 'ssh');

  const cleared = await reloaded.update({ connection: { gatewayId: null } });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.preferences.connection.gatewayId, null);
  assert.equal(cleared.preferences.connection.preferredRoute, 'ssh');
  await reloaded.dispose();
  await controller.dispose();

  assert.equal(resolveMobileLocale('system', 'zh-CN'), 'zh');
  assert.equal(resolveMobileLocale('system', 'en-US'), 'en');
  assert.equal(resolveMobileLocale('zh', 'en-US'), 'zh');
  assert.equal(resolveMobileLocale('en', 'zh-CN'), 'en');
});

test('settings runtime policy explicitly rejects keys, cookies, SSH secrets, paths, and desktop-only fields', async () => {
  const cases: Array<[string, unknown, string]> = [
    ['model API key', { modelApiKey: SYNTHETIC_KEY }, 'secret_write_forbidden'],
    ['API key', { apiKey: SYNTHETIC_KEY }, 'secret_write_forbidden'],
    ['session cookie', { cookie: 'synthetic-cookie-value' }, 'secret_write_forbidden'],
    ['SSH private key', { sshPrivateKey: SYNTHETIC_PRIVATE_KEY }, 'secret_write_forbidden'],
    ['private key path', { privateKeyPath: WINDOWS_PATH }, 'secret_write_forbidden'],
    ['workspace path', { workspacePath: WINDOWS_PATH }, 'path_write_forbidden'],
    ['arbitrary POSIX path', { path: POSIX_PATH }, 'path_write_forbidden'],
    [
      'raw SSH connection details',
      { connection: { host: 'gateway.example.invalid', port: 22 } },
      'connection_details_desktop_only',
    ],
    ['model endpoint URL', { baseUrl: 'https://example.invalid' }, 'desktop_only_setting'],
    ['plugin permissions', { plugins: [] }, 'desktop_only_setting'],
    [
      'gateway URL instead of opaque ID',
      { connection: { gatewayId: 'https://example.invalid' } },
      'invalid_gateway_id',
    ],
    [
      'gateway filesystem path',
      { connection: { gatewayId: WINDOWS_PATH } },
      'invalid_gateway_id',
    ],
    ['unknown setting', { unsupportedPreference: true }, 'desktop_only_setting'],
  ];
  const storage = createFixturePreferenceStorage();
  const controller = new MobileSettingsController(storage);
  await controller.load();
  for (const [label, patch, expectedCode] of cases) {
    const before = controller.getState().preferences;
    const result = await controller.update(patch);
    assert.equal(result.ok, false, label);
    assert.equal(result.code, expectedCode, label);
    assert.deepEqual(controller.getState().preferences, before, label);
    assert.equal(controller.getState().errorCode, expectedCode, label);
    assert.equal(storage.peek(), null, label);
    const stateJson = JSON.stringify(controller.getState());
    assert.equal(stateJson.includes('synthetic-cookie-value'), false, label);
    assert.equal(stateJson.includes(SYNTHETIC_KEY), false, label);
    assert.equal(stateJson.includes(SYNTHETIC_PRIVATE_KEY), false, label);
    assert.equal(stateJson.includes('Alice'), false, label);
  }
  const accepted = await controller.update({ theme: 'light' });
  assert.equal(accepted.ok, true);
  assert.equal(controller.getState().errorCode, null);
  assert.equal(
    Object.getOwnPropertyNames(MobileSettingsController.prototype).includes('setApiKey'),
    false,
  );
  assert.equal(
    Object.getOwnPropertyNames(MobileSettingsController.prototype).includes('setSshPrivateKey'),
    false,
  );
  await controller.dispose();
});

test('corrupt or legacy stored preferences fail closed to defaults without erasing storage', async () => {
  const invalidPayloads = [
    '{broken',
    JSON.stringify({
      ...DEFAULT_MOBILE_PREFERENCES,
      apiKey: SYNTHETIC_KEY,
    }),
    JSON.stringify({
      schemaVersion: 'mobile-preferences-v0',
      theme: 'dark',
      language: 'en',
      connection: { gatewayId: null, preferredRoute: 'ssh' },
    }),
  ];
  for (const payload of invalidPayloads) {
    const storage = createFixturePreferenceStorage(payload);
    const controller = new MobileSettingsController(storage);
    await controller.load();
    assert.equal(controller.getState().phase, 'ready');
    assert.equal(controller.getState().errorCode, 'preferences_invalid');
    assert.deepEqual(controller.getState().preferences, DEFAULT_MOBILE_PREFERENCES);
    assert.equal(storage.peek(), payload);
    const replaced = await controller.update({ theme: 'dark' });
    assert.equal(replaced.ok, true);
    assert.equal(controller.getState().errorCode, null);
    const stored = JSON.parse(storage.peek()!) as Record<string, unknown>;
    assert.equal('apiKey' in stored, false);
    assert.equal(stored.theme, 'dark');
    await controller.dispose();
  }
});

test('settings persistence failures remain honest and never apply optimistic values', async () => {
  const readFailure: MobilePreferenceStorage = {
    async read() {
      throw new Error('synthetic read failure');
    },
    async write() {
      throw new Error('should not write');
    },
  };
  const unavailable = new MobileSettingsController(readFailure);
  await unavailable.load();
  assert.equal(unavailable.getState().phase, 'error');
  assert.equal(unavailable.getState().errorCode, 'preferences_unavailable');
  const refused = await unavailable.update({ theme: 'dark' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'preferences_not_ready');
  await unavailable.dispose();

  let writes = 0;
  const writeFailure: MobilePreferenceStorage = {
    async read() {
      return null;
    },
    async write() {
      writes += 1;
      throw new Error('synthetic write failure');
    },
  };
  const failing = new MobileSettingsController(writeFailure);
  await failing.load();
  const result = await failing.update({ theme: 'dark', language: 'en' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'preferences_persist_failed');
  assert.equal(writes, 1);
  assert.deepEqual(failing.getState().preferences, DEFAULT_MOBILE_PREFERENCES);
  assert.equal(failing.getState().saving, false);
  assert.equal(failing.getState().errorCode, 'preferences_persist_failed');
  await failing.dispose();
});

test('settings writes are serialized and concurrent updates cannot overwrite an in-flight save', async () => {
  let releaseWrite: (() => void) | null = null;
  let writes = 0;
  const storage: MobilePreferenceStorage = {
    async read() {
      return null;
    },
    write() {
      writes += 1;
      return new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
    },
  };
  const controller = new MobileSettingsController(storage);
  await controller.load();
  const first = controller.update({ theme: 'dark' });
  const second = await controller.update({ theme: 'light' });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'preferences_save_in_progress');
  assert.equal(writes, 1);
  releaseWrite!();
  const firstResult = await first;
  assert.equal(firstResult.ok, true);
  assert.equal(controller.getState().preferences.theme, 'dark');
  assert.equal(controller.getState().saving, false);
  await controller.dispose();
});

test('preference validation, serialization, and patching reject extra or unsafe structures', () => {
  const valid: MobilePreferences = {
    schemaVersion: MOBILE_PREFERENCES_SCHEMA_VERSION,
    theme: 'system',
    language: 'system',
    connection: { gatewayId: null, preferredRoute: 'auto' },
    hideNotificationPreviews: false,
  };
  assert.ok(validateMobilePreferences(valid));
  assert.equal(validateMobilePreferences({ ...valid, extra: true }), null);
  assert.equal(
    validateMobilePreferences({
      ...valid,
      connection: { ...valid.connection, host: 'gateway.invalid' },
    }),
    null,
  );
  assert.throws(() =>
    serializeMobilePreferences({
      ...valid,
      connection: { gatewayId: WINDOWS_PATH, preferredRoute: 'auto' },
    }),
  );
  const patched = applyMobilePreferencePatch(valid, {
    language: 'en',
    connection: { preferredRoute: 'relay' },
  });
  assert.equal(patched.language, 'en');
  assert.equal(patched.connection.preferredRoute, 'relay');
  assert.equal(patched.connection.gatewayId, null);
  assert.equal(validatePreferencePatch({ schemaVersion: 'tampered' }).ok, false);
});
