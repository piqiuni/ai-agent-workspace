import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ProtocolAdapterError } from '../src/transport/e2eeContracts';
import {
  deriveGatewaySource,
  GatewaySourceError,
  type GatewaySource,
  type GatewaySourceProjectionInput,
} from '../src/features/connect/gatewaySource';
import { InMemoryConnectionMetadataStore } from '../src/features/connect/connectionStore';
import { initialConnectionState } from '../src/features/connect/connectionState';
import {
  classifyProductionEntryCondition,
  MOBILE_PRODUCTION_ENTRY_MATRIX,
  productionEntryRow,
} from '../src/features/connect/productionEntryMatrix';
import { productionEntryStatePresentation } from '../src/features/connect/productionEntryPresentation';
import { createMobileGatewaySource } from '../src/features/session/connectGatewaySource';
import type { ReadyGatewaySource } from '../src/features/session/gatewaySource';
import { createRunsGatewaySource } from '../src/features/runs/connectGatewaySource';
import type { RunsGatewaySource } from '../src/features/runs/connectGatewaySource';
import { resolveInboxGatewayClient } from '../src/features/inbox/useGatewayInbox';
import { createDirectAssistantClient } from '../src/features/models/createDirectAssistantClient';
import { SessionController } from '../src/features/session/sessionController';
import {
  buildSessionStageScreenModel,
  canReconnectSessionModel,
} from '../src/features/session/sessionScreenModel';
import { sessionRouteStateCopy } from '../src/features/session/sessionMessages';
import { sessionStageCopyFor } from '../src/features/session/sessionCopy';
import { createInitialSessionState } from '../src/features/session/sessionState';
import type { SessionStageGatewayClient } from '../src/features/session/types';
import { WorkController } from '../src/features/work/workController';
import { buildWorkScreenModel } from '../src/features/work/workScreenModel';
import { INITIAL_WORK_STATE } from '../src/features/work/types';
import { RunsController } from '../src/features/runs/runsController';
import { buildRunsScreenModel } from '../src/features/runs/runsScreenModel';
import type { RunsGatewayClient } from '../src/features/runs/types';
import { buildDirectAssistantScreenModel } from '../src/features/models/assistantScreenModel';
import { MobileSettingsController } from '../src/features/settings/settingsController';
import { createFixturePreferenceStorage } from '../src/features/settings/fixtureStorage';
import { serializeMobilePreferences } from '../src/features/settings/settingsPolicy';
import { DEFAULT_MOBILE_PREFERENCES } from '../src/features/settings/types';
import { appShellPreferencesFromSettingsState } from '../src/state/appShellPreferences';
import { copyFor } from '../src/i18n/copy';
import { parseDemoPreviewEnabled } from '../src/config/gatewayPort';
import { demoRuntime } from '../src/demo/runtime';
import { demoRuntime as productionDemoRuntime } from '../src/demo/productionRuntime';
import {
  DEVICE_ID,
  FakeClock,
  FakeE2eeFactory,
  FakeNativeSecurityAdapter,
  FakeProtocolFactory,
  FakeRelayDialer,
  FakeScheduler,
  GATEWAY_ID,
  NOW,
  READY_PROTOCOL,
  approvedRecord,
  controllerFor,
} from './connect-test-helpers';
import type { ApprovedGatewayRecord } from '../src/features/connect/types';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(testDir, '..');
const require = createRequire(import.meta.url);
const appConfig = require('../app.config.js') as {
  resolveDemoPreviewEnabled(value: unknown): boolean;
};
const demoPreviewFlag = require('../config/demoPreviewFlag.cjs') as {
  resolveDemoPreviewEnabled(value: unknown): boolean;
};

const SESSION_ID = 'sess:v1:0123456789abcdef0123456789abcdef';
const SUBSCRIPTION_ID = '77777777-7777-4777-8777-777777777777';
const TEST_CAPABILITIES = Object.freeze([
  {
    id: 'core.sessions',
    revision: 1,
    support: 'supported' as const,
    methods: [
      { name: 'sessions.work.snapshot', revision: 1, safety: 'read' as const },
      { name: 'sessions.work.follow', revision: 1, safety: 'stream' as const },
      { name: 'sessions.snapshot', revision: 1, safety: 'read' as const },
      { name: 'sessions.history', revision: 1, safety: 'read' as const },
      { name: 'sessions.follow', revision: 1, safety: 'stream' as const },
      { name: 'sessions.input.snapshot', revision: 1, safety: 'read' as const },
      { name: 'sessions.send', revision: 1, safety: 'operation' as const },
      { name: 'sessions.interrupt', revision: 1, safety: 'operation' as const },
    ],
  },
  {
    id: 'core.inbox',
    revision: 1,
    support: 'supported' as const,
    methods: [
      { name: 'inbox.snapshot', revision: 1, safety: 'read' as const },
      { name: 'inbox.decide', revision: 1, safety: 'operation' as const },
      { name: 'inbox.respond', revision: 1, safety: 'operation' as const },
    ],
  },
  {
    id: 'core.runs',
    revision: 1,
    support: 'supported' as const,
    methods: [
      { name: 'runs.snapshot', revision: 1, safety: 'read' as const },
      { name: 'runs.follow', revision: 1, safety: 'stream' as const },
      { name: 'runs.artifacts', revision: 1, safety: 'read' as const },
    ],
  },
  {
    id: 'core.models',
    revision: 1,
    support: 'supported' as const,
    methods: [{ name: 'models.catalog', revision: 2, safety: 'read' as const }],
  },
]);

