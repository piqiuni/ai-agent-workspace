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
import type { DelegationPlanRecord, DelegationScheduleEntry, Host, Workspace } from './api';
import { shortId } from './format';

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
