import {
  dependencyLabel,
  type describeDelegationDispatchIntent,
} from '../../lib/delegationReview';
import { formatRelative } from '../../lib/format';
import type { Translator } from '../../i18n/store';
import { ReviewField } from './ReviewField';

export function DelegationDispatchIntentSection({
  intentView,
  intentBusy,
  intentError,
  confirmIntentOpen,
  onCreateIntent,
  onOpenConfirm,
  onCloseConfirm,
  onConfirmIntent,
  onCancelIntent,
  t,
}: {
  intentView: ReturnType<typeof describeDelegationDispatchIntent>;
  intentBusy: boolean;
  intentError: string;
  confirmIntentOpen: boolean;
  onCreateIntent: () => void;
  onOpenConfirm: () => void;
  onCloseConfirm: () => void;
  onConfirmIntent: () => void;
  onCancelIntent: () => void;
  t: Translator['t'];
}) {
  return (
    <section className="delegation-review-section">
      <h3 className="delegation-review-title">{t('dialog.review.dispatch')}</h3>
      <div className="delegation-review-grid">
        <ReviewField
          label={t('dialog.review.field.intent')}
          value={intentView.available ? intentView.status ?? 'unknown' : 'not created'}
        />
        <ReviewField
          label={t('dialog.review.field.currentState')}
          value={intentView.available ? intentView.currentState ?? 'unknown' : 'unknown'}
        />
        <ReviewField label={t('dialog.review.field.authority')} value="none (decision only)" />
        <ReviewField
          label={t('dialog.review.field.automaticDispatch')}
          value={intentView.automaticDispatch ? 'true' : 'false'}
        />
        <ReviewField
          label={t('dialog.review.field.automaticReplay')}
          value={intentView.automaticReplay ? 'true' : 'false'}
        />
        <ReviewField
          label={t('dialog.review.field.evaluated')}
          value={
            intentView.evaluatedAt ? formatRelative(intentView.evaluatedAt) : 'not yet'
          }
        />
        <ReviewField
          label={t('dialog.review.field.confirmed')}
          value={intentView.confirmedAt ? formatRelative(intentView.confirmedAt) : 'never'}
        />
        <ReviewField
          label={t('dialog.review.field.canceled')}
          value={intentView.canceledAt ? formatRelative(intentView.canceledAt) : 'never'}
        />
      </div>
      {intentView.available ? (
        <div className="delegation-review-files">
          <span className="delegation-review-caption">
            {t('dialog.review.caption.preconditions')}
          </span>
          <ul className="delegation-review-file-list">
            {intentView.checks.map((check) => (
              <li key={check.id} className="delegation-review-check">
                <span className={`chip chip--${check.tone}`}>{check.state}</span>
                <span>{check.id}</span>
                {check.detail ? <span className="muted">{check.detail}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {intentView.unknownChecks.length > 0 ? (
        <div className="delegation-review-error">
          <span className="chip chip--warn">{t('dialog.review.unknownOutcome')}</span>
          <span>
            Unknown checks block this intent and will not be replayed:{" "}
            {dependencyLabel(intentView.unknownChecks, 32)}
          </span>
        </div>
      ) : null}
      {intentView.blockers.length > 0 ? (
        <div className="delegation-review-caption">
          Blocked by: {dependencyLabel(intentView.blockers, 32)}
        </div>
      ) : null}
      <div className="delegation-review-actions">
        {intentView.canCreate ? (
          <button
            type="button"
            className="button button--small"
            disabled={intentBusy}
            onClick={onCreateIntent}
          >
            Create pending intent
          </button>
        ) : null}
        {intentView.canConfirm && !confirmIntentOpen ? (
          <button
            type="button"
            className="button button--small"
            disabled={intentBusy}
            onClick={onOpenConfirm}
          >
            Confirm intent
          </button>
        ) : null}
        {intentView.canCancel ? (
          <button
            type="button"
            className="button button--small button--ghost"
            disabled={intentBusy}
            onClick={onCancelIntent}
          >
            Cancel intent
          </button>
        ) : null}
      </div>
      {intentView.canConfirm && confirmIntentOpen ? (
        <div className="confirm-bar">
          <span>
            Confirm intent? This records your decision only. No task starts and no
            Provider is contacted.
          </span>
          <button
            type="button"
            className="button button--small"
            onClick={onCloseConfirm}
          >
            Back
          </button>
          <button
            type="button"
            className="button button--small button--accent"
            disabled={intentBusy}
            onClick={onConfirmIntent}
          >
            Confirm decision
          </button>
        </div>
      ) : null}
      <div className="delegation-review-caption">
        Recording an intent never dispatches, executes, merges, applies a patch, or
        runs acceptance commands.
      </div>
      {intentError ? <div className="field-error">{intentError}</div> : null}
    </section>
  );
}
