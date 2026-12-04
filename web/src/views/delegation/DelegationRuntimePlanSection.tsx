import type { DelegationRuntimeExecution, DelegationScheduleEntry } from '../../lib/api';
import {
  delegationScheduleView,
  dependencyLabel,
  type describeDelegationReview,
} from '../../lib/delegationReview';
import type { describeDelegationRuntimeReadiness } from '../../lib/delegationRuntimeReadiness';
import { formatRelative } from '../../lib/format';
import type { Translator } from '../../i18n/store';
import { ReviewField } from './ReviewField';

export function DelegationRuntimePlanSection({
  runtime,
  runtimeReadiness,
  review,
  schedule,
  schedulePolicy,
  t,
}: {
  runtime: DelegationRuntimeExecution | null;
  runtimeReadiness: ReturnType<typeof describeDelegationRuntimeReadiness> | null;
  review: ReturnType<typeof describeDelegationReview>;
  schedule: DelegationScheduleEntry | null;
  schedulePolicy: string[];
  t: Translator['t'];
}) {
  const scheduleView = delegationScheduleView(schedule);

  return (
    <>
      <section className="delegation-review-section">
        <h3 className="delegation-review-title">{t('dialog.review.runtime')}</h3>
        {runtime ? (
          <>
            <div className="delegation-review-grid">
              <ReviewField label={t('dialog.review.field.state')} value={runtime.state} />
              <ReviewField
                label={t('dialog.review.field.revision')}
                value={String(runtime.revision)}
              />
              <ReviewField
                label={t('dialog.review.field.started')}
                value={formatRelative(runtime.startedAt)}
              />
              <ReviewField
                label={t('dialog.review.field.ended')}
                value={formatRelative(runtime.endedAt)}
              />
              <ReviewField
                label={t('dialog.review.field.adapter')}
                value={runtime.adapterVersion ?? 'unknown'}
              />
            </div>
            {runtime.result?.summary ? (
              <div className="delegation-review-caption">{runtime.result.summary}</div>
            ) : null}
            {runtime.error ? (
              <div className="delegation-review-error">
                <span className="chip chip--bad">{runtime.errorCode ?? 'error'}</span>
                <span>{runtime.error}</span>
              </div>
            ) : null}
          </>
        ) : (
          <div className="settings-loading">{t('dialog.review.noRuntime')}</div>
        )}
        {runtimeReadiness ? (
          <div className="delegation-review-readiness">
            <div className="delegation-review-caption">
              {t('dialog.review.caption.runtimeReadiness')}
            </div>
            <div className="delegation-review-grid">
              <ReviewField label={t('dialog.review.field.state')} value={runtimeReadiness.state} />
              <ReviewField
                label={t('dialog.review.field.adapterContract')}
                value={runtimeReadiness.adapterContract}
              />
              <ReviewField
                label={t('dialog.review.field.providerEventStream')}
                value={runtimeReadiness.providerEventStream}
              />
              <ReviewField
                label={t('dialog.review.field.syntheticFixture')}
                value={runtimeReadiness.syntheticFixture}
              />
              <ReviewField
                label={t('dialog.review.field.executionAuthority')}
                value={runtimeReadiness.executionAuthority}
              />
            </div>
            <div className="delegation-review-caption">
              {runtimeReadiness.reason} No automatic dispatch or execution is enabled.
            </div>
          </div>
        ) : null}
      </section>

      <section className="delegation-review-section">
        <h3 className="delegation-review-title">{t('dialog.review.plan')}</h3>
        <div className="delegation-review-grid">
          <ReviewField label={t('dialog.review.field.status')} value={review.plan.status} />
          <ReviewField
            label={t('dialog.review.field.queueState')}
            value={review.queue.queueState}
          />
          <ReviewField
            label={t('dialog.review.field.queueExecution')}
            value={
              review.queue.available ? review.queue.executionStatus ?? 'none' : 'unknown'
            }
          />
          <ReviewField
            label={t('dialog.review.field.permission')}
            value={review.plan.permission}
          />
          <ReviewField
            label={t('dialog.review.field.sourceAgent')}
            value={review.plan.sourceAgentName}
          />
          <ReviewField label="Provider" value={review.plan.targetProviderId} />
          <ReviewField label="Host" value={review.plan.hostLabel} />
          <ReviewField label="Workspace" value={review.plan.workspaceLabel} />
          <ReviewField
            label={t('dialog.review.field.workspaceRoot')}
            value={review.plan.targetWorkspaceRoot}
          />
          <ReviewField
            label={t('dialog.review.field.task')}
            value={review.plan.taskPrompt || 'none recorded'}
            wide
          />
          <ReviewField
            label={t('dialog.review.field.dependsOn')}
            value={dependencyLabel(review.queue.dependsOn)}
            wide
          />
          <ReviewField
            label={t('dialog.review.field.blockedBy')}
            value={
              review.queue.available
                ? dependencyLabel(review.queue.blockedByDependencies)
                : 'unknown'
            }
            wide
          />
          <ReviewField
            label={t('dialog.review.field.expires')}
            value={formatRelative(review.plan.expiresAt)}
          />
        </div>
        {scheduleView ? (
          <div className="delegation-review-readiness">
            <div className="delegation-review-caption">
              {t('dialog.review.caption.scheduler')}
            </div>
            <div className="delegation-review-caption">{schedulePolicy.join(' · ')}</div>
            <div className="delegation-review-grid">
              <ReviewField
                label={t('dialog.review.field.decision')}
                value={scheduleView.decision}
              />
              <ReviewField label={t('dialog.review.field.reason')} value={scheduleView.reason} />
              <ReviewField
                label={t('dialog.review.field.conflictGroup')}
                value={scheduleView.conflictGroup}
              />
              <ReviewField label={t('dialog.review.field.owner')} value={scheduleView.owner} />
              <ReviewField
                label={t('dialog.review.field.ownerAgent')}
                value={scheduleView.ownerAgent}
              />
              <ReviewField label={t('dialog.review.field.timeout')} value={scheduleView.timeout} />
              <ReviewField
                label={t('dialog.review.field.planExpires')}
                value={formatRelative(scheduleView.expiresAt)}
              />
              <ReviewField
                label={t('dialog.review.field.acceptance')}
                value={scheduleView.acceptance}
              />
            </div>
          </div>
        ) : null}
        <div className="delegation-review-caption">
          Read-only scheduling projection. Plans are not started automatically.
        </div>
        {review.plan.acceptanceCommands.length > 0 ? (
          <div className="delegation-review-files">
            <span className="delegation-review-caption">
              Acceptance commands (recorded, not run)
            </span>
            <ul className="delegation-review-file-list">
              {review.plan.acceptanceCommands.map((command, index) => (
                <li key={`${index}-${command}`}>{command}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>
    </>
  );
}
