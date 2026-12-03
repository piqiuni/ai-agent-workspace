import type {
  DelegationCleanup,
  DelegationDiffReceipt,
  DelegationDispatchCheck,
  DelegationDispatchCheckState,
  DelegationDispatchIntent,
  DelegationDispatchState,
  DelegationExecutionState,
  DelegationPermission,
  DelegationQueueEntry,
  DelegationQueueExecutionStatus,
  DelegationQueueState,
  DelegationState,
  ProviderId,
} from '../../../server/src/contracts.js';
import type {
  DelegationPlanRecord,
  DelegationReview,
  DelegationReviewRoundItem,
  DelegationReviewSummaryStatus,
  DelegationScheduleEntry,
  DelegationRoundStatus,
  Host,
  Workspace,
} from './api';
import { clampText, shortId } from './format';

const SUMMARY_TEXT_LIMIT = 600;
const SUMMARY_DETAIL_LIMIT = 240;
const ROUND_BLOCKED_REASON_LIMIT = 180;
const SUMMARY_CHANGED_FILE_LIMIT = 8;

export interface DelegationReviewRoundItemView {
  index: number;
  status: DelegationRoundStatus;
  planIds: string[];
  blockedBy: string[];
}

export interface DelegationReviewRoundsView {
  available: boolean;
  current: number | null;
  completed: number;
  limit: number;
  execution: string | null;
  state: string | null;
  items: DelegationReviewRoundItemView[];
}

export interface DelegationReviewSummaryView {
  available: boolean;
  status: DelegationReviewSummaryStatus | 'missing';
  /** Kept as a literal field name so callers cannot imply success. */
  summaryStatus: DelegationReviewSummaryStatus | 'missing';
  isSuccess: boolean;
  text: string | null;
  changedFiles: string[];
  tests: string | null;
  failureReason: string | null;
}

function roundItems(
  items: DelegationReviewRoundItem[] | undefined,
): DelegationReviewRoundItemView[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter(
      (item) =>
        item
        && Number.isFinite(item.index)
        && (item.status === 'ready'
          || item.status === 'observing'
          || item.status === 'complete'
          || item.status === 'blocked'),
    )
    .map((item) => ({
      index: Math.trunc(item.index),
      status: item.status,
      planIds: Array.isArray(item.planIds)
        ? item.planIds.filter((id): id is string => typeof id === 'string')
        : [],
      blockedBy: Array.isArray(item.blockedBy)
        ? item.blockedBy
            .map((reason) => blockedReasonLabel(reason))
            .filter((reason): reason is string => reason !== null)
        : [],
    }))
    .sort((left, right) => left.index - right.index);
}

function blockedReasonLabel(
  value: string | { planId: string; reason: string } | null,
): string | null {
  if (typeof value === 'string' && value.trim()) {
    return clampText(value, ROUND_BLOCKED_REASON_LIMIT);
  }
  if (
    value
    && typeof value === 'object'
    && typeof value.planId === 'string'
    && typeof value.reason === 'string'
  ) {
    return clampText(
      `${shortId(value.planId, 8)}: ${value.reason}`,
      ROUND_BLOCKED_REASON_LIMIT,
    );
  }
  return null;
}

/**
 * Projects the review's bounded round frontier. A missing or older review
 * payload is explicit rather than treated as an empty success.
 */
