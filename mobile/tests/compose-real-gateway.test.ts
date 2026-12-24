import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GatewaySourceError } from '../src/features/connect/gatewaySourceErrors';
import { createOperationRecoveryJournal } from '../src/features/recovery/operationJournal';
import type { SecureKeyValueStore } from '../src/security/secureKeyValueStore';
import { MobileComposeController } from '../src/features/compose/composeController';
import { createComposePendingJournal } from '../src/features/compose/composePendingJournal';
import { validateComposeTargetsPayload } from '../src/features/compose/composeValidation';
import {
  createRealComposeGatewayClient,
  MOBILE_COMPOSE_CAPABILITY,
  MOBILE_COMPOSE_CREATE_METHOD,
  MOBILE_COMPOSE_TARGETS_METHOD,
  resolveMobileComposeCapability,
} from '../src/features/compose/realGatewayClient';
import { resolveComposeGatewayEntry } from '../src/features/compose/useGatewayCompose';
import {
  ComposeGatewayError,
  type ComposeGatewayClient,
  type ComposeTargetsPayload,
} from '../src/features/compose/types';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(testDir, '..');

const SCOPE = {
  gatewayId: 'gw:v1:compose-mobile',
  deviceId: 'dev:v1:11111111-1111-4111-8111-111111111111',
  userScope: 'usr:v1:0123456789abcdef',
} as const;

function memoryStore(): SecureKeyValueStore {
  const data = new Map<string, string>();
  return {
    async getItem(key) {
      return data.get(key) ?? null;
    },
    async setItem(key, value) {
      data.set(key, value);
    },
    async deleteItem(key) {
      data.delete(key);
    },
  };
}

function validTargets(): ComposeTargetsPayload {
  return {
    hosts: [
      {
        id: 'host-1',
        label: 'Studio PC',
        status: 'online',
        providers: [
          { id: 'codex', createSupport: 'supported', imageInput: true },
          { id: 'claude', createSupport: 'unsupported', imageInput: false },
          { id: 'agy', createSupport: 'unknown', imageInput: false },
        ],
      },
    ],
    workspaces: [
      {
        id: 'ws-verified',
        hostId: 'host-1',
        label: 'my-repo',
        branchLabel: 'main',
        verificationState: 'verified',
        creatable: true,
      },
      {
        id: 'ws-unverified',
        hostId: 'host-1',
        label: 'pending-repo',
        verificationState: 'unverified',
        creatable: false,
        reason: 'workspace_unverified',
      },
    ],
    assistants: [
      {
        id: 'asst-1',
        name: 'Helper',
        capability: 'chat-only',
        modelLabel: 'OpenAI / gpt-4.1',
        endpointId: 'ep-1',
        modelId: 'gpt-4.1',
        available: true,
      },
    ],
    truncated: false,
  };
}

