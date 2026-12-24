import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  minimalPairingGrants,
  minimalReadOnlyGrants,
} from '../src/features/connect/bootstrap';
import { reduceConnectionState, initialConnectionState } from '../src/features/connect/connectionState';
import {
  deriveGatewaySource,
  offlinePartitionForGatewaySource,
  type GatewaySource,
} from '../src/features/connect/gatewaySource';
import { MOBILE_PRODUCTION_ENTRY_MATRIX } from '../src/features/connect/productionEntryMatrix';
import { createMobileGatewaySource } from '../src/features/session/connectGatewaySource';
import { createRunsGatewaySource } from '../src/features/runs/connectGatewaySource';
import { resolveInboxGatewayClient } from '../src/features/inbox/useGatewayInbox';
import { InboxController, MemoryInboxRecoveryStore } from '../src/features/inbox/inboxController';
import { ComposerPendingJournal } from '../src/features/composer/composerPendingJournal';
import { INITIAL_COMPOSER_STATE, type ComposerState } from '../src/features/composer/types';
import { MobileComposeController } from '../src/features/compose/composeController';
import { createComposePendingJournal } from '../src/features/compose/composePendingJournal';
import { resolveComposeGatewayEntry } from '../src/features/compose/useGatewayCompose';
import { createDirectAssistantClient } from '../src/features/models/createDirectAssistantClient';
import { DirectAssistantSession } from '../src/features/models/directAssistantSession';
import {
  clearsRecoveryCacheOnInvalidation,
  createOperationRecoveryJournal,
} from '../src/features/recovery';
import { resolveTemplatesGatewayEntry } from '../src/features/templates/useGatewayTemplates';
import { resolveUsageGatewayEntry } from '../src/features/usage/useGatewayUsage';
import { resolveServicesGatewayEntry } from '../src/features/services/useGatewayServices';
import { resolveDiagnosticsGatewayEntry } from '../src/features/diagnostics/useGatewayDiagnostics';
import { demoRuntime as productionDemoRuntime } from '../src/demo/productionRuntime';
import {
  SshDirectClient,
  SshDirectClientError,
  SSH_DIRECT_LOOPBACK_HOST,
  SSH_DIRECT_MAX_CONNECTIONS,
  SSH_DIRECT_POLICY_VERSION,
  SSH_DIRECT_ROUTE_VERSION,
  buildSshDirectNativeRequest,
  formatSshAuthorizedKeysLine,
  normalizeLocalSshGatewayUrl,
  type SshDirectNativeAdapter,
  type SshDirectNativeTunnel,
  type SshDirectPolicy,
} from '../src/transport/ssh';
import { approvedRecord, FakeClock, FakeNativeSecurityAdapter, NOW } from './connect-test-helpers';
import { InMemoryConnectionMetadataStore } from '../src/features/connect/connectionStore';
import type { SecureKeyValueStore } from '../src/security/secureKeyValueStore';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(testDir, '..');
const require = createRequire(import.meta.url);
const demoPreviewFlag = require('../config/demoPreviewFlag.cjs') as {
  resolveDemoPreviewEnabled(value: unknown): boolean;
};

const GATEWAY_ID = 'gw:v1:42000000-0000-4000-8000-000000000001';
const DEVICE_ID = 'dev:v1:42000000-0000-4000-8000-000000000002';
const USER_SCOPE = `usr:v1:${'a'.repeat(64)}`;
const OP_1 = '42000000-0000-4000-8000-000000000101';
const OP_2 = '42000000-0000-4000-8000-000000000102';
const CREDENTIAL_HANDLE = 'sshkey:v1:42000000-0000-4000-8000-000000000201';
const ROUTE_HANDLE = 'sshroute:v1:42000000-0000-4000-8000-000000000202';
const SSH_FP = 'SHA256:8WlAcFJJ8fKZfQAL0xk7qLC3o1VnLdZcB4g8xGJuj0A';
const CANARY_PEM = '-----BEGIN OPENSSH PRIVATE KEY-----audit-canary-420';
const CANARY_PROMPT = 'AUDIT_CANARY_MOBILE_PROMPT_420';
const CANARY_IP_V4 = '203.0.113.42';

