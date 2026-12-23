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
import { createRunsGatewaySource } from '../src/features/runs/connectGatewaySource';
import { resolveInboxGatewayClient } from '../src/features/inbox/useGatewayInbox';
import { createDirectAssistantClient } from '../src/features/models/createDirectAssistantClient';
import { SessionController } from '../src/features/session/sessionController';
import { WorkController } from '../src/features/work/workController';
import { buildWorkScreenModel } from '../src/features/work/workScreenModel';
import { buildDirectAssistantScreenModel } from '../src/features/models/assistantScreenModel';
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

function sourceFiles(dir: string, extension = '.tsx'): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full, extension));
    else if (entry.isFile() && entry.name.endsWith(extension)) out.push(full);
  }
  return out;
}

function resolveModule(fromFile: string, specifier: string): string | null {
  if (specifier === '@sovrel-mobile-demo/runtime') {
    return path.join(mobileRoot, 'src', 'demo', 'productionRuntime.ts');
  }
  if (specifier === '@sovrel-mobile-demo/ui') {
    return path.join(mobileRoot, 'src', 'demo', 'uiProductionRuntime.ts');
  }
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function productionImportGraph(): Map<string, string> {
  const entries = sourceFiles(path.join(mobileRoot, 'app'));
  const visited = new Map<string, string>();
  const queue = [...entries];
  const importPattern =
    /\b(import|export)\s+(type\s+)?(?:[\s\S]*?)\s+from\s+['"]([^'"]+)['"]\s*;?/g;
  const sideEffectPattern = /\bimport\s+['"]([^'"]+)['"]\s*;?/g;
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (visited.has(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    visited.set(file, text);
    const specs = new Set<string>();
    for (const match of text.matchAll(importPattern)) {
      if (!match[2]) specs.add(match[3]!);
    }
    for (const match of text.matchAll(sideEffectPattern)) specs.add(match[1]!);
    for (const specifier of specs) {
      const resolved = resolveModule(file, specifier);
      if (resolved && !visited.has(resolved)) queue.push(resolved);
    }
  }
  return visited;
}

async function isolatedGateway(options: {
  readonly capabilities?: typeof TEST_CAPABILITIES;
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
    ...(protocol.binaryHandler === null ? {} : {}),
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
  assert.equal(productionEntryRow('usage').productionBackend, 'unavailable');
  assert.equal(productionEntryRow('templates').productionBackend, 'unavailable');
  assert.equal(productionEntryRow('compose').productionBackend, 'unavailable');
  assert.equal(productionEntryRow('settings').productionBackend, 'device-local');
  assert.equal(productionEntryRow('usage').trackingIssue, '#414');
  assert.equal(productionEntryRow('templates').trackingIssue, '#414');

  const graph = productionImportGraph();
  const productionRuntime = path.join(mobileRoot, 'src', 'demo', 'productionRuntime.ts');
  const productionUiRuntime = path.join(
    mobileRoot,
    'src',
    'demo',
    'uiProductionRuntime.ts',
  );
  assert.equal(graph.has(productionRuntime), true);
  assert.equal(graph.has(productionUiRuntime), true);
  for (const [file, text] of graph) {
    const relative = path.relative(mobileRoot, file).replaceAll('\\', '/');
    assert.doesNotMatch(
      relative,
      /(?:^|\/)fixtures\/|fixtureGateway|fixtureStorage|useFixture|demo\/runtime\.ts$|demo\/SessionInspectorSheet\.tsx$/,
      `production graph leaked development fixture module: ${relative}`,
    );
    assert.doesNotMatch(text, /\bdemoData\b/, `production module references demoData: ${relative}`);
    assert.doesNotMatch(
      text,
      /from\s+['"][^'"]*(?:fixtures\/|fixtureGateway|useFixture)/,
      `production module imports a fixture: ${relative}`,
    );
  }
  for (const route of sourceFiles(path.join(mobileRoot, 'app'))) {
    const text = fs.readFileSync(route, 'utf8');
    assert.doesNotMatch(text, /\bdemoData\b|fixtureGateway|useFixture|fixtures\//);
  }
});

test('production demo runtime is inert and demo fixtures require an explicit build flag', async () => {
  assert.equal(appConfig.resolveDemoPreviewEnabled(undefined), false);
  assert.equal(appConfig.resolveDemoPreviewEnabled(''), false);
  assert.equal(appConfig.resolveDemoPreviewEnabled('1'), true);
  assert.throws(() => appConfig.resolveDemoPreviewEnabled('true'));
  assert.equal(parseDemoPreviewEnabled(undefined), false);
  assert.equal(parseDemoPreviewEnabled(true), true);
  assert.throws(() => parseDemoPreviewEnabled('true'));
  const metro = fs.readFileSync(path.join(mobileRoot, 'metro.config.js'), 'utf8');
  assert.match(metro, /SOVREL_MOBILE_DEMO_PREVIEW === '1'/);
  assert.match(metro, /productionRuntime\.ts/);
  assert.match(metro, /uiProductionRuntime\.ts/);

  assert.notEqual(demoRuntime.createGatewaySource('ready'), null);
  assert.equal(productionDemoRuntime.createGatewaySource('ready'), null);
  assert.equal(productionDemoRuntime.createRunsSource('ready'), null);
  assert.equal(productionDemoRuntime.createInboxGateway('ready'), null);
  assert.equal(productionDemoRuntime.createDirectAssistantClient(), null);
  assert.equal(productionDemoRuntime.createComposeCatalog(), null);

  const demoGateway = createMobileGatewaySource(
    { mode: 'demo' },
    'ready',
    productionDemoRuntime.createGatewaySource,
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

test('production usage, templates and compose are explicit unavailable states, while settings is device-local', () => {
  const production = productionImportGraph();
  for (const suffix of [
    'app/usage.tsx',
    'app/templates.tsx',
    'app/compose.tsx',
  ]) {
    const text = production.get(path.join(mobileRoot, suffix))!;
    assert.match(text, /ProductionEntryState/);
    assert.match(text, /classifyProductionEntryCondition/);
  }
  const usage = production.get(path.join(mobileRoot, 'app', 'usage.tsx'))!;
  const templates = production.get(path.join(mobileRoot, 'app', 'templates.tsx'))!;
  assert.match(usage, /trackingIssue="#414"/);
  assert.match(templates, /trackingIssue="#414"/);
  const settingsPath = path.join(mobileRoot, 'app', 'settings.tsx');
  const settings = production.get(settingsPath)!;
  assert.match(settings, /useDeviceSettings\(!demoEnabled\)/);
  const storage = fs.readFileSync(
    path.join(mobileRoot, 'src', 'features', 'settings', 'devicePreferenceStorage.ts'),
    'utf8',
  );
  assert.match(storage, /expo-secure-store/);
  assert.doesNotMatch(storage, /fixture/i);
});