export function describeDelegationReviewRounds(
  review: DelegationReview | null,
  planId: string | null = null,
): DelegationReviewRoundsView {
  const projection = review?.roundProjection;
  if (projection) {
    const selected = planId
      ? projection.plans.find((entry) => entry.planId === planId) ?? null
      : null;
    const roundIndexes = projection.plans
      .map((entry) => entry.roundIndex)
      .filter((index): index is number => typeof index === 'number');
    return {
      available: true,
      current: selected?.roundIndex
        ?? (roundIndexes.length > 0 ? Math.max(...roundIndexes) : null),
      completed: projection.rounds.filter((round) => round.status === 'complete').length,
      limit: review?.rounds?.limit ?? projection.rounds.length,
      execution: null,
      state: projection.state,
      items: projection.rounds
        .map((round) => ({
          index: round.index,
          status: round.status,
          planIds: round.planIds,
          blockedBy: round.blockedBy
            .map((reason) => blockedReasonLabel(reason))
            .filter((reason): reason is string => reason !== null),
        }))
        .sort((left, right) => left.index - right.index),
    };
  }

  const rounds = review?.rounds;
  if (!rounds) {
    return {
      available: false,
      current: null,
      completed: 0,
      limit: 0,
      execution: null,
      state: null,
      items: [],
    };
  }
  return {
    available: true,
    current:
      rounds.current !== null
      && rounds.current !== undefined
      && Number.isFinite(rounds.current)
        ? Math.trunc(rounds.current)
        : null,
    completed: Number.isFinite(rounds.completed)
      ? Math.max(0, Math.trunc(rounds.completed))
      : 0,
    limit: Number.isFinite(rounds.limit) ? Math.max(0, Math.trunc(rounds.limit)) : 0,
    execution: typeof rounds.execution === 'string' && rounds.execution.trim()
      ? clampText(rounds.execution, 80)
      : null,
    state: null,
    items: roundItems(rounds.items),
  };
}

function summaryStatusOf(review: DelegationReview | null): DelegationReviewSummaryStatus | 'missing' {
  if (!review) return 'missing';
  const declared = review.summary?.status ?? review.aggregation?.summaryStatus;
  return declared === 'available'
    || declared === 'unavailable'
    || declared === 'blocked'
    || declared === 'not_generated'
    ? declared
    : 'missing';
}

function boundedChangedFiles(value: unknown): string[] {
  const entries = Array.isArray(value)
    ? value
    : typeof value === 'string' && value.trim()
      ? [value]
      : [];
  return entries
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .slice(0, SUMMARY_CHANGED_FILE_LIMIT)
    .map((entry) => clampText(entry, SUMMARY_DETAIL_LIMIT));
}

function boundedTests(value: unknown): string | null {
  if (Array.isArray(value)) {
    const tests = value
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry) => clampText(entry, SUMMARY_DETAIL_LIMIT));
    return tests.length > 0 ? clampText(tests.join(' · '), SUMMARY_TEXT_LIMIT) : null;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return clampText(String(value), SUMMARY_DETAIL_LIMIT);
  }
  return typeof value === 'string' && value.trim()
    ? clampText(value, SUMMARY_TEXT_LIMIT)
    : null;
}

/**
 * Bounded aggregation summary. Only `available` derives `isSuccess`, so
 * unavailable, blocked and not_generated states cannot be styled as success.
 */
export function describeDelegationReviewSummary(
  review: DelegationReview | null,
  planId: string | null = null,
): DelegationReviewSummaryView {
  const summary = review?.summary ?? null;
  const planRound = planId
    ? review?.roundProjection?.plans.find((entry) => entry.planId === planId) ?? null
    : null;
  const status =
    planRound?.summaryStatus
    ?? summary?.status
    ?? summaryStatusOf(review);
  const rawText = planRound ? planRound.summary : summary?.text;
  const text =
    typeof rawText === 'string' && rawText.trim()
      ? clampText(rawText, SUMMARY_TEXT_LIMIT)
      : null;
  const rawFailureReason = planRound
    ? planRound.failureReason
    : summary?.failureReason;
  const failureReason =
    typeof rawFailureReason === 'string' && rawFailureReason.trim()
      ? clampText(rawFailureReason, SUMMARY_DETAIL_LIMIT)
      : null;
  return {
    available: summary !== null || planRound !== null,
    status,
    summaryStatus: status,
    isSuccess: status === 'available',
    text,
    changedFiles: boundedChangedFiles(
      planRound ? planRound.changedFiles : summary?.changedFiles,
    ),
    tests: boundedTests(planRound ? planRound.tests : summary?.tests),
    failureReason,
  };
}

export function delegationRoundTone(status: DelegationRoundStatus): string {
  if (status === 'blocked') return 'bad';
  if (status === 'observing') return 'accent';
  return 'ok';
}

export interface DelegationReviewPlan {
  delegationId: string;
  status: DelegationState;
  permission: DelegationPermission;
  sourceAgentName: string;
  targetProviderId: ProviderId;
  targetHostId: string;
  targetWorkspaceId: string;
  targetWorkspaceRoot: string;
  taskPrompt: string;
  hostLabel: string;
  workspaceLabel: string;
  acceptanceCommands: string[];
  expiresAt: number;
}

