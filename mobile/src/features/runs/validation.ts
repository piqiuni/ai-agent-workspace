import {
  RUNS_CAPABILITY_STATES,
  RUNS_DELEGATION_EXECUTION_STATES,
  RUNS_DELEGATION_PERMISSIONS,
  RUNS_DELEGATION_PLAN_STATES,
  RUNS_DELEGATION_QUEUE_STATES,
  RUNS_DELEGATION_ROUND_STATES,
  RUNS_DELEGATION_SUMMARY_STATUSES,
  RUNS_PROVIDERS,
  RUNS_SOURCE_FRESHNESS,
  RUNS_SWARM_MEMBER_ROLES,
  RUNS_SWARM_MEMBER_STATES,
  RUNS_SWARM_SESSION_STATUSES,
  RUNS_SWARM_WORKSPACE_MODES,
  RUNS_TASK_AVAILABILITIES,
  RUNS_TASK_KINDS,
  RUNS_TASK_SOURCES,
  RUNS_TASK_STATES,
  type ParsedRunsGatewayEvent,
  type RunsCapabilities,
  type RunsCapabilityState,
  type RunsDelegationExecutionState,
  type RunsDelegationPermission,
  type RunsDelegationPlanState,
  type RunsDelegationQueueState,
  type RunsDelegationRecord,
  type RunsDelegationRound,
  type RunsDelegationRoundState,
  type RunsDelegationSummaryStatus,
  type RunsGatewaySnapshot,
  type RunsOmittedCounts,
  type RunsProviderId,
  type RunsSafeActionId,
  type RunsSourceFreshness,
  type RunsSwarmMember,
  type RunsSwarmMemberRole,
  type RunsSwarmMemberState,
  type RunsSwarmRecord,
  type RunsSwarmSessionStatus,
  type RunsSwarmWorkspaceMode,
  type RunsTaskAllowedAction,
  type RunsTaskAvailability,
  type RunsTaskItem,
  type RunsTaskKind,
  type RunsTaskSource,
  type RunsTaskState,
} from './types';

const MAX_TASKS = 500;
const MAX_DELEGATIONS = 200;
const MAX_SWARMS = 64;
const MAX_SWARM_MEMBERS = 64;
const MAX_TEXT = 2_000;
const MAX_TIMESTAMP = 8_640_000_000_000_000;
const SAFE_ERROR_CODE = /^[A-Za-z0-9._-]{1,128}$/;
const RUNTIME_CANCEL_PATH =
  /^\/api\/delegations\/[^/?#]+\/runtime\/[^/?#]+\/cancel\/?$/;
const ABSOLUTE_PATH_PATTERN =
  /(?:file:\/\/|(?:^|[\s("'`=\[])(?:[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|~[\\/]|\/(?:Users|home|root|tmp|var|etc|opt|usr|mnt|workspace|Volumes|proc|dev|sys)(?:\/|$)))/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  return (
    required.every((key) => Object.prototype.hasOwnProperty.call(value, key)) &&
    Object.keys(value).every((key) => allowed.has(key))
  );
}

function isSafeId(value: unknown, max = 512): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    value.trim() === value &&
    !/[\s\u0000-\u001f\u007f]/.test(value) &&
    !ABSOLUTE_PATH_PATTERN.test(value)
  );
}

function cleanDisplayText(value: string, max: number): string | null {
  const stripped = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!stripped || ABSOLUTE_PATH_PATTERN.test(stripped)) return null;
  const truncated = stripped.slice(0, max).trim();
  return truncated || null;
}

function readRequiredText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  return cleanDisplayText(value, max);
}

function readOptionalText(
  value: Record<string, unknown>,
  key: string,
  max: number,
): { readonly ok: boolean; readonly value: string | null } {
  if (!Object.prototype.hasOwnProperty.call(value, key)) {
    return { ok: true, value: null };
  }
  const raw = value[key];
  if (raw === null) return { ok: true, value: null };
  const clean = readRequiredText(raw, max);
  return clean === null ? { ok: false, value: null } : { ok: true, value: clean };
}

