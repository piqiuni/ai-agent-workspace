import type {
  DelegationReview,
  DelegationRoundAggregation,
  DelegationRoundAggregationStatus,
  DelegationRoundControllerSnapshot,
  DelegationRoundControllerState,
  DelegationRoundReinjectionStatus,
} from '../../lib/api';
import type { MessageKey } from '../../i18n/types';

export type ControllerChipTone = 'neutral' | 'ok' | 'accent' | 'warn' | 'bad';

const TERMINAL_STATES = new Set<DelegationRoundControllerState>([
  'completed',
  'blocked',
  'budget_exhausted',
  'canceled',
  'disconnected',
  'outcome_unknown',
]);

const NON_COMPLETED_TERMINAL_STATES = new Set<DelegationRoundControllerState>([
  'blocked',
  'budget_exhausted',
  'canceled',
  'disconnected',
  'outcome_unknown',
]);

export function isTerminalControllerState(
  state: DelegationRoundControllerState,
): boolean {
  return TERMINAL_STATES.has(state);
}

export function isNonCompletedTerminalState(
  state: DelegationRoundControllerState,
): boolean {
  return NON_COMPLETED_TERMINAL_STATES.has(state);
}

/**
 * Only `completed` maps to `ok`. Failed, blocked, canceled, disconnected,
 * budget_exhausted, and outcome_unknown states never derive a completed tone.
 */
export function controllerStateTone(
  state: DelegationRoundControllerState,
): ControllerChipTone {
  if (state === 'completed') return 'ok';
  if (state === 'advancing' || state === 'observing') return 'accent';
  if (state === 'canceled' || state === 'budget_exhausted') return 'warn';
  if (
    state === 'blocked' ||
    state === 'disconnected' ||
    state === 'outcome_unknown'
  ) {
    return 'bad';
  }
  return 'neutral';
}

export function aggregationStatusTone(
  status: DelegationRoundAggregationStatus,
): ControllerChipTone {
  if (status === 'complete') return 'ok';
  if (status === 'incomplete') return 'warn';
  return 'bad';
}

export function reinjectionStatusTone(
  status: DelegationRoundReinjectionStatus,
): ControllerChipTone {
  if (status === 'injected') return 'ok';
  if (status === 'duplicate') return 'accent';
  if (status === 'outcome_unknown') return 'warn';
  if (status === 'blocked') return 'bad';
  return 'neutral';
}

export function chipClassOf(tone: ControllerChipTone): string {
  return tone === 'neutral' ? 'chip' : `chip chip--${tone}`;
}

export function controllerStateKey(
  state: DelegationRoundControllerState,
): MessageKey {
  switch (state) {
    case 'idle':
      return 'dialog.review.controller.state.idle';
    case 'advancing':
      return 'dialog.review.controller.state.advancing';
    case 'observing':
      return 'dialog.review.controller.state.observing';
    case 'completed':
      return 'dialog.review.controller.state.completed';
    case 'blocked':
      return 'dialog.review.controller.state.blocked';
    case 'budget_exhausted':
      return 'dialog.review.controller.state.budget_exhausted';
    case 'canceled':
      return 'dialog.review.controller.state.canceled';
    case 'disconnected':
      return 'dialog.review.controller.state.disconnected';
    case 'outcome_unknown':
      return 'dialog.review.controller.state.outcome_unknown';
  }
}

export function aggregationStatusKey(
  status: DelegationRoundAggregationStatus,
): MessageKey {
  switch (status) {
    case 'complete':
      return 'dialog.review.controller.aggregation.status.complete';
    case 'partial_blocked':
      return 'dialog.review.controller.aggregation.status.partial_blocked';
    case 'incomplete':
      return 'dialog.review.controller.aggregation.status.incomplete';
    case 'blocked':
      return 'dialog.review.controller.aggregation.status.blocked';
  }
}

export function reinjectionStatusKey(
  status: DelegationRoundReinjectionStatus,
): MessageKey {
  switch (status) {
    case 'not_requested':
      return 'dialog.review.controller.reinjection.status.not_requested';
    case 'injected':
      return 'dialog.review.controller.reinjection.status.injected';
    case 'duplicate':
      return 'dialog.review.controller.reinjection.status.duplicate';
    case 'blocked':
      return 'dialog.review.controller.reinjection.status.blocked';
    case 'outcome_unknown':
      return 'dialog.review.controller.reinjection.status.outcome_unknown';
  }
}

export interface RoundControllerIncompleteItem {
  planId: string;
  reason: string;
}

export interface RoundControllerViewModel {
  state: DelegationRoundControllerState;
  stateTone: ControllerChipTone;
  isTerminal: boolean;
  isCompleted: boolean;
  isNonCompletedTerminal: boolean;
  canAdvance: boolean;
  canCancel: boolean;
  canAggregate: boolean;
  canReinject: boolean;
  hasReinjectionReceipt: boolean;
  incompleteItems: RoundControllerIncompleteItem[];
}

export function describeRoundController(
  review: DelegationReview,
  controller: DelegationRoundControllerSnapshot | null,
  aggregation: DelegationRoundAggregation | null,
  busy = false,
): RoundControllerViewModel {
  const effective = controller ?? review.controller ?? null;
  const state: DelegationRoundControllerState = effective?.state ?? 'idle';
  const isTerminal = isTerminalControllerState(state);
  const isCompleted = state === 'completed';
  const isNonCompletedTerminal = isNonCompletedTerminalState(state);

  const canAdvance =
    !busy &&
    review.status === 'confirmed' &&
    !isTerminal &&
    state !== 'advancing';

  const canCancel =
    !busy &&
    !isTerminal &&
    (state === 'advancing' ||
      state === 'observing' ||
      review.status !== 'canceled');

  const canAggregate = !busy;

  const canReinject =
    !busy &&
    aggregation !== null &&
    aggregation.status !== 'blocked' &&
    aggregation.includedPlanIds.length > 0 &&
    aggregation.summaryText.trim().length > 0 &&
    Boolean(aggregation.sourceHostId && aggregation.sourceSessionId) &&
    aggregation.reinjection.status !== 'outcome_unknown';

  const hasReinjectionReceipt = Boolean(
    (aggregation && aggregation.reinjection.status !== 'not_requested') ||
      effective?.reinjectedDigest,
  );

  const incompleteItems = aggregation
    ? aggregation.incompletePlanIds.map((planId) => ({
        planId,
        reason: aggregation.incompleteReasons[planId] ?? 'unavailable',
      }))
    : [];

  return {
    state,
    stateTone: controllerStateTone(state),
    isTerminal,
    isCompleted,
    isNonCompletedTerminal,
    canAdvance,
    canCancel,
    canAggregate,
    canReinject,
    hasReinjectionReceipt,
    incompleteItems,
  };
}

export function shortDigest(digest: string | null): string {
  if (!digest) return '';
  if (digest.startsWith('sha256:')) return `sha256:${digest.slice(7, 19)}`;
  return digest.slice(0, 16);
}
