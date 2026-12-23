import assert from 'node:assert/strict';
import test from 'node:test';
import { findSession } from '../src/domain/viewModels';
import { createFixtureSessionGateway } from '../src/features/session/fixtureGateway';
import {
  NO_PROVIDER_GATEWAY_SOURCE,
  resolveMobileGatewaySource,
} from '../src/features/session/GatewaySourceContext';
import type {
  GatewaySource,
  NotReadyGatewaySource,
  ReadyGatewaySource,
} from '../src/features/session/gatewaySource';
import {
  sessionStageChinese,
  sessionStageCopyFor,
  sessionStageEnglish,
} from '../src/features/session/sessionCopy';
import {
  sessionRouteStateCopy,
  sessionStageNotices,
} from '../src/features/session/sessionMessages';
import { buildSessionStageScreenModel } from '../src/features/session/sessionScreenModel';
import { SessionController } from '../src/features/session/sessionController';
import {
  createInitialSessionState,
  snapshotToState,
} from '../src/features/session/sessionState';
import {
  parseSessionHistoryPage,
  parseSessionSnapshot,
} from '../src/features/session/validation';
import { createFixtureWorkGateway } from '../src/features/work/fixtureGateway';
import {
  gatewayIdentityKey,
  parseGatewayIdentity,
  type GatewayIdentity,
} from '../src/features/work/gatewayIdentity';
import { FIXTURE_GATEWAY_IDENTITY } from '../src/demo/fixtureIdentity';
import { WorkController } from '../src/features/work/workController';

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function copyKeys(value: object, prefix = ''): string[] {
  return Object.entries(value).flatMap(([key, child]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return child && typeof child === 'object'
      ? [path, ...copyKeys(child as object, path)]
      : [path];
  });
}

test('fixture session source returns a validated rich snapshot and backward pages', async () => {
  const gateway = createFixtureSessionGateway('ready');
  const raw = await gateway.fetchSnapshot({
    sessionId: 'session-mobile',
    cursor: null,
  });
  const snapshot = parseSessionSnapshot(raw, 'session-mobile');
  assert.ok(snapshot);
  assert.deepEqual(snapshot.cursor, {
    streamId: 'session.transcript:session-mobile',
    epoch: 'fixture-session-v1',
    seq: 12,
  });
  assert.ok(snapshot.items.some((item) => item.kind === 'tool'));
  assert.ok(snapshot.items.some((item) =>
    item.kind === 'message' &&
    item.blocks.some((block) => block.kind === 'code'),
  ));
  assert.ok(snapshot.items.some((item) =>
    item.kind === 'tool' && item.output.some((block) => block.kind === 'diff'),
  ));
  assert.ok(snapshot.items.some((item) =>
    item.kind === 'message' && item.blocks.some((block) => block.kind === 'media'),
  ));
  assert.equal(snapshot.olderPageToken, 'fixture-page-1');

  const firstPageRaw = await gateway.loadOlder({
    sessionId: 'session-mobile',
    pageToken: 'fixture-page-1',
  });
  const firstPage = parseSessionHistoryPage(firstPageRaw, 'session-mobile');
  assert.ok(firstPage);
  assert.equal(firstPage.items.length, 2);
  assert.equal(firstPage.olderPageToken, 'fixture-page-2');

  const secondPageRaw = await gateway.loadOlder({
    sessionId: 'session-mobile',
    pageToken: 'fixture-page-2',
  });
  const secondPage = parseSessionHistoryPage(secondPageRaw, 'session-mobile');
  assert.ok(secondPage);
  assert.equal(secondPage.olderPageToken, null);
});

test('WorkController metadata and SessionController transcript share the fixture source identity', async () => {
  const work = new WorkController(
    createFixtureWorkGateway('ready'),
    FIXTURE_GATEWAY_IDENTITY,
  );
  await work.start();
  const session = findSession(work.getState().hosts, 'session-mobile');
  assert.ok(session);
  assert.equal(work.getState().identity?.mode, 'fixture');
  assert.equal(work.getState().scopeKey, gatewayIdentityKey(FIXTURE_GATEWAY_IDENTITY));
  assert.equal(work.getState().cursor?.streamId, 'work.overview');

  const stage = new SessionController(
    createFixtureSessionGateway('ready'),
    session.id,
    FIXTURE_GATEWAY_IDENTITY,
  );
  await stage.start();
  assert.equal(stage.getState().phase, 'ready');
  assert.equal(stage.getState().scopeKey, work.getState().scopeKey);
  assert.equal(stage.getState().sessionId, 'session-mobile');
  assert.ok(stage.getState().items.length >= 5);
  await stage.loadOlder();
  assert.equal(stage.getState().items.length, 7);
  assert.equal(stage.getState().cursor?.seq, 12);
  await stage.dispose();
  await work.dispose();
});

