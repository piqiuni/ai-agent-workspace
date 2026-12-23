import type {
  RunsCapabilities,
  RunsDelegationItem,
  RunsDelegationRecord,
  RunsGatewaySnapshot,
  RunsProjection,
  RunsPhase,
  RunsSwarmLifecycle,
  RunsSwarmMember,
  RunsSwarmMemberState,
  RunsSwarmRecord,
  RunsSwarmSummary,
  RunsTaskAllowedAction,
  RunsTaskItem,
  RunsTaskKind,
  RunsTaskState,
} from './types';

export const RUNS_TASK_FILTERS = [
  'all',
  'running',
  'queued',
  'needs_approval',
  'finished',
  'outcome_unknown',
  'host_offline',
] as const;
export type RunsTaskFilter = (typeof RUNS_TASK_FILTERS)[number];
export type RunsTaskKindFilter = RunsTaskKind | 'all';

export interface RunsTaskQuery {
  readonly filter: RunsTaskFilter;
  readonly kind?: RunsTaskKindFilter;
  readonly hostId?: string;
}

export interface RunsTaskSummary {
  readonly total: number;
  readonly active: number;
  readonly queued: number;
  readonly waiting: number;
  readonly failed: number;
  readonly unknown: number;
  readonly finished: number;
  readonly succeeded: number;
  readonly stopped: number;
  readonly cancelRequested: number;
}

export type RunsTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

const EMPTY_ACTIONS: readonly RunsTaskAllowedAction[] = Object.freeze([]);
const MEMBER_STATE_PRIORITY: Readonly<Record<RunsSwarmMemberState, number>> = {
  working: 0,
  waiting: 1,
  stopped: 2,
  unknown: 3,
  killed: 4,
};

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareUpdated(
  left: { readonly updatedAt: number | null; readonly id: string },
  right: { readonly updatedAt: number | null; readonly id: string },
): number {
  const leftTime = left.updatedAt ?? -1;
  const rightTime = right.updatedAt ?? -1;
  if (leftTime !== rightTime) return rightTime - leftTime;
  return compareText(left.id, right.id);
}

function safeTaskActions(
  task: Pick<
    RunsTaskItem,
    'kind' | 'state' | 'availability' | 'sourceFreshness' | 'allowedActions'
  >,
  capabilities: RunsCapabilities,
): readonly RunsTaskAllowedAction[] {
  if (
    capabilities.cancelDelegation !== 'supported' ||
    task.kind !== 'delegation_run' ||
    task.state !== 'running' ||
    task.availability !== 'reachable' ||
    (task.sourceFreshness !== 'live' && task.sourceFreshness !== 'recent')
  ) {
    return EMPTY_ACTIONS;
  }
  const actions = task.allowedActions.filter(
    (action) => action.id === 'cancel_delegation_runtime',
  );
  if (actions.length === 0) return EMPTY_ACTIONS;
  return Object.freeze(
    actions.map((action) =>
      Object.freeze({
        id: action.id,
        requiresConfirmation: true as const,
      }),
    ),
  );
}

export function projectRunsTask(
  task: RunsTaskItem,
  capabilities: RunsCapabilities,
): RunsTaskItem {
  return Object.freeze({
    ...task,
    allowedActions: safeTaskActions(task, capabilities),
  });
}

export function deriveDelegationState(
  delegation: Pick<
    RunsDelegationRecord,
    'executionState' | 'planState' | 'queueState'
  >,
): RunsTaskState {
  switch (delegation.executionState) {
    case 'queued':
      return 'queued';
    case 'dispatching':
    case 'running':
      return 'running';
    case 'cancel_requested':
      return 'cancel_requested';
    case 'succeeded':
    case 'completed_with_diff':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'canceled':
      return 'stopped';
    case 'outcome_unknown':
    case 'unknown':
      return 'outcome_unknown';
    case null:
      break;
  }
  if (delegation.planState === 'canceled' || delegation.planState === 'expired') {
    return 'stopped';
  }
  if (delegation.queueState === 'active') return 'running';
  if (
    delegation.queueState === 'ready' ||
    delegation.queueState === 'blocked_by_dependencies'
  ) {
    return 'queued';
  }
  return 'outcome_unknown';
}

export function projectRunsDelegation(
  delegation: RunsDelegationRecord,
): RunsDelegationItem {
  return Object.freeze({
    ...delegation,
    state: deriveDelegationState(delegation),
    round: delegation.round ? Object.freeze({ ...delegation.round }) : null,
    summaryText:
      delegation.summaryStatus === 'available' ? delegation.summaryText : null,
    allowedActions: EMPTY_ACTIONS,
  });
}

export function deriveSwarmLifecycle(
  sessionStatus: RunsSwarmRecord['sessionStatus'],
): RunsSwarmLifecycle {
  if (sessionStatus === 'running' || sessionStatus === 'waiting') return 'live';
  if (sessionStatus === 'idle' || sessionStatus === 'error') return 'ended';
  return 'unknown';
}