function readOptionalId(
  value: Record<string, unknown>,
  key: string,
  max = 512,
): { readonly ok: boolean; readonly value: string | null } {
  if (!Object.prototype.hasOwnProperty.call(value, key)) {
    return { ok: true, value: null };
  }
  const raw = value[key];
  if (raw === null) return { ok: true, value: null };
  return isSafeId(raw, max)
    ? { ok: true, value: raw }
    : { ok: false, value: null };
}

function isTimestamp(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_TIMESTAMP
  );
}

function isBoundedCount(value: unknown, max = 1_000_000): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= max
  );
}

function includesValue<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

function normalizeCapability(value: unknown): RunsCapabilityState | null {
  return includesValue(RUNS_CAPABILITY_STATES, value) ? value : null;
}

function normalizeProvider(value: unknown): RunsProviderId | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string' || !value || value.length > 64) return undefined;
  const normalized = value === 'claude' ? 'claude-code' : value;
  return includesValue(RUNS_PROVIDERS, normalized) ? normalized : null;
}

function normalizeTaskKind(value: unknown): RunsTaskKind | null {
  if (typeof value !== 'string' || !value || value.length > 64) return null;
  return includesValue(RUNS_TASK_KINDS, value) && value !== 'unknown' ? value : 'unknown';
}

function normalizeTaskState(value: unknown): RunsTaskState | null {
  if (typeof value !== 'string' || !value || value.length > 64) return null;
  if (includesValue(RUNS_TASK_STATES, value)) return value;
  if (value === 'completed') return 'succeeded';
  if (value === 'waiting-approval') return 'waiting_approval';
  if (value === 'outcome-unknown') return 'outcome_unknown';
  if (value === 'canceled' || value === 'cancelled') return 'stopped';
  return 'outcome_unknown';
}

function normalizeAvailability(value: unknown): RunsTaskAvailability | null {
  if (typeof value !== 'string' || !value || value.length > 64) return null;
  if (includesValue(RUNS_TASK_AVAILABILITIES, value)) return value;
  if (value === 'online') return 'reachable';
  if (value === 'degraded') return 'unknown';
  return 'unknown';
}

function normalizeFreshness(value: unknown): RunsSourceFreshness | null {
  if (typeof value !== 'string' || !value || value.length > 64) return null;
  return includesValue(RUNS_SOURCE_FRESHNESS, value) ? value : 'unknown';
}

function normalizeTaskSource(value: unknown): RunsTaskSource | null {
  if (typeof value !== 'string' || !value || value.length > 64) return null;
  return includesValue(RUNS_TASK_SOURCES, value) && value !== 'unknown' ? value : 'unknown';
}

function normalizePlanState(value: unknown): RunsDelegationPlanState | null {
  if (typeof value !== 'string' || !value || value.length > 64) return null;
  return includesValue(RUNS_DELEGATION_PLAN_STATES, value) && value !== 'unknown'
    ? value
    : 'unknown';
}

function normalizeExecutionState(value: unknown): RunsDelegationExecutionState | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string' || !value || value.length > 64) return undefined;
  if (includesValue(RUNS_DELEGATION_EXECUTION_STATES, value)) return value;
  if (value === 'completed') return 'completed_with_diff';
  if (value === 'cancelled') return 'canceled';
  return 'unknown';
}

function normalizeQueueState(value: unknown): RunsDelegationQueueState | null {
  if (typeof value !== 'string' || !value || value.length > 64) return null;
  return includesValue(RUNS_DELEGATION_QUEUE_STATES, value) && value !== 'unknown'
    ? value
    : 'unknown';
}

function normalizeRoundState(value: unknown): RunsDelegationRoundState | null {
  if (typeof value !== 'string' || !value || value.length > 64) return null;
  return includesValue(RUNS_DELEGATION_ROUND_STATES, value) && value !== 'unknown'
    ? value
    : 'unknown';
}

function normalizeSummaryStatus(value: unknown): RunsDelegationSummaryStatus | null {
  if (typeof value !== 'string' || !value || value.length > 64) return null;
  return includesValue(RUNS_DELEGATION_SUMMARY_STATUSES, value) && value !== 'unknown'
    ? value
    : 'unknown';
}

function normalizePermission(value: unknown): RunsDelegationPermission | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string' || !value || value.length > 64) return undefined;
  return includesValue(RUNS_DELEGATION_PERMISSIONS, value) ? value : null;
}