type CapabilityInput = {
  readonly id: string;
  readonly revision: number;
  readonly support: 'supported' | 'unsupported' | 'unknown';
  readonly methods: readonly {
    readonly name: string;
    readonly revision: number;
    readonly safety: 'read' | 'stream' | 'operation';
  }[];
};

function sourceFiles(dir: string, extension = '.tsx'): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full, extension));
    else if (entry.isFile() && entry.name.endsWith(extension)) out.push(full);
  }
  return out;
}

async function isolatedGateway(options: {
  readonly capabilities?: readonly CapabilityInput[];
  readonly omitUserScope?: boolean;
} = {}) {
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  const store = new InMemoryConnectionMetadataStore();
  const record: ApprovedGatewayRecord = await approvedRecord(security, store, clock.now);
  const relay = new FakeRelayDialer();
  const e2ee = new FakeE2eeFactory();
  const protocol = new FakeProtocolFactory();
  const { userScope: _userScope, ...protocolWithoutScope } = READY_PROTOCOL;
  protocol.handshakeHandler = async () => ({
    ...(options.omitUserScope ? protocolWithoutScope : READY_PROTOCOL),
    capabilities: options.capabilities ?? TEST_CAPABILITIES,
  });
  protocol.streamHandler = async (input) => ({
    subscriptionId: SUBSCRIPTION_ID,
    topic: String(input.params.topic ?? 'test.topic'),
    mode: 'snapshot_first' as const,
    closed: false,
    ack: async () => undefined,
    close: async () => undefined,
  });
  const scheduler = new FakeScheduler(clock);
  const controller = controllerFor(
    record,
    security,
    relay,
    e2ee,
    protocol,
    scheduler,
    clock,
    store,
  );
  const state = await controller.connect();
  const projection = (connectionState = state): GatewaySourceProjectionInput => ({
    recordsLoaded: true,
    metadataStorageState: 'ready',
    selectedRecord: record,
    connection: connectionState,
    pairingStatus: 'approved',
    pairingError: null,
    pairingView: null,
    pairingFailureView: null,
    demoSelected: false,
  });
  const source = deriveGatewaySource(projection(), {
    request: (method, params, requestOptions) =>
      controller.request(method, params, requestOptions),
    openStream: (input) => controller.openStream(input),
  });
  return { clock, store, record, protocol, controller, state, projection, source };
}

