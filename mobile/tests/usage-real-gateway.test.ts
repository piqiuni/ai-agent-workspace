import assert from 'node:assert/strict';
import test from 'node:test';
import { ProtocolAdapterError } from '../src/transport/e2eeContracts';
import {
  deriveGatewaySource,
  type GatewaySource,
  type GatewaySourceProjectionInput,
} from '../src/features/connect/gatewaySource';
import { InMemoryConnectionMetadataStore } from '../src/features/connect/connectionStore';
import { classifyProductionEntryCondition } from '../src/features/connect/productionEntryMatrix';
import {
  createRealUsageGatewayClient,
  MOBILE_USAGE_READ_METHOD,
  resolveMobileUsageCapability,
} from '../src/features/usage/realGatewayClient';
import {
  GatewayUsageSession,
  resolveUsageGatewayEntry,
} from '../src/features/usage/useGatewayUsage';
import { MobileUsageController } from '../src/features/usage/usageController';
import { INITIAL_MOBILE_USAGE_STATE } from '../src/features/usage/types';
import {
  isUnsafeMobileUsageText,
  parseSafeMobileUsageText,
} from '../src/features/usage/usageTextSafety';
import type {
  MobileUsageGatewayClient,
  MobileUsageOverview,
  MobileUsageRange,
} from '../src/features/usage/types';
import { demoRuntime } from '../src/demo/runtime';
import { demoRuntime as productionDemoRuntime } from '../src/demo/productionRuntime';
import {
  FakeClock,
  FakeE2eeFactory,
  FakeNativeSecurityAdapter,
  FakeProtocolFactory,
  FakeRelayDialer,
  FakeScheduler,
  NOW,
  READY_PROTOCOL,
  approvedRecord,
  controllerFor,
} from './connect-test-helpers';
import type { ApprovedGatewayRecord } from '../src/features/connect/types';

