import { useEffect, useRef, useState } from 'react';
import '../i18n/dialogCatalogs';
import { ArrowRight, Check, FileDiff, Inbox, RefreshCw, RotateCw, X } from 'lucide-react';
import { api, ApiError, type Host } from '../lib/api';
import { projectAttention } from '../lib/attention';
import type { AttentionSnapshot } from '../lib/desktop';
import {
  approvalInboxEmptyMessage,
  buildApprovalInbox,
  scanApprovalRequests,
  type ApprovalInbox,
  type ApprovalInboxItem,
  type ApprovalInboxOtherItem,
} from '../lib/approvalInbox';
import {
  buildDelegationInbox,
  type DelegationInbox,
  type DelegationInboxItem,
} from '../lib/delegationInbox';
import {
  buildHostHistory,
  hostHistoryEmptyMessage,
  reconnectFailureMessage,
  unresolvedFailureKeys,
  type HostHistoryItem,
} from '../lib/hostHistory';
import {
  buildSessionFailures,
  sessionFailuresEmptyMessage,
  type SessionFailureItem,
} from '../lib/sessionFailures';
import {
  buildSessionActivity,
  sessionActivityEmptyMessage,
  type SessionActivityItem,
  type SessionActivityView,
} from '../lib/sessionActivity';
import { formatRelative, shortId } from '../lib/format';
import { IconButton, StatusDot } from '../components/ui';
import { useDialogFocus } from '../lib/dialogFocus';
import { tNow, useT, type Translator } from '../i18n/store';

