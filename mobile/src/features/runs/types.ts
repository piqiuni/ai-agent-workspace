import type { GatewayIdentity } from '../work/gatewayIdentity';

export const RUNS_CAPABILITY_STATES = ['supported', 'unsupported', 'unknown'] as const;
export type RunsCapabilityState = (typeof RUNS_CAPABILITY_STATES)[number];

export const RUNS_PROVIDERS = ['codex', 'claude-code', 'agy', 'direct'] as const;
export type RunsProviderId = (typeof RUNS_PROVIDERS)[number];

export const RUNS_TASK_KINDS = [
  'turn',
  'queued_message',
  'delegation_run',
  'host_operation',
  'unknown',
] as const;
export type RunsTaskKind = (typeof RUNS_TASK_KINDS)[number];

export const RUNS_TASK_STATES = [
  'queued',
  'running',
  'waiting_approval',
  'cancel_requested',
  'succeeded',
  'failed',
  'stopped',
  'outcome_unknown',
] as const;
export type RunsTaskState = (typeof RUNS_TASK_STATES)[number];

export const RUNS_TASK_AVAILABILITIES = ['reachable', 'offline', 'unknown'] as const;
export type RunsTaskAvailability = (typeof RUNS_TASK_AVAILABILITIES)[number];

export const RUNS_SOURCE_FRESHNESS = ['live', 'recent', 'stale', 'unknown'] as const;
export type RunsSourceFreshness = (typeof RUNS_SOURCE_FRESHNESS)[number];

export const RUNS_TASK_SOURCES = [
  'turn_activity',
  'turn_failure',
  'approval_request',
  'queue_intent',
  'delegation_runtime',
  'host_event',
  'unknown',
] as const;
export type RunsTaskSource = (typeof RUNS_TASK_SOURCES)[number];

export const RUNS_SAFE_ACTION_IDS = ['cancel_delegation_runtime'] as const;
export type RunsSafeActionId = (typeof RUNS_SAFE_ACTION_IDS)[number];

export interface RunsTaskAllowedAction {
  readonly id: RunsSafeActionId;
  readonly requiresConfirmation: true;
}

export interface RunsTaskItem {
  readonly id: string;
  readonly kind: RunsTaskKind;
  readonly state: RunsTaskState;
  readonly availability: RunsTaskAvailability;
  readonly provider: RunsProviderId | null;
  readonly hostId: string;
  readonly hostName: string;
  readonly conversationId?: string;
  readonly nativeId?: string;
  readonly startedAt?: number;
  readonly updatedAt: number;
  readonly endedAt?: number;
  readonly source: RunsTaskSource;
  readonly sourceFreshness: RunsSourceFreshness;
  readonly errorCode?: string;
  readonly title?: string;
  readonly allowedActions: readonly RunsTaskAllowedAction[];
}

export const RUNS_DELEGATION_PLAN_STATES = ['planned', 'canceled', 'expired', 'unknown'] as const;
export type RunsDelegationPlanState = (typeof RUNS_DELEGATION_PLAN_STATES)[number];

export const RUNS_DELEGATION_EXECUTION_STATES = [
  'queued',
  'dispatching',
  'running',
  'cancel_requested',
  'succeeded',
  'failed',
  'canceled',
  'outcome_unknown',
  'completed_with_diff',
  'unknown',
] as const;
export type RunsDelegationExecutionState = (typeof RUNS_DELEGATION_EXECUTION_STATES)[number];

export const RUNS_DELEGATION_QUEUE_STATES = [
  'blocked_by_dependencies',
  'ready',
  'active',
  'unknown',
  'terminal',
] as const;
export type RunsDelegationQueueState = (typeof RUNS_DELEGATION_QUEUE_STATES)[number];

export const RUNS_DELEGATION_ROUND_STATES = [
  'pending_confirmation',
  'confirmed',
  'round_ready',
  'blocked',
  'unknown',
] as const;
export type RunsDelegationRoundState = (typeof RUNS_DELEGATION_ROUND_STATES)[number];

export const RUNS_DELEGATION_SUMMARY_STATUSES = [
  'available',
  'unavailable',
  'blocked',
  'not_generated',
  'unknown',
] as const;
export type RunsDelegationSummaryStatus = (typeof RUNS_DELEGATION_SUMMARY_STATUSES)[number];

