import type {
  TaskAvailability,
  TaskItem,
  TaskKind,
  TaskSourceFreshness,
  TaskState,
} from './api';
import '../i18n/dialogCatalogs';
import type { MessageKey } from '../i18n/types';
import type { Translator } from '../i18n/store';

export type TaskCenterFilter =
  | 'all'
  | 'running'
  | 'queued'
  | 'needs_approval'
  | 'finished'
  | 'outcome_unknown'
  | 'host_offline';

export const TASK_CENTER_FILTERS: readonly TaskCenterFilter[] = [
  'all',
  'running',
  'queued',
  'needs_approval',
  'finished',
  'outcome_unknown',
  'host_offline',
];

export type TaskKindFilter = TaskKind | 'all';

export interface TaskCenterQuery {
  filter: TaskCenterFilter;
  kind?: TaskKindFilter;
  hostId?: string;
}

const FILTER_KEYS: Record<TaskCenterFilter, MessageKey> = {
  all: 'dialog.tasks.filter.all',
  running: 'dialog.tasks.filter.running',
  queued: 'dialog.tasks.filter.queued',
  needs_approval: 'dialog.tasks.filter.needsApproval',
  finished: 'dialog.tasks.filter.finished',
  outcome_unknown: 'dialog.tasks.filter.outcomeUnknown',
  host_offline: 'dialog.tasks.filter.hostOffline',
};

const STATE_KEYS: Record<TaskState, MessageKey> = {
  queued: 'dialog.tasks.state.queued',
  running: 'dialog.tasks.state.running',
  waiting_approval: 'dialog.tasks.state.waitingApproval',
  cancel_requested: 'dialog.tasks.state.cancelRequested',
  succeeded: 'dialog.tasks.state.succeeded',
  failed: 'dialog.tasks.state.failed',
  stopped: 'dialog.tasks.state.stopped',
  outcome_unknown: 'dialog.tasks.state.outcomeUnknown',
};

const KIND_KEYS: Record<TaskKind, MessageKey> = {
  turn: 'dialog.tasks.kind.turn',
  queued_message: 'dialog.tasks.kind.queuedMessage',
  delegation_run: 'dialog.tasks.kind.delegationRun',
  host_operation: 'dialog.tasks.kind.hostOperation',
};

const FRESHNESS_KEYS: Record<TaskSourceFreshness, MessageKey> = {
  live: 'dialog.tasks.freshness.live',
  recent: 'dialog.tasks.freshness.recent',
  stale: 'dialog.tasks.freshness.stale',
  unknown: 'dialog.tasks.freshness.unknown',
};

const SOURCE_KEYS: Record<TaskItem['source'], MessageKey> = {
  turn_activity: 'dialog.tasks.source.turnActivity',
  turn_failure: 'dialog.tasks.source.turnFailure',
  approval_request: 'dialog.tasks.source.approvalRequest',
  queue_intent: 'dialog.tasks.source.queueIntent',
  delegation_runtime: 'dialog.tasks.source.delegationRuntime',
  host_event: 'dialog.tasks.source.hostEvent',
};

const AVAILABILITY_KEYS: Record<TaskAvailability, MessageKey | null> = {
  reachable: null,
  offline: 'dialog.tasks.availability.offline',
  unknown: 'dialog.tasks.availability.unknown',
};

export function taskMatchesFilter(
  task: TaskItem,
  filter: TaskCenterFilter,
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

export function filterTaskCenter(
  tasks: readonly TaskItem[],
  query: TaskCenterQuery,
): TaskItem[] {
  return tasks.filter(
    (task) =>
      taskMatchesFilter(task, query.filter) &&
      (!query.kind || query.kind === 'all' || task.kind === query.kind) &&
      (!query.hostId || task.hostId === query.hostId),
  );
}

export function taskFilterCounts(
  tasks: readonly TaskItem[],
  kind: TaskKindFilter = 'all',
  hostId = '',
): Record<TaskCenterFilter, number> {
  return Object.fromEntries(
    TASK_CENTER_FILTERS.map((filter) => [
      filter,
      filterTaskCenter(tasks, { filter, kind, hostId }).length,
    ]),
  ) as Record<TaskCenterFilter, number>;
}

export function taskFilterLabel(
  filter: TaskCenterFilter,
  t: Translator['t'],
): string {
  return t(FILTER_KEYS[filter]);
}

export function taskStateLabel(state: TaskState, t: Translator['t']): string {
  return t(STATE_KEYS[state]);
}

export function taskKindLabel(kind: TaskKind, t: Translator['t']): string {
  return t(KIND_KEYS[kind]);
}

export function taskAvailabilityLabel(
  availability: TaskAvailability,
  t: Translator['t'],
): string | null {
  const key = AVAILABILITY_KEYS[availability];
  return key ? t(key) : null;
}

export function taskFreshnessLabel(
  freshness: TaskSourceFreshness,
  t: Translator['t'],
): string {
  return t(FRESHNESS_KEYS[freshness]);
}

export function taskSourceLabel(source: TaskItem['source'], t: Translator['t']): string {
  return t(SOURCE_KEYS[source]);
}

export function taskProviderLabel(task: TaskItem, t: Translator['t']): string {
  return task.provider ?? t('dialog.tasks.providerNone');
}

export function taskTitle(task: TaskItem, t: Translator['t']): string {
  return task.title?.trim() || task.conversationId || task.nativeId || t('dialog.tasks.untitled');
}

export function taskConversationLabel(
  task: TaskItem,
  t: Translator['t'],
): string | null {
  if (!task.conversationId) return null;
  return t('dialog.tasks.conversation', { id: task.conversationId });
}

export function taskSourceLine(task: TaskItem, t: Translator['t']): string {
  return t('dialog.tasks.sourceLine', {
    source: taskSourceLabel(task.source, t),
    freshness: taskFreshnessLabel(task.sourceFreshness, t),
  });
}

export function taskOperationOutcomeLabel(
  outcome: 'accepted' | 'rejected' | 'outcome_unknown',
  t: Translator['t'],
): string {
  switch (outcome) {
    case 'accepted':
      return t('dialog.tasks.operation.outcome.accepted');
    case 'rejected':
      return t('dialog.tasks.operation.outcome.rejected');
    case 'outcome_unknown':
      return t('dialog.tasks.operation.outcome.unknown');
  }
}

export function taskStateTone(state: TaskState): string {
  switch (state) {
    case 'running':
      return 'ok';
    case 'queued':
      return 'idle';
    case 'waiting_approval':
    case 'cancel_requested':
      return 'warn';
    case 'succeeded':
      return 'ok';
    case 'failed':
      return 'bad';
    case 'stopped':
    case 'outcome_unknown':
      return 'idle';
  }
}