const USAGE_CAPABILITIES = Object.freeze([
  {
    id: 'core.usage',
    revision: 1,
    support: 'supported' as const,
    methods: [
      { name: MOBILE_USAGE_READ_METHOD, revision: 1, safety: 'read' as const },
    ],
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

function controlledOverview(range: MobileUsageRange): MobileUsageOverview {
  return {
    range,
    generatedAt: NOW,
    totals: {
      sessionsCount: 2,
      turnCount: 4,
      inputTokens: 150_000,
      cachedInputTokens: 50_000,
      cacheWriteTokens: 0,
      outputTokens: 20_000,
      reasoningTokens: 0,
      totalTokens: 170_000,
      cacheHitRate: 0.25,
      nativeCostUsd: 1.25,
      estimatedCostUsd: 0,
      totalKnownCostUsd: 1.25,
      unpricedTokens: 50_000,
      unpricedSessions: 1,
    },
    byModel: [
      {
        model: 'gpt-5.2',
        provider: 'codex',
        sessionsCount: 1,
        totalTokens: 120_000,
        inputTokens: 100_000,
        cachedInputTokens: 40_000,
        cacheWriteTokens: 0,
        outputTokens: 20_000,
        reasoningTokens: 0,
        cacheHitRate: 0.25,
        nativeCostUsd: 1.25,
        estimatedCostUsd: 0,
        totalKnownCostUsd: 1.25,
        costSource: 'native',
      },
      {
        model: 'future-model',
        provider: 'delegation',
        sessionsCount: 1,
        totalTokens: 50_000,
        inputTokens: 50_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheHitRate: 0,
        nativeCostUsd: 0,
        estimatedCostUsd: 0,
        totalKnownCostUsd: 0,
        costSource: 'unpriced',
      },
    ],
    byProvider: [
      {
        provider: 'codex',
        billingMode: 'subscription',
        sessionsCount: 1,
        totalTokens: 120_000,
        cacheHitRate: 0.25,
        nativeCostUsd: 1.25,
        estimatedCostUsd: 0,
        totalKnownCostUsd: 1.25,
        unpricedTokens: 0,
        unpricedSessions: 0,
      },
      {
        provider: 'delegation',
        billingMode: 'api',
        sessionsCount: 1,
        totalTokens: 50_000,
        cacheHitRate: 0,
        nativeCostUsd: 0,
        estimatedCostUsd: 0,
        totalKnownCostUsd: 0,
        unpricedTokens: 50_000,
        unpricedSessions: 1,
      },
    ],
    byCost: {
      nativeUsd: 1.25,
      estimatedApiUsd: 0,
      estimatedSubscriptionUsd: 0,
      totalKnownUsd: 1.25,
      unpricedTokens: 50_000,
      unpricedSessions: 1,
    },
    quotas: [
      {
        source: 'native-rate-limit',
        hostId: 'host-controlled',
        hostName: 'Controlled Host',
        provider: 'codex',
        limitId: 'codex',
        limitName: 'Codex',
        planType: 'plus',
        primary: {
          usedPercent: 30,
          remainingPercent: 70,
          windowMinutes: 300,
          resetsAt: NOW + 3_600_000,
        },
        secondary: null,
        credits: null,
        spendControlReached: false,
        sampledAt: NOW - 1_000,
      },
    ],
    budgets: [
      {
        source: 'user-budget',
        scope: 'global',
        monthUtc: '2026-12',
        billingMode: 'api',
        monthlyUsdLimit: null,
        monthlyTokenLimit: null,
        warnThresholdPercent: 80,
        usedUsd: 0,
        remainingUsd: null,
        usdUsedPercent: null,
        usedTokens: 0,
        remainingTokens: null,
        tokenUsedPercent: null,
        status: 'unconfigured',
      },
    ],
    syncMeta: {
      lastSyncedAt: NOW - 60_000,
      hostsSynced: 1,
      hostsTotal: 1,
      stale: false,
    },
    truncatedArrays: [],
  };
}

function emptyOverview(range: MobileUsageRange): MobileUsageOverview {
  const base = controlledOverview(range);
  return {
    ...base,
    totals: {
      ...base.totals,
      sessionsCount: 0,
      turnCount: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheHitRate: null,
      nativeCostUsd: 0,
      estimatedCostUsd: 0,
      totalKnownCostUsd: 0,
      unpricedTokens: 0,
      unpricedSessions: 0,
    },
    byModel: [],
    byProvider: [],
    byCost: {
      nativeUsd: 0,
      estimatedApiUsd: 0,
      estimatedSubscriptionUsd: 0,
      totalKnownUsd: 0,
      unpricedTokens: 0,
      unpricedSessions: 0,
    },
    quotas: [],
    syncMeta: {
      lastSyncedAt: null,
      hostsSynced: 0,
      hostsTotal: 0,
      stale: true,
    },
    truncatedArrays: [],
  };
}

async function isolatedGateway(capabilities: readonly CapabilityInput[] = USAGE_CAPABILITIES) {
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
  return { controller, protocol, projection, source };
}

test('real usage client uses the negotiated Gateway handle and drives MobileUsageController', async () => {
  const stack = await isolatedGateway();
  stack.protocol.requestHandler = (request) => {
    assert.equal(request.method, MOBILE_USAGE_READ_METHOD);
    const range = request.params.range as MobileUsageRange;
    return controlledOverview(range);
  };
  assert.equal(stack.source.mode, 'real-ready');
  if (stack.source.mode !== 'real-ready') return;
  const resolution = resolveUsageGatewayEntry(stack.source, true);
  assert.equal(resolution.kind, 'client');
  if (resolution.kind !== 'client') return;
  assert.equal(resolution.fixtureControls, false);
  assert.deepEqual(Object.keys(resolution.client), ['readOverview']);
  assert.equal('sync' in resolution.client, false);

  const controller = new MobileUsageController(resolution.client);
  await controller.load('7d');
  const state = controller.getState();
  assert.equal(state.phase, 'ready');
  assert.equal(state.range, '7d');
  assert.equal(state.errorCode, null);
  assert.equal(state.cached, false);
  assert.equal(state.summary?.totals.totalTokens, 170_000);
  assert.equal(state.summary?.cost.nativeUsd, 1.25);
  assert.equal(state.summary?.cost.unpricedSessions, 1);
  assert.deepEqual([...state.summary!.unpricedModels], ['future-model']);
  assert.equal(state.summary?.quotas[0]?.hostLabel, 'Controlled Host');
  assert.deepEqual(
    stack.protocol.requests.map((request) => [
      request.method,
      request.params,
    ]),
    [[MOBILE_USAGE_READ_METHOD, { range: '7d' }]],
  );
  await controller.load('30d');
  assert.equal(controller.getState().range, '30d');
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(stack.protocol.requests.at(-1)?.params, { range: '30d' });
  await controller.dispose();
  await stack.controller.dispose();
});

test('real usage client keeps empty, invalid, offline, permission, unsupported, unknown, and error distinct', async () => {
  const stack = await isolatedGateway();
  assert.equal(stack.source.mode, 'real-ready');
  if (stack.source.mode !== 'real-ready') return;
  const client = createRealUsageGatewayClient(stack.source);

  stack.protocol.requestHandler = (request) =>
    emptyOverview(request.params.range as MobileUsageRange);
  const empty = new MobileUsageController(client);
  await empty.load('7d');
  assert.equal(empty.getState().phase, 'empty');
  assert.equal(empty.getState().errorCode, null);
  assert.equal(empty.getState().summary?.isEmpty, true);
  await empty.dispose();

  stack.protocol.requestHandler = () => ({ range: '7d' });
  const invalid = new MobileUsageController(client);
  await invalid.load('7d');
  assert.equal(invalid.getState().phase, 'error');
  assert.equal(invalid.getState().errorCode, 'usage_invalid');
  assert.equal(invalid.getState().summary, null);
  await invalid.dispose();

  stack.protocol.requestHandler = (request) =>
    controlledOverview(request.params.range === '7d' ? '30d' : '7d');
  const mismatched = new MobileUsageController(client);
  await mismatched.load('7d');
  assert.equal(mismatched.getState().phase, 'error');
  assert.equal(mismatched.getState().errorCode, 'usage_invalid');
  await mismatched.dispose();

  stack.protocol.requestHandler = () => {
    throw new ProtocolAdapterError('protocol_failed', {
      protocolCode: 'forbidden',
      safeToRetrySameOperation: false,
    });
  };
  const denied = new MobileUsageController(client);
  await denied.load('7d');
  assert.equal(denied.getState().phase, 'permission-denied');
  assert.equal(denied.getState().errorCode, 'usage_permission_denied');
  await denied.dispose();

  stack.protocol.requestHandler = () => {
    throw new ProtocolAdapterError('protocol_failed', {
      protocolCode: 'unsupported_capability',
      safeToRetrySameOperation: false,
    });
  };
  const unsupported = new MobileUsageController(client);
  await unsupported.load('7d');
  assert.equal(unsupported.getState().phase, 'unsupported');
  assert.equal(unsupported.getState().errorCode, 'usage_unsupported');
  await unsupported.dispose();

  stack.protocol.requestHandler = () => {
    throw new Error('opaque controlled failure');
  };
  const unknown = new MobileUsageController(client);
  await unknown.load('7d');
  assert.equal(unknown.getState().phase, 'error');
  assert.equal(unknown.getState().errorCode, 'usage_unknown');
  assert.equal(unknown.getState().summary, null);
  await unknown.dispose();

  stack.protocol.requestHandler = () => {
    throw new ProtocolAdapterError('protocol_failed', {
      protocolCode: 'internal_error',
      safeToRetrySameOperation: false,
    });
  };
  const genericError = new MobileUsageController(client);
  await genericError.load('7d');
  assert.equal(genericError.getState().phase, 'error');
  assert.equal(genericError.getState().errorCode, 'usage_unavailable');
  assert.equal(genericError.getState().summary, null);
  await genericError.dispose();

  stack.protocol.requestHandler = (request) =>
    controlledOverview(request.params.range as MobileUsageRange);
  const stale = new MobileUsageController(client);
  await stale.load('7d');
  assert.equal(stale.getState().phase, 'ready');
  const confirmed = stale.getState().summary;
  stack.protocol.requestHandler = () => {
    throw new ProtocolAdapterError('protocol_failed', {
      protocolCode: 'transport_unavailable',
      safeToRetrySameOperation: true,
    });
  };
  await stale.refresh();
  assert.equal(stale.getState().phase, 'stale');
  assert.equal(stale.getState().errorCode, 'usage_offline');
  assert.equal(stale.getState().cached, true);
  assert.equal(stale.getState().summary, confirmed);
  await stale.dispose();

  await stack.controller.disconnect();
  const offlineSource = deriveGatewaySource(
    stack.projection(stack.controller.getState()),
    {
      request: () => Promise.reject(new Error('must not be called offline')),
      openStream: () => Promise.reject(new Error('must not be called offline')),
    },
  );
  assert.equal(offlineSource.mode, 'real-not-ready');
  if (offlineSource.mode === 'real-not-ready') {
    assert.equal(offlineSource.reason, 'offline');
  }
  assert.equal(classifyProductionEntryCondition(offlineSource, false), 'offline');
  const offlineResolution = resolveUsageGatewayEntry(offlineSource, true);
  assert.deepEqual(offlineResolution, { kind: 'unavailable', condition: 'offline' });
  await stack.controller.dispose();
});

test('real usage client maps revoked, auth-rejected, incompatible, and deadline errors distinctly', async () => {
  const cases: Array<{
    readonly error: ProtocolAdapterError;
    readonly phase: string;
    readonly errorCode: string;
  }> = [
    {
      error: new ProtocolAdapterError('authorization_revoked', {
        protocolCode: 'authorization_revoked',
        safeToRetrySameOperation: false,
      }),
      phase: 'revoked',
      errorCode: 'usage_revoked',
    },
    {
      error: new ProtocolAdapterError('protocol_auth_rejected', {
        protocolCode: 'unauthenticated',
        safeToRetrySameOperation: false,
      }),
      phase: 'auth-rejected',
      errorCode: 'usage_auth_rejected',
    },
    {
      error: new ProtocolAdapterError('protocol_incompatible', {
        protocolCode: 'protocol_incompatible',
        safeToRetrySameOperation: false,
      }),
      phase: 'incompatible',
      errorCode: 'usage_incompatible',
    },
    {
      error: new ProtocolAdapterError('protocol_failed', {
        protocolCode: 'deadline_exceeded',
        safeToRetrySameOperation: true,
      }),
      phase: 'timeout',
      errorCode: 'usage_timeout',
    },
  ];
  for (const entry of cases) {
    const stack = await isolatedGateway();
    assert.equal(stack.source.mode, 'real-ready');
    if (stack.source.mode !== 'real-ready') return;
    stack.protocol.requestHandler = () => {
      throw entry.error;
    };
    const client = createRealUsageGatewayClient(stack.source);
    const controller = new MobileUsageController(client);
    await controller.load('7d');
    assert.equal(controller.getState().phase, entry.phase);
    assert.equal(controller.getState().errorCode, entry.errorCode);
    assert.equal(controller.getState().summary, null);
    await controller.dispose();
    await stack.controller.dispose();
  }
});

test('GatewayUsageSession fences out-of-order loads and stops after dispose', async () => {
  const pending = new Map<MobileUsageRange, (value: unknown) => void>();
  let calls = 0;
  const client: MobileUsageGatewayClient = {
    readOverview(input) {
      calls += 1;
      return new Promise<unknown>((resolve) => {
        pending.set(input.range, resolve);
      });
    },
  };
  const session = new GatewayUsageSession(client, '7d');
  const phases: string[] = [];
  const unsubscribe = session.subscribe((state) => phases.push(state.phase));
  assert.equal(session.getState().phase, 'idle');
  assert.equal(session.getState().range, '7d');
  const first = session.start();
  assert.equal(session.getState().phase, 'loading');
  const second = session.load('30d');
  assert.equal(session.getState().range, '30d');
  assert.equal(calls, 2);
  pending.get('30d')!(controlledOverview('30d'));
  await second;
  assert.equal(session.getState().phase, 'ready');
  assert.equal(session.getState().range, '30d');
  pending.get('7d')!(controlledOverview('7d'));
  await first;
  assert.equal(session.getState().phase, 'ready');
  assert.equal(session.getState().range, '30d');
  assert.ok(phases.includes('loading') && phases.includes('ready'));

  const late = session.load('today');
  await session.dispose();
  assert.equal(session.getState().phase, 'disposed');
  pending.get('today')!(controlledOverview('today'));
  await late;
  assert.equal(session.getState().phase, 'disposed');
  const callsBefore = calls;
  await session.load('7d');
  assert.equal(calls, callsBefore);
  unsubscribe();
});

test('usage capability negotiation keeps missing, unknown, unsupported, unauthorized, and incompatible explicit', async () => {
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
        errorCode: 'usage_unsupported',
      },
    },
    {
      capabilities: [
        {
          id: 'core.usage',
          revision: 1,
          support: 'supported',
          methods: [],
        },
      ],
      expected: {
        kind: 'client',
        phase: 'permission-denied',
        errorCode: 'usage_permission_denied',
      },
    },
    {
      capabilities: [{ id: 'core.usage', revision: 1, support: 'unknown', methods: [] }],
      expected: { kind: 'unavailable', condition: 'unknown' },
    },
    {
      capabilities: [{ id: 'core.usage', revision: 1, support: 'unsupported', methods: [] }],
      expected: {
        kind: 'client',
        phase: 'unsupported',
        errorCode: 'usage_unsupported',
      },
    },
    {
      capabilities: [
        {
          id: 'core.usage',
          revision: 2,
          support: 'supported',
          methods: [
            { name: MOBILE_USAGE_READ_METHOD, revision: 1, safety: 'read' },
          ],
        },
      ],
      expected: { kind: 'unavailable', condition: 'incompatible' },
    },
    {
      capabilities: [
        {
          id: 'core.usage',
          revision: 1,
          support: 'supported',
          methods: [
            { name: MOBILE_USAGE_READ_METHOD, revision: 1, safety: 'stream' },
          ],
        },
      ],
      expected: { kind: 'unavailable', condition: 'incompatible' },
    },
  ];

  for (const entry of cases) {
    const negotiated = resolveMobileUsageCapability(entry.capabilities);
    if (entry.expected.kind === 'unavailable') {
      assert.equal(negotiated.ok, false);
    } else if (entry.expected.phase === 'unsupported') {
      assert.equal(negotiated.ok, false);
      if (!negotiated.ok) assert.equal(negotiated.reason, 'unsupported');
    } else {
      assert.equal(negotiated.ok, false);
      if (!negotiated.ok) assert.equal(negotiated.reason, 'permission-denied');
    }
    const source = { ...stack.source, capabilities: entry.capabilities };
    const resolution = resolveUsageGatewayEntry(source, true);
    assert.equal(resolution.kind, entry.expected.kind, JSON.stringify(entry.capabilities));
    if (entry.expected.kind === 'unavailable') {
      if (resolution.kind === 'unavailable') {
        assert.equal(resolution.condition, entry.expected.condition);
      }
      continue;
    }
    if (resolution.kind !== 'client') continue;
    assert.equal(resolution.fixtureControls, false);
    const controller = new MobileUsageController(resolution.client);
    await controller.load('7d');
    assert.equal(controller.getState().phase, entry.expected.phase);
    assert.equal(controller.getState().errorCode, entry.expected.errorCode);
    assert.equal(controller.getState().summary, null);
    await controller.dispose();
  }

  assert.equal(resolveUsageGatewayEntry({ mode: 'demo' }, true).kind, 'unavailable');
  assert.deepEqual(resolveUsageGatewayEntry({ mode: 'demo' }, true), {
    kind: 'unavailable',
    condition: 'demo-disabled',
  });
  assert.deepEqual(resolveUsageGatewayEntry(null, true), {
    kind: 'unavailable',
    condition: 'error',
  });
  const demo = productionDemoRuntime.useDemoUsage(true, 'ready');
  assert.equal(demo.controller, null);
  assert.equal(demo.state.phase, INITIAL_MOBILE_USAGE_STATE.phase);
  assert.equal(demo.state.range, INITIAL_MOBILE_USAGE_STATE.range);
  assert.equal(await demo.reload(), undefined);
  await stack.controller.dispose();
});