export const RUNS_DELEGATION_PERMISSIONS = ['readonly', 'workspace', 'full'] as const;
export type RunsDelegationPermission = (typeof RUNS_DELEGATION_PERMISSIONS)[number];

export interface RunsDelegationRound {
  readonly current: number | null;
  readonly limit: number;
  readonly state: RunsDelegationRoundState;
}

export interface RunsDelegationRecord {
  readonly id: string;
  readonly title?: string;
  readonly sourceAgentName?: string;
  readonly targetProvider: RunsProviderId | null;
  readonly targetHostId: string;
  readonly targetHostName: string;
  readonly targetWorkspaceLabel: string;
  readonly permission: RunsDelegationPermission | null;
  readonly planState: RunsDelegationPlanState;
  readonly queueState: RunsDelegationQueueState;
  readonly executionState: RunsDelegationExecutionState | null;
  readonly executionId?: string;
  readonly round: RunsDelegationRound | null;
  readonly summaryStatus: RunsDelegationSummaryStatus;
  readonly summaryText: string | null;
  readonly changedFileCount: number;
  readonly testCount: number;
  readonly blockedByDependencies: number;
  readonly updatedAt: number;
  readonly allowedActions: readonly RunsTaskAllowedAction[];
}

export interface RunsDelegationItem extends RunsDelegationRecord {
  readonly state: RunsTaskState;
}

export const RUNS_SWARM_SESSION_STATUSES = ['running', 'waiting', 'idle', 'error', 'unknown'] as const;
export type RunsSwarmSessionStatus = (typeof RUNS_SWARM_SESSION_STATUSES)[number];

export const RUNS_SWARM_MEMBER_ROLES = ['coordinator', 'worker', 'unknown'] as const;
export type RunsSwarmMemberRole = (typeof RUNS_SWARM_MEMBER_ROLES)[number];

export const RUNS_SWARM_MEMBER_STATES = ['working', 'waiting', 'stopped', 'killed', 'unknown'] as const;
export type RunsSwarmMemberState = (typeof RUNS_SWARM_MEMBER_STATES)[number];

export const RUNS_SWARM_WORKSPACE_MODES = ['inherit', 'share', 'branch', 'unknown'] as const;
export type RunsSwarmWorkspaceMode = (typeof RUNS_SWARM_WORKSPACE_MODES)[number];

export const RUNS_SWARM_LIFECYCLES = ['live', 'ended', 'unknown'] as const;
export type RunsSwarmLifecycle = (typeof RUNS_SWARM_LIFECYCLES)[number];

export interface RunsSwarmMember {
  readonly name: string;
  readonly role: RunsSwarmMemberRole;
  readonly model: string | null;
  readonly state: RunsSwarmMemberState;
  readonly workspaceMode: RunsSwarmWorkspaceMode;
}

export interface RunsSwarmRecord {
  readonly conversationId: string;
  readonly sessionStatus: RunsSwarmSessionStatus;
  readonly title: string | null;
  readonly hostName: string;
  readonly workspaceLabel: string;
  readonly activeCount: number;
  readonly waitingCount: number;
  readonly stoppedCount: number;
  readonly killedCount: number;
  readonly totalMembers: number;
  readonly boardHeadSeq: number;
  readonly planDone: number;
  readonly planTotal: number;
  readonly updatedAt: number | null;
  readonly members: readonly RunsSwarmMember[];
}

export interface RunsSwarmSummary {
  readonly conversationId: string;
  readonly sessionStatus: RunsSwarmSessionStatus;
  readonly lifecycle: RunsSwarmLifecycle;
  readonly title: string | null;
  readonly hostName: string;
  readonly workspaceLabel: string;
  readonly activeCount: number;
  readonly waitingCount: number;
  readonly stoppedCount: number;
  readonly killedCount: number;
  readonly unknownMemberCount: number;
  readonly totalMembers: number;
  readonly boardHeadSeq: number;
  readonly planDone: number;
  readonly planTotal: number;
  readonly planPercent: number;
  readonly hasActiveWorkers: boolean;
  readonly updatedAt: number | null;
  readonly members: readonly RunsSwarmMember[];
}