function countMemberState(
  members: readonly RunsSwarmMember[],
  state: RunsSwarmMemberState,
): number {
  return members.filter((member) => member.state === state).length;
}

function compareSwarmMembers(left: RunsSwarmMember, right: RunsSwarmMember): number {
  const priority = MEMBER_STATE_PRIORITY[left.state] - MEMBER_STATE_PRIORITY[right.state];
  return priority !== 0 ? priority : compareText(left.name, right.name);
}

export function projectRunsSwarm(swarm: RunsSwarmRecord): RunsSwarmSummary {
  const lifecycle = deriveSwarmLifecycle(swarm.sessionStatus);
  const members = Object.freeze([...swarm.members].sort(compareSwarmMembers));
  const hasMembers = members.length > 0;
  const working = hasMembers ? countMemberState(members, 'working') : swarm.activeCount;
  const waiting = hasMembers ? countMemberState(members, 'waiting') : swarm.waitingCount;
  const stopped = hasMembers
    ? countMemberState(members, 'stopped')
    : swarm.stoppedCount +
      (lifecycle === 'ended' ? swarm.activeCount + swarm.waitingCount : 0);
  const killed = hasMembers ? countMemberState(members, 'killed') : swarm.killedCount;
  const totalMembers = hasMembers ? members.length : swarm.totalMembers;
  const unknownMemberCount = hasMembers
    ? countMemberState(members, 'unknown')
    : Math.max(
        0,
        totalMembers -
          stopped -
          killed -
          (lifecycle === 'live' ? working + waiting : 0),
      );
  const activeCount = lifecycle === 'live' ? working : 0;
  const waitingCount = lifecycle === 'live' ? waiting : 0;
  const planTotal = swarm.planTotal;
  const planDone = Math.min(swarm.planDone, planTotal);
  return Object.freeze({
    conversationId: swarm.conversationId,
    sessionStatus: swarm.sessionStatus,
    lifecycle,
    title: swarm.title,
    hostName: swarm.hostName,
    workspaceLabel: swarm.workspaceLabel,
    activeCount,
    waitingCount,
    stoppedCount: stopped,
    killedCount: killed,
    unknownMemberCount,
    totalMembers,
    boardHeadSeq: swarm.boardHeadSeq,
    planDone,
    planTotal,
    planPercent: planTotal > 0 ? Math.min(100, Math.round((planDone / planTotal) * 100)) : 0,
    hasActiveWorkers: lifecycle === 'live' && activeCount > 0,
    updatedAt: swarm.updatedAt,
    members,
  });
}

export function sortRunsTasks(tasks: readonly RunsTaskItem[]): readonly RunsTaskItem[] {
  return Object.freeze(
    [...tasks].sort((left, right) =>
      compareUpdated(
        { updatedAt: left.updatedAt, id: left.id },
        { updatedAt: right.updatedAt, id: right.id },
      ),
    ),
  );
}

export function sortRunsDelegations(
  delegations: readonly RunsDelegationItem[],
): readonly RunsDelegationItem[] {
  return Object.freeze(
    [...delegations].sort((left, right) =>
      compareUpdated(
        { updatedAt: left.updatedAt, id: left.id },
        { updatedAt: right.updatedAt, id: right.id },
      ),
    ),
  );
}

export function sortRunsSwarms(
  swarms: readonly RunsSwarmSummary[],
): readonly RunsSwarmSummary[] {
  return Object.freeze(
    [...swarms].sort((left, right) =>
      compareUpdated(
        { updatedAt: left.updatedAt, id: left.conversationId },
        { updatedAt: right.updatedAt, id: right.conversationId },
      ),
    ),
  );
}

export function projectRunsSnapshot(snapshot: RunsGatewaySnapshot): RunsProjection {
  const tasks =
    snapshot.capabilities.tasks === 'supported'
      ? sortRunsTasks(
          snapshot.tasks.map((task) =>
            projectRunsTask(task, snapshot.capabilities),
          ),
        )
      : Object.freeze([] as RunsTaskItem[]);
  const delegations =
    snapshot.capabilities.delegations === 'supported'
      ? sortRunsDelegations(snapshot.delegations.map(projectRunsDelegation))
      : Object.freeze([] as RunsDelegationItem[]);
  const swarms =
    snapshot.capabilities.swarms === 'supported'
      ? sortRunsSwarms(snapshot.swarms.map(projectRunsSwarm))
      : Object.freeze([] as RunsSwarmSummary[]);
  return Object.freeze({
    epoch: snapshot.epoch,
    sequence: snapshot.sequence,
    capturedAt: snapshot.capturedAt,
    capabilities: snapshot.capabilities,
    tasks,
    delegations,
    swarms,
    truncated: snapshot.truncated,
    omitted: snapshot.omitted,
  });
}

