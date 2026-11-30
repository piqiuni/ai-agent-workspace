import { ArrowUpRight, MessageSquare, Plus } from 'lucide-react';
import type { Host, SessionSummary, SessionStatus } from '../lib/api';
import { formatRelative, normalizeTimestamp } from '../lib/format';
import { mentionProviderLabel } from '../lib/mentions';
import type { SessionIndexWarningSummary } from '../lib/sessionIndexWarnings';
import { Spinner, StatusDot } from './ui';

const statusLabels: Record<SessionStatus, string> = {
  running: 'Running',
  waiting: 'Waiting',
  idle: 'Idle',
  error: 'Error',
  unknown: 'Unknown',
};

export function RecentSessions({
  hosts, sessionsByHost, loading, archived, warning, onRetry, onSelect, onNew,
}: {
  hosts: Host[];
  sessionsByHost: Map<string, SessionSummary[]>;
  loading: boolean;
  archived: boolean;
  warning: SessionIndexWarningSummary | null;
  onRetry: () => void;
  onSelect: (hostId: string, sessionId: string) => void;
  onNew: () => void;
}) {
  const rows = hosts
    .flatMap((host) => (sessionsByHost.get(host.id) ?? []).map((session) => ({ host, session })))
    .sort((a, b) =>
      (normalizeTimestamp(b.session.updatedAt) ?? 0) - (normalizeTimestamp(a.session.updatedAt) ?? 0))
    .slice(0, 8);

  const heading = archived ? 'Archived sessions' : 'Recent sessions';
  return (
    <section className="recent-sessions" aria-label={heading}>
      <header className="recent-sessions__head">
        <h1>{heading}</h1>
        <button type="button" className="button button--accent" onClick={onNew}>
          <Plus size={14} aria-hidden="true" />
          New session
        </button>
      </header>
      {warning && !loading ? (
        <p className="recent-sessions__empty" title={warning.detail}>
          <span>{warning.summary}</span>
          <button type="button" className="button button--small" onClick={onRetry}>
            Retry
          </button>
        </p>
      ) : null}
      {loading ? (
        <p className="recent-sessions__empty"><Spinner /> Loading sessions</p>
      ) : rows.length === 0 ? (
        <p className="recent-sessions__empty">{archived ? 'No archived sessions' : 'No sessions'}</p>
      ) : (
        <ul className="recent-sessions__list">
          {rows.map(({ host, session }) => {
            const provider = session.provider ??
              (session.id.startsWith('claude:') ? 'claude-code' : session.id.startsWith('agy:') ? 'agy' : 'codex');
            return (
              <li key={JSON.stringify([host.id, session.id])}>
                <button type="button" className="recent-session" onClick={() => onSelect(host.id, session.id)}>
                  <MessageSquare size={16} aria-hidden="true" className="recent-session__icon" />
                  <span className="recent-session__main">
                    <span className="recent-session__title">{session.title || 'Untitled session'}</span>
                    <span className="recent-session__meta">{mentionProviderLabel(provider)} / {host.name}</span>
                  </span>
                  <StatusDot status={session.status} label={statusLabels[session.status]} />
                  <span className="recent-session__time">{formatRelative(session.updatedAt)}</span>
                  <ArrowUpRight size={14} aria-hidden="true" className="recent-session__open" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