export interface RunsCapabilities {
  readonly tasks: RunsCapabilityState;
  readonly delegations: RunsCapabilityState;
  readonly swarms: RunsCapabilityState;
  readonly cancelDelegation: RunsCapabilityState;
}

export interface RunsOmittedCounts {
  readonly tasks: number;
  readonly delegations: number;
  readonly swarms: number;
  readonly members: number;
}

export interface RunsCursor {
  readonly epoch: string;
  readonly sequence: number;
}

export interface RunsGatewaySnapshot {
  readonly epoch: string;
  readonly sequence: number;
  readonly capturedAt: number;
  readonly capabilities: RunsCapabilities;
  readonly tasks: readonly RunsTaskItem[];
  readonly delegations: readonly RunsDelegationRecord[];
  readonly swarms: readonly RunsSwarmRecord[];
  readonly truncated: boolean;
  readonly omitted: RunsOmittedCounts;
}

export interface RunsProjection extends RunsCursor {
  readonly capturedAt: number;
  readonly capabilities: RunsCapabilities;
  readonly tasks: readonly RunsTaskItem[];
  readonly delegations: readonly RunsDelegationItem[];
  readonly swarms: readonly RunsSwarmSummary[];
  readonly truncated: boolean;
  readonly omitted: RunsOmittedCounts;
}

export type RunsGatewayEvent =
  | {
      readonly type: 'runs.task.upsert';
      readonly epoch: string;
      readonly sequence: number;
      readonly task: unknown;
    }
  | {
      readonly type: 'runs.delegation.upsert';
      readonly epoch: string;
      readonly sequence: number;
      readonly delegation: unknown;
    }
  | {
      readonly type: 'runs.swarm.upsert';
      readonly epoch: string;
      readonly sequence: number;
      readonly swarm: unknown;
    };

export type ParsedRunsGatewayEvent =
  | {
      readonly type: 'runs.task.upsert';
      readonly epoch: string;
      readonly sequence: number;
      readonly task: RunsTaskItem;
    }
  | {
      readonly type: 'runs.delegation.upsert';
      readonly epoch: string;
      readonly sequence: number;
      readonly delegation: RunsDelegationRecord;
    }
  | {
      readonly type: 'runs.swarm.upsert';
      readonly epoch: string;
      readonly sequence: number;
      readonly swarm: RunsSwarmRecord;
    };

export interface RunsGatewaySubscription {
  ack?(cursor: RunsCursor): void | Promise<void>;
  close(): void | Promise<void>;
}

export type RunsResyncReason =
  | 'epoch_changed'
  | 'cursor_expired'
  | 'cursor_ahead'
  | 'buffer_overrun'
  | 'schema_changed'
  | 'server_reset';

export interface RunsGatewayClient {
  fetchSnapshot(input: { readonly cursor: RunsCursor | null }): Promise<unknown>;
  subscribe(input: {
    readonly cursor: RunsCursor;
    readonly onEvent: (event: unknown) => void;
    readonly onDisconnect: (cause?: unknown) => void;
    readonly onResync?: (reason: RunsResyncReason) => void;
  }): Promise<RunsGatewaySubscription>;
}

export type RunsPhase =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'empty'
  | 'offline'
  | 'stale'
  | 'revoked'
  | 'resyncing'
  | 'error'
  | 'unsupported'
  | 'permission-denied'
  | 'unknown'
  | 'disposed';

export type RunsErrorCode =
  | 'snapshot_failed'
  | 'subscription_failed'
  | 'malformed_snapshot'
  | 'capability_unknown'
  | 'source_unknown'
  | 'permission_denied'
  | 'server_resync'
  | 'ack_failed'
  | 'event_gap'
  | 'event_epoch_mismatch'
  | 'event_invalid';

export interface RunsState {
  readonly phase: RunsPhase;
  readonly projection: RunsProjection | null;
  readonly cursor: RunsCursor | null;
  readonly identity: GatewayIdentity | null;
  readonly scopeKey: string | null;
  readonly cached: boolean;
  readonly cachedAt: number | null;
  readonly errorCode: RunsErrorCode | null;
  readonly revision: number;
}

export const INITIAL_RUNS_STATE: RunsState = Object.freeze({
  phase: 'idle',
  projection: null,
  cursor: null,
  identity: null,
  scopeKey: null,
  cached: false,
  cachedAt: null,
  errorCode: null,
  revision: 0,
});