export interface DelegationReviewExecution {
  status: DelegationExecutionState | null;
  executor: string | null;
  startedAt: number | null;
  endedAt: number | null;
  errorCode: string | null;
  error: string | null;
}

export function delegationScheduleView(entry: DelegationScheduleEntry | null) {
  if (!entry) return null;
  return {
    decision: entry.decision,
    reason: entry.reason,
    conflictGroup: entry.conflictGroup ?? 'none',
    owner: entry.owner ?? 'unknown',
    ownerAgent: entry.ownerAgentName || entry.ownerAgentId,
    timeout: `${entry.timeoutSeconds}s`,
    expiresAt: entry.expiresAt,
    acceptance: entry.acceptanceExecution,
  };
}

export function canPrepareDelegationIntents(
  tasks: DelegationScheduleEntry[],
  selectedIds: ReadonlySet<string>,
  existingIntentIds: ReadonlySet<string> = new Set(),
): boolean {
  const selected = tasks.filter((task) => selectedIds.has(task.delegationId));
  return selected.length === selectedIds.size
    && selected.length > 0
    && selected.every(
      (task) => task.decision === 'admitted' && !existingIntentIds.has(task.delegationId),
    );
}

export function canConfirmDelegationIntents(
  tasks: DelegationScheduleEntry[],
  selectedIds: ReadonlySet<string>,
  intents: Readonly<Record<string, { status: string; currentState: string } | undefined>>,
): boolean {
  const selected = tasks.filter((task) => selectedIds.has(task.delegationId));
  return selected.length === selectedIds.size
    && selected.length > 0
    && selected.every((task) =>
      task.decision === 'admitted'
      && intents[task.delegationId]?.status === 'queued_for_confirmation'
      && intents[task.delegationId]?.currentState === 'queued_for_confirmation',
    );
}

/**
 * Scheduling posture for one plan. `available: false` means the queue GET did
 * not return this plan, so the state is unknown rather than "ready".
 */
export interface DelegationReviewQueue {
  available: boolean;
  queueState: DelegationQueueState | 'unknown';
  dependsOn: string[];
  blockedByDependencies: string[];
  planStatus: DelegationState | null;
  executionStatus: DelegationQueueExecutionStatus | null;
}

export type DelegationDispatchCheckTone = 'ok' | 'warn' | 'bad';

export interface DelegationDispatchCheckView extends DelegationDispatchCheck {
  tone: DelegationDispatchCheckTone;
}

/**
 * Flat projection of one dispatch intent plus derived action eligibility.
 *
 * `doesNotDispatch` is a literal so callers cannot mistake an intent decision
 * for an execution command. `canConfirm` is only true while the freshly
 * evaluated state is `queued_for_confirmation`; a blocked or unknown posture
 * never derives an actionable confirm.
 */
export interface DelegationDispatchIntentView {
  available: boolean;
  status: DelegationDispatchState | null;
  currentState: DelegationDispatchState | null;
  requiresHumanConfirmation: true;
  dispatchAuthority: 'none';
  doesNotDispatch: true;
  automaticDispatch: false;
  automaticReplay: false;
  blockers: string[];
  recordedBlockers: string[];
  unknownChecks: string[];
  checks: DelegationDispatchCheckView[];
  confirmedAt: number | null;
  canceledAt: number | null;
  evaluatedAt: number | null;
  canCreate: boolean;
  canConfirm: boolean;
  canCancel: boolean;
  isTerminal: boolean;
}

/**
 * Read-only projection consumed by the delegation review dialog.
 *
 * `readOnly` is a literal so a future caller cannot accidentally reuse this
 * model as a write or merge authorization.
 */
export interface DelegationReviewView {
  readOnly: true;
  plan: DelegationReviewPlan;
  execution: DelegationReviewExecution;
  queue: DelegationReviewQueue;
  receipt: DelegationDiffReceipt | null;
  cleanup: DelegationCleanup | null;
}