test('offline fixture preserves cached Work metadata and transcript while empty/error stay distinct', async () => {
  const identity = FIXTURE_GATEWAY_IDENTITY;
  const offlineWork = new WorkController(createFixtureWorkGateway('offline'), identity);
  await offlineWork.start();
  assert.equal(offlineWork.getState().phase, 'offline');
  assert.equal(offlineWork.getState().cached, true);
  const offlineSession = findSession(offlineWork.getState().hosts, 'session-mobile');
  assert.ok(offlineSession);
  const offlineStage = new SessionController(
    createFixtureSessionGateway('offline'),
    offlineSession.id,
    identity,
  );
  await offlineStage.start();
  assert.equal(offlineStage.getState().phase, 'offline');
  assert.equal(offlineStage.getState().cached, true);
  assert.ok(offlineStage.getState().items.length > 0);
  const offlineModel = buildSessionStageScreenModel({
    sessionId: offlineSession.id,
    source: {
      state: 'ready',
      identity,
      fixtureControls: true,
      work: createFixtureWorkGateway('offline'),
      session: createFixtureSessionGateway('offline'),
    },
    workState: offlineWork.getState(),
    stageState: offlineStage.getState(),
  });
  assert.equal(offlineModel.phase, 'ready');
  assert.equal(offlineModel.cached, true);
  await offlineStage.dispose();
  await offlineWork.dispose();

  const emptyWork = new WorkController(createFixtureWorkGateway('empty'), identity);
  await emptyWork.start();
  assert.equal(emptyWork.getState().phase, 'empty');
  const emptySource: ReadyGatewaySource = {
    state: 'ready',
    identity,
    fixtureControls: true,
    work: createFixtureWorkGateway('empty'),
    session: createFixtureSessionGateway('empty'),
  };
  const emptyModel = buildSessionStageScreenModel({
    sessionId: 'session-mobile',
    source: emptySource,
    workState: emptyWork.getState(),
    stageState: createInitialSessionState(identity, 'session-mobile'),
  });
  assert.equal(emptyModel.phase, 'not-found');
  assert.equal(emptyModel.session, null);
  await emptyWork.dispose();

  const errorWork = new WorkController(createFixtureWorkGateway('error'), identity);
  await errorWork.start();
  assert.equal(errorWork.getState().phase, 'error');
  const errorModel = buildSessionStageScreenModel({
    sessionId: 'session-mobile',
    source: {
      state: 'ready',
      identity,
      fixtureControls: true,
      work: createFixtureWorkGateway('error'),
      session: createFixtureSessionGateway('error'),
    },
    workState: errorWork.getState(),
    stageState: createInitialSessionState(identity, 'session-mobile'),
  });
  assert.equal(errorModel.phase, 'error');
  assert.notEqual(errorModel.phase, 'not-found');
  await errorWork.dispose();

  const emptyTranscript = new SessionController(
    createFixtureSessionGateway('empty'),
    'session-mobile',
    identity,
  );
  await emptyTranscript.start();
  assert.equal(emptyTranscript.getState().phase, 'empty');
  assert.deepEqual(emptyTranscript.getState().items, []);
  await emptyTranscript.dispose();

  const failedTranscript = new SessionController(
    createFixtureSessionGateway('error'),
    'session-mobile',
    identity,
  );
  await failedTranscript.start();
  assert.equal(failedTranscript.getState().phase, 'error');
  assert.equal(failedTranscript.getState().errorCode, 'snapshot_failed');
  await failedTranscript.dispose();
});

test('loading scenario remains loading until an authoritative snapshot arrives', async () => {
  const client = createFixtureWorkGateway('loading');
  const controller = new WorkController(client, FIXTURE_GATEWAY_IDENTITY);
  void controller.start();
  await settle();
  assert.equal(controller.getState().phase, 'loading');
  assert.equal(controller.getState().cached, false);
  await controller.dispose();
});

test('Gateway identity parser validates all key parts and changes scope key on every identity change', () => {
  const base: GatewayIdentity = {
    mode: 'real',
    gatewayId: 'gw:v1:abc',
    connectionEpoch: 'epoch-1',
    capabilityDigest: 'digest-1',
  };
  const parsed = parseGatewayIdentity(base);
  assert.deepEqual(parsed, base);
  const baseKey = gatewayIdentityKey(parsed);
  assert.ok(baseKey);
  assert.notEqual(
    gatewayIdentityKey({ ...base }),
    gatewayIdentityKey({ ...base, mode: 'fixture' }),
  );
  assert.notEqual(
    gatewayIdentityKey(parsed),
    gatewayIdentityKey({ ...base, gatewayId: 'gw:v1:other' }),
  );
  assert.notEqual(
    gatewayIdentityKey(parsed),
    gatewayIdentityKey({ ...base, connectionEpoch: 'epoch-2' }),
  );
  assert.notEqual(
    gatewayIdentityKey(parsed),
    gatewayIdentityKey({ ...base, capabilityDigest: 'digest-2' }),
  );
  for (const invalid of [
    { ...base, mode: 'demo' },
    { ...base, gatewayId: '' },
    { ...base, connectionEpoch: 'a\u0000b' },
    { ...base, capabilityDigest: 'x'.repeat(257) },
    { ...base, unexpected: true },
    { ...base, gatewayId: `bad-${String.fromCharCode(0xd800)}` },
  ]) {
    assert.equal(parseGatewayIdentity(invalid), null);
  }
});