function memoryStorage(): SecureKeyValueStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    async getItem(key) {
      return values.get(key) ?? null;
    },
    async setItem(key, value) {
      values.set(key, value);
    },
    async deleteItem(key) {
      values.delete(key);
    },
  };
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function validSshPolicy(overrides: Partial<SshDirectPolicy['descriptor']> = {}): SshDirectPolicy {
  const mobileProtocolPort = overrides.mobileProtocolPort ?? 18_443;
  const host = overrides.host ?? CANARY_IP_V4;
  const port = overrides.port ?? 22_222;
  const username = overrides.username ?? 'sovrel-mobile-audit';
  return {
    version: SSH_DIRECT_POLICY_VERSION,
    descriptor: {
      version: SSH_DIRECT_ROUTE_VERSION,
      host,
      port,
      username,
      hostKeyAlgorithm: overrides.hostKeyAlgorithm ?? 'ssh-ed25519',
      hostKeyFingerprint: overrides.hostKeyFingerprint ?? SSH_FP,
      mobileProtocolPort,
      forward: overrides.forward ?? {
        mode: 'direct-tcpip-fixed',
        destinationHost: SSH_DIRECT_LOOPBACK_HOST,
        destinationPort: mobileProtocolPort,
        maxConnections: SSH_DIRECT_MAX_CONNECTIONS,
      },
    },
    evidence: {
      version: 'windows-openssh-restrictions-v1',
      opensshVersion: 'OpenSSH_for_Windows_9.5p2, LibreSSL 3.8.2',
      accountKind: 'dedicated-non-admin',
      binding: {
        version: 'ssh-direct-restriction-binding-v1',
        sshEndpointHost: host,
        sshEndpointPort: port,
        sshUsername: username,
        mobileProtocolPort,
      },
      evidenceDigest: '0'.repeat(64),
      verifiedAt: NOW,
      restrictionsVerified: true,
    },
  };
}

test('minimal pairing grants exclude sessions.create and all high-risk capabilities', () => {
  const readOnly = minimalReadOnlyGrants(GATEWAY_ID);
  const pairing = minimalPairingGrants(GATEWAY_ID);
  const forbidden = new Set([
    'sessions.create',
    'sessions.send',
    'sessions.interrupt',
    'approvals.decide',
    'user_input.respond',
    'tasks.cancel',
    'files.upload',
    'files.write',
    'terminal.attach',
    'worktrees.manage',
    'settings.write',
  ]);
  for (const grant of readOnly) {
    assert.equal(forbidden.has(grant.capability), false, grant.capability);
    assert.equal(grant.constraints?.readOnly, true);
  }
  for (const grant of pairing) {
    assert.equal(forbidden.has(grant.capability), false, grant.capability);
  }
  assert.equal(readOnly.some((g) => g.capability === 'models.chat'), false);
  assert.equal(pairing.some((g) => g.capability === 'models.chat'), true);
});

