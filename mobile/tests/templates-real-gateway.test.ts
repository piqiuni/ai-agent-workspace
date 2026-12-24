import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ProtocolAdapterError } from '../src/transport/e2eeContracts';
import {
  deriveGatewaySource,
  type GatewaySource,
  type GatewaySourceProjectionInput,
} from '../src/features/connect/gatewaySource';
import { InMemoryConnectionMetadataStore } from '../src/features/connect/connectionStore';
import { classifyProductionEntryCondition } from '../src/features/connect/productionEntryMatrix';
import {
  createRealTemplatesGatewayClient,
  MOBILE_TEMPLATES_CAPABILITY,
  MOBILE_TEMPLATES_LIST_METHOD,
  resolveMobileTemplatesCapability,
} from '../src/features/templates/realGatewayClient';
import {
  GatewayTemplatesSession,
  resolveTemplatesGatewayEntry,
} from '../src/features/templates/useGatewayTemplates';
import { MobileTemplateController } from '../src/features/templates/templateController';
import {
  INITIAL_MOBILE_TEMPLATE_STATE,
  MobileTemplateGatewayError,
  type MobilePromptTemplate,
  type MobileTemplateGatewayClient,
} from '../src/features/templates/types';
import { demoRuntime } from '../src/demo/runtime';
import { demoRuntime as productionDemoRuntime } from '../src/demo/productionRuntime';
import {
  FakeClock,
  FakeE2eeFactory,
  FakeNativeSecurityAdapter,
  FakeProtocolFactory,
  FakeRelayDialer,
  FakeScheduler,
  READY_PROTOCOL,
  approvedRecord,
  controllerFor,
} from './connect-test-helpers';
import type { ApprovedGatewayRecord } from '../src/features/connect/types';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(testDir, '..');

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

const TEMPLATES_CAPABILITIES: readonly CapabilityInput[] = Object.freeze([
  {
    id: MOBILE_TEMPLATES_CAPABILITY,
    revision: 1,
    support: 'supported',
    methods: [
      { name: MOBILE_TEMPLATES_LIST_METHOD, revision: 1, safety: 'read' },
    ],
  },
]);

function controlledTemplate(id = 'tpl-0123456789abcdef'): MobilePromptTemplate {
  return {
    id,
    title: 'Security review',
    description: 'Audit trust boundaries',
    category: 'Security',
    prompt: 'Review the diff for unsafe paths and missing checks.',
    targetProvider: 'codex',
  };
}

