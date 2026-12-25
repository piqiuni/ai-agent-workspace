import { ArrowUpRight, MessageSquare, Plus } from 'lucide-react';
import type { Host, SessionSummary, SessionStatus } from '../lib/api';
import { formatRelative, normalizeTimestamp } from '../lib/format';
import { mentionProviderLabel } from '../lib/mentions';
import { sanitizeSessionDisplayTitle } from '../lib/sessionTitle';
import type { SessionIndexWarningSummary } from '../lib/sessionIndexWarnings';
import { Spinner, StatusDot } from './ui';
import { useT } from '../i18n/store';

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
  const { t } = useT();
  const rows = hosts
    .flatMap((host) => (sessionsByHost.get(host.id) ?? []).map((session) => ({ host, session })))
    .sort((a, b) =>
      (normalizeTimestamp(b.session.updatedAt) ?? 0) - (normalizeTimestamp(a.session.updatedAt) ?? 0))
    .slice(0, 8);

  const heading = archived ? t('console.recent.archived') : t('console.recent.title');
  return (
    <section className="recent-sessions" aria-label={heading}>
      <header className="recent-sessions__head">
        <h1>{heading}</h1>
        <button type="button" className="button button--accent" onClick={onNew}>
          <Plus size={14} aria-hidden="true" />
          {t('common.action.newSession')}
        </button>
      </header>
      {warning && !loading ? (
        <p className="recent-sessions__empty" title={warning.detail}>
          <span>{warning.summary}</span>
          <button type="button" className="button button--small" onClick={onRetry}>
            {t('common.action.retry')}
          </button>
        </p>
      ) : null}
      {loading ? (
        <p className="recent-sessions__empty">
          <Spinner /> {t('console.recent.loading')}
        </p>
      ) : rows.length === 0 ? (
        <p className="recent-sessions__empty">
          {archived ? t('console.recent.emptyArchived') : t('console.recent.empty')}
        </p>
      ) : (
        <ul className="recent-sessions__list">
          {rows.map(({ host, session }) => {
            const isPaseo = session.source === 'paseo' || session.id.startsWith('paseo:');
            const provider = session.provider ??
              (session.id.startsWith('claude:') ? 'claude-code' : session.id.startsWith('agy:') ? 'agy' : 'codex');
            const sourceLabel = isPaseo ? 'Paseo' : mentionProviderLabel(provider);
            return (
              <li key={JSON.stringify([host.id, session.id])}>
                <button type="button" className="recent-session" onClick={() => onSelect(host.id, session.id)}>
                  <MessageSquare size={16} aria-hidden="true" className="recent-session__icon" />
                  <span className="recent-session__main">
                    <span className="recent-session__title">
                      {sanitizeSessionDisplayTitle(session.title, {
                        fallbackText: session.preview,
                        cwd: session.cwd,
                        updatedAt: session.updatedAt,
                        untitledLabel: t('console.title.untitledSession'),
                      })}
                    </span>
                    <span className="recent-session__meta">{sourceLabel} / {host.name}</span>
                  </span>
                  <StatusDot
                    status={session.status}
                    label={
                      session.status === 'running'
                        ? t('console.recent.statusRunning')
                        : session.status === 'waiting'
                          ? t('console.recent.statusWaiting')
                          : session.status === 'idle'
                            ? t('console.recent.statusIdle')
                            : session.status === 'error'
                              ? t('console.recent.statusError')
                              : t('console.recent.statusUnknown')
                    }
                  />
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