export function describeDelegationReview(
  delegation: DelegationPlanRecord,
  execution: DelegationPlanRecord['execution'],
  hosts: Host[],
  workspaces: Workspace[],
  queueEntry: DelegationQueueEntry | null = null,
): DelegationReviewView {
  const host = hosts.find((entry) => entry.id === delegation.targetHostId);
  const workspace = workspaces.find((entry) => entry.id === delegation.targetWorkspaceId);
  return {
    readOnly: true,
    plan: {
      delegationId: delegation.id,
      status: delegation.status,
      permission: delegation.permission,
      sourceAgentName: delegation.sourceAgentName,
      targetProviderId: delegation.targetProviderId,
      targetHostId: delegation.targetHostId,
      targetWorkspaceId: delegation.targetWorkspaceId,
      targetWorkspaceRoot: delegation.targetWorkspaceRoot,
      taskPrompt: delegation.taskPrompt,
      hostLabel: host
        ? `${host.name} (${host.kind}, ${host.status})`
        : delegation.targetHostId,
      workspaceLabel: workspace
        ? `${workspace.cwd}${workspace.branch ? ` [${workspace.branch}]` : ''}`
        : delegation.targetWorkspaceId,
      acceptanceCommands: delegation.acceptanceCommands,
      expiresAt: delegation.expiresAt,
    },
    execution: {
      status: execution?.status ?? null,
      executor: execution?.executor ?? null,
      startedAt: execution?.startedAt ?? null,
      endedAt: execution?.endedAt ?? null,
      errorCode: execution?.errorCode ?? null,
      error: execution?.error ?? null,
    },
    queue: {
      available: queueEntry !== null,
      queueState: queueEntry?.queueState ?? 'unknown',
      dependsOn: queueEntry?.dependsOn ?? delegation.dependsOn,
      blockedByDependencies: queueEntry?.blockedByDependencies ?? [],
      planStatus: queueEntry?.planStatus ?? null,
      executionStatus: queueEntry?.executionStatus ?? null,
    },
    receipt: execution?.receipt ?? null,
    cleanup: execution?.cleanup ?? null,
  };
}

/** Stable dependency IDs shortened for layout; the full ID stays on the plan. */
export function dependencyLabel(ids: string[], length = 8): string {
  if (ids.length === 0) return 'none';
  return ids.map((id) => shortId(id, length)).join(', ');
}

export function receiptCommitLabel(receipt: DelegationDiffReceipt | null): string {
  return receipt ? receipt.baseCommit.slice(0, 12) : '';
}

export function dispatchCheckTone(state: DelegationDispatchCheckState): DelegationDispatchCheckTone {
  if (state === 'pass') return 'ok';
  if (state === 'fail') return 'bad';
  return 'warn';
}

/**
 * Projects a stored intent, or its absence, into the review dialog model.
 * `blocked` and `unknown` checks keep their details; only a clean
 * `queued_for_confirmation` posture exposes `canConfirm`.
 */
export function describeDelegationDispatchIntent(
  intent: DelegationDispatchIntent | null,
): DelegationDispatchIntentView {
  if (!intent) {
    return {
      available: false,
      status: null,
      currentState: null,
      requiresHumanConfirmation: true,
      dispatchAuthority: 'none',
      doesNotDispatch: true,
      automaticDispatch: false,
      automaticReplay: false,
      blockers: [],
      recordedBlockers: [],
      unknownChecks: [],
      checks: [],
      confirmedAt: null,
      canceledAt: null,
      evaluatedAt: null,
      canCreate: true,
      canConfirm: false,
      canCancel: false,
      isTerminal: false,
    };
  }

  const isTerminal = intent.status === 'confirmed' || intent.status === 'canceled';
  return {
    available: true,
    status: intent.status,
    currentState: intent.currentState,
    requiresHumanConfirmation: true,
    dispatchAuthority: 'none',
    doesNotDispatch: true,
    automaticDispatch: intent.automaticDispatch,
    automaticReplay: intent.automaticReplay,
    blockers: intent.blockers,
    recordedBlockers: intent.recordedBlockers,
    unknownChecks: intent.unknownChecks,
    checks: intent.checks.map((check) => ({ ...check, tone: dispatchCheckTone(check.state) })),
    confirmedAt: intent.confirmedAt,
    canceledAt: intent.canceledAt,
    evaluatedAt: intent.evaluatedAt,
    canCreate: false,
    canConfirm: !isTerminal && intent.currentState === 'queued_for_confirmation',
    canCancel: !isTerminal,
    isTerminal,
  };
}