test('production entry matrix is complete and production app imports exclude demo fixtures', () => {
  const expected = [
    'connect',
    'work',
    'session',
    'composer',
    'inbox',
    'runs',
    'artifacts',
    'direct-assistant',
    'more',
    'usage',
    'templates',
    'settings',
    'compose',
    'services',
    'diagnostics',
  ];
  assert.deepEqual(
    MOBILE_PRODUCTION_ENTRY_MATRIX.map((row) => row.id),
    expected,
  );
  const ids = new Set(MOBILE_PRODUCTION_ENTRY_MATRIX.map((row) => row.id));
  assert.equal(ids.size, expected.length);
  for (const row of MOBILE_PRODUCTION_ENTRY_MATRIX) {
    assert.equal(fs.existsSync(path.join(mobileRoot, row.route)), true, row.route);
    assert.notEqual(productionEntryRow(row.id), undefined);
  }
  assert.equal(productionEntryRow('usage').productionBackend, 'gateway');
  assert.equal(productionEntryRow('usage').trackingIssue, null);
  assert.equal(productionEntryRow('templates').productionBackend, 'gateway');
  assert.equal(productionEntryRow('templates').trackingIssue, null);
  assert.equal(productionEntryRow('compose').productionBackend, 'gateway');
  assert.equal(productionEntryRow('compose').trackingIssue, null);
  assert.equal(productionEntryRow('settings').productionBackend, 'device-local');
  assert.equal(productionEntryRow('services').productionBackend, 'gateway');
  assert.equal(productionEntryRow('services').route, 'app/services.tsx');
  assert.equal(productionEntryRow('services').trackingIssue, null);
  assert.equal(productionEntryRow('services').pendingOutsideScope, undefined);
  assert.equal(productionEntryRow('diagnostics').productionBackend, 'gateway');
  assert.equal(productionEntryRow('diagnostics').route, 'app/diagnostics.tsx');
  assert.equal(productionEntryRow('diagnostics').trackingIssue, null);
  assert.equal(productionEntryRow('diagnostics').pendingOutsideScope, undefined);

  for (const route of sourceFiles(path.join(mobileRoot, 'app'))) {
    const text = fs.readFileSync(route, 'utf8');
    assert.doesNotMatch(text, /\bdemoData\b|fixtureGateway|useFixture|fixtures\//);
  }
  const layout = fs.readFileSync(path.join(mobileRoot, 'app', '_layout.tsx'), 'utf8');
  assert.match(layout, /demoRuntime\.available/);
  const scanner = fs.readFileSync(
    path.join(mobileRoot, 'scripts', 'check-production-bundle.mjs'),
    'utf8',
  );
  assert.match(scanner, /\.map/);
  assert.match(scanner, /isForbiddenProductionSource/);
});

test('production demo runtime is inert and demo fixtures require an explicit build flag', async () => {
  assert.equal(demoPreviewFlag.resolveDemoPreviewEnabled(undefined), false);
  assert.equal(demoPreviewFlag.resolveDemoPreviewEnabled(''), false);
  assert.equal(demoPreviewFlag.resolveDemoPreviewEnabled('1'), true);
  assert.equal(appConfig.resolveDemoPreviewEnabled(undefined), false);
  assert.equal(appConfig.resolveDemoPreviewEnabled(''), false);
  assert.equal(appConfig.resolveDemoPreviewEnabled('1'), true);
  for (const invalid of [' 1 ', '\t1', 'true', 1]) {
    assert.throws(() => demoPreviewFlag.resolveDemoPreviewEnabled(invalid));
    assert.throws(() => appConfig.resolveDemoPreviewEnabled(invalid));
  }
  assert.equal(parseDemoPreviewEnabled(undefined), false);
  assert.equal(parseDemoPreviewEnabled(true), true);
  assert.throws(() => parseDemoPreviewEnabled('true'));
  const appConfigSource = fs.readFileSync(path.join(mobileRoot, 'app.config.js'), 'utf8');
  const metro = fs.readFileSync(path.join(mobileRoot, 'metro.config.js'), 'utf8');
  assert.match(appConfigSource, /require\("\.\/config\/demoPreviewFlag\.cjs"\)/);
  assert.match(metro, /require\('\.\/config\/demoPreviewFlag\.cjs'\)/);
  assert.match(metro, /resolveDemoPreviewEnabled\(\s*process\.env\.SOVREL_MOBILE_DEMO_PREVIEW/);
  assert.match(metro, /productionRuntime\.ts/);
  assert.match(metro, /uiProductionRuntime\.ts/);

  assert.equal(demoRuntime.available, true);
  assert.equal(productionDemoRuntime.available, false);
  assert.notEqual(demoRuntime.createGatewaySource('ready'), null);
  assert.equal(productionDemoRuntime.createGatewaySource('ready'), null);
  assert.equal(productionDemoRuntime.createRunsSource('ready'), null);
  assert.equal(productionDemoRuntime.createInboxGateway('ready'), null);
  assert.equal(productionDemoRuntime.createDirectAssistantClient(), null);
  assert.equal(productionDemoRuntime.createComposeCatalog(), null);

  const demoGateway = createMobileGatewaySource(
    { mode: 'demo' },
    'ready',
    { createDemoSource: productionDemoRuntime.createGatewaySource },
  );
  assert.equal(demoGateway.state, 'not-ready');
  if (demoGateway.state === 'not-ready') {
    assert.equal(demoGateway.reason, 'unsupported');
    assert.equal(demoGateway.errorCode, 'demo-disabled');
  }
  const demoRuns = createRunsGatewaySource(
    { mode: 'demo' },
    'ready',
    productionDemoRuntime.createRunsSource,
  );
  assert.equal(demoRuns.state, 'not-ready');
  if (demoRuns.state === 'not-ready') assert.equal(demoRuns.errorCode, 'demo-disabled');
  const demoInbox = resolveInboxGatewayClient(
    { mode: 'demo' } as GatewaySource,
    'ready',
    productionDemoRuntime.createInboxGateway,
  );
  await assert.rejects(
    demoInbox.list({ now: NOW }),
    (error: unknown) =>
      error instanceof GatewaySourceError && error.code === 'unsupported-capability',
  );
  assert.equal(
    createDirectAssistantClient(
      { mode: 'demo' } as GatewaySource,
      { createDemo: () => productionDemoRuntime.createDirectAssistantClient() },
    ),
    null,
  );
});

test('source conditions and entry presentation keep error, offline, unsupported, unknown, permission and disabled demo separate', () => {
  const cases = [
    [{ mode: 'real-ready' }, false, 'gateway-ready'],
    [{ mode: 'demo' }, false, 'demo-disabled'],
    [{ mode: 'demo' }, true, 'demo'],
    [
      { mode: 'real-not-ready', reason: 'offline', error: { code: 'offline' } },
      false,
      'offline',
    ],
    [
      {
        mode: 'real-not-ready',
        reason: 'unknown',
        error: { code: 'permission-denied' },
      },
      false,
      'permission-denied',
    ],
    [
      {
        mode: 'real-not-ready',
        reason: 'unknown',
        error: { code: 'unsupported-capability' },
      },
      false,
      'unsupported',
    ],
    [{ mode: 'real-not-ready', reason: 'unknown', error: { code: 'unknown' } }, false, 'unknown'],
    [{ mode: 'real-not-ready', reason: 'unknown', error: null }, false, 'unknown'],
    [{ mode: 'real-not-ready', reason: 'auth-rejected', error: null }, false, 'auth-rejected'],
    [{ mode: 'real-not-ready', reason: 'revoked', error: null }, false, 'revoked'],
    [{ mode: 'real-not-ready', reason: 'no-gateway', error: null }, false, 'no-gateway'],
    [{ mode: 'real-not-ready', reason: 'connecting', error: null }, false, 'loading'],
    [{ mode: 'unknown' }, false, 'error'],
  ] as const;
  for (const [source, demoPreviewEnabled, expected] of cases) {
    assert.equal(
      classifyProductionEntryCondition(source, demoPreviewEnabled),
      expected,
      JSON.stringify(source),
    );
  }

  const copy = copyFor('en');
  const presentations = [
    productionEntryStatePresentation('offline', copy),
    productionEntryStatePresentation('permission-denied', copy),
    productionEntryStatePresentation('unsupported', copy),
    productionEntryStatePresentation('unknown', copy),
    productionEntryStatePresentation('error', copy),
    productionEntryStatePresentation('gateway-ready', copy),
    productionEntryStatePresentation('demo-disabled', copy),
  ];
  assert.equal(new Set(presentations.map((entry) => `${entry.kind}:${entry.title}`)).size, 7);
  assert.match(
    productionEntryStatePresentation('gateway-ready', copy).body,
    /No sample data is shown/,
  );
  assert.match(
    productionEntryStatePresentation('demo-disabled', copy).body,
    /explicit development demo build/,
  );
});

test('real production factories traverse an isolated Gateway and controlled Host/Provider responses', async () => {
  const stack = await isolatedGateway();
  const methods: string[] = [];
  stack.protocol.requestHandler = (request) => {
    methods.push(request.method);
    if (request.method === 'sessions.work.snapshot') {
      return {
        streamId: 'work.overview',
        epoch: 'work-epoch-1',
        seq: 1,
        hosts: [
          {
            id: 'controlled-host',
            name: 'Controlled Host',
            health: 'online',
            workspaces: [
              {
                id: 'controlled-workspace',
                name: 'controlled-repo',
                kind: 'workspace',
                runningCount: 0,
                pendingCount: 0,
                sessions: [
                  {
                    id: SESSION_ID,
                    title: 'Controlled provider session',
                    provider: 'codex',
                    providerLabel: 'Codex',
                    modelLabel: 'controlled-model',
                    status: 'idle',
                    updatedLabel: 'now',
                    unread: false,
                    workspaceId: 'controlled-workspace',
                    workspaceName: 'controlled-repo',
                    hostName: 'Controlled Host',
                  },
                ],
              },
            ],
          },
        ],
        attention: [],
      };
    }
    if (request.method === 'sessions.snapshot') {
      return {
        sessionId: SESSION_ID,
        cursor: { streamId: `session.transcript:${SESSION_ID}`, epoch: 'session-e1', seq: 1 },
        items: [],
        olderPageToken: null,
      };
    }
    if (request.method === 'sessions.history') {
      return { sessionId: SESSION_ID, items: [], olderPageToken: null };
    }
    if (request.method === 'runs.snapshot') {
      return {
        streamId: 'runs.overview',
        epoch: 'runs-e1',
        seq: 1,
        tasks: [],
        delegations: [],
        swarms: [],
      };
    }
    if (request.method === 'runs.artifacts') {
      return {};
    }
    if (request.method === 'inbox.snapshot') {
      return { items: [], authoritative: true };
    }
    if (request.method === 'models.catalog') {
      return { models: [], assistants: [], nextPageToken: null };
    }
    throw new Error(`unexpected controlled Gateway method: ${request.method}`);
  };

  assert.equal(stack.source.mode, 'real-ready');
  if (stack.source.mode !== 'real-ready') return;
  assert.equal(stack.source.instanceMarker.startsWith('gw-'), true);
  const workSession = createMobileGatewaySource(stack.source, 'ready');
  assert.equal(workSession.state, 'ready');
  if (workSession.state !== 'ready') return;
  assert.equal(workSession.fixtureControls, false);
  const workController = new WorkController(workSession.work, workSession.identity);
  await workController.start();
  assert.equal(workController.getState().phase, 'ready');
  assert.equal(workController.getState().hosts[0]?.name, 'Controlled Host');
  assert.equal(workSession.identity.mode, 'real');
  await workController.dispose();
  const sessionSnapshot = await workSession.session.fetchSnapshot({
    sessionId: SESSION_ID,
    cursor: null,
  });
  assert.equal((sessionSnapshot as { sessionId: string }).sessionId, SESSION_ID);

  const runsSource = createRunsGatewaySource(stack.source, 'ready');
  assert.equal(runsSource.state, 'ready');
  if (runsSource.state !== 'ready') return;
  assert.equal(runsSource.fixtureControls, false);
  assert.ok(runsSource.artifactsForTask);
  await runsSource.runs.fetchSnapshot({ cursor: null });
  await runsSource.artifactsForTask!({
    id: 'task-1',
    title: 'Controlled task',
    kind: 'turn',
    provider: null,
    host: null,
    conversationId: SESSION_ID,
    state: 'queued',
    hostAvailability: 'reachable',
    freshness: 'live',
    source: 'turn_activity',
    updatedAt: NOW,
    errorCode: null,
    allowedActions: [],
  } as never).readSnapshot({ sessionId: SESSION_ID });

  const inbox = resolveInboxGatewayClient(stack.source, 'ready');
  const inboxSnapshot = await inbox.list({ now: NOW });
  assert.equal('items' in inboxSnapshot, true);
  if (!('items' in inboxSnapshot)) return;
  assert.equal(inboxSnapshot.items.length, 0);
  assert.equal(inboxSnapshot.authoritative, true);

  const assistant = createDirectAssistantClient(stack.source);
  assert.ok(assistant);
  const catalog = await assistant.getCatalog();
  assert.deepEqual(catalog.models, []);
  assert.ok(methods.includes('sessions.work.snapshot'));
  assert.ok(methods.includes('sessions.snapshot'));
  assert.ok(methods.includes('runs.snapshot'));
  assert.ok(methods.includes('runs.artifacts'));
  assert.ok(methods.includes('inbox.snapshot'));
  assert.ok(methods.includes('models.catalog'));
  await stack.controller.dispose();
});

test('production factories keep empty, missing scope, no capability, offline, permission and unknown outcomes distinct', async () => {
  const stack = await isolatedGateway();
  stack.protocol.requestHandler = (request) => {
    if (request.method === 'sessions.work.snapshot') {
      return {
        streamId: 'work.overview',
        epoch: 'work-empty',
        seq: 1,
        hosts: [],
        attention: [],
      };
    }
    return {};
  };
  const workSession = createMobileGatewaySource(stack.source, 'ready');
  assert.equal(workSession.state, 'ready');
  if (workSession.state !== 'ready') return;
  const emptyController = new WorkController(workSession.work, workSession.identity);
  await emptyController.start();
  assert.equal(emptyController.getState().phase, 'empty');
  assert.equal(buildWorkScreenModel(workSession, emptyController.getState()).phase, 'empty');
  await emptyController.dispose();

  const noCapability = deriveGatewaySource(
    stack.projection(),
    {
      request: (method, params, options) => stack.controller.request(method, params, options),
      openStream: (input) => stack.controller.openStream(input),
    },
  );
  assert.equal(noCapability.mode, 'real-ready');
  const noCapabilitySource = {
    ...noCapability,
    capabilities: [],
  };
  const unsupported = createMobileGatewaySource(noCapabilitySource, 'ready');
  assert.equal(unsupported.state, 'not-ready');
  if (unsupported.state === 'not-ready') {
    assert.equal(unsupported.reason, 'unsupported');
    assert.equal(unsupported.errorCode, 'unsupported-capability');
  }
  const unsupportedRuns = createRunsGatewaySource(noCapabilitySource, 'ready');
  assert.equal(unsupportedRuns.state, 'not-ready');
  if (unsupportedRuns.state === 'not-ready') assert.equal(unsupportedRuns.reason, 'unsupported');

  const missingScopeStack = await isolatedGateway({ omitUserScope: true });
  assert.equal(missingScopeStack.source.mode, 'real-ready');
  if (missingScopeStack.source.mode === 'real-ready') {
    assert.equal(missingScopeStack.source.cacheScope.kind, 'do-not-persist');
  }
  await missingScopeStack.controller.dispose();

  stack.protocol.requestHandler = () => {
    throw new ProtocolAdapterError('protocol_failed', {
      protocolCode: 'forbidden',
      safeToRetrySameOperation: false,
    });
  };
  const permissionSource = deriveGatewaySource(stack.projection(), {
    request: (method, params, options) => stack.controller.request(method, params, options),
    openStream: (input) => stack.controller.openStream(input),
  });
  if (permissionSource.mode !== 'real-ready') return;
  const permissionWork = createMobileGatewaySource(permissionSource, 'ready');
  assert.equal(permissionWork.state, 'ready');
  if (permissionWork.state !== 'ready') return;
  const permissionController = new WorkController(permissionWork.work, permissionWork.identity);
  await permissionController.start();
  assert.equal(permissionController.getState().errorCode, 'permission_denied');
  assert.equal(buildWorkScreenModel(permissionWork, permissionController.getState()).phase, 'permission-denied');
  await permissionController.dispose();
  const permissionSessionController = new SessionController(
    permissionWork.session,
    SESSION_ID,
    permissionWork.identity,
  );
  await permissionSessionController.start();
  assert.equal(permissionSessionController.getState().errorCode, 'permission_denied');
  await permissionSessionController.dispose();
  const permissionInbox = resolveInboxGatewayClient(permissionSource, 'ready');
  await assert.rejects(
    permissionInbox.list({ now: NOW }),
    (error: unknown) =>
      error instanceof GatewaySourceError && error.code === 'permission-denied',
  );
  const permissionAssistant = createDirectAssistantClient(permissionSource);
  assert.ok(permissionAssistant);
  await assert.rejects(
    permissionAssistant.getCatalog(),
    /model_catalog_permission_denied/,
  );
  assert.equal(
    buildDirectAssistantScreenModel({
      sourceMode: 'real-ready',
      phase: 'error',
      errorCode: 'model_catalog_permission_denied',
      attemptState: null,
      pendingOperation: false,
      hasSelectedModel: false,
      draft: '',
    }).errorNotice,
    'permission',
  );

  stack.protocol.requestHandler = () => {
    throw new Error('opaque controlled failure');
  };
  const unknownSource = deriveGatewaySource(stack.projection(), {
    request: (method, params, options) => stack.controller.request(method, params, options),
    openStream: (input) => stack.controller.openStream(input),
  });
  if (unknownSource.mode !== 'real-ready') return;
  const unknownWork = createMobileGatewaySource(unknownSource, 'ready');
  assert.equal(unknownWork.state, 'ready');
  if (unknownWork.state !== 'ready') return;
  const unknownController = new WorkController(unknownWork.work, unknownWork.identity);
  await unknownController.start();
  assert.equal(unknownController.getState().errorCode, 'unknown_result');
  assert.equal(buildWorkScreenModel(unknownWork, unknownController.getState()).phase, 'unknown');
  await unknownController.dispose();
  const unknownSessionController = new SessionController(
    unknownWork.session,
    SESSION_ID,
    unknownWork.identity,
  );
  await unknownSessionController.start();
  assert.equal(unknownSessionController.getState().errorCode, 'unknown_result');
  await unknownSessionController.dispose();
  const unknownAssistant = createDirectAssistantClient(unknownSource);
  assert.ok(unknownAssistant);
  await assert.rejects(unknownAssistant.getCatalog(), /model_catalog_unknown/);

  await stack.controller.disconnect();
  const offlineSource = deriveGatewaySource(
    stack.projection(stack.controller.getState()),
    {
      request: (method, params, options) => stack.controller.request(method, params, options),
      openStream: (input) => stack.controller.openStream(input),
    },
  );
  assert.equal(offlineSource.mode, 'real-not-ready');
  if (offlineSource.mode === 'real-not-ready') assert.equal(offlineSource.reason, 'offline');
  const offlineWork = createMobileGatewaySource(offlineSource, 'ready');
  assert.equal(offlineWork.state, 'not-ready');
  if (offlineWork.state === 'not-ready') assert.equal(offlineWork.reason, 'offline');
  await stack.controller.dispose();
});

test('Work accepts a work-only sessions.read capability set while Session and unknown capabilities fail closed', async () => {
  const workOnlyCapabilities: readonly CapabilityInput[] = [
    {
      id: 'core.sessions',
      revision: 1,
      support: 'supported',
      methods: [
        { name: 'sessions.work.snapshot', revision: 1, safety: 'read' },
        { name: 'sessions.work.follow', revision: 1, safety: 'stream' },
      ],
    },
  ];
  const stack = await isolatedGateway({ capabilities: workOnlyCapabilities });
  stack.protocol.requestHandler = (request) =>
    request.method === 'sessions.work.snapshot'
      ? { streamId: 'work.overview', epoch: 'work-e1', seq: 1, hosts: [], attention: [] }
      : {};
  const workSource = createMobileGatewaySource(stack.source, 'ready', {
    requirement: 'work',
  });
  assert.equal(workSource.state, 'ready');
  if (workSource.state !== 'ready') return;
  assert.equal(workSource.fixtureControls, false);
  const controller = new WorkController(workSource.work, workSource.identity);
  await controller.start();
  assert.equal(controller.getState().phase, 'empty');
  await controller.dispose();
  const sessionSource = createMobileGatewaySource(stack.source, 'ready', {
    requirement: 'session',
  });
  assert.equal(sessionSource.state, 'not-ready');
  if (sessionSource.state === 'not-ready') {
    assert.equal(sessionSource.reason, 'unsupported');
    assert.equal(sessionSource.errorCode, 'unsupported-method');
  }
  await stack.controller.dispose();

  const unknownCapabilities: readonly CapabilityInput[] = [
    { id: 'core.sessions', revision: 1, support: 'unknown', methods: [] },
    { id: 'core.runs', revision: 1, support: 'unknown', methods: [] },
  ];
  const unknownStack = await isolatedGateway({ capabilities: unknownCapabilities });
  const unknownWork = createMobileGatewaySource(unknownStack.source, 'ready', {
    requirement: 'work',
  });
  assert.equal(unknownWork.state, 'not-ready');
  if (unknownWork.state === 'not-ready') {
    assert.equal(unknownWork.reason, 'unknown');
    assert.equal(unknownWork.errorCode, 'unknown-capability');
  }
  const unknownRuns = createRunsGatewaySource(unknownStack.source, 'ready');
  assert.equal(unknownRuns.state, 'not-ready');
  if (unknownRuns.state === 'not-ready') {
    assert.equal(unknownRuns.reason, 'unknown');
    assert.equal(unknownRuns.errorCode, 'unknown-capability');
  }
  await unknownStack.controller.dispose();
});

test('Session preserves Work launch failures, removes Reconnect for terminal states, and clears retained transcript', async () => {
  const identity = {
    mode: 'real' as const,
    gatewayId: GATEWAY_ID,
    connectionEpoch: 'session-launch-e1',
    capabilityDigest: 'a'.repeat(64),
  };
  const readySource: ReadyGatewaySource = {
    state: 'ready',
    identity,
    work: {} as never,
    session: {} as never,
    fixtureControls: false,
  };
  const titles: string[] = [];
  for (const [code, reason] of [
    ['permission_denied', 'permission-denied'],
    ['unsupported', 'unsupported'],
    ['incompatible', 'incompatible'],
    ['unknown_result', 'unknown'],
  ] as const) {
    const model = buildSessionStageScreenModel({
      sessionId: SESSION_ID,
      source: readySource,
      workState: {
        ...INITIAL_WORK_STATE,
        phase: 'error',
        errorCode: code,
      },
      stageState: createInitialSessionState(identity, SESSION_ID),
    });
    assert.equal(model.sourceReason, reason);
    assert.equal(model.sourceErrorCode, code);
    assert.equal(canReconnectSessionModel(model), false);
    const stateCopy = sessionRouteStateCopy(sessionStageCopyFor('en'), model);
    assert.ok(stateCopy);
    titles.push(stateCopy.title);
  }
  assert.equal(new Set(titles).size, 4);

  const transcriptItem = (index: number) => ({
    id: `item-${index}`,
    kind: 'message' as const,
    role: 'assistant' as const,
    authorLabel: 'Assistant',
    timeLabel: 'now',
    blocks: [{ kind: 'text' as const, text: `Retained item ${index}` }],
  });
  const sessionClient = (): {
    client: SessionStageGatewayClient;
    failUnknown: () => void;
  } => {
    let unknown = false;
    return {
      client: {
        async fetchSnapshot() {
          if (unknown) {
            throw new GatewaySourceError({ code: 'unknown', safeToRetrySameOperation: false });
          }
          return {
            sessionId: SESSION_ID,
            cursor: {
              streamId: `session.transcript:${SESSION_ID}`,
              epoch: 'session-e1',
              seq: 5,
            },
            items: [1, 2, 3, 4, 5].map(transcriptItem),
            olderPageToken: null,
          };
        },
        async loadOlder() {
          throw new Error('unused');
        },
        async subscribe() {
          return {
            subscriptionId: SUBSCRIPTION_ID,
            ack: async () => undefined,
            close: async () => undefined,
          };
        },
      },
      failUnknown: () => {
        unknown = true;
      },
    };
  };
  const blocked = sessionClient();
  const blockedController = new SessionController(blocked.client, SESSION_ID, identity);
  await blockedController.start();
  assert.equal(blockedController.getState().items.length, 5);
  blockedController.block('permission-denied');
  assert.equal(blockedController.getState().phase, 'error');
  assert.equal(blockedController.getState().items.length, 0);
  assert.equal(blockedController.getState().cached, false);
  assert.equal(blockedController.getState().cursor, null);
  await blockedController.dispose();

  const unknown = sessionClient();
  const unknownController = new SessionController(unknown.client, SESSION_ID, identity);
  await unknownController.start();
  assert.equal(unknownController.getState().items.length, 5);
  unknown.failUnknown();
  await unknownController.refresh();
  assert.equal(unknownController.getState().phase, 'error');
  assert.equal(unknownController.getState().errorCode, 'unknown_result');
  assert.equal(unknownController.getState().items.length, 0);
  assert.equal(unknownController.getState().cached, false);
  await unknownController.dispose();
});

test('RunsController preserves an explicit unknown Gateway error as unknown state', async () => {
  const identity = {
    mode: 'real' as const,
    gatewayId: GATEWAY_ID,
    connectionEpoch: 'runs-unknown-e1',
    capabilityDigest: 'b'.repeat(64),
  };
  const client: RunsGatewayClient = {
    async fetchSnapshot() {
      throw new GatewaySourceError({ code: 'unknown', safeToRetrySameOperation: false });
    },
    async subscribe() {
      throw new Error('unused');
    },
  };
  const controller = new RunsController(client, identity);
  await controller.start();
  const state = controller.getState();
  assert.equal(state.phase, 'unknown');
  assert.equal(state.errorCode, 'source_unknown');
  assert.equal(state.projection, null);
  assert.equal(state.cached, false);
  const source: RunsGatewaySource = {
    state: 'ready',
    identity,
    runs: client,
    artifactsForTask: null,
    fixtureControls: false,
    capabilities: [],
  };
  assert.equal(buildRunsScreenModel(source, state).phase, 'unknown');
  await controller.dispose();
});

test('SecureStore preferences apply on cold start and More/Settings share the same persisted controller', async () => {
  const initialPreferences = {
    ...DEFAULT_MOBILE_PREFERENCES,
    theme: 'dark' as const,
    language: 'zh' as const,
  };
  const storage = createFixturePreferenceStorage(
    serializeMobilePreferences(initialPreferences),
  );
  const cold = new MobileSettingsController(storage);
  await cold.load();
  assert.deepEqual(appShellPreferencesFromSettingsState(cold.getState()), {
    themePreference: 'dark',
    languagePreference: 'zh',
  });
  const updated = await cold.update({ theme: 'light' });
  assert.equal(updated.ok, true);
  assert.equal(JSON.parse(storage.peek()!).theme, 'light');
  const nextCold = new MobileSettingsController(storage);
  await nextCold.load();
  assert.deepEqual(appShellPreferencesFromSettingsState(nextCold.getState()), {
    themePreference: 'light',
    languagePreference: 'zh',
  });
  await cold.dispose();
  await nextCold.dispose();

  const shell = fs.readFileSync(
    path.join(mobileRoot, 'src', 'state', 'AppShellContext.tsx'),
    'utf8',
  );
  assert.match(shell, /useDeviceSettings\(true\)/);
  assert.match(shell, /updateSettings\(\{ theme: mode \}\)/);
  assert.match(shell, /updateSettings\(\{ language: mode \}\)/);
  const more = fs.readFileSync(path.join(mobileRoot, 'app', '(tabs)', 'more.tsx'), 'utf8');
  assert.match(more, /onChange=\{setThemePreference\}/);
  const settings = fs.readFileSync(path.join(mobileRoot, 'app', 'settings.tsx'), 'utf8');
  assert.match(settings, /onUpdate=\{updateSettings\}/);
  assert.doesNotMatch(settings, /useFixtureSettings|demoRuntime|useDeviceSettings/);
});

test('production usage and templates use negotiated Gateway clients while compose stays an explicit unavailable state', () => {
  for (const suffix of [
    'app/templates.tsx',
    'app/compose.tsx',
  ]) {
    const text = fs.readFileSync(path.join(mobileRoot, suffix), 'utf8');
    assert.match(text, /ProductionEntryState/);
    assert.match(text, /classifyProductionEntryCondition/);
  }
  const usage = fs.readFileSync(path.join(mobileRoot, 'app', 'usage.tsx'), 'utf8');
  const templates = fs.readFileSync(path.join(mobileRoot, 'app', 'templates.tsx'), 'utf8');
  assert.match(usage, /useGatewayUsage\(source, !demoEnabled\)/);
  assert.match(usage, /ProductionEntryState/);
  assert.match(usage, /classifyProductionEntryCondition/);
  assert.match(usage, /<UsageSummaryView/);
  assert.match(usage, /demoRuntime\.useDemoUsage\(demoEnabled, scenarioId\)/);
  assert.doesNotMatch(usage, /trackingIssue="#414"/);
  assert.doesNotMatch(usage, /useFixtureUsage|fixtureGateway/);
  assert.match(templates, /useGatewayTemplates\(source, !demoEnabled\)/);
  assert.match(templates, /<TemplateCatalogView/);
  assert.match(templates, /demoRuntime\.useDemoTemplates\(demoEnabled, scenarioId\)/);
  assert.doesNotMatch(templates, /trackingIssue="#414"/);
  assert.doesNotMatch(templates, /useFixtureTemplates|fixtureGateway/);
  const settingsPath = path.join(mobileRoot, 'app', 'settings.tsx');
  const settings = fs.readFileSync(settingsPath, 'utf8');
  assert.match(settings, /settingsState/);
  assert.match(settings, /onUpdate=\{updateSettings\}/);
  assert.doesNotMatch(settings, /useFixtureSettings|demoRuntime|useDeviceSettings/);
  const storage = fs.readFileSync(
    path.join(mobileRoot, 'src', 'features', 'settings', 'devicePreferenceStorage.ts'),
    'utf8',
  );
  assert.match(storage, /expo-secure-store/);
  assert.doesNotMatch(storage, /fixture/i);
});
