import { Check } from 'lucide-react';
import type { Host } from '../../lib/api';
import type { AttentionProjection } from '../../lib/attention';
import type { AttentionSnapshot } from '../../lib/desktop';
import type { DelegationInbox } from '../../lib/delegationInbox';
import { hostHistoryEmptyMessage, type HostHistoryItem } from '../../lib/hostHistory';
import { sessionFailuresEmptyMessage, type SessionFailureItem } from '../../lib/sessionFailures';
import { sessionActivityEmptyMessage, type SessionActivityView } from '../../lib/sessionActivity';
import type { Translator } from '../../i18n/store';
import {
  DelegationResultRow,
  HostHistoryRow,
  SessionActivityRow,
  SessionFailureRow,
} from './ApprovalInboxRows';

export function ApprovalInboxSections({
  hosts,
  attention,
  completionProjection,
  acknowledging,
  onAcknowledgeCompletions,
  sessionActivity,
  sessionActivityError,
  hostHistory,
  hostHistoryError,
  reconnectNotice,
  reconnectableKeys,
  reconnectingHostId,
  onReconnect,
  sessionFailures,
  sessionFailuresError,
  delegationInbox,
  delegationError,
  onOpenSession,
  onReviewDelegation,
  filter,
  t,
}: {
  hosts: Host[];
  attention: AttentionSnapshot | null;
  completionProjection: AttentionProjection;
  acknowledging: boolean;
  onAcknowledgeCompletions?: () => void;
  sessionActivity: SessionActivityView | null;
  sessionActivityError: string;
  hostHistory: HostHistoryItem[] | null;
  hostHistoryError: string;
  reconnectNotice: { tone: 'ok' | 'bad'; text: string } | null;
  reconnectableKeys: Set<string>;
  reconnectingHostId: string | null;
  onReconnect: (hostId: string) => void;
  sessionFailures: SessionFailureItem[] | null;
  sessionFailuresError: string;
  delegationInbox: DelegationInbox | null;
  delegationError: string;
  onOpenSession: (hostId: string, threadId: string) => void;
  onReviewDelegation: (delegationId: string) => void;
  filter: 'all' | 'approvals' | 'activity' | 'failures' | 'delegations';
  t: Translator['t'];
}) {
  const activityRunning = sessionActivity?.running ?? [];
  const activityCompletions = sessionActivity?.completions ?? [];
  const historyItems = hostHistory ?? [];
  const failureItems = sessionFailures ?? [];
  const delegationItems = delegationInbox?.items ?? [];

  return (
    <>
      {filter === 'all' || filter === 'activity' ? (
      <section className="approval-inbox-section">
        <div className="approval-inbox-section-head">
          <span>{t('dialog.approval.turnActivity')}</span>
          <div className="approval-inbox-section-actions">
            {sessionActivity ? (
              <span className="approval-inbox-count">
                {t('dialog.approval.runningCount', {
                  count: sessionActivity.runningCount,
                })}
              </span>
            ) : null}
            {completionProjection.completed > 0 ? (
              <span className="chip chip--ok">
                {t('dialog.approval.newCompletions', {
                  count: completionProjection.completed,
                })}
              </span>
            ) : null}
            {onAcknowledgeCompletions && completionProjection.completed > 0 ? (
              <button
                type="button"
                className="button button--small button--ghost"
                aria-label={t('dialog.approval.acknowledgeCompletions')}
                disabled={acknowledging}
                onClick={onAcknowledgeCompletions}
              >
                <Check size={12} aria-hidden="true" />
                {t('dialog.approval.acknowledgeAction')}
              </button>
            ) : null}
          </div>
        </div>
        <p className="approval-inbox-section-purpose">
          {t('dialog.approval.activityPurpose')}
        </p>
        {attention?.completionSources?.length ? (
          <div className="approval-inbox-coverage">
            {t('dialog.approval.completionCoverage', {
              sources: completionProjection.completionSourceSummary,
            })}
          </div>
        ) : null}
        {sessionActivityError ? <div className="field-error">{sessionActivityError}</div> : null}
        {!sessionActivity ? (
          <div className="settings-loading">
            {sessionActivityEmptyMessage(null, Boolean(sessionActivityError), t)}
          </div>
        ) : sessionActivity.runningCount === 0 && activityCompletions.length === 0 ? (
          <div className="settings-loading">
            {sessionActivityEmptyMessage(sessionActivity, Boolean(sessionActivityError), t)}
          </div>
        ) : (
          <div className="approval-inbox-list">
            {activityRunning.map((item) => (
              <SessionActivityRow
                key={`running:${item.key}`}
                item={item}
                onOpen={() => onOpenSession(item.hostId, item.threadId)}
              />
            ))}
            {sessionActivity && activityRunning.length < sessionActivity.runningCount ? (
              <div className="settings-loading">
                {t('dialog.approval.showingRunning', {
                  shown: activityRunning.length,
                  total: sessionActivity.runningCount,
                })}
              </div>
            ) : null}
            {activityCompletions.map((item) => (
              <SessionActivityRow
                key={`completed:${item.key}`}
                item={item}
                onOpen={() => onOpenSession(item.hostId, item.threadId)}
              />
            ))}
          </div>
        )}
      </section>
      ) : null}

      {filter === 'all' || filter === 'failures' ? (
      <section className="approval-inbox-section">
        <div className="approval-inbox-section-head">
          <span>{t('dialog.approval.hostFailures')}</span>
          {hostHistory ? <span className="approval-inbox-count">{historyItems.length}</span> : null}
        </div>
        <p className="approval-inbox-section-purpose">
          {t('dialog.approval.hostFailuresPurpose')}
        </p>
        {hostHistoryError ? <div className="field-error">{hostHistoryError}</div> : null}
        {reconnectNotice ? (
          <div className="approval-inbox-problem" role="status" aria-live="polite">
            <span className={`chip ${reconnectNotice.tone === 'ok' ? 'chip--ok' : 'chip--bad'}`}>
              {reconnectNotice.tone === 'ok'
                ? t('dialog.approval.reconnected')
                : t('dialog.approval.reconnectFailed')}
            </span>
            <span className="approval-inbox-problem-text">{reconnectNotice.text}</span>
          </div>
        ) : null}
        {historyItems.length === 0 ? (
          <div className="settings-loading">
            {hostHistoryEmptyMessage(hostHistory, Boolean(hostHistoryError), t)}
          </div>
        ) : (
          <div className="approval-inbox-list">
            {historyItems.map((item) => (
              <HostHistoryRow
                key={item.key}
                item={item}
                reconnectable={reconnectableKeys.has(item.key)}
                reconnecting={reconnectingHostId !== null}
                onReconnect={() => onReconnect(item.hostId)}
              />
            ))}
          </div>
        )}
      </section>
      ) : null}

      {filter === 'all' || filter === 'failures' ? (
      <section className="approval-inbox-section">
        <div className="approval-inbox-section-head">
          <span>{t('dialog.approval.sessionFailures')}</span>
          {sessionFailures ? (
            <span className="approval-inbox-count">{failureItems.length}</span>
          ) : null}
        </div>
        <p className="approval-inbox-section-purpose">
          {t('dialog.approval.sessionFailuresPurpose')}
        </p>
        {sessionFailuresError ? <div className="field-error">{sessionFailuresError}</div> : null}
        {failureItems.length === 0 ? (
          <div className="settings-loading">
            {sessionFailuresEmptyMessage(sessionFailures, Boolean(sessionFailuresError), t)}
          </div>
        ) : (
          <div className="approval-inbox-list">
            {failureItems.map((item) => (
              <SessionFailureRow
                key={item.key}
                item={item}
                onOpen={() => onOpenSession(item.hostId, item.threadId)}
              />
            ))}
          </div>
        )}
      </section>
      ) : null}

      {filter === 'all' || filter === 'delegations' ? (
      <section className="approval-inbox-section">
        <div className="approval-inbox-section-head">
          <span>{t('dialog.approval.delegationResults')}</span>
          {delegationInbox ? (
            <span className="approval-inbox-count">{delegationItems.length}</span>
          ) : null}
        </div>
        <p className="approval-inbox-section-purpose">
          {t('dialog.approval.delegationPurpose')}
        </p>
        {delegationError ? <div className="field-error">{delegationError}</div> : null}
        {delegationItems.length === 0 ? (
          <div className="settings-loading">
            {delegationInbox
              ? t('dialog.approval.noDelegationResults')
              : delegationError
                ? t('dialog.approval.delegationUnavailable')
                : t('dialog.approval.checkingDelegations')}
          </div>
        ) : (
          <div className="approval-inbox-list">
            {delegationItems.map((item) => (
              <DelegationResultRow
                key={item.key}
                item={item}
                hostName={
                  hosts.find((host) => host.id === item.targetHostId)?.name ??
                  item.sourceAgentName
                }
                onReview={() => onReviewDelegation(item.delegationId)}
              />
            ))}
          </div>
        )}
      </section>
      ) : null}
    </>
  );
}