test('real mode never enables fixture controls and not-ready sources stay explicit', () => {
  const ready = createFixtureWorkGateway('ready');
  const session = createFixtureSessionGateway('ready');
  const realSource: ReadyGatewaySource = {
    state: 'ready',
    identity: {
      mode: 'real',
      gatewayId: 'gw:real',
      connectionEpoch: 'connection-1',
      capabilityDigest: 'digest-1',
    },
    work: ready,
    session,
    fixtureControls: true,
  };
  const snapshot = parseSessionSnapshot(
    {
      sessionId: 'session-mobile',
      cursor: { streamId: 's', epoch: 'e', seq: 1 },
      items: [],
      olderPageToken: null,
    },
    'session-mobile',
  );
  assert.ok(snapshot);
  const stageState = snapshotToState(
    {
      sessionId: 'session-mobile',
      cursor: { streamId: 's', epoch: 'e', seq: 1 },
      items: snapshot.items,
      olderPageToken: null,
    },
    'session-mobile',
    realSource.identity,
  );
  assert.ok(stageState);
  const workState = {
    ...new WorkController(ready, realSource.identity).getState(),
    phase: 'ready' as const,
    cached: false,
    revision: 1,
    hosts: [
      {
        id: 'host-1',
        name: 'Host',
        health: 'online' as const,
        workspaces: [
          {
            id: 'workspace-1',
            name: 'Workspace',
            kind: 'workspace' as const,
            runningCount: 0,
            pendingCount: 0,
            sessions: [
              {
                id: 'session-mobile',
                title: 'Real session',
                provider: 'codex' as const,
                providerLabel: 'Codex',
                modelLabel: 'Model',
                status: 'running' as const,
                updatedLabel: 'now',
                unread: false,
                workspaceId: 'workspace-1',
                workspaceName: 'Workspace',
                hostName: 'Host',
              },
            ],
          },
        ],
      },
    ],
  };
  const realModel = buildSessionStageScreenModel({
    sessionId: 'session-mobile',
    source: realSource,
    workState,
    stageState,
  });
  assert.equal(realModel.phase, 'ready');
  assert.equal(realModel.fixtureControls, false);

  const notReadyCases: Array<{
    reason: NotReadyGatewaySource['reason'];
    phase: string;
  }> = [
    { reason: 'offline', phase: 'offline' },
    { reason: 'revoked', phase: 'revoked' },
    { reason: 'auth-rejected', phase: 'revoked' },
    { reason: 'permission-denied', phase: 'error' },
    { reason: 'incompatible', phase: 'error' },
    { reason: 'initializing', phase: 'loading' },
    { reason: 'connecting', phase: 'loading' },
    { reason: 'authenticating', phase: 'loading' },
    { reason: 'reconnecting', phase: 'loading' },
    { reason: 'pairing-pending', phase: 'loading' },
    { reason: 'suspended', phase: 'loading' },
  ];
  for (const entry of notReadyCases) {
    const source: GatewaySource = {
      state: 'not-ready',
      reason: entry.reason,
      errorCode: 'not_ready',
      previousIdentity: realSource.identity,
    };
    const model = buildSessionStageScreenModel({
      sessionId: 'session-mobile',
      source,
      workState: new WorkController(ready, null).getState(),
      stageState: createInitialSessionState(null, 'session-mobile'),
    });
    assert.equal(model.phase, entry.phase, entry.reason);
    assert.equal(model.fixtureControls, false);
    assert.equal(model.session, null);
    if (entry.phase === 'loading') assert.equal(model.errorCode, null);
  }

  const pairingSource: GatewaySource = {
    state: 'not-ready',
    reason: 'pairing-pending',
    errorCode: 'not-ready',
    previousIdentity: null,
  };
  const pairingModel = buildSessionStageScreenModel({
    sessionId: 'session-mobile',
    source: pairingSource,
    workState: new WorkController(ready, null).getState(),
    stageState: createInitialSessionState(null, 'session-mobile'),
  });
  assert.equal(
    sessionRouteStateCopy(sessionStageEnglish, pairingModel)?.title,
    sessionStageEnglish.pairingPendingTitle,
  );
});