test('resolveMobileComposeCapability separates read and write grant denial cleanly', () => {
  assert.deepEqual(resolveMobileComposeCapability([]), {
    ok: false,
    reason: 'unsupported',
    errorCode: 'unsupported-capability',
  });
  assert.deepEqual(
    resolveMobileComposeCapability([
      { id: MOBILE_COMPOSE_CAPABILITY, revision: 1, support: 'unknown', methods: [] },
    ]),
    { ok: false, reason: 'unknown', errorCode: 'unknown-capability' },
  );
  assert.deepEqual(
    resolveMobileComposeCapability([
      { id: MOBILE_COMPOSE_CAPABILITY, revision: 2, support: 'supported', methods: [] },
    ]),
    { ok: false, reason: 'incompatible', errorCode: 'incompatible' },
  );
  assert.deepEqual(
    resolveMobileComposeCapability([
      { id: MOBILE_COMPOSE_CAPABILITY, revision: 1, support: 'supported', methods: [] },
    ]),
    { ok: false, reason: 'permission-denied', errorCode: 'sessions-read-not-granted' },
  );
  assert.deepEqual(
    resolveMobileComposeCapability([
      {
        id: MOBILE_COMPOSE_CAPABILITY,
        revision: 1,
        support: 'supported',
        methods: [{ name: MOBILE_COMPOSE_CREATE_METHOD, revision: 1, safety: 'operation' }],
      },
    ]),
    { ok: false, reason: 'permission-denied', errorCode: 'sessions-read-not-granted' },
  );
  assert.deepEqual(
    resolveMobileComposeCapability([
      {
        id: MOBILE_COMPOSE_CAPABILITY,
        revision: 1,
        support: 'supported',
        methods: [{ name: MOBILE_COMPOSE_TARGETS_METHOD, revision: 1, safety: 'read' }],
      },
    ]),
    {
      ok: true,
      writeAccess: { canCreate: false, reason: 'permission-denied' },
    },
  );
  assert.deepEqual(
    resolveMobileComposeCapability([
      {
        id: MOBILE_COMPOSE_CAPABILITY,
        revision: 1,
        support: 'supported',
        methods: [
          { name: MOBILE_COMPOSE_TARGETS_METHOD, revision: 1, safety: 'read' },
          { name: MOBILE_COMPOSE_CREATE_METHOD, revision: 1, safety: 'operation' },
        ],
      },
    ]),
    {
      ok: true,
      writeAccess: { canCreate: true, reason: 'ready' },
    },
  );
  assert.deepEqual(
    resolveMobileComposeCapability([
      {
        id: MOBILE_COMPOSE_CAPABILITY,
        revision: 1,
        support: 'supported',
        methods: [
          { name: MOBILE_COMPOSE_TARGETS_METHOD, revision: 1, safety: 'read' },
          { name: MOBILE_COMPOSE_CREATE_METHOD, revision: 2, safety: 'operation' },
        ],
      },
    ]),
    {
      ok: true,
      writeAccess: { canCreate: false, reason: 'incompatible' },
    },
  );
});

test('composeValidation enforces strict schema and rejects raw paths, secrets, and lone surrogates', () => {
  assert.ok(validateComposeTargetsPayload(validTargets()));
  assert.equal(validateComposeTargetsPayload({ ...validTargets(), extra: 1 }), null);
  const badPath = validTargets();
  assert.equal(
    validateComposeTargetsPayload({
      ...badPath,
      workspaces: [{ ...badPath.workspaces[0]!, label: 'C:\\Users\\Alice\\repo' }],
    }),
    null,
  );
  assert.equal(
    validateComposeTargetsPayload({
      ...badPath,
      hosts: [{ ...badPath.hosts[0]!, label: 'sk-1234567890abcdef' }],
    }),
    null,
  );
  assert.equal(
    validateComposeTargetsPayload({
      ...badPath,
      assistants: [{ ...badPath.assistants[0]!, name: 'bad\ud800name' }],
    }),
    null,
  );
  assert.equal(
    validateComposeTargetsPayload({
      ...badPath,
      workspaces: [{ ...badPath.workspaces[0]!, creatable: false }],
    }),
    null,
  );
  assert.equal(
    validateComposeTargetsPayload({
      ...badPath,
      workspaces: [{ ...badPath.workspaces[0]!, hostId: 'missing-host' }],
    }),
    null,
  );
});

test('real client maps gateway errors cleanly across all failure classes', async () => {
  const cases: Array<[string, string]> = [
    ['permission-denied', 'permission-denied'],
    ['unsupported-capability', 'unsupported'],
    ['incompatible', 'incompatible'],
    ['offline', 'offline'],
    ['revoked', 'revoked'],
    ['auth-rejected', 'auth-rejected'],
    ['deadline-exceeded', 'timeout'],
    ['unknown', 'unknown'],
  ];
  for (const [sourceCode, expectedCode] of cases) {
    const client = createRealComposeGatewayClient(
      {
        mode: 'real-ready',
        request: async () => {
          throw new GatewaySourceError({ code: sourceCode as never });
        },
      },
      { canCreate: true, reason: 'ready' },
    );
    await assert.rejects(
      client.readTargets(),
      (err: unknown) => err instanceof ComposeGatewayError && err.code === expectedCode,
    );
  }
  const entryDemo = resolveComposeGatewayEntry({ mode: 'demo' }, true);
  assert.deepEqual(entryDemo, { kind: 'unavailable', condition: 'demo-disabled' });
});

