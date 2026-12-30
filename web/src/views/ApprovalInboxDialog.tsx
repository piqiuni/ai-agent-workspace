import { useEffect, useRef, useState } from 'react';
import '../i18n/dialogCatalogs';
import { Inbox, RefreshCw, X } from 'lucide-react';
import { api, ApiError, type Host } from '../lib/api';
import { projectAttention } from '../lib/attention';
import type { AttentionSnapshot } from '../lib/desktop';
import {
  approvalInboxEmptyMessage,
  buildApprovalInbox,
  scanApprovalRequests,
  type ApprovalInbox,
} from '../lib/approvalInbox';
import { buildDelegationInbox, type DelegationInbox } from '../lib/delegationInbox';
import {
  buildHostHistory,
  reconnectFailureMessage,
  unresolvedFailureKeys,
  type HostHistoryItem,
} from '../lib/hostHistory';
import { buildSessionFailures, type SessionFailureItem } from '../lib/sessionFailures';
import { buildSessionActivity, type SessionActivityView } from '../lib/sessionActivity';
import { formatRelative } from '../lib/format';
import { IconButton, StatusDot } from '../components/ui';
import { useDialogFocus } from '../lib/dialogFocus';
import { useT } from '../i18n/store';
import { startVisibilityInterval } from '../lib/visibilityInterval';
import { ApprovalRow, OtherRequestRow } from './approval/ApprovalInboxRows';
import { ApprovalInboxSections } from './approval/ApprovalInboxSections';

export { ApprovalRow };

const REFRESH_INTERVAL_MS = 15_000;
type ApprovalInboxFilter = 'all' | 'approvals' | 'activity' | 'failures' | 'delegations';
const APPROVAL_INBOX_FILTERS: readonly ApprovalInboxFilter[] = [
  'all',
  'approvals',
  'activity',
  'failures',
  'delegations',
];

/**
 * Read-only view over pending Codex command/file-change approvals. Decisions
 * stay in the session composer, so this dialog never answers a request itself.
 * Persisted delegation results are indexed from GET /api/delegations and open
 * the existing Review dialog. Persisted Provider turn failures come from
 * GET /api/sessions/failures; neither path writes. Opening an activity row is
 * ordinary session navigation: the item/provider itself is read-only, while an
 * indexed session records the same read watermark as any other session row.
 */