test('production entry matrix keeps SOVREL_MOBILE_DEMO_PREVIEW default off and zero fixture fallback on all 14 Gateway entries', async () => {
  assert.equal(demoPreviewFlag.resolveDemoPreviewEnabled(undefined), false);
  assert.equal(demoPreviewFlag.resolveDemoPreviewEnabled(''), false);
  assert.throws(() => demoPreviewFlag.resolveDemoPreviewEnabled('true'));
  assert.equal(productionDemoRuntime.available, false);

  const gatewayEntries = MOBILE_PRODUCTION_ENTRY_MATRIX.filter(
    (row) => row.productionBackend === 'gateway',
  );
  assert.equal(gatewayEntries.length, 14);

  const demoSource: GatewaySource = {
    mode: 'demo',
    gateway: null,
    deviceId: null,
    capabilities: [],
    cacheScope: { kind: 'do-not-persist', readOnly: true },
    instanceMarker: 'demo',
    subscribeInvalidation: () => () => undefined,
  };
  assert.equal(
    createMobileGatewaySource(demoSource, 'ready', {
      createDemoSource: productionDemoRuntime.createGatewaySource,
    }).state,
    'not-ready',
  );
  assert.equal(
    createRunsGatewaySource(demoSource, 'ready', productionDemoRuntime.createRunsSource).state,
    'not-ready',
  );
  await assert.rejects(() =>
    resolveInboxGatewayClient(demoSource, 'ready', productionDemoRuntime.createInboxGateway).list({
      now: NOW,
    }),
  );
  assert.equal(
    createDirectAssistantClient(demoSource, {
      createDemo: () => productionDemoRuntime.createDirectAssistantClient(),
    }),
    null,
  );
  assert.equal(resolveComposeGatewayEntry(demoSource, true).kind, 'unavailable');
  assert.equal(resolveUsageGatewayEntry(demoSource, true).kind, 'unavailable');
  assert.equal(resolveTemplatesGatewayEntry(demoSource, true).kind, 'unavailable');
  assert.equal(resolveServicesGatewayEntry(demoSource, true).kind, 'unavailable');
  assert.equal(resolveDiagnosticsGatewayEntry(demoSource, true).kind, 'unavailable');
});