test('controller handles empty/truncated, journal lock, no auto-replay, reconciliation, draft clearing, and dismiss', async () => {
  const store = memoryStore();
  let opSeq = 0;
  const issuedOps: string[] = [];
  const nextOp = () => {
    opSeq += 1;
    const id = `00000000-0000-4000-8000-${String(opSeq).padStart(12, '0')}`;
    issuedOps.push(id);
    return id;
  };
  let draftCleared = 0;
  let createCalls = 0;

  const makeJournal = () =>
    createComposePendingJournal(createOperationRecoveryJournal(SCOPE, { storage: store }));

  // 1. Empty state.
  const emptyClient: ComposeGatewayClient = {
    writeAccess: { canCreate: true, reason: 'ready' },
    readTargets: async () => ({ hosts: [], workspaces: [], assistants: [], truncated: false }),
    createSession: async () => ({ state: 'rejected', errorCode: null }),
    resolveOperation: async ({ operationId }) => ({ operationId, state: 'not_seen' }),
  };
  const emptyCtrl = new MobileComposeController(emptyClient, { pendingJournal: makeJournal() });
  await emptyCtrl.load();
  assert.equal(emptyCtrl.getState().phase, 'empty');
  await emptyCtrl.dispose();

  // 2. Partial/unknown submit locks journal and preserves draft.
  const partialClient: ComposeGatewayClient = {
    writeAccess: { canCreate: true, reason: 'ready' },
    readTargets: async () => ({ ...validTargets(), truncated: true }),
    createSession: async () => {
      createCalls += 1;
      return {
        state: 'outcome_unknown',
        resultRef: { kind: 'conversation', id: 'sess:v1:abc123' },
        errorCode: 'operation_outcome_unknown',
      };
    },
    resolveOperation: async ({ operationId }) => ({
      operationId,
      state: 'completed',
      resultRef: { kind: 'conversation', id: 'sess:v1:abc123' },
    }),
  };
  const ctrl = new MobileComposeController(partialClient, {
    pendingJournal: makeJournal(),
    createOperationId: nextOp,
    onDraftClear: () => {
      draftCleared += 1;
    },
  });
  await ctrl.load();
  assert.equal(ctrl.getState().truncated, true);
  assert.equal(ctrl.getState().phase, 'ready');
  ctrl.setPrompt('Hello gateway');

  // Unverified workspace blocks submission.
  ctrl.selectWorkspace('ws-unverified');
  const blockedUnv = await ctrl.submit();
  assert.equal(blockedUnv.kind, 'blocked');
  assert.equal(ctrl.getState().noticeCode, 'target-not-creatable');
  assert.equal(createCalls, 0);

  // Verified workspace + supported provider submits -> outcome_unknown preserves draft & resultRef.
  ctrl.selectWorkspace('ws-verified');
  ctrl.selectProvider('codex');
  const unknownOutcome = await ctrl.submit();
  assert.equal(unknownOutcome.kind, 'outcome_unknown');
  assert.equal(draftCleared, 0);
  assert.equal(ctrl.getState().phase, 'outcome_unknown');
  assert.deepEqual(ctrl.getState().pending?.resultRef, {
    kind: 'conversation',
    id: 'sess:v1:abc123',
  });

  // Auto-replay blocked while pending lock is active.
  const blockedReplay = await ctrl.submit();
  assert.equal(blockedReplay.kind, 'blocked');
  assert.equal(createCalls, 1);

  // Remounting hydrates pending record as outcome_unknown and keeps lock.
  const remounted = new MobileComposeController(partialClient, {
    pendingJournal: makeJournal(),
    createOperationId: nextOp,
    onDraftClear: () => {
      draftCleared += 1;
    },
  });
  await remounted.load();
  assert.equal(remounted.getState().phase, 'outcome_unknown');
  assert.equal(remounted.getState().pending?.operationId, issuedOps[0]);
  assert.equal((await remounted.submit()).kind, 'blocked');
  assert.equal(createCalls, 1);

  // Read-only operations.status reconciles to completed and clears draft.
  await remounted.checkOperationStatus();
  assert.equal(remounted.getState().phase, 'completed');
  assert.deepEqual(remounted.getState().confirmedResult, {
    kind: 'conversation',
    id: 'sess:v1:abc123',
  });
  assert.equal(draftCleared, 1);
  await remounted.dispose();
  await ctrl.dispose();

  // 3. not_seen keeps lock; rejected settles; accepted keeps draft; completed clears draft & modelId; authorization_revoked transitions to revoked.
  let resolveState: 'in_progress' | 'not_seen' | 'rejected' = 'in_progress';
  const dismissClient: ComposeGatewayClient = {
    writeAccess: { canCreate: true, reason: 'ready' },
    readTargets: async () => validTargets(),
    createSession: async () => {
      createCalls += 1;
      return { state: 'outcome_unknown', errorCode: 'timeout' };
    },
    resolveOperation: async ({ operationId }) => ({ operationId, state: resolveState }),
  };
  const dismissCtrl = new MobileComposeController(dismissClient, {
    pendingJournal: makeJournal(),
    createOperationId: nextOp,
    onDraftClear: () => {
      draftCleared += 1;
    },
  });
  await dismissCtrl.load();
  await dismissCtrl.submit();
  await dismissCtrl.checkOperationStatus();
  assert.equal(dismissCtrl.getState().noticeCode, 'in-progress');
  resolveState = 'not_seen';
  await dismissCtrl.checkOperationStatus();
  assert.equal(dismissCtrl.getState().phase, 'outcome_unknown');
  assert.ok(dismissCtrl.getState().pending);
  assert.equal((await dismissCtrl.submit()).kind, 'blocked');
  await dismissCtrl.dismissPending();
  assert.equal(dismissCtrl.getState().phase, 'ready');
  assert.equal(dismissCtrl.getState().pending, null);
  resolveState = 'rejected';
  await dismissCtrl.submit();
  assert.notEqual(issuedOps[1], issuedOps[2]);
  await dismissCtrl.checkOperationStatus();
  assert.equal(dismissCtrl.getState().phase, 'ready');
  assert.equal(dismissCtrl.getState().noticeCode, 'rejected');
  assert.equal(draftCleared, 1);
  await dismissCtrl.dispose();

  // 4. accepted does NOT clear prompt/modelId/draft; completed clears all three.
  const acceptedCtrl = new MobileComposeController(
    {
      writeAccess: { canCreate: true, reason: 'ready' },
      readTargets: async () => validTargets(),
      createSession: async () => ({
        state: 'accepted',
        resultRef: { kind: 'conversation', id: 'sess:v1:acc1' },
      }),
      resolveOperation: async ({ operationId }) => ({ operationId, state: 'not_seen' }),
    },
    {
      pendingJournal: makeJournal(),
      createOperationId: nextOp,
      onDraftClear: () => {
        draftCleared += 1;
      },
    },
  );
  await acceptedCtrl.load();
  acceptedCtrl.setModelId('gpt-4.1');
  acceptedCtrl.setPrompt('Keep me until completed');
  assert.equal((await acceptedCtrl.submit()).kind, 'completed');
  assert.equal(acceptedCtrl.getState().prompt, 'Keep me until completed');
  assert.equal(acceptedCtrl.getState().modelId, 'gpt-4.1');
  assert.equal(draftCleared, 1);
  await acceptedCtrl.dispose();

  const completedCtrl = new MobileComposeController(
    {
      writeAccess: { canCreate: true, reason: 'ready' },
      readTargets: async () => validTargets(),
      createSession: async () => ({
        state: 'completed',
        resultRef: { kind: 'conversation', id: 'sess:v1:done1' },
      }),
      resolveOperation: async ({ operationId }) => ({ operationId, state: 'not_seen' }),
    },
    {
      pendingJournal: makeJournal(),
      createOperationId: nextOp,
      onDraftClear: () => {
        draftCleared += 1;
      },
    },
  );
  await completedCtrl.load();
  completedCtrl.setModelId('gpt-4.1');
  completedCtrl.setPrompt('Clear me on completed');
  assert.equal((await completedCtrl.submit()).kind, 'completed');
  assert.equal(completedCtrl.getState().prompt, '');
  assert.equal(completedCtrl.getState().modelId, '');
  assert.equal(draftCleared, 2);
  await completedCtrl.dispose();

  // 5. rejected with authorization_revoked transitions to revoked.
  const revokedCtrl = new MobileComposeController(
    {
      writeAccess: { canCreate: true, reason: 'ready' },
      readTargets: async () => validTargets(),
      createSession: async () => ({
        state: 'rejected',
        errorCode: 'authorization_revoked',
      }),
      resolveOperation: async ({ operationId }) => ({ operationId, state: 'not_seen' }),
    },
    {
      pendingJournal: makeJournal(),
      createOperationId: nextOp,
    },
  );
  await revokedCtrl.load();
  await revokedCtrl.submit();
  assert.equal(revokedCtrl.getState().phase, 'revoked');
  await revokedCtrl.dispose();

  // 6. settle() failure keeps Compose locked with journal-unavailable.
  const failingSettleJournal = {
    loadPending: async () => null,
    begin: async ({ operationId }: { operationId: string }) => ({
      operationId,
      mode: 'cli' as const,
      targetId: 'ws-verified',
      state: 'pending' as const,
      resultRef: null,
      recordedAt: 1,
    }),
    markOutcomeUnknown: async () => {},
    settle: async () => {
      throw new Error('disk_full');
    },
  };
  const settleFailCtrl = new MobileComposeController(
    {
      writeAccess: { canCreate: true, reason: 'ready' },
      readTargets: async () => validTargets(),
      createSession: async () => ({
        state: 'completed',
        resultRef: { kind: 'conversation', id: 'sess:v1:stuck1' },
      }),
      resolveOperation: async ({ operationId }) => ({ operationId, state: 'not_seen' }),
    },
    {
      pendingJournal: failingSettleJournal,
      createOperationId: nextOp,
      onDraftClear: () => {
        draftCleared += 1;
      },
    },
  );
  await settleFailCtrl.load();
  settleFailCtrl.setPrompt('Must stay locked');
  const settleOutcome = await settleFailCtrl.submit();
  assert.equal(settleOutcome.kind, 'outcome_unknown');
  assert.equal(settleFailCtrl.getState().phase, 'outcome_unknown');
  assert.equal(settleFailCtrl.getState().noticeCode, 'journal-unavailable');
  assert.ok(settleFailCtrl.getState().pending);
  assert.equal(settleFailCtrl.getState().prompt, 'Must stay locked');
  assert.equal(draftCleared, 2);
  await settleFailCtrl.dispose();
});

test('compose production modules contain zero fixture/demo/node/Buffer leaks and navigate authoritatively', () => {
  const composeDir = path.join(mobileRoot, 'src', 'features', 'compose');
  for (const file of fs.readdirSync(composeDir)) {
    const content = fs.readFileSync(path.join(composeDir, file), 'utf8');
    assert.doesNotMatch(content, /\bdemoData\b|fixtureGateway|useFixture|fixtures\//, file);
    assert.doesNotMatch(content, /\bBuffer\b|from ['"]node:/, file);
  }
  const route = fs.readFileSync(path.join(mobileRoot, 'app', 'compose.tsx'), 'utf8');
  assert.match(route, /router\.replace\(`\/session\/\$\{encodeURIComponent\(ref\.id\)\}`\)/);
  assert.match(route, /router\.replace\(\{ pathname: '\/assistant', params: \{ chatId: ref\.id \} \}\)/);
});
