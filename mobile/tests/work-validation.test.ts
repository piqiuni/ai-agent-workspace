import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixtureWorkGateway } from '../src/features/work/fixtureGateway';
import type {
  WorkGatewayWireEvent,
  WorkGatewayWireHost,
  WorkGatewayWireSession,
  WorkGatewayWireSnapshot,
} from '../src/features/work/types';
import {
  MAX_SESSIONS,
  MAX_TEXT_LENGTH,
  MAX_WORKSPACES,
  parseWorkGatewayEvent,
  parseWorkGatewaySnapshot,
} from '../src/features/work/validation';

function session(
  id: string,
  status: WorkGatewayWireSession['status'] = 'running',
): WorkGatewayWireSession {
  return {
    id,
    title: `Task ${id}`,
    provider: 'codex',
    providerLabel: 'Codex',
    modelLabel: 'gpt-test',
    status,
    updatedLabel: 'now',
    unread: false,
    workspaceId: 'workspace-1',
    workspaceName: 'Main',
    hostName: 'Studio PC',
  };
}

function hosts(sessions: readonly WorkGatewayWireSession[]): WorkGatewayWireHost[] {
  return [{
    id: 'host-1',
    name: 'Studio PC',
    health: 'online',
    workspaces: [{
      id: 'workspace-1',
      name: 'Main',
      kind: 'workspace',
      runningCount: 0,
      pendingCount: 0,
      sessions,
    }],
  }];
}

function snapshot(hostsValue: WorkGatewayWireHost[]): WorkGatewayWireSnapshot {
  return {
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 1,
    hosts: hostsValue,
    attention: [],
  };
}

test('Work validation normalizes canonical claude-code and accepts the contract text limit', () => {
  const rawSession: WorkGatewayWireSession = {
    ...session('session-claude'),
    provider: 'claude-code',
  };
  const parsedSnapshot = parseWorkGatewaySnapshot({
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 1,
    hosts: [{
      ...hosts([])[0]!,
      workspaces: [{ ...hosts([])[0]!.workspaces[0]!, sessions: [rawSession] }],
    }],
    attention: [],
  });
  assert.equal(parsedSnapshot?.hosts[0]?.workspaces[0]?.sessions[0]?.provider, 'claude');

  const rawEvent: WorkGatewayWireEvent = {
    type: 'session.upsert',
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 1,
    hostId: 'host-1',
    workspaceId: 'workspace-1',
    session: rawSession,
  };
  const parsedEvent = parseWorkGatewayEvent(rawEvent);
  assert.equal(
    parsedEvent?.type === 'session.upsert' ? parsedEvent.session.provider : null,
    'claude',
  );

  const maxTextSession = { ...session('session-max-text'), title: 'x'.repeat(MAX_TEXT_LENGTH) };
  assert.ok(parseWorkGatewaySnapshot(snapshot(hosts([maxTextSession]))));
  assert.equal(
    parseWorkGatewaySnapshot(
      snapshot(hosts([{ ...maxTextSession, title: `${maxTextSession.title}x` }])),
    ),
    null,
  );
  assert.ok(parseWorkGatewaySnapshot(
    snapshot(hosts([{
      ...session('session-valid-unicode'),
      title: `Valid ${String.fromCodePoint(0x1f600)}`,
    }])),
  ));
  assert.equal(
    parseWorkGatewaySnapshot(snapshot(hosts([session(`lone-high-${String.fromCharCode(0xd800)}`)]))),
    null,
  );
  assert.equal(
    parseWorkGatewaySnapshot(
      snapshot(hosts([{
        ...session('lone-low-title'),
        title: `bad-${String.fromCharCode(0xdc00)}`,
      }])),
    ),
    null,
  );

  assert.equal(
    parseWorkGatewaySnapshot(snapshot(hosts([{
      ...session('wrong-workspace'),
      workspaceId: 'workspace-other',
    }]))),
    null,
  );
  assert.equal(parseWorkGatewaySnapshot({ ...snapshot(hosts([])), seq: 0 }), null);
});

test('Work fixture source uses canonical Gateway provider values before normalization', async () => {
  const raw = await createFixtureWorkGateway('ready').fetchSnapshot({ cursor: null });
  const providers = raw.hosts.flatMap((host) =>
    host.workspaces.flatMap((workspace) => workspace.sessions.map((item) => item.provider)),
  );
  const providerSet = new Set<string>(providers);
  assert.ok(providerSet.has('claude-code'));
  assert.equal(providerSet.has('claude'), false);
  assert.equal(providerSet.has('direct'), false);
  assert.equal(raw.seq, 1);

  const parsed = parseWorkGatewaySnapshot(raw);
  assert.ok(parsed);
  assert.ok(parsed.hosts.some((host) =>
    host.workspaces.some((workspace) =>
      workspace.sessions.some((item) => item.provider === 'claude'),
    ),
  ));
});

test('Work snapshot parsing enforces the global workspace cap across Hosts', () => {
  const baseHost = hosts([])[0]!;
  const baseWorkspace = baseHost.workspaces[0]!;
  const workspaces = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, index) => ({
      ...baseWorkspace,
      id: `${prefix}-${index}`,
      sessions: [],
    }));
  const firstHost = {
    ...baseHost,
    id: 'host-cap-a',
    workspaces: workspaces('workspace-a', MAX_WORKSPACES - 1),
  };
  const secondHost = {
    ...baseHost,
    id: 'host-cap-b',
    workspaces: workspaces('workspace-b', 2),
  };
  assert.ok(parseWorkGatewaySnapshot({
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 1,
    hosts: [firstHost, { ...secondHost, workspaces: secondHost.workspaces.slice(0, 1) }],
    attention: [],
  }));
  assert.equal(parseWorkGatewaySnapshot({
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 1,
    hosts: [firstHost, secondHost],
    attention: [],
  }), null);
});

test('Work snapshot parsing aborts one session past the global cap without walking the giant tail', () => {
  const firstSessions = Array.from(
    { length: MAX_SESSIONS },
    (_, index) => session(`capped-${index}`),
  );
  const baseHost = hosts(firstSessions)[0]!;
  const secondSessions: WorkGatewayWireSession[] = new Array(MAX_SESSIONS);
  secondSessions[0] = session('first-over-cap');
  let lateEntryRead = false;
  Object.defineProperty(secondSessions, MAX_SESSIONS - 1, {
    configurable: false,
    enumerable: false,
    get() {
      lateEntryRead = true;
      throw new Error('parser walked past the global session cap');
    },
  });
  const secondHost = {
    ...baseHost,
    id: 'host-over-cap',
    workspaces: [{
      ...baseHost.workspaces[0]!,
      id: 'workspace-over-cap',
      sessions: secondSessions,
    }],
  };
  const startedAt = performance.now();
  const parsed = parseWorkGatewaySnapshot({
    streamId: 'work.overview',
    epoch: 'epoch-1',
    seq: 1,
    hosts: [baseHost, secondHost],
    attention: [],
  });
  const elapsedMs = performance.now() - startedAt;
  assert.equal(parsed, null);
  assert.equal(lateEntryRead, false);
  assert.ok(elapsedMs < 2_000, `global cap rejection took ${elapsedMs.toFixed(1)} ms`);
});