test('explicit demo build usage remains available without entering real Gateway mode', () => {
  assert.equal(demoRuntime.available, true);
  assert.equal(typeof demoRuntime.useDemoUsage, 'function');
  assert.equal(productionDemoRuntime.available, false);
  const inert = productionDemoRuntime.useDemoUsage(true, 'ready');
  assert.equal(inert.controller, null);
  assert.equal(inert.state.phase, 'idle');
  const source: GatewaySource = {
    mode: 'demo',
    gateway: null,
    deviceId: null,
    capabilities: [],
    cacheScope: { kind: 'do-not-persist', readOnly: true },
    instanceMarker: 'demo',
    subscribeInvalidation: () => () => undefined,
  };
  assert.equal(classifyProductionEntryCondition(source, true), 'demo');
  assert.equal(classifyProductionEntryCondition(source, false), 'demo-disabled');
  assert.equal(resolveUsageGatewayEntry(source, false).kind, 'unavailable');
});

test('usageTextSafety lockstep rejects obfuscated IPv4, extra secrets, and dotfile paths', () => {
  const blocked = [
    '0177.0.0.1',
    '00177.0.0.1',
    '0x7f.0.0.1',
    '0x7f.0x00.0x00.0x01',
    '0X7F.0X00.0X00.0X01',
    '010.0.0.1',
    'AIza1234567890abcdef1234',
    'gsk_1234567890abcdef1234',
    'xai-1234567890abcdef1234',
    'ASIA1234567890ABCDEF',
    'ABIA1234567890ABCDEF',
    'ACCA1234567890ABCDEF',
    'glpat-12345678',
    'hf_1234567890abcdef',
    'npm_1234567890abcdef',
    'pypi-1234567890abcdef',
    '.ssh/id_ed25519',
    '.git/config',
    'foo/.env',
    '.aws/credentials',
    '/.env',
    '.env/local',
  ];
  for (const sample of blocked) {
    assert.equal(parseSafeMobileUsageText(sample, 160), null, sample);
    assert.equal(isUnsafeMobileUsageText(sample), true, sample);
  }
  const allowed = [
    'openai/gpt-4.1',
    'anthropic/claude-3.7-sonnet',
    'gemini-2.5-pro',
    'gpt-4.1-mini',
  ];
  for (const sample of allowed) {
    assert.equal(parseSafeMobileUsageText(sample, 160), sample, sample);
    assert.equal(isUnsafeMobileUsageText(sample), false, sample);
  }
});
