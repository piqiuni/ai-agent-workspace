import type { ScenarioId } from '../../domain/types';
import type {
  RunsCapabilityState,
  RunsGatewayClient,
  RunsGatewaySnapshot,
  RunsGatewaySubscription,
} from './types';

function cancelAction(delegationId: string, executionId: string) {
  return {
    id: 'cancel_delegation_runtime',
    method: 'POST',
    path: `/api/delegations/${delegationId}/runtime/${executionId}/cancel`,
  };
}

export function createFixtureRunsSnapshot(now = Date.now()): unknown {
  return {
    epoch: 'fixture-runs-v1',
    sequence: 0,
    capturedAt: now,
    capabilities: {
      tasks: 'supported',
      delegations: 'supported',
      swarms: 'supported',
      cancelDelegation: 'unsupported',
    },
    tasks: [
      {
        id: 'task:v1:delegation_run:relay',
        kind: 'delegation_run',
        state: 'running',
        availability: 'reachable',
        provider: 'claude-code',
        hostId: 'host-studio',
        hostName: 'Studio PC',
        conversationId: 'session-relay',
        nativeId: 'exec-relay-1',
        startedAt: now - 6 * 60_000,
        updatedAt: now - 20_000,
        source: 'delegation_runtime',
        sourceFreshness: 'live',
        title: 'Implement Relay frame router',
        allowedActions: [cancelAction('delegation-relay', 'exec-relay-1')],
      },
      {
        id: 'task:v1:turn:mobile-review',
        kind: 'turn',
        state: 'waiting_approval',
        availability: 'reachable',
        provider: 'codex',
        hostId: 'host-studio',
        hostName: 'Studio PC',
        conversationId: 'session-mobile',
        nativeId: 'turn-mobile-review',
        startedAt: now - 5 * 60_000,
        updatedAt: now - 2 * 60_000,
        source: 'approval_request',
        sourceFreshness: 'live',
        title: 'Review mobile shell changes',
        allowedActions: [],
      },
      {
        id: 'task:v1:queued_message:benchmark',
        kind: 'queued_message',
        state: 'outcome_unknown',
        availability: 'reachable',
        provider: 'codex',
        hostId: 'host-zgca',
        hostName: 'Build Host · zgca',
        conversationId: 'session-bench',
        updatedAt: now - 9 * 60_000,
        endedAt: now - 9 * 60_000,
        source: 'queue_intent',
        sourceFreshness: 'recent',
        title: 'GPU benchmark sweep',
        allowedActions: [],
      },
      {
        id: 'task:v1:turn:archive-release',
        kind: 'turn',
        state: 'failed',
        availability: 'offline',
        provider: 'codex',
        hostId: 'host-archive',
        hostName: 'Archive Host',
        conversationId: 'session-archive',
        nativeId: 'turn-archive-release',
        updatedAt: now - 2 * 24 * 60 * 60_000,
        endedAt: now - 2 * 24 * 60 * 60_000,
        source: 'turn_failure',
        sourceFreshness: 'stale',
        errorCode: 'provider_exit',
        title: 'Archive old release notes',
        allowedActions: [],
      },
      {
        id: 'task:v1:turn:provider-badges',
        kind: 'turn',
        state: 'succeeded',
        availability: 'reachable',
        provider: 'agy',
        hostId: 'host-studio',
        hostName: 'Studio PC',
        conversationId: 'session-agy',
        nativeId: 'turn-provider-badges',
        startedAt: now - 40 * 60_000,
        updatedAt: now - 31 * 60_000,
        endedAt: now - 31 * 60_000,
        source: 'turn_activity',
        sourceFreshness: 'recent',
        title: 'Refine provider capability badges',
        allowedActions: [],
      },
      {
        id: 'task:v1:delegation_run:benchmark-summary',
        kind: 'delegation_run',
        state: 'queued',
        availability: 'reachable',
        provider: 'codex',
        hostId: 'host-studio',
        hostName: 'Studio PC',
        updatedAt: now - 4 * 60_000,
        source: 'delegation_runtime',
        sourceFreshness: 'live',
        title: 'Draft benchmark summary',
        allowedActions: [cancelAction('delegation-bench', 'exec-bench-1')],
      },
      {
        id: 'task:v1:turn:dependency-scan',
        kind: 'turn',
        state: 'stopped',
        availability: 'unknown',
        provider: 'claude-code',
        hostId: 'host-studio',
        hostName: 'Studio PC',
        updatedAt: now - 62 * 60_000,
        endedAt: now - 62 * 60_000,
        source: 'turn_activity',
        sourceFreshness: 'unknown',
        title: 'Canceled dependency scan',
        allowedActions: [],
      },
      {
        id: 'task:v1:delegation_run:migration',
        kind: 'delegation_run',
        state: 'cancel_requested',
        availability: 'reachable',
        provider: 'agy',
        hostId: 'host-zgca',
        hostName: 'Build Host · zgca',
        updatedAt: now - 7 * 60_000,
        source: 'delegation_runtime',
        sourceFreshness: 'recent',
        title: 'Stop background migration',
        allowedActions: [cancelAction('delegation-migration', 'exec-migration-1')],
      },
      {
        id: 'task:v1:turn:paused-provider',
        kind: 'turn',
        state: 'paused',
        availability: 'degraded',
        provider: 'direct',
        hostId: 'host-studio',
        hostName: 'Studio PC',
        updatedAt: now - 13 * 60_000,
        source: 'turn_activity',
        sourceFreshness: 'unknown',
        title: 'Provider state not recognized',
        allowedActions: [],
      },
    ],
    delegations: [
      {
        id: 'delegation-relay',
        title: 'Relay frame router',
        sourceAgentName: 'Mobile lead',
        targetProvider: 'claude-code',
        targetHostId: 'host-studio',
        targetHostName: 'Studio PC',
        targetWorkspaceLabel: 'sovrel-core',
        permission: 'workspace',
        planState: 'planned',
        queueState: 'active',
        executionState: 'running',
        executionId: 'exec-relay-1',
        round: { current: 1, limit: 2, state: 'confirmed' },
        summaryStatus: 'not_generated',
        summaryText: null,
        changedFileCount: 0,
        testCount: 0,
        blockedByDependencies: 0,
        updatedAt: now - 20_000,
        allowedActions: [cancelAction('delegation-relay', 'exec-relay-1')],
      },
      {
        id: 'delegation-bench',
        title: 'Benchmark mobile protocol',
        sourceAgentName: 'Benchmark lead',
        targetProvider: 'codex',
        targetHostId: 'host-zgca',
        targetHostName: 'Build Host · zgca',
        targetWorkspaceLabel: 'sovrel-bench',
        permission: 'readonly',
        planState: 'planned',
        queueState: 'ready',
        executionState: 'queued',
        executionId: 'exec-bench-1',
        round: { current: null, limit: 2, state: 'round_ready' },
        summaryStatus: 'not_generated',
        summaryText: null,
        changedFileCount: 0,
        testCount: 0,
        blockedByDependencies: 1,
        updatedAt: now - 4 * 60_000,
        allowedActions: [],
      },
      {
        id: 'delegation-unknown',
        title: 'Inspect unknown benchmark outcome',
        sourceAgentName: 'Mobile lead',
        targetProvider: 'codex',
        targetHostId: 'host-zgca',
        targetHostName: 'Build Host · zgca',
        targetWorkspaceLabel: 'sovrel-bench',
        permission: 'readonly',
        planState: 'planned',
        queueState: 'unknown',
        executionState: 'outcome_unknown',
        executionId: 'exec-unknown-1',
        round: null,
        summaryStatus: 'unavailable',
        summaryText: null,
        changedFileCount: 0,
        testCount: 0,
        blockedByDependencies: 0,
        updatedAt: now - 9 * 60_000,
        allowedActions: [],
      },
      {
        id: 'delegation-badges',
        title: 'Provider capability badges',
        sourceAgentName: 'UI lead',
        targetProvider: 'agy',
        targetHostId: 'host-studio',
        targetHostName: 'Studio PC',
        targetWorkspaceLabel: 'provider-controls',
        permission: 'workspace',
        planState: 'planned',
        queueState: 'terminal',
        executionState: 'succeeded',
        executionId: 'exec-badges-1',
        round: { current: 1, limit: 1, state: 'confirmed' },
        summaryStatus: 'available',
        summaryText: 'All checks passed. Three files changed.',
        changedFileCount: 3,
        testCount: 2,
        blockedByDependencies: 0,
        updatedAt: now - 31 * 60_000,
        allowedActions: [],
      },
    ],
    swarms: [
      {
        conversationId: 'swarm-mobile',
        sessionStatus: 'running',
        title: 'Mobile shell swarm',
        hostName: 'Studio PC',
        workspaceLabel: 'sovrel-core',
        activeCount: 2,
        waitingCount: 1,
        stoppedCount: 1,
        killedCount: 0,
        totalMembers: 4,
        boardHeadSeq: 18,
        planDone: 2,
        planTotal: 4,
        updatedAt: now - 45_000,
        members: [
          { name: 'coordinator', role: 'coordinator', model: 'Gemini Pro', state: 'working', workspaceMode: 'share' },
          { name: 'protocol-worker', role: 'worker', model: 'Gemini Pro', state: 'working', workspaceMode: 'branch' },
          { name: 'ui-worker', role: 'worker', model: 'Gemini Flash', state: 'waiting', workspaceMode: 'inherit' },
          { name: 'docs-worker', role: 'worker', model: null, state: 'stopped', workspaceMode: 'branch' },
        ],
      },
      {
        conversationId: 'swarm-archive',
        sessionStatus: 'idle',
        title: 'Archived AGY swarm',
        hostName: 'Archive Host',
        workspaceLabel: 'release-audit',
        activeCount: 2,
        waitingCount: 1,
        stoppedCount: 0,
        killedCount: 0,
        totalMembers: 3,
        boardHeadSeq: 7,
        planDone: 3,
        planTotal: 3,
        updatedAt: now - 2 * 24 * 60 * 60_000,
        members: [],
      },
    ],
    truncated: false,
    omitted: {
      tasks: 0,
      delegations: 0,
      swarms: 0,
      members: 0,
    },
  };
}

