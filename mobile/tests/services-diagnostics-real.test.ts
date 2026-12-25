import assert from 'node:assert/strict';
import test from 'node:test';
import { GatewaySourceError } from '../src/features/connect/gatewaySourceErrors';
import {
  createRealDiagnosticsGatewayClient,
  resolveMobileDiagnosticsCapability,
} from '../src/features/diagnostics/realGatewayClient';
import { MobileDiagnosticsController } from '../src/features/diagnostics/diagnosticsController';
import { resolveDiagnosticsGatewayEntry } from '../src/features/diagnostics/useGatewayDiagnostics';
import { validateMobileDiagnosticsSnapshot } from '../src/features/diagnostics/diagnosticsValidation';
import type { MobileDiagnosticsSnapshot } from '../src/features/diagnostics/types';
import {
  createRealServicesGatewayClient,
  resolveMobileServicesCapability,
} from '../src/features/services/realGatewayClient';
import { MobileServicesController } from '../src/features/services/servicesController';
import { resolveServicesGatewayEntry } from '../src/features/services/useGatewayServices';
import { validateMobileServicesPayload } from '../src/features/services/servicesValidation';
import type { MobileServicesListPayload } from '../src/features/services/types';
import { createFixturePreferenceStorage } from '../src/features/settings/fixtureStorage';
import { MobileSettingsController } from '../src/features/settings/settingsController';
import {
  parseStoredMobilePreferences,
  validatePreferencePatch,
} from '../src/features/settings/settingsPolicy';
import {
  DEFAULT_MOBILE_PREFERENCES,
  MOBILE_PREFERENCES_SCHEMA_VERSION,
} from '../src/features/settings/types';
import { copyFor } from '../src/i18n/copy';

const NOW = 1_800_000_000_000;
const WIN_PATH = ['C:', 'Users', 'Example', 'private-dir'].join('\\');

const SAMPLE_SERVICES_PAYLOAD: MobileServicesListPayload = {
  services: [
    {
      id: 'svc-0123456789abcdef',
      label: 'Preview app',
      hostId: 'host-0123456789abcdef',
      hostName: 'Workstation',
      hostAvailability: 'reachable',
      port: 5173,
      canOpen: true,
      state: 'confirmation-required',
      createdAt: NOW - 10_000,
      lastUsedAt: NOW - 1_000,
    },
  ],
  totalCount: 1,
  truncated: false,
};

const SAMPLE_DIAGNOSTICS_SNAPSHOT: MobileDiagnosticsSnapshot = {
  gatewayVersion: '0.1.74',
  health: 'healthy',
  uptimeSeconds: 3600,
  checkedAt: NOW,
  transport: {
    relayConfigured: true,
    relayActiveRoutes: 1,
    sshEnabled: false,
    p2pEnabled: false,
    noiseReady: true,
  },
  hostSummary: {
    total: 1,
    reachable: 1,
    offline: 0,
    unknown: 0,
  },
  hosts: [
    {
      id: 'host-0123456789abcdef',
      name: 'Workstation',
      kind: 'local',
      availability: 'reachable',
      enabled: true,
    },
  ],
  hostsTruncated: false,
  capabilities: [
    {
      id: 'core.diagnostics',
      revision: 1,
      support: 'supported',
      methodCount: 1,
    },
  ],
  capabilitiesTruncated: false,
  serviceCount: 1,
  activeDeviceCount: 2,
  truncated: false,
};

const SERVICES_CAPABILITY = {
  id: 'core.services',
  revision: 1,
  support: 'supported' as const,
  methods: [{ name: 'services.list', revision: 1, safety: 'read' as const }],
};

const DIAGNOSTICS_CAPABILITY = {
  id: 'core.diagnostics',
  revision: 1,
  support: 'supported' as const,
  methods: [{ name: 'diagnostics.snapshot', revision: 1, safety: 'read' as const }],
};

test('services real Gateway client, capability resolution, and validation fail closed', async () => {
  assert.equal(resolveMobileServicesCapability([SERVICES_CAPABILITY]).ok, true);
  assert.deepEqual(
    resolveMobileServicesCapability([{ ...SERVICES_CAPABILITY, methods: [] }]),
    {
      ok: false,
      reason: 'permission-denied',
      errorCode: 'services-read-not-granted',
    },
  );
  assert.equal(resolveMobileServicesCapability([]).ok, false);
  assert.equal(
    resolveMobileServicesCapability([{ ...SERVICES_CAPABILITY, revision: 2 }]).ok,
    false,
  );

  assert.equal(validateMobileServicesPayload(SAMPLE_SERVICES_PAYLOAD)?.totalCount, 1);
  assert.equal(
    validateMobileServicesPayload({
      ...SAMPLE_SERVICES_PAYLOAD,
      services: [{ ...SAMPLE_SERVICES_PAYLOAD.services[0], token: 'leaked' }],
    }),
    null,
  );
  assert.equal(
    validateMobileServicesPayload({
      ...SAMPLE_SERVICES_PAYLOAD,
      services: [{ ...SAMPLE_SERVICES_PAYLOAD.services[0], port: 70_000 }],
    }),
    null,
  );
  const redacted = validateMobileServicesPayload({
    ...SAMPLE_SERVICES_PAYLOAD,
    services: [
      { ...SAMPLE_SERVICES_PAYLOAD.services[0], label: `App ${WIN_PATH}` },
    ],
  });
  assert.equal(JSON.stringify(redacted).includes('private-dir'), false);

  const client = createRealServicesGatewayClient({
    mode: 'real-ready',
    async request(method: string, params: Record<string, unknown>) {
      assert.equal(method, 'services.list');
      assert.deepEqual(params, {});
      return SAMPLE_SERVICES_PAYLOAD;
    },
  });
  const controller = new MobileServicesController(client, () => NOW);
  await controller.load();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().services.length, 1);

  const emptyController = new MobileServicesController(
    createRealServicesGatewayClient({
      mode: 'real-ready',
      async request() {
        return { services: [], totalCount: 0, truncated: false };
      },
    }),
  );
  await emptyController.load();
  assert.equal(emptyController.getState().phase, 'empty');

  const permController = new MobileServicesController(
    createRealServicesGatewayClient({
      mode: 'real-ready',
      async request() {
        throw new GatewaySourceError({
          code: 'permission-denied',
          safeToRetrySameOperation: false,
        });
      },
    }),
  );
  await permController.load();
  assert.equal(permController.getState().phase, 'permission-denied');
  assert.equal(permController.getState().services.length, 0);

  const resolved = resolveServicesGatewayEntry(
    {
      mode: 'real-ready',
      capabilities: [SERVICES_CAPABILITY],
      request: async () => SAMPLE_SERVICES_PAYLOAD,
    },
    true,
  );
  assert.equal(resolved.kind, 'client');
  await controller.dispose();
  await emptyController.dispose();
  await permController.dispose();
});

