import { useEffect, useState } from 'react';
import {
  api,
  ApiError,
  type DelegationReview,
  type DelegationRoundAggregation,
  type DelegationRoundControllerSnapshot,
  type RoundPlanDispatchSkipped,
  type RoundPlanDispatchSuccess,
} from '../../lib/api';
import { formatRelative, shortId } from '../../lib/format';
import { Spinner } from '../../components/ui';
import { type Translator } from '../../i18n/store';
import {
  aggregationStatusKey,
  aggregationStatusTone,
  chipClassOf,
  controllerStateKey,
  describeRoundController,
  reinjectionStatusKey,
  reinjectionStatusTone,
  shortDigest,
} from './roundControllerModel';

export interface RoundControllerSectionProps {
  review: DelegationReview | null;
  onReviewUpdated?: (review: DelegationReview) => void;
  t: Translator['t'];
  /** Optional initial snapshots for deterministic SSR/unit rendering. */
  initialController?: DelegationRoundControllerSnapshot | null;
  initialAggregation?: DelegationRoundAggregation | null;
}

function ControllerField({
  label,
  value,
  wide = false,
}: {
  label: string;
  value: string;
  wide?: boolean;
}) {
  return (
    <div className={`delegation-review-field${wide ? ' is-wide' : ''}`}>
      <span className="delegation-review-label">{label}</span>
      <span className="delegation-review-value">{value}</span>
    </div>
  );
}

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

/**
 * Explicit finite-round controller and main-Agent aggregation controls.
 * Every mutation requires a direct user click; mount only inspects via GET.
 */
