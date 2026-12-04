import { ArrowRight, FileDiff, RotateCw } from 'lucide-react';
import type { ApprovalInboxItem, ApprovalInboxOtherItem } from '../../lib/approvalInbox';
import type { DelegationInboxItem } from '../../lib/delegationInbox';
import type { HostHistoryItem } from '../../lib/hostHistory';
import type { SessionFailureItem } from '../../lib/sessionFailures';
import type { SessionActivityItem } from '../../lib/sessionActivity';
import { formatRelative, shortId } from '../../lib/format';
import { tNow, useT } from '../../i18n/store';

export function SessionFailureRow({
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

export function SessionActivityRow({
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
        {running ? t('dialog.approval.running') : t('dialog.approval.completed')}
      </span>
      <div className="approval-inbox-copy">
        <span className="approval-inbox-host" title={`${item.hostName} (${item.hostId})`}>
          {item.hostName}
        </span>
        <span className="approval-inbox-summary">{item.threadTitle}</span>
        <span className="approval-inbox-meta">{formatRelative(at)}</span>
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

export function HostHistoryRow({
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

export function DelegationResultRow({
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
          {item.targetProviderId} / {item.permission} · {formatRelative(at)}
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
    item.kind === 'command'
      ? t('dialog.approval.kindCommand')
      : t('dialog.approval.kindFileChange');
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
        {item.summary ? <span className="approval-inbox-summary">{item.summary}</span> : null}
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

export function OtherRequestRow({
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