test('write-fence and #453 outcome_unknown persist and hydrate without auto-replay across Composer, Inbox, Compose, and Direct Assistant', async () => {
  const storage = memoryStorage();
  const scope = { gatewayId: GATEWAY_ID, deviceId: DEVICE_ID, userScope: USER_SCOPE };

  // Composer pending journal hydrates unknown write and blocks silent overwrite.
  let composerState: ComposerState = {
    ...INITIAL_COMPOSER_STATE,
    phase: 'ready',
    draft: CANARY_PROMPT,
  };
  const persistedOps = new Map<string, { operationId: string; method: 'sessions.send'; target: string; fingerprint: string }>();
  const composerJournal = new ComposerPendingJournal(
    {
      describe: async () => {
        throw new Error('unused');
      },
      send: async () => {
        throw new Error('must_not_replay');
      },
      interrupt: async () => {
        throw new Error('must_not_replay');
      },
      resolveOperation: async ({ operationId }: { operationId: string }) => ({
        operationId,
        state: 'outcome_unknown',
        errorCode: 'operation_outcome_unknown',
      }),
    } as never,
    {
      load: async () => ({
        unknownOperationIds: [...persistedOps.keys()],
        pendingOperations: [...persistedOps.values()],
      }),
      beginPending: async (entry) => {
        persistedOps.set(entry.operationId, entry as never);
      },
      settlePending: async (id) => {
        persistedOps.delete(id);
      },
      record: async () => undefined,
    },
    {
      getState: () => composerState,
      setState: (next) => {
        composerState = next;
      },
      rejectedErrorCode: () => 'send_rejected',
    },
  );
  assert.equal(await composerJournal.begin('send', OP_1, 'sess:v1:audit', { text: CANARY_PROMPT }), true);
  await composerJournal.restore();
  assert.equal(composerState.operation.state, 'outcome_unknown');
  assert.ok(composerState.unknownOperationIds.includes(OP_1));
  await composerJournal.reconcile();
  assert.equal(composerState.operation.state, 'outcome_unknown');

  // Inbox persists outcome_unknown guard and prevents duplicate submission.
  let inboxSubmitCalls = 0;
  const inboxRecovery = new MemoryInboxRecoveryStore();
  const inbox = new InboxController({
    client: {
      list: async () => ({
        items: [
          {
            id: 'item-audit-420',
            kind: 'approval',
            title: 'Audit approval',
            summary: 'Check',
            sessionId: null,
            workspaceLabel: 'ws',
            hostLabel: 'host',
            createdAt: NOW - 1_000,
            expiresAt: NOW + 60_000,
            severity: 'warning',
            allowedActions: ['approve', 'deny'],
            requiresConfirmation: false,
            revision: 1,
            status: 'open',
            form: [],
          },
        ],
        authoritative: true,
      }),
      submit: async (input) => {
        inboxSubmitCalls += 1;
        return {
          operationId: input.operationId,
          itemId: input.itemId,
          revision: input.expectedRevision,
          status: 'outcome_unknown',
        };
      },
    },
    recovery: inboxRecovery,
    now: () => NOW,
  });
  await inbox.load();
  await inbox.submit({ operationId: OP_1, itemId: 'item-audit-420', expectedRevision: 1, action: 'approve', values: {} });
  const blockedInbox = await inbox.submit({
    operationId: OP_2,
    itemId: 'item-audit-420',
    expectedRevision: 1,
    action: 'approve',
    values: {},
  });
  assert.equal(blockedInbox.reason, 'item_not_open');
  assert.equal(inboxSubmitCalls, 1);
  await inbox.dispose();

  // Compose hydrates durable outcome_unknown lock without auto-replay.
  let composeCalls = 0;
  const makeComposeJournal = () =>
    createComposePendingJournal(createOperationRecoveryJournal(scope, { storage }));
  const composeClient = {
    writeAccess: { canCreate: true, reason: 'ready' as const },
    readTargets: async () => ({
      hosts: [{ id: 'h-1', label: 'H', status: 'online' as const, providers: [{ id: 'codex' as const, createSupport: 'supported' as const, imageInput: false }] }],
      workspaces: [{ id: 'ws-1', hostId: 'h-1', label: 'ws', verificationState: 'verified' as const, creatable: true }],
      assistants: [],
      truncated: false,
    }),
    createSession: async () => {
      composeCalls += 1;
      return { state: 'outcome_unknown' as const, errorCode: 'timeout' };
    },
    resolveOperation: async ({ operationId }: { operationId: string }) => ({ operationId, state: 'outcome_unknown' as const }),
  };
  const composeA = new MobileComposeController(composeClient, {
    pendingJournal: makeComposeJournal(),
    createOperationId: () => OP_1,
  });
  await composeA.load();
  composeA.selectWorkspace('ws-1');
  composeA.selectProvider('codex');
  assert.equal((await composeA.submit()).kind, 'outcome_unknown');
  assert.equal(composeCalls, 1);
  await composeA.dispose();
  const composeB = new MobileComposeController(composeClient, {
    pendingJournal: makeComposeJournal(),
    createOperationId: () => OP_2,
  });
  await composeB.load();
  assert.equal(composeB.getState().phase, 'outcome_unknown');
  assert.equal((await composeB.submit()).kind, 'blocked');
  assert.equal(composeCalls, 1);
  await composeB.dispose();

  // Direct Assistant persists only metadata (never prompt content) and never replays after restart.
  const assistantStorage = memoryStorage();
  let modelDispatches = 0;
  const makeHandle = () => ({
    connected: true,
    setSource() {},
    clearSource() {},
    getCatalog: async () => ({
      models: [
        {
          key: 'ep::m',
          endpointId: 'ep',
          modelId: 'm',
          displayName: 'M',
          protocol: 'openai-compatible-chat' as const,
          available: true,
          streaming: 'supported' as const,
          toolCalling: 'unknown' as const,
          imageInput: 'unknown' as const,
        },
      ],
      assistants: [],
    }),
    preparePrompt: async () => undefined,
    createChat: async () => ({ chatId: 'chat:v1:42000000-0000-4000-8000-000000000301' }),
    dispatchSend: async () => {
      modelDispatches += 1;
      throw new Error('dropped');
    },
    stream: async () => ({ close: async () => undefined }),
    cancel: async () => undefined,
    recover: async () => {
      throw new Error('unused');
    },
    resolveOperation: async ({ operationId }: { operationId: string }) => ({
      operationId,
      state: 'outcome_unknown' as const,
      resultRef: null,
      errorCode: 'operation_outcome_unknown',
    }),
  });
  const ready: GatewaySource = {
    mode: 'real-ready',
    gateway: { id: GATEWAY_ID, displayName: 'Audit GW', keyFingerprint: 'e'.repeat(64) },
    deviceId: DEVICE_ID,
    connection: {
      gatewayId: GATEWAY_ID,
      deviceId: DEVICE_ID,
      connectionId: 'conn-1',
      connectionEpoch: 'ep-1',
      capabilitySetDigest: 'c'.repeat(64),
      userScope: USER_SCOPE,
      protocolVersion: 1,
      gatewayVersion: '0.1.73-audit',
      routeKind: 'relay',
      authenticatedAt: NOW,
    },
    capabilities: [],
    cacheScope: {
      kind: 'trusted-read-only',
      gatewayId: GATEWAY_ID,
      deviceId: DEVICE_ID,
      connectionEpoch: 'ep-1',
      userScope: USER_SCOPE,
      readOnly: true,
    },
    instanceMarker: 'gw-audit/dev-audit/conn-1',
    subscribeInvalidation: () => () => undefined,
    request: async () => ({}),
    openStream: async () => {
      throw new Error('unused');
    },
  };
  const session = new DirectAssistantSession({
    createReal: () => makeHandle(),
    createJournal: (s) => createOperationRecoveryJournal(s, { storage: assistantStorage }),
  });
  const modelCtrl = session.sync(ready);
  assert.ok(modelCtrl);
  await new Promise<void>((resolve) => setTimeout(resolve, 15));
  assert.equal(await modelCtrl.send({ operationId: OP_1, content: CANARY_PROMPT }), false);
  assert.equal(modelDispatches, 1);
  assert.equal([...assistantStorage.values.values()].join('\n').includes(CANARY_PROMPT), false);
  assert.equal(await modelCtrl.send({ operationId: OP_1, content: CANARY_PROMPT }), false);
  assert.equal(modelDispatches, 1);
  session.dispose();
});