export function RoundControllerSection({
  review,
  onReviewUpdated,
  t,
  initialController = null,
  initialAggregation = null,
}: RoundControllerSectionProps) {
  const [controller, setController] = useState<DelegationRoundControllerSnapshot | null>(
    initialController ?? review?.controller ?? null,
  );
  const [aggregation, setAggregation] = useState<DelegationRoundAggregation | null>(
    initialAggregation,
  );
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<
    null | 'advance' | 'cancel' | 'aggregate' | 'reinject'
  >(null);
  const [error, setError] = useState('');
  const [lastAdvance, setLastAdvance] = useState<{
    dispatched: RoundPlanDispatchSuccess[];
    skipped: RoundPlanDispatchSkipped[];
  } | null>(null);

  const reviewId = review?.id ?? null;

  useEffect(() => {
    if (!reviewId) {
      setController(null);
      setAggregation(null);
      setLastAdvance(null);
      setError('');
      return;
    }
    let active = true;
    setLoading(true);
    setError('');
    setLastAdvance(null);
    void api
      .delegationReviewController(reviewId)
      .then((result) => {
        if (!active) return;
        setController(result.controller);
        setAggregation(result.aggregation);
      })
      .catch((cause) => {
        if (!active) return;
        setError(errorMessage(cause, t('dialog.review.controller.error.inspect')));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [reviewId]);

  if (!review) return null;

  const effectiveController = controller ?? review.controller ?? null;
  const view = describeRoundController(
    review,
    effectiveController,
    aggregation,
    busyAction !== null,
  );

  const inspectAfterMutation = async (targetReviewId: string) => {
    try {
      const inspected = await api.delegationReviewController(targetReviewId);
      setController(inspected.controller);
      setAggregation(inspected.aggregation);
    } catch {
      // Keep the already-settled mutation snapshot if follow-up read fails.
    }
  };

  const handleAdvance = async () => {
    if (!view.canAdvance) return;
    setBusyAction('advance');
    setError('');
    try {
      const result = await api.advanceDelegationReviewController(review.id, {
        confirm: true,
      });
      setController(result.controller);
      setLastAdvance({ dispatched: result.dispatched, skipped: result.skipped });
      onReviewUpdated?.(result.review);
      await inspectAfterMutation(review.id);
    } catch (cause) {
      setError(errorMessage(cause, t('dialog.review.controller.error.advance')));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancel = async () => {
    if (!view.canCancel) return;
    setBusyAction('cancel');
    setError('');
    try {
      const result = await api.cancelDelegationReviewController(review.id);
      setController(result.controller);
      onReviewUpdated?.(result.review);
      await inspectAfterMutation(review.id);
    } catch (cause) {
      setError(errorMessage(cause, t('dialog.review.controller.error.cancel')));
    } finally {
      setBusyAction(null);
    }
  };

  const handleAggregate = async (reinject: boolean) => {
    if (reinject ? !view.canReinject : !view.canAggregate) return;
    setBusyAction(reinject ? 'reinject' : 'aggregate');
    setError('');
    try {
      const result = await api.aggregateDelegationReviewController(review.id, {
        reinject,
      });
      setController(result.controller);
      setAggregation(result.aggregation);
      onReviewUpdated?.(result.review);
    } catch (cause) {
      setError(
        errorMessage(
          cause,
          reinject
            ? t('dialog.review.controller.error.reinject')
            : t('dialog.review.controller.error.aggregate'),
        ),
      );
    } finally {
      setBusyAction(null);
    }
  };

  const maxRounds = effectiveController?.budget.maxRounds ?? review.rounds.limit;
  const currentRound = effectiveController?.currentRound ?? 0;
  const completedRounds = effectiveController?.completedRounds ?? review.rounds.completed;
  const dispatchesUsed = effectiveController?.dispatchesUsed ?? 0;
  const maxDispatches =
    effectiveController?.budget.maxDispatches ?? review.planIds.length;
  const tokensUsed = effectiveController?.tokensUsed ?? 0;
  const maxTokens = effectiveController?.budget.maxTokens ?? 0;

  return (
    <section
      className="delegation-review-section delegation-controller"
      data-controller-state={view.state}
    >
      <div className="delegation-controller-head">
        <h3 className="delegation-review-title">{t('dialog.review.controller')}</h3>
        <div className="delegation-controller-badges">
          <span className={chipClassOf(view.stateTone)}>{view.state}</span>
          <span className="delegation-controller-state-label">
            {t(controllerStateKey(view.state))}
          </span>
        </div>
      </div>

      {loading && !effectiveController ? (
        <div className="settings-loading">
          <Spinner size={12} />
          {t('dialog.review.controller.loading')}
        </div>
      ) : null}

      <div className="delegation-review-grid">
        <ControllerField
          label={t('dialog.review.controller.state')}
          value={`${view.state} (${t(controllerStateKey(view.state))})`}
        />
        <ControllerField
          label={t('dialog.review.controller.currentRound')}
          value={`${currentRound} / ${maxRounds}`}
        />
        <ControllerField
          label={t('dialog.review.controller.completedRounds')}
          value={`${completedRounds} / ${maxRounds}`}
        />
        <ControllerField
          label={t('dialog.review.controller.dispatches')}
          value={`${dispatchesUsed} / ${maxDispatches}`}
        />
        {maxTokens > 0 ? (
          <ControllerField
            label={t('dialog.review.controller.tokens')}
            value={`${tokensUsed} / ${maxTokens}`}
          />
        ) : null}
        {effectiveController && effectiveController.activeExecutionIds.length > 0 ? (
          <ControllerField
            label={t('dialog.review.controller.activeExecutions')}
            value={effectiveController.activeExecutionIds
              .map((id) => shortId(id, 8))
              .join(', ')}
          />
        ) : null}
      </div>

      {view.isCompleted ? (
        <div className="delegation-controller-notice delegation-controller-notice--ok">
          {t('dialog.review.controller.notice.completed')}
        </div>
      ) : null}

      {view.isNonCompletedTerminal ? (
        <div className="delegation-review-error" role="status">
          <span className={chipClassOf(view.stateTone)}>{view.state}</span>
          <span>
            {t('dialog.review.controller.notice.nonCompleted', {
              state: view.state,
            })}
          </span>
        </div>
      ) : null}

      {effectiveController?.terminalReason || effectiveController?.terminalReasonCode ? (
        <div className="delegation-controller-reason">
          <span className="delegation-review-label">
            {t('dialog.review.controller.terminalReason')}
          </span>
          <span className="delegation-review-value">
            {effectiveController.terminalReasonCode
              ? `${effectiveController.terminalReasonCode}: `
              : ''}
            {effectiveController.terminalReason ?? ''}
          </span>
        </div>
      ) : null}

      <div className="delegation-review-actions">
        <button
          type="button"
          className="button button--small button--accent"
          data-action="controller-advance"
          disabled={!view.canAdvance}
          onClick={() => void handleAdvance()}
        >
          {t('dialog.review.controller.action.advance')}
        </button>
        <button
          type="button"
          className="button button--small button--ghost"
          data-action="controller-cancel"
          disabled={!view.canCancel}
          onClick={() => void handleCancel()}
        >
          {t('dialog.review.controller.action.cancel')}
        </button>
        <button
          type="button"
          className="button button--small"
          data-action="controller-aggregate"
          disabled={!view.canAggregate}
          onClick={() => void handleAggregate(false)}
        >
          {t('dialog.review.controller.action.aggregate')}
        </button>
        <button
          type="button"
          className="button button--small"
          data-action="controller-reinject"
          disabled={!view.canReinject}
          onClick={() => void handleAggregate(true)}
        >
          {t('dialog.review.controller.action.reinject')}
        </button>
      </div>

      {review.status !== 'confirmed' ? (
        <div className="delegation-review-caption">
          {t('dialog.review.controller.hint.confirmRequired')}
        </div>
      ) : null}

      {!view.canReinject && aggregation ? (
        <div className="delegation-review-caption">
          {t('dialog.review.controller.hint.reinjectUnavailable')}
        </div>
      ) : null}

      {lastAdvance ? (
        <div className="delegation-review-caption">
          {t('dialog.review.controller.advanceResult', {
            dispatched: lastAdvance.dispatched.length,
            skipped: lastAdvance.skipped.length,
          })}
        </div>
      ) : null}

      {error ? <div className="field-error">{error}</div> : null}

      {aggregation ? (
        <div
          className="delegation-controller-aggregation"
          data-aggregation-status={aggregation.status}
        >
          <div className="delegation-rounds-summary-head">
            <span className="delegation-review-label">
              {t('dialog.review.controller.aggregation.title')}
            </span>
            <span className={chipClassOf(aggregationStatusTone(aggregation.status))}>
              {aggregation.status} · {t(aggregationStatusKey(aggregation.status))}
            </span>
          </div>

          <div className="delegation-review-grid">
            <ControllerField
              label={t('dialog.review.controller.aggregation.included')}
              value={`${aggregation.includedPlanIds.length} / ${review.planIds.length}`}
            />
            <ControllerField
              label={t('dialog.review.controller.aggregation.bytes')}
              value={`${aggregation.boundedBytes} B`}
            />
            <ControllerField
              label={t('dialog.review.controller.aggregation.digest')}
              value={shortDigest(aggregation.digest)}
            />
            {aggregation.sourceHostId && aggregation.sourceSessionId ? (
              <ControllerField
                label={t('dialog.review.controller.reinjection.sourceSession')}
                value={`${shortId(aggregation.sourceHostId, 8)} / ${shortId(aggregation.sourceSessionId, 12)}`}
              />
            ) : null}
          </div>

          {aggregation.truncated ? (
            <div className="delegation-review-caption">
              <span className="chip chip--warn">
                {t('dialog.review.controller.aggregation.truncated')}
              </span>
            </div>
          ) : null}

          {aggregation.summaryText.trim() ? (
            <pre className="delegation-controller-summary-pre">
              {aggregation.summaryText}
            </pre>
          ) : (
            <div className="delegation-rounds-empty">
              {t('dialog.review.controller.aggregation.empty')}
            </div>
          )}

          {view.incompleteItems.length > 0 ? (
            <div className="delegation-review-files">
              <span className="delegation-review-label">
                {t('dialog.review.controller.incompletePlans')}
              </span>
              <ul className="delegation-review-file-list">
                {view.incompleteItems.map((item) => (
                  <li key={item.planId} className="delegation-controller-incomplete-item">
                    <span>{shortId(item.planId, 12)}</span>
                    <span className="muted">{item.reason}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {view.hasReinjectionReceipt ? (
            <div
              className="delegation-controller-receipt"
              data-reinjection-status={aggregation.reinjection.status}
            >
              <div className="delegation-rounds-summary-head">
                <span className="delegation-review-label">
                  {t('dialog.review.controller.reinjection.title')}
                </span>
                <span
                  className={chipClassOf(
                    reinjectionStatusTone(aggregation.reinjection.status),
                  )}
                >
                  {aggregation.reinjection.status} ·{' '}
                  {t(reinjectionStatusKey(aggregation.reinjection.status))}
                </span>
              </div>
              <div className="delegation-review-grid">
                {aggregation.reinjection.clientMessageId ? (
                  <ControllerField
                    label={t('dialog.review.controller.reinjection.clientMessageId')}
                    value={shortId(aggregation.reinjection.clientMessageId, 12)}
                  />
                ) : null}
                {aggregation.reinjection.ackMode ? (
                  <ControllerField
                    label={t('dialog.review.controller.reinjection.ackMode')}
                    value={aggregation.reinjection.ackMode}
                  />
                ) : null}
                {aggregation.reinjection.turnId ? (
                  <ControllerField
                    label={t('dialog.review.controller.reinjection.turnId')}
                    value={shortId(aggregation.reinjection.turnId, 12)}
                  />
                ) : null}
                {effectiveController?.reinjectedDigest ? (
                  <ControllerField
                    label={t('dialog.review.controller.reinjection.digest')}
                    value={shortDigest(effectiveController.reinjectedDigest)}
                  />
                ) : null}
                {effectiveController?.reinjectedAt ? (
                  <ControllerField
                    label={t('dialog.review.controller.reinjection.reinjectedAt')}
                    value={formatRelative(effectiveController.reinjectedAt)}
                  />
                ) : null}
              </div>
              {aggregation.reinjection.error ? (
                <div className="delegation-review-error">
                  <span className="chip chip--bad">
                    {aggregation.reinjection.errorCode ?? 'error'}
                  </span>
                  <span>{aggregation.reinjection.error}</span>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="delegation-review-caption">
        {t('dialog.review.controller.hint.boundary')}
      </div>
    </section>
  );
}