test('missing source provider fails closed and never selects fixture data automatically', () => {
  assert.equal(resolveMobileGatewaySource(null), NO_PROVIDER_GATEWAY_SOURCE);
  const source = resolveMobileGatewaySource(null);
  assert.equal(source.state, 'not-ready');
  if (source.state === 'not-ready') {
    assert.equal(source.reason, 'no-provider');
    assert.equal(source.errorCode, 'provider-missing');
  }
  const fixture = {
    state: 'ready' as const,
    identity: FIXTURE_GATEWAY_IDENTITY,
    work: createFixtureWorkGateway('ready'),
    session: createFixtureSessionGateway('ready'),
    fixtureControls: true,
  };
  assert.equal(resolveMobileGatewaySource(fixture), fixture);

  const model = buildSessionStageScreenModel({
    sessionId: 'session-mobile',
    source,
    workState: new WorkController(fixture.work, null).getState(),
    stageState: createInitialSessionState(null, 'session-mobile'),
  });
  assert.equal(model.phase, 'error');
  assert.equal(model.fixtureControls, false);
  assert.equal(model.session, null);
  assert.equal(
    sessionRouteStateCopy(sessionStageEnglish, model)?.title,
    sessionStageEnglish.noSourceTitle,
  );
});

test('session stage notices distinguish offline cache, gap resync, stale snapshots and history errors', () => {
  const model = {
    phase: 'ready' as const,
    session: {
      id: 'session-mobile',
      title: 'Title',
      provider: 'codex' as const,
      providerLabel: 'Codex',
      modelLabel: 'Model',
      status: 'running' as const,
      updatedLabel: 'now',
      unread: false,
      workspaceId: 'workspace-1',
      workspaceName: 'Workspace',
      hostName: 'Host',
    },
    cached: true,
    resyncing: false,
    errorCode: null,
    sourceReason: null,
    sourceErrorCode: null,
    fixtureControls: true,
    stageErrorCode: null,
    historyErrorCode: null,
  };
  const base = createInitialSessionState(FIXTURE_GATEWAY_IDENTITY, 'session-mobile');
  const offline = sessionStageNotices(sessionStageEnglish, model, {
    ...base,
    phase: 'offline',
    cached: true,
    revision: 1,
  });
  assert.equal(offline.some((notice) => notice.text === sessionStageEnglish.offlineNotice), true);

  const stale = sessionStageNotices(sessionStageEnglish, model, {
    ...base,
    phase: 'offline',
    cached: true,
    errorCode: 'snapshot_failed',
    revision: 1,
  });
  assert.equal(stale.some((notice) => notice.text === sessionStageEnglish.staleSnapshot), true);

  const gap = sessionStageNotices(sessionStageEnglish, model, {
    ...base,
    phase: 'resyncing',
    cached: true,
    errorCode: 'event_gap',
    revision: 1,
  });
  assert.equal(gap.some((notice) => notice.text === sessionStageEnglish.gapNotice), true);

  const history = sessionStageNotices(sessionStageEnglish, model, {
    ...base,
    phase: 'ready',
    revision: 1,
    historyErrorCode: 'history_failed',
  });
  assert.equal(history.some((notice) => notice.text === sessionStageEnglish.historyFailed), true);
});

test('session copy catalogs keep identical complete keys in English and Chinese', async () => {
  assert.deepEqual(copyKeys(sessionStageEnglish), copyKeys(sessionStageChinese));
  assert.equal(sessionStageCopyFor('en'), sessionStageEnglish);
  assert.equal(sessionStageCopyFor('zh'), sessionStageChinese);
  for (const value of Object.values(sessionStageEnglish)) {
    if (typeof value === 'string') assert.ok(value.trim().length > 0);
  }
  const emptyWork = new WorkController(
    createFixtureWorkGateway('empty'),
    FIXTURE_GATEWAY_IDENTITY,
  );
  await emptyWork.start();
  const model = buildSessionStageScreenModel({
    sessionId: 'missing',
    source: {
      state: 'ready',
      identity: FIXTURE_GATEWAY_IDENTITY,
      fixtureControls: true,
      work: createFixtureWorkGateway('ready'),
      session: createFixtureSessionGateway('ready'),
    },
    workState: emptyWork.getState(),
    stageState: createInitialSessionState(FIXTURE_GATEWAY_IDENTITY, 'missing'),
  });
  assert.equal(sessionRouteStateCopy(sessionStageEnglish, model)?.title, 'Session not found');
  assert.equal(sessionRouteStateCopy(sessionStageChinese, model)?.title, '未找到会话');
  await emptyWork.dispose();
});
