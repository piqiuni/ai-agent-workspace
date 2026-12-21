import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  HostGroup,
  SessionSummary,
} from '../src/domain/types';
import type { WorkGatewaySnapshot } from '../src/features/work/types';
import { createFixtureWorkGateway } from '../src/features/work/fixtureGateway';
import {
  MAX_SESSIONS,
  MAX_TEXT_LENGTH,
  MAX_WORKSPACES,
  parseWorkGatewayEvent,
  parseWorkGatewaySnapshot,
} from '../src/features/work/validation';

function session(
  id: string,
  status: SessionSummary['status'] = 'running',
): SessionSummary {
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

function hosts(sessions: SessionSummary[]): HostGroup[] {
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

function snapshot(hostsValue: HostGroup[]): WorkGatewaySnapshot {
  return { epoch: 'epoch-1', sequence: 0, hosts: hostsValue, attention: [] };
}

test('Work validation normalizes canonical claude-code and accepts the contract text limit', () => {
  const rawSession = { ...session('session-claude'), provider: 'claude-code' };
  const parsedSnapshot = parseWorkGatewaySnapshot({
    epoch: 'epoch-1',
    sequence: 0,
    hosts: [{
      ...hosts([])[0]!,
      workspaces: [{ ...hosts([])[0]!.workspaces[0]!, sessions: [rawSession] }],
    }],
    attention: [],
  });
  assert.equal(parsedSnapshot?.hosts[0]?.workspaces[0]?.sessions[0]?.provider, 'claude');

  const parsedEvent = parseWorkGatewayEvent({
    type: 'session.upsert',
    epoch: 'epoch-1',
    sequence: 1,
    hostId: 'host-1',
    workspaceId: 'workspace-1',
    session: rawSession,
  });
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

  assert.equal(
    parseWorkGatewaySnapshot(snapshot(hosts([{
      ...session('wrong-workspace'),
      workspaceId: 'workspace-other',
    }]))),
    null,
  );
});

test('Work fixture source uses canonical Gateway provider values before normalization', async () => {
  const raw = await createFixtureWorkGateway('ready').fetchSnapshot({ cursor: null });
  const providers = raw.hosts.flatMap((host) =>
    host.workspaces.flatMap((workspace) => workspace.sessions.map((item) => item.provider)),
  ) as string[];
  assert.ok(providers.includes('claude-code'));
  assert.equal(providers.includes('claude'), false);
  assert.equal(providers.includes('direct'), false);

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
    epoch: 'epoch-1',
    sequence: 0,
    hosts: [firstHost, { ...secondHost, workspaces: secondHost.workspaces.slice(0, 1) }],
    attention: [],
  }));
  assert.equal(parseWorkGatewaySnapshot({
    epoch: 'epoch-1',
    sequence: 0,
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
  const secondSessions: SessionSummary[] = new Array(MAX_SESSIONS);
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
    epoch: 'epoch-1',
    sequence: 0,
    hosts: [baseHost, secondHost],
    attention: [],
  });
  const elapsedMs = performance.now() - startedAt;
  assert.equal(parsed, null);
  assert.equal(lateEntryRead, false);
  assert.ok(elapsedMs < 2_000, `global cap rejection took ${elapsedMs.toFixed(1)} ms`);
});