const REFRESH_INTERVAL_MS = 15_000;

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
      const currentHosts = (await api.hosts()).hosts.filter(
        (host) => host.enabled !== false,
      );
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
    void refresh();
    const timer = window.setInterval(() => void refreshRef.current(), REFRESH_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
      scanVersion.current += 1;
    };
  }, [hosts]);

  const items = inbox?.items ?? [];
  const otherItems = inbox?.otherItems ?? [];
  const problems = inbox?.problems ?? [];
  const delegationItems = delegationInbox?.items ?? [];
  const historyItems = hostHistory ?? [];
  const failureItems = sessionFailures ?? [];
  const activityRunning = sessionActivity?.running ?? [];
  const activityCompletions = sessionActivity?.completions ?? [];
  const reconnectableKeys = new Set(unresolvedFailureKeys(historyItems, enabledHostIds));
  const completionProjection = projectAttention(attention);

  const acknowledgeCompletions = async () => {
    if (
      acknowledging ||
      completionProjection.completed === 0 ||
      !onAcknowledgeCompletions
    ) {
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
                  count: items.length + delegationItems.length + failureItems.length,
                })
              : !loading && error
                ? t('dialog.approval.unavailable')
                : t('dialog.approval.checkingHosts')}
            {checkedAt ? <span className="approval-inbox-checked">
              {formatRelative(checkedAt)}
            </span> : null}
            {sessionActivity ? (
              <span className="approval-inbox-checked">
                {t('dialog.approval.runningCount', { count: sessionActivity.runningCount })}
              </span>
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
          {error ? <div className="field-error">{error}</div> : null}

          {loading && !inbox && !delegationInbox ? (
            <div className="settings-loading">{t('dialog.approval.checkingHosts')}</div>
          ) : (
            <>
              {items.length === 0 ? (
                <div className="settings-loading">
                  {approvalInboxEmptyMessage(inbox, Boolean(error), t)}
                </div>
              ) : (
                <div className="approval-inbox-list approval-inbox-actionable">
                  {items.map((item) => (
                    <ApprovalRow
                      key={item.key}
                      item={item}
                      onOpen={() => onOpenSession(item.hostId, item.threadId)}
                    />
                  ))}
                </div>
              )}

              {otherItems.length > 0 ? (
                <section className="approval-inbox-section">
                  <div className="approval-inbox-section-head">
                    <span>{t('dialog.approval.otherPending')}</span>
                    <span className="approval-inbox-count">{otherItems.length}</span>
                  </div>
                  <div className="approval-inbox-list approval-inbox-actionable">
                    {otherItems.map((item) => (
                      <OtherRequestRow
                        key={item.key}
                        item={item}
                        onOpen={item.threadId
                          ? () => onOpenSession(item.hostId, item.threadId!)
                          : null}
                      />
                    ))}
                  </div>
                </section>
              ) : null}

              {problems.length > 0 ? (
                <div className="approval-inbox-problems">
                  {problems.map((problem) => (
                    <div className="approval-inbox-problem" key={problem.hostId}>
                      <StatusDot status={problem.hostStatus} />
                      <span className="approval-inbox-problem-host">{problem.hostName}</span>
                      <span className="approval-inbox-problem-text">{problem.message}</span>
                    </div>
                  ))}
                </div>
              ) : null}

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
                        onClick={() => void acknowledgeCompletions()}
                      >
                        <Check size={12} aria-hidden="true" />
                        {t('dialog.approval.acknowledgeAction')}
                      </button>
                    ) : null}
                  </div>
                </div>
                {attention?.completionSources?.length ? (
                  <div className="approval-inbox-coverage">
                    {t('dialog.approval.completionCoverage', {
                      sources: completionProjection.completionSourceSummary,
                    })}
                  </div>
                ) : null}
                {sessionActivityError ? (
                  <div className="field-error">{sessionActivityError}</div>
                ) : null}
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

              <section className="approval-inbox-section">
                <div className="approval-inbox-section-head">
                  <span>{t('dialog.approval.hostFailures')}</span>
                  {hostHistory ? (
                    <span className="approval-inbox-count">{historyItems.length}</span>
                  ) : null}
                </div>
                {hostHistoryError ? (
                  <div className="field-error">{hostHistoryError}</div>
                ) : null}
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
                        onReconnect={() => void reconnect(item.hostId)}
                      />
                    ))}
                  </div>
                )}
              </section>

              <section className="approval-inbox-section">
                <div className="approval-inbox-section-head">
                  <span>{t('dialog.approval.sessionFailures')}</span>
                  {sessionFailures ? (
                    <span className="approval-inbox-count">{failureItems.length}</span>
                  ) : null}
                </div>
                {sessionFailuresError ? (
                  <div className="field-error">{sessionFailuresError}</div>
                ) : null}
                {failureItems.length === 0 ? (
                  <div className="settings-loading">
                    {sessionFailuresEmptyMessage(
                      sessionFailures,
                      Boolean(sessionFailuresError),
                      t,
                    )}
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

              <section className="approval-inbox-section">
                <div className="approval-inbox-section-head">
                  <span>{t('dialog.approval.delegationResults')}</span>
                  {delegationInbox ? (
                    <span className="approval-inbox-count">{delegationItems.length}</span>
                  ) : null}
                </div>
                {delegationError ? (
                  <div className="field-error">{delegationError}</div>
                ) : null}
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
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function SessionFailureRow({
  item,
  onOpen,
}: {
  item: SessionFailureItem;
  onOpen: () => void;
}) {
  const { t } = useT();
  return (
    <div
      className="approval-inbox-row"
      title={`${item.hostName} (${item.hostId}) · ${item.threadTitle} · turn ${item.turnId}`}
    >
      <span className="chip chip--bad">{t('dialog.approval.failed')}</span>
      <div className="approval-inbox-copy">
        <span className="approval-inbox-host" title={`${item.hostName} (${item.hostId})`}>
          {item.hostName}
        </span>
        <span className="approval-inbox-summary">{item.detail}</span>
        <span className="approval-inbox-meta">
          {item.threadTitle}
          {item.errorCode ? ` · ${item.errorCode}` : ''}
          {' · '}
          {formatRelative(item.at)}
        </span>
      </div>
      <button
        type="button"
        className="button button--small button--ghost"
        aria-label={t('dialog.approval.openFailed', {
          host: item.hostName,
          id: shortId(item.threadId),
        })}
        onClick={onOpen}
      >
        <ArrowRight size={12} aria-hidden="true" />
        {t('common.action.open')}
      </button>
    </div>
  );
}

function SessionActivityRow({
  item,
  onOpen,
}: {
  item: SessionActivityItem;
  onOpen: () => void;
}) {
  const { t } = useT();
  const running = item.status === 'running';
  const at = running ? item.startedAt ?? item.at : item.endedAt ?? item.at;
  return (
    <div
      className="approval-inbox-row"
      title={`${item.hostName} (${item.hostId}) · ${item.threadTitle} · turn ${item.turnId}`}
    >
      <span className={`chip ${running ? 'chip--accent' : 'chip--ok'}`}>
        {running
          ? t('dialog.approval.running')
          : t('dialog.approval.completed')}
      </span>
      <div className="approval-inbox-copy">
        <span className="approval-inbox-host" title={`${item.hostName} (${item.hostId})`}>
          {item.hostName}
        </span>
        <span className="approval-inbox-summary">{item.threadTitle}</span>
        <span className="approval-inbox-meta">
          {formatRelative(at)}
        </span>
      </div>
      <button
        type="button"
        className="button button--small button--ghost"
        aria-label={t('dialog.approval.openActivity', {
          host: item.hostName,
          id: shortId(item.threadId),
        })}
        onClick={onOpen}
      >
        <ArrowRight size={12} aria-hidden="true" />
        {t('common.action.open')}
      </button>
    </div>
  );
}

function HostHistoryRow({
  item,
  reconnectable,
  reconnecting,
  onReconnect,
}: {
  item: HostHistoryItem;
  reconnectable: boolean;
  reconnecting: boolean;
  onReconnect: () => void;
}) {
  const { t } = useT();
  const failed = item.tone === 'failure';
  return (
    <div
      className="approval-inbox-row"
      title={`${item.hostName} (${item.hostId}) · ${item.label} · ${item.detail}`}
    >
      <span className={`chip ${failed ? 'chip--bad' : 'chip--ok'}`}>{item.label}</span>
      <div className="approval-inbox-copy">
        <span className="approval-inbox-host" title={`${item.hostName} (${item.hostId})`}>
          {item.hostName}
        </span>
        <span className="approval-inbox-summary">{item.detail}</span>
        <span className="approval-inbox-meta">{formatRelative(item.at)}</span>
      </div>
      {reconnectable ? (
        <button
          type="button"
          className="button button--small button--ghost"
          aria-label={t('dialog.approval.reconnect', { host: item.hostName })}
          disabled={reconnecting}
          onClick={onReconnect}
        >
          <RotateCw size={12} aria-hidden="true" />
          {t('dialog.approval.reconnectAction')}
        </button>
      ) : null}
    </div>
  );
}

function DelegationResultRow({
  item,
  hostName,
  onReview,
}: {
  item: DelegationInboxItem;
  hostName: string;
  onReview: () => void;
}) {
  const { t } = useT();
  const failed = item.status === 'failed';
  const at = item.endedAt ?? item.updatedAt;
  const detail = failed
    ? item.error ?? item.errorCode ?? t('dialog.approval.executionFailed')
    : item.baseBranch
      ? t('dialog.approval.changedFilesOn', {
          count: item.changedFiles,
          branch: item.baseBranch,
        })
      : t('dialog.approval.changedFiles', { count: item.changedFiles });
  return (
    <div
      className="approval-inbox-row"
      title={`${hostName} · ${item.sourceAgentName} · delegation ${item.delegationId} · target ${item.targetHostId}`}
    >
      <span className={`chip ${failed ? 'chip--bad' : 'chip--ok'}`}>
        {failed ? t('dialog.approval.failed') : t('dialog.approval.diff')}
      </span>
      <div className="approval-inbox-copy">
        <span className="approval-inbox-host" title={`${hostName} (${item.targetHostId})`}>
          {hostName}
        </span>
        <span className="approval-inbox-summary">{detail}</span>
        <span className="approval-inbox-meta">
          {item.targetProviderId} / {item.permission} ·{' '}
          {formatRelative(at)}
        </span>
      </div>
      <button
        type="button"
        className="button button--small button--ghost"
        aria-label={t('dialog.approval.reviewDelegation', {
          id: shortId(item.delegationId, 8),
        })}
        onClick={onReview}
      >
        <FileDiff size={12} aria-hidden="true" />
        {t('dialog.approval.reviewAction')}
      </button>
    </div>
  );
}

export function ApprovalRow({
  item,
  onOpen,
}: {
  item: ApprovalInboxItem;
  onOpen: () => void;
}) {
  const { t } = useT();
  const kindLabel =
    item.kind === 'command' ? t('dialog.approval.kindCommand') : t('dialog.approval.kindFileChange');
  const context = [item.turnId, item.itemId].filter(Boolean).join(' / ');
  return (
    <div
      className="approval-inbox-row"
      title={`${item.hostName} (${item.hostId}) · thread ${item.threadId}${
        context ? ` · ${context}` : ''
      }`}
    >
      <span className={`chip ${item.kind === 'command' ? 'chip--accent' : 'chip--warn'}`}>
        {kindLabel}
      </span>
      <div className="approval-inbox-copy">
        <span className="approval-inbox-host" title={`${item.hostName} (${item.hostId})`}>
          {item.hostName}
        </span>
        {item.summary ? (
          <span className="approval-inbox-summary">{item.summary}</span>
        ) : null}
        <span className="approval-inbox-meta">
          {item.requestedAt
            ? formatRelative(item.requestedAt)
            : t('dialog.approval.pendingRequest')}
        </span>
      </div>
      <button
        type="button"
        className="button button--small button--ghost"
        aria-label={t('dialog.approval.openSession', {
          host: item.hostName,
          id: shortId(item.threadId),
        })}
        onClick={onOpen}
      >
        <ArrowRight size={12} aria-hidden="true" />
        {t('common.action.open')}
      </button>
    </div>
  );
}

function OtherRequestRow({
  item,
  onOpen,
}: {
  item: ApprovalInboxOtherItem;
  onOpen: (() => void) | null;
}) {
  const { t } = useT();
  return (
    <div
      className="approval-inbox-row"
      title={`${item.hostName} (${item.hostId})${
        item.threadId ? ` · thread ${item.threadId}` : ''
      } · ${item.method}`}
    >
      <span className="chip">{requestCategoryLabel(item.category)}</span>
      <div className="approval-inbox-copy">
        <span className="approval-inbox-host" title={`${item.hostName} (${item.hostId})`}>
          {item.hostName}
        </span>
        <span className="approval-inbox-meta">
          {item.method}
          {item.requestedAt ? ` · ${formatRelative(item.requestedAt)}` : ''}
        </span>
      </div>
      {onOpen ? (
        <button
          type="button"
          className="button button--small button--ghost"
          aria-label={t('dialog.approval.openSession', {
            host: item.hostName,
            id: shortId(item.threadId ?? ''),
          })}
          onClick={onOpen}
        >
          <ArrowRight size={12} aria-hidden="true" />
          {t('common.action.open')}
        </button>
      ) : (
        <span className="approval-inbox-meta">{t('dialog.approval.noSession')}</span>
      )}
    </div>
  );
}

function requestCategoryLabel(category: string): string {
  switch (category) {
    case 'approval':
      return tNow('dialog.approval.kindApproval');
    case 'user-input':
      return tNow('dialog.approval.kindInput');
    case 'elicitation':
      return tNow('dialog.approval.kindElicitation');
    case 'tool':
      return tNow('dialog.approval.kindTool');
    case 'auth':
      return tNow('dialog.approval.kindAuth');
    case 'attestation':
      return tNow('dialog.approval.kindAttestation');
    default:
      return tNow('dialog.approval.kindRequest');
  }
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
