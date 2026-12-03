import { type DelegationReview } from '../lib/api';
import {
  delegationRoundTone,
  describeDelegationReviewRounds,
  describeDelegationReviewSummary,
  type DelegationReviewSummaryView,
} from '../lib/delegationReview';
import { dependencyLabel } from '../lib/delegationReview';
import { clampText } from '../lib/format';
import { type Translator } from '../i18n/store';

function RoundValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="delegation-review-field">
      <span className="delegation-review-label">{label}</span>
      <span className="delegation-review-value">{value}</span>
    </div>
  );
}

function summaryTone(summary: DelegationReviewSummaryView): string {
  return summary.isSuccess ? 'chip--ok' : 'chip--warn';
}

function summaryStateCopy(summary: DelegationReviewSummaryView, t: Translator['t']): string {
  if (summary.status === 'blocked') return t('dialog.review.rounds.summaryBlocked');
  if (summary.status === 'not_generated') return t('dialog.review.rounds.summaryNotGenerated');
  if (summary.status === 'unavailable') return t('dialog.review.rounds.summaryUnavailable');
  return t('dialog.review.rounds.summaryMissing');
}

/**
 * Compact, read-only round frontier and aggregation summary. It deliberately
 * has no action controls: observation never grants execute/retry authority.
 */
export function DelegationRoundsSection({
  review,
  planId = null,
  error = '',
  t,
}: {
  review: DelegationReview | null;
  planId?: string | null;
  error?: string;
  t: Translator['t'];
}) {
  const rounds = describeDelegationReviewRounds(review, planId);
  const summary = describeDelegationReviewSummary(review, planId);

  return (
    <section className="delegation-review-section delegation-rounds">
      <h3 className="delegation-review-title">{t('dialog.review.rounds')}</h3>
      {error ? (
        <div className="delegation-review-caption">
          {t('dialog.review.rounds.unavailable')}: {clampText(error, 200)}
        </div>
      ) : null}

      {rounds.available ? (
        <>
          <div className="delegation-review-grid">
            <RoundValue
              label={t('dialog.review.rounds.current')}
              value={rounds.current === null ? t('dialog.review.rounds.none') : String(rounds.current)}
            />
            <RoundValue
              label={t('dialog.review.rounds.completed')}
              value={`${rounds.completed} / ${rounds.limit}`}
            />
            {rounds.state || rounds.execution ? (
              <RoundValue
                label={t('dialog.review.rounds.availability')}
                value={rounds.state ?? rounds.execution ?? ''}
              />
            ) : null}
          </div>
          {rounds.items.length > 0 ? (
            <ul className="delegation-rounds-list">
              {rounds.items.map((item) => (
                <li key={`${item.index}-${item.status}`} className="delegation-round-item">
                  <div className="delegation-round-item-head">
                    <span className="delegation-round-index">#{item.index}</span>
                    <span className={`chip chip--${delegationRoundTone(item.status)}`}>
                      {item.status}
                    </span>
                    <span className="delegation-round-plans">
                      {dependencyLabel(item.planIds)}
                    </span>
                  </div>
                  {item.status === 'blocked' || item.blockedBy.length > 0 ? (
                    <div className="delegation-round-blocked">
                      <span>{t('dialog.review.rounds.blockedBy')}: </span>
                      <span>
                        {item.blockedBy.length > 0
                          ? item.blockedBy.join('; ')
                          : t('dialog.review.rounds.noReason')}
                      </span>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <div className="delegation-rounds-empty">
              {t('dialog.review.rounds.empty')}
            </div>
          )}
        </>
      ) : (
        <div className="delegation-rounds-empty">
          {t('dialog.review.rounds.noReview')}
        </div>
      )}

      <div className="delegation-rounds-summary">
        <div className="delegation-rounds-summary-head">
          <span className="delegation-review-label">
            {t('dialog.review.rounds.summary')}
          </span>
          <span className={`chip ${summaryTone(summary)} delegation-rounds-summary-status`}>
            {summary.summaryStatus}
          </span>
        </div>
        {summary.text ? <p className="delegation-rounds-summary-text">{summary.text}</p> : null}
        {!summary.isSuccess ? (
          <p className="delegation-rounds-summary-state">{summaryStateCopy(summary, t)}</p>
        ) : null}
        {summary.changedFiles.length > 0 ? (
          <div className="delegation-rounds-summary-detail">
            <span>{t('dialog.review.rounds.changedFiles')}: </span>
            <span className="delegation-rounds-summary-files">
              {summary.changedFiles.join(', ')}
            </span>
          </div>
        ) : null}
        {summary.tests ? (
          <div className="delegation-rounds-summary-detail">
            <span>{t('dialog.review.rounds.tests')}: </span>
            <span>{summary.tests}</span>
          </div>
        ) : null}
        {summary.failureReason ? (
          <div className="delegation-rounds-summary-failure">
            <span>{t('dialog.review.rounds.failureReason')}: </span>
            <span>{summary.failureReason}</span>
          </div>
        ) : null}
      </div>

      <div className="delegation-review-caption">
        {t('dialog.review.rounds.readOnly')}
      </div>
    </section>
  );
}