export function projectHasContent(projection: RunsProjection): boolean {
  return (
    projection.tasks.length > 0 ||
    projection.delegations.length > 0 ||
    projection.swarms.length > 0 ||
    projection.truncated
  );
}

export function areAllCapabilitiesSupported(capabilities: RunsCapabilities): boolean {
  return (
    capabilities.tasks === 'supported' &&
    capabilities.delegations === 'supported' &&
    capabilities.swarms === 'supported'
  );
}

export function availableTaskActions(
  task: RunsTaskItem,
  projection: RunsProjection,
  phase: RunsPhase,
): readonly RunsTaskAllowedAction[] {
  if (phase !== 'ready') return EMPTY_ACTIONS;
  return safeTaskActions(task, projection.capabilities);
}

export function isTerminalTaskState(state: RunsTaskState): boolean {
  return (
    state === 'succeeded' ||
    state === 'failed' ||
    state === 'stopped' ||
    state === 'outcome_unknown'
  );
}

export function taskStateTone(state: RunsTaskState): RunsTone {
  switch (state) {
    case 'running':
      return 'accent';
    case 'queued':
    case 'stopped':
      return 'neutral';
    case 'waiting_approval':
    case 'cancel_requested':
      return 'warning';
    case 'succeeded':
      return 'success';
    case 'failed':
    case 'outcome_unknown':
      return 'danger';
  }
}

export function swarmLifecycleTone(lifecycle: RunsSwarmLifecycle): RunsTone {
  return lifecycle === 'live' ? 'accent' : lifecycle === 'ended' ? 'neutral' : 'warning';
}

export function swarmMemberStateTone(state: RunsSwarmMemberState): RunsTone {
  switch (state) {
    case 'working':
      return 'accent';
    case 'waiting':
    case 'unknown':
      return 'warning';
    case 'stopped':
      return 'neutral';
    case 'killed':
      return 'danger';
  }
}

export function taskMatchesFilter(
  task: RunsTaskItem,
  filter: RunsTaskFilter,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'running':
      return task.state === 'running' || task.state === 'cancel_requested';
    case 'queued':
      return task.state === 'queued';
    case 'needs_approval':
      return task.state === 'waiting_approval';
    case 'finished':
      return (
        task.state === 'succeeded' ||
        task.state === 'failed' ||
        task.state === 'stopped'
      );
    case 'outcome_unknown':
      return task.state === 'outcome_unknown';
    case 'host_offline':
      return task.availability === 'offline';
  }
}

export function filterRunsTasks(
  tasks: readonly RunsTaskItem[],
  query: RunsTaskQuery,
): readonly RunsTaskItem[] {
  return Object.freeze(
    tasks.filter(
      (task) =>
        taskMatchesFilter(task, query.filter) &&
        (!query.kind || query.kind === 'all' || task.kind === query.kind) &&
        (!query.hostId || task.hostId === query.hostId),
    ),
  );
}

export function runsTaskFilterCounts(
  tasks: readonly RunsTaskItem[],
  scope: {
    readonly kind?: RunsTaskKindFilter;
    readonly hostId?: string;
  } = {},
): Readonly<Record<RunsTaskFilter, number>> {
  const scoped = tasks.filter(
    (task) =>
      (!scope.kind || scope.kind === 'all' || task.kind === scope.kind) &&
      (!scope.hostId || task.hostId === scope.hostId),
  );
  return Object.freeze(
    Object.fromEntries(
      RUNS_TASK_FILTERS.map((filter) => [
        filter,
        scoped.filter((task) => taskMatchesFilter(task, filter)).length,
      ]),
    ) as Record<RunsTaskFilter, number>,
  );
}

export function summarizeRunsTasks(
  tasks: readonly RunsTaskItem[],
): RunsTaskSummary {
  const summary = {
    total: tasks.length,
    active: 0,
    queued: 0,
    waiting: 0,
    failed: 0,
    unknown: 0,
    finished: 0,
    succeeded: 0,
    stopped: 0,
    cancelRequested: 0,
  };
  for (const task of tasks) {
    if (task.state === 'running' || task.state === 'cancel_requested') summary.active += 1;
    if (task.state === 'queued') summary.queued += 1;
    if (task.state === 'waiting_approval') summary.waiting += 1;
    if (task.state === 'cancel_requested') summary.cancelRequested += 1;
    if (task.state === 'failed') summary.failed += 1;
    if (task.state === 'outcome_unknown') summary.unknown += 1;
    if (task.state === 'succeeded') summary.succeeded += 1;
    if (task.state === 'stopped') summary.stopped += 1;
    if (
      task.state === 'succeeded' ||
      task.state === 'failed' ||
      task.state === 'stopped'
    ) {
      summary.finished += 1;
    }
  }
  return Object.freeze(summary);
}