function emptySnapshot(now: number): RunsGatewaySnapshot {
  return {
    epoch: 'fixture-runs-empty-v1',
    sequence: 0,
    capturedAt: now,
    capabilities: {
      tasks: 'supported',
      delegations: 'supported',
      swarms: 'supported',
      cancelDelegation: 'supported',
    },
    tasks: [],
    delegations: [],
    swarms: [],
    truncated: false,
    omitted: {
      tasks: 0,
      delegations: 0,
      swarms: 0,
      members: 0,
    },
  };
}

export function createFixtureRunsGateway(
  scenarioId: ScenarioId,
  options: {
    readonly readCapability?: RunsCapabilityState;
    readonly cancelDelegation?: RunsCapabilityState;
  } = {},
): RunsGatewayClient {
  const now = Date.now();
  const snapshot =
    scenarioId === 'empty'
      ? emptySnapshot(now)
      : createFixtureRunsSnapshot(now);
  const applyOverrides = (value: unknown): unknown => {
    if (
      !options.readCapability &&
      !options.cancelDelegation
    ) {
      return value;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    const capabilities =
      record.capabilities &&
      typeof record.capabilities === 'object' &&
      !Array.isArray(record.capabilities)
        ? (record.capabilities as Record<string, unknown>)
        : {};
    return {
      ...record,
      capabilities: {
        ...capabilities,
        ...(options.readCapability
          ? {
              tasks: options.readCapability,
              delegations: options.readCapability,
              swarms: options.readCapability,
            }
          : {}),
        ...(options.cancelDelegation
          ? { cancelDelegation: options.cancelDelegation }
          : {}),
      },
    };
  };
  return {
    fetchSnapshot() {
      if (scenarioId === 'loading') {
        return new Promise<unknown>(() => undefined);
      }
      if (scenarioId === 'error') {
        return Promise.reject(
          Object.assign(new Error('snapshot failed'), { code: 'snapshot_failed' }),
        );
      }
      return Promise.resolve(applyOverrides(snapshot));
    },
    subscribe() {
      if (scenarioId === 'offline') {
        return Promise.reject(
          Object.assign(new Error('transport offline'), { code: 'transport_offline' }),
        );
      }
      return Promise.resolve<RunsGatewaySubscription>({ close() {} });
    },
  };
}