function normalizeSwarmSessionStatus(value: unknown): RunsSwarmSessionStatus | null {
  if (typeof value !== 'string' || !value || value.length > 64) return null;
  if (includesValue(RUNS_SWARM_SESSION_STATUSES, value)) return value;
  if (value === 'completed') return 'idle';
  if (value === 'failed') return 'error';
  if (value === 'outcome-unknown' || value === 'outcome_unknown') return 'unknown';
  return 'unknown';
}

function normalizeSwarmMemberRole(value: unknown): RunsSwarmMemberRole | null {
  if (typeof value !== 'string' || !value || value.length > 64) return null;
  return includesValue(RUNS_SWARM_MEMBER_ROLES, value) && value !== 'unknown'
    ? value
    : 'unknown';
}

function normalizeSwarmMemberState(value: unknown): RunsSwarmMemberState | null {
  if (typeof value !== 'string' || !value || value.length > 64) return null;
  return includesValue(RUNS_SWARM_MEMBER_STATES, value) && value !== 'unknown'
    ? value
    : 'unknown';
}

function normalizeSwarmWorkspaceMode(value: unknown): RunsSwarmWorkspaceMode | null {
  if (typeof value !== 'string' || !value || value.length > 64) return null;
  return includesValue(RUNS_SWARM_WORKSPACE_MODES, value) && value !== 'unknown'
    ? value
    : 'unknown';
}

function parseCapabilities(value: unknown): RunsCapabilities | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['tasks', 'delegations', 'swarms', 'cancelDelegation'])
  ) {
    return null;
  }
  const tasks = normalizeCapability(value.tasks);
  const delegations = normalizeCapability(value.delegations);
  const swarms = normalizeCapability(value.swarms);
  const cancelDelegation = normalizeCapability(value.cancelDelegation);
  if (!tasks || !delegations || !swarms || !cancelDelegation) return null;
  return Object.freeze({ tasks, delegations, swarms, cancelDelegation });
}

function parseOmittedCounts(value: unknown): RunsOmittedCounts | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['tasks', 'delegations', 'swarms', 'members']) ||
    !isBoundedCount(value.tasks) ||
    !isBoundedCount(value.delegations) ||
    !isBoundedCount(value.swarms) ||
    !isBoundedCount(value.members)
  ) {
    return null;
  }
  return Object.freeze({
    tasks: value.tasks,
    delegations: value.delegations,
    swarms: value.swarms,
    members: value.members,
  });
}

function parseAllowedActionId(entry: unknown): RunsSafeActionId | null {
  if (entry === 'cancel_delegation_runtime') return entry;
  if (!isRecord(entry) || entry.id !== 'cancel_delegation_runtime') return null;
  const keys = Object.keys(entry);
  if (keys.length === 1 && keys[0] === 'id') return entry.id;
  if (
    keys.length === 2 &&
    keys.includes('id') &&
    keys.includes('requiresConfirmation') &&
    entry.requiresConfirmation === true
  ) {
    return entry.id;
  }
  if (
    keys.length === 3 &&
    keys.includes('id') &&
    keys.includes('method') &&
    keys.includes('path') &&
    entry.method === 'POST' &&
    typeof entry.path === 'string' &&
    RUNTIME_CANCEL_PATH.test(entry.path)
  ) {
    return entry.id;
  }
  return null;
}

function parseAllowedActions(value: unknown): readonly RunsTaskAllowedAction[] | null {
  if (!Array.isArray(value) || value.length > 16) return null;
  const unique = new Set<RunsSafeActionId>();
  for (const entry of value) {
    const id = parseAllowedActionId(entry);
    if (id) unique.add(id);
  }
  return Object.freeze(
    [...unique].map((id) =>
      Object.freeze({ id, requiresConfirmation: true as const }),
    ),
  );
}

