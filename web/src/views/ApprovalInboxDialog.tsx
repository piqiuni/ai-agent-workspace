import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Inbox, RefreshCw, X } from 'lucide-react';
import { api, ApiError, type Host } from '../lib/api';
import {
  approvalInboxEmptyMessage,
  buildApprovalInbox,
  scanApprovalRequests,
  type ApprovalInbox,
  type ApprovalInboxItem,
} from '../lib/approvalInbox';
import { formatRelative, shortId } from '../lib/format';
import { IconButton, StatusDot } from '../components/ui';

const REFRESH_INTERVAL_MS = 15_000;

/**
 * Read-only view over pending Codex command/file-change approvals. Decisions
 * stay in the session composer, so this dialog never answers a request itself.
 */
export function ApprovalInboxDialog({
  hosts,
  onClose,
  onOpenSession,
}: {
  hosts: Host[];
  onClose: () => void;
  onOpenSession: (hostId: string, threadId: string) => void;
}) {
  const refreshing = useRef(false);
  const [inbox, setInbox] = useState<ApprovalInbox | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const mounted = useRef(false);
  const scanVersion = useRef(0);
  const refreshRef = useRef<() => Promise<void>>(async () => {});

  const refresh = async () => {
    if (refreshing.current) return;
    const version = ++scanVersion.current;
    refreshing.current = true;
    setLoading(true);
    try {
      const currentHosts = (await api.hosts()).hosts.filter(
        (host) => host.enabled !== false,
      );
      const scans = await Promise.all(
        currentHosts.map(async (host) => {
          if (host.status !== 'online') return { host, requests: [] };
          try {
            const result = await api.requests(host.id);
            return scanApprovalRequests(host, result);
          } catch (cause) {
            return {
              host,
              requests: [],
              error: messageOf(cause, 'Could not read pending approvals'),
            };
          }
        }),
      );
      if (version === scanVersion.current) {
        setInbox(buildApprovalInbox(scans));
        setCheckedAt(Date.now());
        setError('');
      }
    } catch (cause) {
      if (version === scanVersion.current) {
        setInbox(null);
        setCheckedAt(null);
        setError(messageOf(cause, 'Could not check pending approvals'));
      }
    } finally {
      refreshing.current = false;
      if (mounted.current && version !== scanVersion.current) {
        void refreshRef.current();
      } else if (version === scanVersion.current) {
        setLoading(false);
      }
    }
  };
  refreshRef.current = refresh;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      scanVersion.current += 1;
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
  const problems = inbox?.problems ?? [];

  return (
    <div className="dialog-layer" role="presentation">
      <div
        className="dialog approval-inbox"
        role="dialog"
        aria-modal="true"
        aria-label="Approval inbox"
      >
        <header className="dialog-head">
          <Inbox size={14} aria-hidden="true" />
          <h2>Approval inbox</h2>
          <div className="dialog-head-meta">
            {inbox ? `${items.length} listed` : !loading && error ? 'Unavailable' : 'Checking hosts'}
            {checkedAt ? <span className="approval-inbox-checked">
              {formatRelative(checkedAt)}
            </span> : null}
          </div>
          <IconButton
            icon={RefreshCw}
            label="Refresh approvals"
            disabled={loading}
            onClick={() => void refresh()}
          />
          <IconButton icon={X} label="Close approval inbox" onClick={onClose} />
        </header>

        <div className="dialog-body">
          {error ? <div className="field-error">{error}</div> : null}

          {loading && !inbox ? (
            <div className="settings-loading">Checking hosts</div>
          ) : items.length === 0 ? (
            <div className="settings-loading">
              {approvalInboxEmptyMessage(inbox, Boolean(error))}
            </div>
          ) : (
            <div className="approval-inbox-list">
              {items.map((item) => (
                <ApprovalRow
                  key={item.key}
                  item={item}
                  onOpen={() => onOpenSession(item.hostId, item.threadId)}
                />
              ))}
            </div>
          )}

          {inbox && inbox.otherRequests > 0 ? (
            <div className="approval-inbox-other">
              {inbox.otherRequests} other pending request
              {inbox.otherRequests === 1 ? '' : 's'} not listed
            </div>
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
        </div>
      </div>
    </div>
  );
}

function ApprovalRow({ item, onOpen }: { item: ApprovalInboxItem; onOpen: () => void }) {
  const kindLabel = item.kind === 'command' ? 'Command' : 'File change';
  const context = [item.turnId, item.itemId].filter(Boolean).join(' / ');
  return (
    <div className="approval-inbox-row">
      <span className={`chip ${item.kind === 'command' ? 'chip--accent' : 'chip--warn'}`}>
        {kindLabel}
      </span>
      <div className="approval-inbox-copy">
        <span className="approval-inbox-host" title={`${item.hostName} (${item.hostId})`}>
          {item.hostName} · {shortId(item.hostId)}
        </span>
        {item.summary ? (
          <span className="approval-inbox-summary">{item.summary}</span>
        ) : null}
        <span className="approval-inbox-meta">
          Thread {shortId(item.threadId)}
          {context ? ` · ${context}` : ''}
          {item.requestedAt ? ` · ${formatRelative(item.requestedAt)}` : ''}
        </span>
      </div>
      <button
        type="button"
        className="button button--small button--ghost"
        aria-label={`Open ${item.hostName} session ${shortId(item.threadId)}`}
        onClick={onOpen}
      >
        <ArrowRight size={12} aria-hidden="true" />
        Open
      </button>
    </div>
  );
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
