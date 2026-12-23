import type {
  RunsCursor,
  RunsGatewayClient,
  RunsGatewaySubscription,
} from '../src/features/runs/types';

export const NOW = Date.UTC(2026, 11, 20, 18, 0, 0);

export function capabilities(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    tasks: 'supported',
    delegations: 'supported',
    swarms: 'supported',
    cancelDelegation: 'supported',
    ...overrides,
  };
}

export function task(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'task:v1:turn:one',
    kind: 'turn',
    state: 'running',
    availability: 'reachable',
    provider: 'codex',
    hostId: 'host-1',
    hostName: 'Studio PC',
    updatedAt: NOW,
    source: 'turn_activity',
    sourceFreshness: 'live',
    allowedActions: [],
    ...overrides,
  };
}

export function delegation(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'delegation-1',
    title: 'Implement task',
    sourceAgentName: 'Lead',
    targetProvider: 'codex',
    targetHostId: 'host-1',
    targetHostName: 'Studio PC',
    targetWorkspaceLabel: 'Main',
    permission: 'workspace',
    planState: 'planned',
    queueState: 'ready',
    executionState: null,
    round: null,
    summaryStatus: 'not_generated',
    summaryText: null,
    changedFileCount: 0,
    testCount: 0,
    blockedByDependencies: 0,
    updatedAt: NOW,
    allowedActions: [],
    ...overrides,
  };
}

export function swarm(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    conversationId: 'swarm-1',
    sessionStatus: 'running',
    title: 'Swarm',
    hostName: 'Studio PC',
    workspaceLabel: 'Main',
    activeCount: 1,
    waitingCount: 0,
    stoppedCount: 0,
    killedCount: 0,
    totalMembers: 1,
    boardHeadSeq: 1,
    planDone: 0,
    planTotal: 1,
    updatedAt: NOW,
    members: [
      {
        name: 'worker',
        role: 'worker',
        model: 'Model',
        state: 'working',
        workspaceMode: 'branch',
      },
    ],
    ...overrides,
  };
}

export function snapshot(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    epoch: 'epoch-1',
    sequence: 0,
    capturedAt: NOW,
    capabilities: capabilities(),
    tasks: [task()],
    delegations: [delegation()],
    swarms: [swarm()],
    truncated: false,
    omitted: {
      tasks: 0,
      delegations: 0,
      swarms: 0,
      members: 0,
    },
    ...overrides,
  };
}

export class FakeRunsClient implements RunsGatewayClient {
  readonly snapshots: Array<unknown | Error> = [];
  readonly fetchCalls: Array<RunsCursor | null> = [];
  readonly subscribeCursors: RunsCursor[] = [];
  readonly acks: RunsCursor[] = [];
  subscriptionCloseCalls = 0;
  subscriptionError: Error | null = null;
  onEvent: ((event: unknown) => void) | null = null;
  onDisconnect: ((cause?: unknown) => void) | null = null;

  async fetchSnapshot(input: {
    readonly cursor: RunsCursor | null;
  }): Promise<unknown> {
    this.fetchCalls.push(input.cursor);
    const next = this.snapshots.shift();
    if (!next) throw new Error('missing fake snapshot');
    if (next instanceof Error) throw next;
    return next;
  }

  async subscribe(input: {
    readonly cursor: RunsCursor;
    readonly onEvent: (event: unknown) => void;
    readonly onDisconnect: () => void;
  }): Promise<RunsGatewaySubscription> {
    this.subscribeCursors.push(input.cursor);
    if (this.subscriptionError) throw this.subscriptionError;
    this.onEvent = input.onEvent;
    this.onDisconnect = input.onDisconnect;
    return {
      ack: (cursor) => {
        this.acks.push(cursor);
      },
      close: () => {
        this.subscriptionCloseCalls += 1;
      },
    };
  }
}