export function parseRunsTask(value: unknown): RunsTaskItem | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(
      value,
      [
        'id',
        'kind',
        'state',
        'availability',
        'provider',
        'hostId',
        'hostName',
        'updatedAt',
        'source',
        'sourceFreshness',
        'allowedActions',
      ],
      ['conversationId', 'nativeId', 'startedAt', 'endedAt', 'errorCode', 'title'],
    ) ||
    !isSafeId(value.id) ||
    !isSafeId(value.hostId, 256) ||
    !isTimestamp(value.updatedAt)
  ) {
    return null;
  }
  const kind = normalizeTaskKind(value.kind);
  const state = normalizeTaskState(value.state);
  const availability = normalizeAvailability(value.availability);
  const source = normalizeTaskSource(value.source);
  const sourceFreshness = normalizeFreshness(value.sourceFreshness);
  const provider = normalizeProvider(value.provider);
  const allowedActions = parseAllowedActions(value.allowedActions);
  const hostName = readRequiredText(value.hostName, 160);
  if (
    !kind ||
    !state ||
    !availability ||
    !source ||
    !sourceFreshness ||
    provider === undefined ||
    !allowedActions ||
    !hostName
  ) {
    return null;
  }
  const conversationId = readOptionalId(value, 'conversationId');
  const nativeId = readOptionalId(value, 'nativeId');
  const title = readOptionalText(value, 'title', 200);
  if (!conversationId.ok || !nativeId.ok || !title.ok) return null;

  let startedAt: number | undefined;
  if (Object.prototype.hasOwnProperty.call(value, 'startedAt') && value.startedAt !== null) {
    if (!isTimestamp(value.startedAt)) return null;
    startedAt = value.startedAt;
  }
  let endedAt: number | undefined;
  if (Object.prototype.hasOwnProperty.call(value, 'endedAt') && value.endedAt !== null) {
    if (!isTimestamp(value.endedAt)) return null;
    endedAt = value.endedAt;
  }
  let errorCode: string | undefined;
  if (Object.prototype.hasOwnProperty.call(value, 'errorCode') && value.errorCode !== null) {
    if (typeof value.errorCode !== 'string' || !SAFE_ERROR_CODE.test(value.errorCode)) {
      return null;
    }
    errorCode = value.errorCode;
  }

  return Object.freeze({
    id: value.id,
    kind,
    state,
    availability,
    provider,
    hostId: value.hostId,
    hostName,
    updatedAt: value.updatedAt,
    source,
    sourceFreshness,
    allowedActions,
    ...(conversationId.value ? { conversationId: conversationId.value } : {}),
    ...(nativeId.value ? { nativeId: nativeId.value } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(title.value ? { title: title.value } : {}),
  });
}

function parseDelegationRound(value: unknown): RunsDelegationRound | null | undefined {
  if (value === null) return null;
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['current', 'limit', 'state']) ||
    !isBoundedCount(value.limit, 100) ||
    value.limit < 1
  ) {
    return undefined;
  }
  let current: number | null;
  if (value.current === null) {
    current = null;
  } else if (isBoundedCount(value.current, value.limit)) {
    current = value.current;
  } else {
    return undefined;
  }
  const state = normalizeRoundState(value.state);
  if (!state) return undefined;
  return Object.freeze({ current, limit: value.limit, state });
}