test('missing/invalid userScope forces do-not-persist and revoked/auth-rejected states clear sensitive scope', async () => {
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  const store = new InMemoryConnectionMetadataStore();
  const record = await approvedRecord(security, store, clock.now);
  for (const badScope of [undefined, 'plain-user-id', 'usr:v1:not-hex']) {
    const derived = deriveGatewaySource(
      {
        recordsLoaded: true,
        metadataStorageState: 'ready',
        selectedRecord: record,
        connection: {
          ...initialConnectionState,
          phase: 'ready',
          stage: 'ready',
          hasApprovedGateway: true,
          authenticated: true,
          gateway: record.gateway,
          deviceId: record.deviceId,
          connectionId: 'conn-audit',
          connectionEpoch: 'ep-audit',
          capabilitySetDigest: record.capabilitySetDigest,
          userScope: badScope,
          protocolVersion: 1,
          route: record.routes[0],
        },
        pairingStatus: 'approved',
        pairingError: null,
        pairingView: null,
        pairingFailureView: null,
        demoSelected: false,
      },
      { request: async () => ({}), openStream: async () => { throw new Error('unused'); } },
    );
    assert.equal(derived.cacheScope.kind, 'do-not-persist');
    assert.equal(offlinePartitionForGatewaySource(derived).userId.startsWith('do-not-persist-'), true);
  }

  // Terminal revoked & auth-rejected clear userScope and block reconnect.
  const selected = reduceConnectionState(initialConnectionState, {
    type: 'gateway_selected',
    gateway: record.gateway,
    deviceId: record.deviceId,
    grantRevision: 1,
    grants: record.grants,
    route: record.routes[0],
    at: NOW,
  });
  const revoked = reduceConnectionState(selected, { type: 'revoked', failureCode: 'authorization_revoked', at: NOW + 1 });
  assert.equal(revoked.phase, 'revoked');
  assert.equal(revoked.userScope, undefined);
  assert.equal(revoked.authenticated, false);
  const afterAttempt = reduceConnectionState(revoked, {
    type: 'connect_started',
    route: record.routes[0]!,
    attempt: 2,
    at: NOW + 2,
  });
  assert.equal(afterAttempt.phase, 'revoked');
  const authRejected = reduceConnectionState(selected, {
    type: 'failed',
    failure: { code: 'gateway_fingerprint_mismatch', retryable: false, at: NOW + 3 },
    at: NOW + 3,
  });
  assert.equal(authRejected.phase, 'auth-rejected');
  assert.equal(authRejected.userScope, undefined);
  assert.equal(clearsRecoveryCacheOnInvalidation('revoked'), true);
  assert.equal(clearsRecoveryCacheOnInvalidation('auth-rejected'), true);
});