export function ApprovalInboxDialog({
  hosts,
  attention,
  onClose,
  onOpenSession,
  onReviewDelegation,
  onHostRecovered,
  onAcknowledgeCompletions,
}: {
  hosts: Host[];
  attention: AttentionSnapshot | null;
  onClose: () => void;
  onOpenSession: (hostId: string, threadId: string) => void;
  onReviewDelegation: (delegationId: string) => void;
  onHostRecovered: () => void;
  onAcknowledgeCompletions?: () => Promise<void>;
}) {
  const { t } = useT();
  const refreshing = useRef(false);
  const [inbox, setInbox] = useState<ApprovalInbox | null>(null);
  const [delegationInbox, setDelegationInbox] = useState<DelegationInbox | null>(null);
  const [delegationError, setDelegationError] = useState('');
  const [hostHistory, setHostHistory] = useState<HostHistoryItem[] | null>(null);
  const [hostHistoryError, setHostHistoryError] = useState('');
  const [sessionFailures, setSessionFailures] = useState<SessionFailureItem[] | null>(null);
  const [sessionFailuresError, setSessionFailuresError] = useState('');
  const [sessionActivity, setSessionActivity] = useState<SessionActivityView | null>(null);
  const [sessionActivityError, setSessionActivityError] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<ApprovalInboxFilter>('all');
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [acknowledging, setAcknowledging] = useState(false);
  const [reconnectingHostId, setReconnectingHostId] = useState<string | null>(null);
  const [reconnectNotice, setReconnectNotice] = useState<{
    tone: 'ok' | 'bad';
    text: string;
  } | null>(null);
  const [enabledHostIds, setEnabledHostIds] = useState<Set<string>>(
    () => new Set(hosts.filter((host) => host.enabled !== false).map((host) => host.id)),
  );
  const { dialogRef, close, onKeyDown } = useDialogFocus<HTMLDivElement>(
    onClose,
    '.dialog-head h2',
  );
  const mounted = useRef(false);
  const scanVersion = useRef(0);
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const queuedRefresh = useRef(false);
  const refreshWaiters = useRef<Array<() => void>>([]);

  const refresh = async () => {
    if (refreshing.current) {
      queuedRefresh.current = true;
      return;
    }
    const version = ++scanVersion.current;
    refreshing.current = true;
    setLoading(true);
    const delegationRequest = api
      .delegations()
      .then((result) => ({ inbox: buildDelegationInbox(result.delegations), error: '' }))
      .catch((cause) => ({
        inbox: null,
        error: messageOf(cause, t('dialog.approval.error.delegations')),
      }));
    const hostHistoryRequest = api
      .hostEvents(50)
      .then((result) => ({ items: buildHostHistory(result.events, 12, t), error: '' }))
      .catch((cause) => ({
        items: null,
        error: messageOf(cause, t('dialog.approval.error.hostHistory')),
      }));
    const sessionFailureRequest = api
      .sessionFailures(50)
      .then((result) => ({ items: buildSessionFailures(result.failures, t), error: '' }))
      .catch((cause) => ({
        items: null,
        error: messageOf(cause, t('dialog.approval.error.sessionFailures')),
      }));
    const sessionActivityRequest = api
      .sessionActivity(50)
      .then((result) => ({ activity: buildSessionActivity(result, t), error: '' }))
      .catch((cause) => ({
        activity: null,
        error: messageOf(cause, t('dialog.approval.error.turnActivity')),
      }));
    try {
      const currentHosts = (await api.hosts()).hosts.filter((host) => host.enabled !== false);
      const scans = await Promise.all(
        currentHosts.map(async (host) => {
          if (host.status !== 'online') return { host, requests: [] };
          try {
            const result = await api.requests(host.id);
            return scanApprovalRequests(host, result, t);
          } catch (cause) {
            return {
              host,
              requests: [],
              error: messageOf(cause, t('dialog.approval.error.pending')),
            };
          }
        }),
      );
      const delegations = await delegationRequest;
      const history = await hostHistoryRequest;
      const failures = await sessionFailureRequest;
      const activity = await sessionActivityRequest;
      if (version === scanVersion.current) {
        setInbox(buildApprovalInbox(scans, t));
        setEnabledHostIds(new Set(currentHosts.map((host) => host.id)));
        setDelegationInbox(delegations.inbox);
        setDelegationError(delegations.error);
        setHostHistory(history.items);
        setHostHistoryError(history.error);
        setSessionFailures(failures.items);
        setSessionFailuresError(failures.error);
        setSessionActivity(activity.activity);
        setSessionActivityError(activity.error);
        setCheckedAt(Date.now());
        setError('');
      }
    } catch (cause) {
      const delegations = await delegationRequest;
      const history = await hostHistoryRequest;
      const failures = await sessionFailureRequest;
      const activity = await sessionActivityRequest;
      if (version === scanVersion.current) {
        setInbox(null);
        setEnabledHostIds(new Set());
        setDelegationInbox(delegations.inbox);
        setDelegationError(delegations.error);
        setHostHistory(history.items);
        setHostHistoryError(history.error);
        setSessionFailures(failures.items);
        setSessionFailuresError(failures.error);
        setSessionActivity(activity.activity);
        setSessionActivityError(activity.error);
        setCheckedAt(null);
        setError(messageOf(cause, t('dialog.approval.error.check')));
      }
    } finally {
      refreshing.current = false;
      const rerun = mounted.current && (version !== scanVersion.current || queuedRefresh.current);
      queuedRefresh.current = false;
      if (rerun) {
        void refreshRef.current();
        return;
      }
      if (version === scanVersion.current) setLoading(false);
      const waiters = refreshWaiters.current.splice(0);
      for (const resolve of waiters) resolve();
    }
  };
  refreshRef.current = refresh;

  // A second refresh request never stacks work: it waits for one coalesced
  // follow-up pass, so a probe that finishes mid-scan still reads Host events.
  const refreshAfterCurrent = (): Promise<void> => {
    if (!refreshing.current) return refresh();
    queuedRefresh.current = true;
    return new Promise<void>((resolve) => refreshWaiters.current.push(resolve));
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      queuedRefresh.current = false;
      scanVersion.current += 1;
      const waiters = refreshWaiters.current.splice(0);
      for (const resolve of waiters) resolve();
    };
  }, []);

  useEffect(() => {
    const stop = startVisibilityInterval(() => void refreshRef.current(), REFRESH_INTERVAL_MS, {
      pauseOnBlur: true,
      immediate: true,
    });
    return () => {
      stop();
      scanVersion.current += 1;
    };
  }, [hosts]);

  const items = inbox?.items ?? [];
  const otherItems = inbox?.otherItems ?? [];
  const problems = inbox?.problems ?? [];
  const delegationItems = delegationInbox?.items ?? [];
  const historyItems = hostHistory ?? [];
  const failureItems = sessionFailures ?? [];
  const categoryCounts = {
    approvals: items.length + otherItems.length,
    activity: (sessionActivity?.running.length ?? 0) + (sessionActivity?.completions.length ?? 0),
    failures: historyItems.length + failureItems.length,
    delegations: delegationItems.length,
  };
  const counts = {
    ...categoryCounts,
    all: Object.values(categoryCounts).reduce((total, count) => total + count, 0),
  };
  const reconnectableKeys = new Set(unresolvedFailureKeys(historyItems, enabledHostIds));
  const completionProjection = projectAttention(attention);

  const acknowledgeCompletions = async () => {
    if (acknowledging || completionProjection.completed === 0 || !onAcknowledgeCompletions) {
      return;
    }
    setAcknowledging(true);
    try {
      await onAcknowledgeCompletions();
    } finally {
      setAcknowledging(false);
    }
  };

  const reconnect = async (hostId: string) => {
    if (reconnectingHostId) return;
    setReconnectingHostId(hostId);
    setReconnectNotice(null);
    let recovered = false;
    try {
      const result = await api.probeHost(hostId);
      recovered = result.ok;
      setReconnectNotice({
        tone: result.ok ? 'ok' : 'bad',
        text: result.ok
          ? t('dialog.approval.reconnectedNotice')
          : reconnectFailureMessage({ kind: result.kind }, t),
      });
    } catch (cause) {
      setReconnectNotice({
        tone: 'bad',
        text: reconnectFailureMessage(
          {
            status: cause instanceof ApiError ? cause.status : null,
            code: cause instanceof ApiError ? cause.code : null,
          },
          t,
        ),
      });
    } finally {
      await refreshAfterCurrent();
      if (!mounted.current) return;
      setReconnectingHostId(null);
      if (recovered) onHostRecovered();
    }
  };

  return (
    <div className="dialog-layer" role="presentation" onKeyDown={onKeyDown}>
      <div
        className="dialog approval-inbox"
        role="dialog"
        aria-modal="true"
        aria-label={t('dialog.approval.title')}
        ref={dialogRef}
      >
        <header className="dialog-head">
          <Inbox size={14} aria-hidden="true" />
          <h2 tabIndex={-1}>{t('dialog.approval.title')}</h2>
          <div className="dialog-head-meta">
            {inbox || delegationInbox
              ? t('dialog.approval.listed', {
                  count: counts[filter],
                })
              : !loading && error
                ? t('dialog.approval.unavailable')
                : t('dialog.approval.checkingHosts')}
            {checkedAt ? (
              <span className="approval-inbox-checked">{formatRelative(checkedAt)}</span>
            ) : null}
          </div>
          <IconButton
            icon={RefreshCw}
            label={t('dialog.approval.refresh')}
            disabled={loading}
            onClick={() => void refresh()}
          />
          <IconButton icon={X} label={t('dialog.approval.close')} onClick={close} />
        </header>

        <div className="dialog-body">
          <p className="approval-inbox-purpose">{t('dialog.approval.purpose')}</p>
          <div className="approval-inbox-filters" role="group"
            aria-label={t('dialog.approval.filterLabel')}>
            {APPROVAL_INBOX_FILTERS.map(option => (
              <button
                key={option}
                type="button"
                className={`button button--small button--ghost approval-inbox-filter${filter === option ? ' is-active' : ''}`}
                aria-pressed={filter === option}
                aria-label={t(`dialog.approval.filter.${option}`)}
                data-approval-filter={option}
                onClick={() => {
                  setFilter(option);
                  dialogRef.current?.querySelector('.dialog-body')?.scrollTo({ top: 0 });
                }}
              >
                {t(`dialog.approval.filter.${option}`)}
                {counts[option] > 0 ? (
                  <span className="approval-inbox-count" aria-hidden="true">{counts[option]}</span>
                ) : null}
              </button>
            ))}
          </div>
          <p className="approval-inbox-filter-boundary">{t('dialog.approval.filterBoundary')}</p>
          {error ? (
            <>
              <div className="field-error">{error}</div>
              <p className="approval-inbox-filter-boundary">{t('dialog.approval.errorBoundary')}</p>
            </>
          ) : null}

          {loading && !inbox && !delegationInbox ? (
            <div className="settings-loading">{t('dialog.approval.checkingHosts')}</div>
          ) : (
            <>
              {filter === 'all' || filter === 'approvals' ? (
                <>
                  {items.length === 0 && otherItems.length === 0 ? (
                    <div className="settings-loading">
                      {approvalInboxEmptyMessage(inbox, Boolean(error), t)}
                    </div>
                  ) : items.length > 0 ? (
                    <div className="approval-inbox-list approval-inbox-actionable">
                      {items.map((item) => (
                        <ApprovalRow
                          key={item.key}
                          item={item}
                          onOpen={() => onOpenSession(item.hostId, item.threadId)}
                        />
                      ))}
                    </div>
                  ) : null}

                  {otherItems.length > 0 ? (
                    <section className="approval-inbox-pending">
                      <div className="approval-inbox-section-head">
                        <span>{t('dialog.approval.otherPending')}</span>
                        <span className="approval-inbox-count">{otherItems.length}</span>
                      </div>
                      <p className="approval-inbox-section-purpose">
                        {t('dialog.approval.otherPendingPurpose')}
                      </p>
                      <div className="approval-inbox-list approval-inbox-actionable">
                        {otherItems.map((item) => (
                          <OtherRequestRow
                            key={item.key}
                            item={item}
                            onOpen={
                              item.threadId
                                ? () => onOpenSession(item.hostId, item.threadId!)
                                : null
                            }
                          />
                        ))}
                      </div>
                    </section>
                  ) : null}
                </>
              ) : null}

              {problems.length > 0 ? (
                <div className="approval-inbox-problems">
                  <p className="approval-inbox-section-purpose">
                    {t('dialog.approval.hostProblemsPurpose')}
                  </p>
                  {problems.map((problem) => (
                    <div className="approval-inbox-problem" key={problem.hostId}>
                      <StatusDot status={problem.hostStatus} />
                      <span className="approval-inbox-problem-host">{problem.hostName}</span>
                      <span className="approval-inbox-problem-text">{problem.message}</span>
                    </div>
                  ))}
                </div>
              ) : null}

              <ApprovalInboxSections
                hosts={hosts}
                attention={attention}
                completionProjection={completionProjection}
                acknowledging={acknowledging}
                onAcknowledgeCompletions={
                  onAcknowledgeCompletions ? () => void acknowledgeCompletions() : undefined
                }
                sessionActivity={sessionActivity}
                sessionActivityError={sessionActivityError}
                hostHistory={hostHistory}
                hostHistoryError={hostHistoryError}
                reconnectNotice={reconnectNotice}
                reconnectableKeys={reconnectableKeys}
                reconnectingHostId={reconnectingHostId}
                onReconnect={(hostId) => void reconnect(hostId)}
                sessionFailures={sessionFailures}
                sessionFailuresError={sessionFailuresError}
                delegationInbox={delegationInbox}
                delegationError={delegationError}
                onOpenSession={onOpenSession}
                onReviewDelegation={onReviewDelegation}
                filter={filter}
                t={t}
              />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