export function parseRunsDelegation(value: unknown): RunsDelegationRecord | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(
      value,
      [
        'id',
        'targetProvider',
        'targetHostId',
        'targetHostName',
        'targetWorkspaceLabel',
        'permission',
        'planState',
        'queueState',
        'executionState',
        'round',
        'summaryStatus',
        'summaryText',
        'changedFileCount',
        'testCount',
        'blockedByDependencies',
        'updatedAt',
        'allowedActions',
      ],
      ['title', 'sourceAgentName', 'executionId'],
    ) ||
    !isSafeId(value.id) ||
    !isSafeId(value.targetHostId, 256) ||
    !isTimestamp(value.updatedAt) ||
    !isBoundedCount(value.changedFileCount, 100_000) ||
    !isBoundedCount(value.testCount, 10_000) ||
    !isBoundedCount(value.blockedByDependencies, 10_000)
  ) {
    return null;
  }

  const targetProvider = normalizeProvider(value.targetProvider);
  const permission = normalizePermission(value.permission);
  const planState = normalizePlanState(value.planState);
  const queueState = normalizeQueueState(value.queueState);
  const executionState = normalizeExecutionState(value.executionState);
  const round = parseDelegationRound(value.round);
  const summaryStatus = normalizeSummaryStatus(value.summaryStatus);
  const targetHostName = readRequiredText(value.targetHostName, 160);
  const targetWorkspaceLabel = readRequiredText(value.targetWorkspaceLabel, 160);
  const title = readOptionalText(value, 'title', 200);
  const sourceAgentName = readOptionalText(value, 'sourceAgentName', 160);
  const executionId = readOptionalId(value, 'executionId');
  const allowedActions = parseAllowedActions(value.allowedActions);

  if (
    targetProvider === undefined ||
    permission === undefined ||
    !planState ||
    !queueState ||
    executionState === undefined ||
    round === undefined ||
    !summaryStatus ||
    !targetHostName ||
    !targetWorkspaceLabel ||
    !title.ok ||
    !sourceAgentName.ok ||
    !executionId.ok ||
    !allowedActions
  ) {
    return null;
  }

  let summaryText: string | null = null;
  if (value.summaryText !== null) {
    if (typeof value.summaryText !== 'string') return null;
    summaryText = cleanDisplayText(value.summaryText, 1_200);
    if (!summaryText) return null;
  }

  return Object.freeze({
    id: value.id,
    targetProvider,
    targetHostId: value.targetHostId,
    targetHostName,
    targetWorkspaceLabel,
    permission,
    planState,
    queueState,
    executionState,
    round,
    summaryStatus,
    summaryText,
    changedFileCount: value.changedFileCount,
    testCount: value.testCount,
    blockedByDependencies: value.blockedByDependencies,
    updatedAt: value.updatedAt,
    allowedActions,
    ...(title.value ? { title: title.value } : {}),
    ...(sourceAgentName.value ? { sourceAgentName: sourceAgentName.value } : {}),
    ...(executionId.value ? { executionId: executionId.value } : {}),
  });
}

function parseSwarmMember(value: unknown): RunsSwarmMember | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ['name', 'role', 'model', 'state', 'workspaceMode'])
  ) {
    return null;
  }
  const name = readRequiredText(value.name, 80);
  const role = normalizeSwarmMemberRole(value.role);
  const state = normalizeSwarmMemberState(value.state);
  const workspaceMode = normalizeSwarmWorkspaceMode(value.workspaceMode);
  let model: string | null = null;
  if (value.model !== null) {
    if (typeof value.model !== 'string') return null;
    model = cleanDisplayText(value.model, 160);
    if (!model) return null;
  }
  if (!name || !role || !state || !workspaceMode) return null;
  return Object.freeze({ name, role, model, state, workspaceMode });
}

export function parseRunsSwarm(value: unknown): RunsSwarmRecord | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      'conversationId',
      'sessionStatus',
      'title',
      'hostName',
      'workspaceLabel',
      'activeCount',
      'waitingCount',
      'stoppedCount',
      'killedCount',
      'totalMembers',
      'boardHeadSeq',
      'planDone',
      'planTotal',
      'updatedAt',
      'members',
    ]) ||
    !isSafeId(value.conversationId) ||
    !isBoundedCount(value.activeCount, MAX_SWARM_MEMBERS) ||
    !isBoundedCount(value.waitingCount, MAX_SWARM_MEMBERS) ||
    !isBoundedCount(value.stoppedCount, MAX_SWARM_MEMBERS) ||
    !isBoundedCount(value.killedCount, MAX_SWARM_MEMBERS) ||
    !isBoundedCount(value.totalMembers, MAX_SWARM_MEMBERS) ||
    !isBoundedCount(value.boardHeadSeq, 1_000_000_000) ||
    !isBoundedCount(value.planDone, 100) ||
    !isBoundedCount(value.planTotal, 100) ||
    !Array.isArray(value.members) ||
    value.members.length > MAX_SWARM_MEMBERS
  ) {
    return null;
  }
  const sessionStatus = normalizeSwarmSessionStatus(value.sessionStatus);
  const title = readOptionalText(value, 'title', 160);
  const hostName = readRequiredText(value.hostName, 160);
  const workspaceLabel = readRequiredText(value.workspaceLabel, 160);
  if (!sessionStatus || !title.ok || !hostName || !workspaceLabel) return null;
  if (value.updatedAt !== null && !isTimestamp(value.updatedAt)) return null;
  const members = value.members.map(parseSwarmMember);
  if (members.some((member) => !member)) return null;
  return Object.freeze({
    conversationId: value.conversationId,
    sessionStatus,
    title: title.value,
    hostName,
    workspaceLabel,
    activeCount: value.activeCount,
    waitingCount: value.waitingCount,
    stoppedCount: value.stoppedCount,
    killedCount: value.killedCount,
    totalMembers: value.totalMembers,
    boardHeadSeq: value.boardHeadSeq,
    planDone: Math.min(value.planDone, value.planTotal),
    planTotal: value.planTotal,
    updatedAt: value.updatedAt,
    members: Object.freeze(members as RunsSwarmMember[]),
  });
}