test('SSH fixed-forward client rejects PEM handles, bad algorithms, port 8060, and quarantines failed closes', async () => {
  assert.throws(
    () => buildSshDirectNativeRequest(validSshPolicy(), CANARY_PEM, ROUTE_HANDLE, 'gateway'),
    (error) => error instanceof SshDirectClientError && error.code === 'ssh_credential_handle_invalid',
  );
  assert.throws(
    () =>
      buildSshDirectNativeRequest(
        validSshPolicy({ hostKeyAlgorithm: 'ssh-rsa' as never }),
        CREDENTIAL_HANDLE,
        ROUTE_HANDLE,
        'gateway',
      ),
    (error) => error instanceof SshDirectClientError && error.code === 'ssh_policy_invalid',
  );
  assert.throws(
    () =>
      buildSshDirectNativeRequest(
        validSshPolicy({ mobileProtocolPort: 8060 }),
        CREDENTIAL_HANDLE,
        ROUTE_HANDLE,
        'gateway',
      ),
    (error) => error instanceof SshDirectClientError && error.code === 'ssh_policy_invalid',
  );
  assert.throws(() => normalizeLocalSshGatewayUrl('http://127.0.0.1:8060'));
  assert.throws(() =>
    formatSshAuthorizedKeysLine(
      { kind: 'ssh', host: CANARY_IP_V4, port: 22_222, username: 'sovrel-mobile-audit', hostKeyFingerprint: SSH_FP, mobileProtocolPort: 8060 },
      'ssh-ed25519 ' + 'A'.repeat(68),
    ),
  );

  // Quarantines failed closes so callers cannot retry while native handle state is unknown.
  let connectCalls = 0;
  let closeCalls = 0;
  const adapter: SshDirectNativeAdapter = {
    async connectFixedForward() {
      connectCalls += 1;
      return {
        localGatewayUrl: 'http://127.0.0.1:54321',
        async close() {
          closeCalls += 1;
          throw new Error('close_failed');
        },
      } satisfies SshDirectNativeTunnel;
    },
  };
  const client = new SshDirectClient(adapter, { isAuthorized: async () => true });
  const conn = await client.connect(validSshPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, {
    deviceId: DEVICE_ID,
    grantRevision: 1,
  });
  await assert.rejects(
    conn.close(),
    (error) => error instanceof SshDirectClientError && error.code === 'ssh_tunnel_close_failed',
  );
  assert.equal(client.getState(), 'degraded');
  await assert.rejects(
    client.connect(validSshPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, {
      deviceId: DEVICE_ID,
      grantRevision: 1,
    }),
    (error) => error instanceof SshDirectClientError && error.code === 'ssh_tunnel_close_failed',
  );
  assert.equal(connectCalls, 1);
  assert.equal(closeCalls, 1);
});

test('static assertion: zero Node Buffer usage or node: imports in production mobile/src runtime code', () => {
  const srcRoot = path.join(mobileRoot, 'src');
  const violations: string[] = [];
  for (const file of listFiles(srcRoot)) {
    const rel = path.relative(mobileRoot, file).replace(/\\/g, '/');
    if (rel.endsWith('.test.ts') || rel.endsWith('.test.tsx')) continue;
    if (rel.includes('/fixtures/') || rel.endsWith('/fixtureGateway.ts')) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (/\bBuffer\b/.test(text)) violations.push(`${rel}: Buffer`);
    if (/(?:from|require\()\s*['"]node:/.test(text)) violations.push(`${rel}: node: import`);
  }
  assert.deepEqual(violations, []);
});