test('diagnostics real Gateway client, capability resolution, and validation fail closed', async () => {
  assert.equal(resolveMobileDiagnosticsCapability([DIAGNOSTICS_CAPABILITY]).ok, true);
  assert.deepEqual(
    resolveMobileDiagnosticsCapability([{ ...DIAGNOSTICS_CAPABILITY, methods: [] }]),
    {
      ok: false,
      reason: 'permission-denied',
      errorCode: 'diagnostics-read-not-granted',
    },
  );
  assert.equal(resolveMobileDiagnosticsCapability([]).ok, false);

  assert.equal(
    validateMobileDiagnosticsSnapshot(SAMPLE_DIAGNOSTICS_SNAPSHOT)?.health,
    'healthy',
  );
  assert.equal(
    validateMobileDiagnosticsSnapshot({
      ...SAMPLE_DIAGNOSTICS_SNAPSHOT,
      hostSummary: { total: 2, reachable: 1, offline: 0, unknown: 0 },
    }),
    null,
  );
  assert.equal(
    validateMobileDiagnosticsSnapshot({
      ...SAMPLE_DIAGNOSTICS_SNAPSHOT,
      extraSecretField: 'nope',
    }),
    null,
  );

  const client = createRealDiagnosticsGatewayClient({
    mode: 'real-ready',
    async request(method: string, params: Record<string, unknown>) {
      assert.equal(method, 'diagnostics.snapshot');
      assert.deepEqual(params, {});
      return SAMPLE_DIAGNOSTICS_SNAPSHOT;
    },
  });
  const controller = new MobileDiagnosticsController(client, () => NOW);
  await controller.load();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().snapshot?.gatewayVersion, '0.1.74');

  const offlineController = new MobileDiagnosticsController(
    createRealDiagnosticsGatewayClient({
      mode: 'real-ready',
      async request() {
        throw new GatewaySourceError({
          code: 'offline',
          safeToRetrySameOperation: true,
        });
      },
    }),
  );
  await offlineController.load();
  assert.equal(offlineController.getState().phase, 'offline');
  assert.equal(offlineController.getState().snapshot, null);

  const resolved = resolveDiagnosticsGatewayEntry(
    {
      mode: 'real-ready',
      capabilities: [DIAGNOSTICS_CAPABILITY],
      request: async () => SAMPLE_DIAGNOSTICS_SNAPSHOT,
    },
    true,
  );
  assert.equal(resolved.kind, 'client');
  await controller.dispose();
  await offlineController.dispose();
});

test('hideNotificationPreviews preference defaults false, persists, and upgrades legacy v1 storage', async () => {
  assert.equal(DEFAULT_MOBILE_PREFERENCES.hideNotificationPreviews, false);
  assert.equal(validatePreferencePatch({ hideNotificationPreviews: true }).ok, true);
  assert.equal(validatePreferencePatch({ hideNotificationPreviews: 'yes' }).ok, false);

  const legacyV1 = JSON.stringify({
    schemaVersion: MOBILE_PREFERENCES_SCHEMA_VERSION,
    theme: 'dark',
    language: 'zh',
    connection: { gatewayId: null, preferredRoute: 'relay' },
  });
  const upgraded = parseStoredMobilePreferences(legacyV1);
  assert.ok(upgraded);
  assert.equal(upgraded.hideNotificationPreviews, false);

  const storage = createFixturePreferenceStorage(legacyV1);
  const controller = new MobileSettingsController(storage);
  await controller.load();
  assert.equal(controller.getState().preferences.hideNotificationPreviews, false);
  const updated = await controller.update({ hideNotificationPreviews: true });
  assert.equal(updated.ok, true);
  assert.equal(updated.preferences.hideNotificationPreviews, true);

  const reloaded = new MobileSettingsController(storage);
  await reloaded.load();
  assert.equal(reloaded.getState().preferences.hideNotificationPreviews, true);
  const reset = await reloaded.reset();
  assert.equal(reset.ok, true);
  assert.equal(reset.preferences.hideNotificationPreviews, false);
  await controller.dispose();
  await reloaded.dispose();

  for (const locale of ['en', 'zh'] as const) {
    const copy = copyFor(locale);
    assert.ok(copy.services.title.length > 0);
    assert.ok(copy.diagnostics.title.length > 0);
    assert.ok(copy.settings.hideNotificationPreviews.length > 0);
    assert.ok(copy.settings.hideNotificationPreviewsDetail.length > 0);
  }
});