export function parseRunsSnapshot(value: unknown): RunsGatewaySnapshot | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      'epoch',
      'sequence',
      'capturedAt',
      'capabilities',
      'tasks',
      'delegations',
      'swarms',
      'truncated',
      'omitted',
    ]) ||
    !isSafeId(value.epoch, 128) ||
    !isBoundedCount(value.sequence, Number.MAX_SAFE_INTEGER) ||
    !isTimestamp(value.capturedAt) ||
    !Array.isArray(value.tasks) ||
    value.tasks.length > MAX_TASKS ||
    !Array.isArray(value.delegations) ||
    value.delegations.length > MAX_DELEGATIONS ||
    !Array.isArray(value.swarms) ||
    value.swarms.length > MAX_SWARMS ||
    typeof value.truncated !== 'boolean'
  ) {
    return null;
  }
  const capabilities = parseCapabilities(value.capabilities);
  const omitted = parseOmittedCounts(value.omitted);
  const tasks = value.tasks.map(parseRunsTask);
  const delegations = value.delegations.map(parseRunsDelegation);
  const swarms = value.swarms.map(parseRunsSwarm);
  if (
    !capabilities ||
    !omitted ||
    tasks.some((task) => !task) ||
    delegations.some((delegation) => !delegation) ||
    swarms.some((swarm) => !swarm)
  ) {
    return null;
  }
  const parsedTasks = tasks as RunsTaskItem[];
  const parsedDelegations = delegations as RunsDelegationRecord[];
  const parsedSwarms = swarms as RunsSwarmRecord[];
  if (
    new Set(parsedTasks.map((task) => task.id)).size !== parsedTasks.length ||
    new Set(parsedDelegations.map((delegation) => delegation.id)).size !==
      parsedDelegations.length ||
    new Set(parsedSwarms.map((swarm) => swarm.conversationId)).size !== parsedSwarms.length
  ) {
    return null;
  }
  return Object.freeze({
    epoch: value.epoch,
    sequence: value.sequence,
    capturedAt: value.capturedAt,
    capabilities,
    tasks: Object.freeze(parsedTasks),
    delegations: Object.freeze(parsedDelegations),
    swarms: Object.freeze(parsedSwarms),
    truncated: value.truncated,
    omitted,
  });
}

export function parseRunsGatewayEvent(value: unknown): ParsedRunsGatewayEvent | null {
  if (!isRecord(value) || !isSafeId(value.epoch, 128)) return null;
  if (
    !isBoundedCount(value.sequence, Number.MAX_SAFE_INTEGER) ||
    value.sequence < 1
  ) {
    return null;
  }
  if (
    value.type === 'runs.task.upsert' &&
    hasOnlyKeys(value, ['type', 'epoch', 'sequence', 'task'])
  ) {
    const task = parseRunsTask(value.task);
    return task
      ? Object.freeze({
          type: value.type,
          epoch: value.epoch,
          sequence: value.sequence,
          task,
        })
      : null;
  }
  if (
    value.type === 'runs.delegation.upsert' &&
    hasOnlyKeys(value, ['type', 'epoch', 'sequence', 'delegation'])
  ) {
    const delegation = parseRunsDelegation(value.delegation);
    return delegation
      ? Object.freeze({
          type: value.type,
          epoch: value.epoch,
          sequence: value.sequence,
          delegation,
        })
      : null;
  }
  if (
    value.type === 'runs.swarm.upsert' &&
    hasOnlyKeys(value, ['type', 'epoch', 'sequence', 'swarm'])
  ) {
    const swarm = parseRunsSwarm(value.swarm);
    return swarm
      ? Object.freeze({
          type: value.type,
          epoch: value.epoch,
          sequence: value.sequence,
          swarm,
        })
      : null;
  }
  return null;
}