async function isolatedGateway(
  capabilities: readonly CapabilityInput[] = TEMPLATES_CAPABILITIES,
) {
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  const store = new InMemoryConnectionMetadataStore();
  const record: ApprovedGatewayRecord = await approvedRecord(security, store, clock.now);
  const relay = new FakeRelayDialer();
  const e2ee = new FakeE2eeFactory();
  const protocol = new FakeProtocolFactory();
  protocol.handshakeHandler = async () => ({
    ...READY_PROTOCOL,
    capabilities,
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
  const projection: GatewaySourceProjectionInput = {
    recordsLoaded: true,
    metadataStorageState: 'ready',
    selectedRecord: record,
    connection: state,
    pairingStatus: 'approved',
    pairingError: null,
    pairingView: null,
    pairingFailureView: null,
    demoSelected: false,
  };
  const source = deriveGatewaySource(projection, {
    request: (method, params, options) => controller.request(method, params, options),
    openStream: (input) => controller.openStream(input),
  });
  return { controller, protocol, source };
}

test('real templates client sends empty params, validates strict envelope, and stays read-only', async () => {
  const stack = await isolatedGateway();
  assert.equal(stack.source.mode, 'real-ready');
  if (stack.source.mode !== 'real-ready') return;
  const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
  stack.protocol.requestHandler = (req) => {
    seen.push({ method: req.method, params: req.params });
    return { templates: [controlledTemplate()], truncated: true };
  };

  const client = createRealTemplatesGatewayClient(stack.source);
  assert.deepEqual(Object.keys(client), ['readTemplates']);
  const session = new GatewayTemplatesSession(client);
  await session.start();

  assert.deepEqual(seen, [{ method: MOBILE_TEMPLATES_LIST_METHOD, params: {} }]);
  const state = session.getState();
  assert.equal(state.phase, 'ready');
  assert.equal(state.truncated, true);
  assert.equal(state.templates.length, 1);
  assert.match(session.selectForDraft('tpl-0123456789abcdef') ?? '', /unsafe paths/);
  assert.equal(Object.getOwnPropertyNames(GatewayTemplatesSession.prototype).includes('send'), false);

  for (const invalid of [
    [],
    { templates: [] },
    { templates: [], truncated: 'false' },
    { templates: [], truncated: false, extra: true },
    { templates: [{ ...controlledTemplate(), pluginId: 'leak' }], truncated: false },
    { templates: [{ ...controlledTemplate(), title: 'Hi \ud800 there' }], truncated: false },
    { templates: [{ ...controlledTemplate(), prompt: 'Tail \udc00' }], truncated: false },
  ]) {
    stack.protocol.requestHandler = () => invalid;
    await assert.rejects(
      () => client.readTemplates(),
      (error: unknown) =>
        error instanceof MobileTemplateGatewayError && error.code === 'invalid',
    );
  }
  stack.protocol.requestHandler = () => ({
    templates: [{ ...controlledTemplate(), title: 'Emoji check 🚀' }],
    truncated: false,
  });
  const emojiPayload = (await client.readTemplates()) as {
    templates: readonly MobilePromptTemplate[];
  };
  assert.equal(emojiPayload.templates[0]?.title, 'Emoji check 🚀');
  await session.dispose();
  assert.equal(session.selectForDraft('tpl-0123456789abcdef'), null);
  await stack.controller.dispose();
});

test('templates controller maps error matrix, clears cache on terminal failures, and keeps stale on transient errors', async () => {
  let mode:
    | 'ready'
    | 'empty'
    | 'offline'
    | 'timeout'
    | 'invalid'
    | 'unknown'
    | 'error'
    | 'permission-denied'
    | 'unsupported'
    | 'revoked'
    | 'auth-rejected'
    | 'incompatible' = 'ready';

  const client: MobileTemplateGatewayClient = {
    async readTemplates() {
      if (mode === 'ready') return { templates: [controlledTemplate()], truncated: true };
      if (mode === 'empty') return { templates: [], truncated: false };
      if (mode === 'error') throw new Error('boom');
      throw new MobileTemplateGatewayError(mode);
    },
  };

  for (const [failure, expectedPhase, expectedCode] of [
    ['offline', 'offline', 'templates_offline'],
    ['timeout', 'timeout', 'templates_timeout'],
    ['invalid', 'error', 'templates_invalid'],
    ['unknown', 'error', 'templates_unknown'],
    ['error', 'error', 'templates_unavailable'],
    ['permission-denied', 'permission-denied', 'templates_permission_denied'],
    ['unsupported', 'unsupported', 'templates_unsupported'],
    ['revoked', 'revoked', 'templates_revoked'],
    ['auth-rejected', 'auth-rejected', 'templates_auth_rejected'],
    ['incompatible', 'incompatible', 'templates_incompatible'],
  ] as const) {
    mode = failure;
    const ctrl = new MobileTemplateController(client);
    await ctrl.load();
    assert.equal(ctrl.getState().phase, expectedPhase, failure);
    assert.equal(ctrl.getState().errorCode, expectedCode, failure);
    assert.equal(ctrl.getState().templates.length, 0);
    assert.equal(ctrl.selectForDraft('tpl-0123456789abcdef'), null);
    await ctrl.dispose();
  }

  // Transient errors preserve last confirmed snapshot as stale; terminal errors clear it.
  for (const [transient, code] of [
    ['offline', 'templates_offline'],
    ['timeout', 'templates_timeout'],
    ['invalid', 'templates_invalid'],
    ['unknown', 'templates_unknown'],
    ['error', 'templates_unavailable'],
  ] as const) {
    mode = 'ready';
    const ctrl = new MobileTemplateController(client);
    await ctrl.load();
    assert.equal(ctrl.getState().phase, 'ready');
    assert.equal(ctrl.getState().truncated, true);
    mode = transient;
    await ctrl.refresh();
    assert.equal(ctrl.getState().phase, 'stale', transient);
    assert.equal(ctrl.getState().errorCode, code, transient);
    assert.equal(ctrl.getState().cached, true);
    assert.equal(ctrl.getState().templates.length, 1);
    assert.ok(ctrl.selectForDraft('tpl-0123456789abcdef'));
    await ctrl.dispose();
  }

  for (const [terminal, expectedPhase] of [
    ['permission-denied', 'permission-denied'],
    ['unsupported', 'unsupported'],
    ['revoked', 'revoked'],
    ['auth-rejected', 'auth-rejected'],
    ['incompatible', 'incompatible'],
  ] as const) {
    mode = 'ready';
    const ctrl = new MobileTemplateController(client);
    await ctrl.load();
    assert.equal(ctrl.getState().templates.length, 1);
    mode = terminal;
    await ctrl.refresh();
    assert.equal(ctrl.getState().phase, expectedPhase, terminal);
    assert.equal(ctrl.getState().cached, false);
    assert.equal(ctrl.getState().truncated, false);
    assert.equal(ctrl.getState().templates.length, 0);
    assert.equal(ctrl.selectForDraft('tpl-0123456789abcdef'), null);
    await ctrl.dispose();
  }

  mode = 'empty';
  const emptyCtrl = new MobileTemplateController(client);
  await emptyCtrl.load();
  assert.equal(emptyCtrl.getState().phase, 'empty');
  assert.equal(emptyCtrl.getState().truncated, false);
  await emptyCtrl.dispose();
});

test('real client translates protocol adapter errors and fences out-of-order / disposed calls', async () => {
  const stack = await isolatedGateway();
  assert.equal(stack.source.mode, 'real-ready');
  if (stack.source.mode !== 'real-ready') return;

  for (const [protocolCode, expectedCode] of [
    ['forbidden', 'permission-denied'],
    ['authorization_revoked', 'revoked'],
    ['unauthenticated', 'auth-rejected'],
    ['deadline_exceeded', 'timeout'],
    ['invalid_params', 'invalid'],
    ['unsupported_capability', 'unsupported'],
  ] as const) {
    stack.protocol.requestHandler = () => {
      throw new ProtocolAdapterError('protocol_failed', {
        protocolCode,
        safeToRetrySameOperation: false,
      });
    };
    const client = createRealTemplatesGatewayClient(stack.source);
    await assert.rejects(
      () => client.readTemplates(),
      (error: unknown) =>
        error instanceof MobileTemplateGatewayError && error.code === expectedCode,
    );
  }

  const resolvers: Array<(value: unknown) => void> = [];
  const raceClient: MobileTemplateGatewayClient = {
    readTemplates: () =>
      new Promise((resolve) => {
        resolvers.push(resolve);
      }),
  };
  const session = new GatewayTemplatesSession(raceClient);
  const first = session.start();
  const second = session.refresh();
  resolvers[1]!({ templates: [controlledTemplate('tpl-bbbbbbbbbbbbbbbb')], truncated: false });
  await second;
  resolvers[0]!({ templates: [controlledTemplate('tpl-aaaaaaaaaaaaaaaa')], truncated: true });
  await first;
  assert.equal(session.getState().templates[0]?.id, 'tpl-bbbbbbbbbbbbbbbb');
  assert.equal(session.getState().truncated, false);

  const afterDispose = session.refresh();
  await session.dispose();
  resolvers[2]!({ templates: [controlledTemplate('tpl-cccccccccccccccc')], truncated: false });
  await afterDispose;
  assert.equal(session.getState().phase, 'disposed');
  assert.equal(session.selectForDraft('tpl-bbbbbbbbbbbbbbbb'), null);
  await stack.controller.dispose();
});

test('capability negotiation distinguishes missing, unauthorized, unknown, unsupported, and incompatible', async () => {
  const stack = await isolatedGateway();
  assert.equal(stack.source.mode, 'real-ready');
  if (stack.source.mode !== 'real-ready') return;

  const cases: Array<{
    readonly capabilities: readonly CapabilityInput[];
    readonly expected:
      | { readonly kind: 'unavailable'; readonly condition: string }
      | { readonly kind: 'client'; readonly phase: string; readonly errorCode: string };
  }> = [
    {
      capabilities: [],
      expected: {
        kind: 'client',
        phase: 'unsupported',
        errorCode: 'templates_unsupported',
      },
    },
    {
      capabilities: [
        { id: MOBILE_TEMPLATES_CAPABILITY, revision: 1, support: 'supported', methods: [] },
      ],
      expected: {
        kind: 'client',
        phase: 'permission-denied',
        errorCode: 'templates_permission_denied',
      },
    },
    {
      capabilities: [
        { id: MOBILE_TEMPLATES_CAPABILITY, revision: 1, support: 'unknown', methods: [] },
      ],
      expected: { kind: 'unavailable', condition: 'unknown' },
    },
    {
      capabilities: [
        { id: MOBILE_TEMPLATES_CAPABILITY, revision: 1, support: 'unsupported', methods: [] },
      ],
      expected: {
        kind: 'client',
        phase: 'unsupported',
        errorCode: 'templates_unsupported',
      },
    },
    {
      capabilities: [
        {
          id: MOBILE_TEMPLATES_CAPABILITY,
          revision: 2,
          support: 'supported',
          methods: [{ name: MOBILE_TEMPLATES_LIST_METHOD, revision: 1, safety: 'read' }],
        },
      ],
      expected: { kind: 'unavailable', condition: 'incompatible' },
    },
    {
      capabilities: [
        {
          id: MOBILE_TEMPLATES_CAPABILITY,
          revision: 1,
          support: 'supported',
          methods: [{ name: MOBILE_TEMPLATES_LIST_METHOD, revision: 1, safety: 'operation' }],
        },
      ],
      expected: { kind: 'unavailable', condition: 'incompatible' },
    },
  ];

  for (const entry of cases) {
    assert.equal(resolveMobileTemplatesCapability(entry.capabilities).ok, false);
    const resolution = resolveTemplatesGatewayEntry(
      { ...stack.source, capabilities: entry.capabilities },
      true,
    );
    assert.equal(resolution.kind, entry.expected.kind);
    if (entry.expected.kind === 'unavailable' && resolution.kind === 'unavailable') {
      assert.equal(resolution.condition, entry.expected.condition);
    } else if (entry.expected.kind === 'client' && resolution.kind === 'client') {
      assert.equal(resolution.fixtureControls, false);
      const ctrl = new MobileTemplateController(resolution.client);
      await ctrl.load();
      assert.equal(ctrl.getState().phase, entry.expected.phase);
      assert.equal(ctrl.getState().errorCode, entry.expected.errorCode);
      assert.equal(ctrl.getState().templates.length, 0);
      await ctrl.dispose();
    }
  }

  assert.deepEqual(resolveTemplatesGatewayEntry({ mode: 'demo' }, true), {
    kind: 'unavailable',
    condition: 'demo-disabled',
  });
  assert.deepEqual(resolveTemplatesGatewayEntry(null, true), {
    kind: 'unavailable',
    condition: 'error',
  });
  await stack.controller.dispose();
});

test('production templates runtime excludes fixtures and view wires all distinct state notices', () => {
  assert.equal(demoRuntime.available, true);
  assert.equal(productionDemoRuntime.available, false);
  const inert = productionDemoRuntime.useDemoTemplates(true, 'ready');
  assert.equal(inert.controller, null);
  assert.equal(inert.state.phase, INITIAL_MOBILE_TEMPLATE_STATE.phase);
  const demoSource: GatewaySource = {
    mode: 'demo',
    gateway: null,
    deviceId: null,
    capabilities: [],
    cacheScope: { kind: 'do-not-persist', readOnly: true },
    instanceMarker: 'demo',
    subscribeInvalidation: () => () => undefined,
  };
  assert.equal(classifyProductionEntryCondition(demoSource, true), 'demo');
  assert.equal(classifyProductionEntryCondition(demoSource, false), 'demo-disabled');
  assert.equal(resolveTemplatesGatewayEntry(demoSource, false).kind, 'unavailable');

  for (const relative of [
    'src/features/templates/realGatewayClient.ts',
    'src/features/templates/useGatewayTemplates.ts',
    'app/templates.tsx',
  ]) {
    const content = fs.readFileSync(path.join(mobileRoot, relative), 'utf8');
    assert.doesNotMatch(content, /fixtureGateway|demoData|useFixtureTemplates|node:|Buffer/);
  }
  const view = fs.readFileSync(
    path.join(mobileRoot, 'src/features/templates/TemplateCatalogView.tsx'),
    'utf8',
  );
  for (const key of [
    'revokedTitle',
    'authRejectedTitle',
    'incompatibleTitle',
    'timeoutTitle',
    'truncatedNotice',
    'invalidNotice',
  ]) {
    assert.match(view, new RegExp(`copy\\.templates\\.${key}`), key);
  }
  assert.match(view, /disabled=\{refreshDisabled\}/);
  for (const terminal of [
    'permission-denied',
    'unsupported',
    'revoked',
    'auth-rejected',
    'incompatible',
  ]) {
    assert.match(view, new RegExp(`state\\.phase === '${terminal}'`), terminal);
  }
});
