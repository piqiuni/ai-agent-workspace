import {
  receiptCommitLabel,
  type describeDelegationReview,
} from '../../lib/delegationReview';
import { formatRelative } from '../../lib/format';
import type { Translator } from '../../i18n/store';
import { ReviewField } from './ReviewField';

export function DelegationArtifactsSection({
  review,
  t,
}: {
  review: ReturnType<typeof describeDelegationReview>;
  t: Translator['t'];
}) {
  return (
    <>
      <section className="delegation-review-section">
        <h3 className="delegation-review-title">{t('dialog.review.execution')}</h3>
        {review.execution.status ? (
          <>
            <div className="delegation-review-grid">
              <ReviewField
                label={t('dialog.review.field.status')}
                value={review.execution.status}
              />
              <ReviewField
                label={t('dialog.review.field.executor')}
                value={review.execution.executor ?? 'unknown'}
              />
              <ReviewField
                label={t('dialog.review.field.started')}
                value={formatRelative(review.execution.startedAt)}
              />
              <ReviewField
                label={t('dialog.review.field.ended')}
                value={formatRelative(review.execution.endedAt)}
              />
            </div>
            {review.execution.error ? (
              <div className="delegation-review-error">
                <span className="chip chip--bad">
                  {review.execution.errorCode ?? 'error'}
                </span>
                <span>{review.execution.error}</span>
              </div>
            ) : null}
          </>
        ) : (
          <div className="settings-loading">{t('dialog.review.noRecord')}</div>
        )}
      </section>

      <section className="delegation-review-section">
        <h3 className="delegation-review-title">{t('dialog.review.receipt')}</h3>
        {review.receipt ? (
          <>
            <div className="delegation-review-grid">
              <ReviewField
                label={t('dialog.review.field.baseBranch')}
                value={review.receipt.baseBranch}
              />
              <ReviewField
                label={t('dialog.review.field.baseCommit')}
                value={receiptCommitLabel(review.receipt)}
              />
              <ReviewField
                label={t('dialog.review.field.branch')}
                value={review.receipt.branch}
              />
              <ReviewField
                label={t('dialog.review.field.created')}
                value={formatRelative(review.receipt.createdAt)}
              />
              <ReviewField
                label={t('dialog.review.field.worktree')}
                value={review.receipt.worktreePath}
                wide
              />
            </div>
            <div className="delegation-review-files">
              <span className="delegation-review-caption">
                {review.receipt.changedFiles.length} changed file
                {review.receipt.changedFiles.length === 1 ? '' : 's'}
              </span>
              <ul className="delegation-review-file-list">
                {review.receipt.changedFiles.map((file) => (
                  <li key={file}>{file}</li>
                ))}
              </ul>
            </div>
            <pre className="delegation-stat">{review.receipt.stat}</pre>
            {review.receipt.patchTruncated ? (
              <div className="delegation-review-error">
                <span className="chip chip--warn">
                  {t('dialog.review.patchTruncated')}
                </span>
              </div>
            ) : null}
            <pre className="delegation-patch">{review.receipt.patch}</pre>
          </>
        ) : (
          <div className="settings-loading">
            {review.execution.status
              ? t('dialog.review.noReceiptDiff')
              : t('dialog.review.noReceipt')}
          </div>
        )}
      </section>

      <section className="delegation-review-section">
        <h3 className="delegation-review-title">{t('dialog.review.cleanup')}</h3>
        {review.cleanup ? (
          <>
            <div className="delegation-review-grid">
              <ReviewField
                label={t('dialog.review.field.status')}
                value={review.cleanup.status}
              />
              <ReviewField
                label={t('dialog.review.field.requested')}
                value={formatRelative(review.cleanup.requestedAt)}
              />
              <ReviewField
                label={t('dialog.review.field.completed')}
                value={formatRelative(review.cleanup.completedAt)}
              />
              <ReviewField
                label={t('dialog.review.field.worktreeRemoved')}
                value={review.cleanup.worktreeRemoved ? 'true' : 'false'}
              />
              <ReviewField
                label={t('dialog.review.field.branchRemoved')}
                value={review.cleanup.branchRemoved ? 'true' : 'false'}
              />
            </div>
            {review.cleanup.error ? (
              <div className="delegation-review-error">{review.cleanup.error}</div>
            ) : null}
          </>
        ) : (
          <div className="settings-loading">{t('dialog.review.noCleanup')}</div>
        )}
      </section>
    </>
  );
}
