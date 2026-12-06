import { GitFork } from 'lucide-react';
import type { SessionSummary } from '../../lib/api';
import type { GlobalSessionMatch } from '../../lib/projectGroups';
import { formatRelative } from '../../lib/format';
import { forkOriginLabel } from '../../lib/sessionArchive';
import { SessionDelegationBadge } from '../SessionDelegationBadge';
import { useT } from '../../i18n/store';

export interface PaseoSearchResultsProps {
  matches: readonly GlobalSessionMatch[];
  selectedHostId: string | null;
  selectedSessionId: string | null;
  unread: ReadonlySet<string>;
  onSelectSession: (hostId: string, sessionId: string) => void;
}

type SearchMarkTone = 'running' | 'done' | 'error' | 'unknown';

function sessionMarkOf(session: SessionSummary): SearchMarkTone {
  if (session.status === 'running' || session.status === 'waiting') return 'running';
  const last = (session.lastTurnStatus ?? '').toLowerCase();
  if (/fail|error/.test(last) || session.status === 'error') return 'error';
  if (/abort|interrupt|cancel/.test(last)) return 'unknown';
  if (/inprogress|running|active/.test(last)) return 'running';
  if (session.status === 'idle') return 'done';
  return 'unknown';
}

export function PaseoSearchResults({
  matches,
  selectedHostId,
  selectedSessionId,
  unread,
  onSelectSession,
}: PaseoSearchResultsProps) {
  const { t } = useT();

  return (
    <div className="paseo-search-results" role="list" aria-label={t('common.label.searchAllSessions')}>
      <div className="paseo-search-results__head">
        {t('rail.search.results', { count: matches.length })}
      </div>
      {matches.map(({ host, session, workspaceName }) => {
        const key = `${host.id}:${session.id}`;
        const selected = host.id === selectedHostId && session.id === selectedSessionId;
        const isPaseo = session.source === 'paseo' || session.id.startsWith('paseo:');
        const providerId =
          session.provider ?? (session.id.startsWith('agy:') ? 'agy' : 'codex');
        const providerClass = isPaseo ? 'paseo' : providerId;
        const providerLabel = isPaseo
          ? 'Paseo'
          : providerId === 'claude-code'
            ? 'Claude'
            : providerId === 'agy'
              ? 'AGY'
              : 'Codex';
        const lineageLabel = forkOriginLabel(session);
        const mark = sessionMarkOf(session);
        const markLabel =
          mark === 'running'
            ? t('rail.session.inProgress')
            : mark === 'done'
              ? t('rail.session.completed')
              : mark === 'error'
                ? t('rail.session.failed')
                : t('rail.session.unknown');
        const title = session.title || t('common.label.untitledSession');

        return (
          <button
            key={key}
            type="button"
            role="listitem"
            className={`paseo-search-row${selected ? ' is-selected' : ''}`}
            data-search-session-id={session.id}
            aria-current={selected ? 'true' : undefined}
            title={title}
            onClick={() => onSelectSession(host.id, session.id)}
          >
            <span className="paseo-search-row__title">{title}</span>
            <span className="paseo-search-row__meta">
              <span className="paseo-search-row__scope" title={`${host.name} · ${workspaceName}`}>
                {host.name} · {workspaceName}
              </span>
              <span className="paseo-search-row__badges">
                <span className={`provider-label provider-label--${providerClass}`}>
                  {providerLabel}
                </span>
                {lineageLabel ? (
                  <span
                    className="session-fork-mark"
                    title={lineageLabel}
                    aria-label={t('common.label.forkedSession')}
                  >
                    <GitFork size={11} aria-hidden="true" />
                  </span>
                ) : null}
                {session.delegationCount ? (
                  <SessionDelegationBadge count={session.delegationCount} />
                ) : null}
                {unread.has(key) && !selected ? (
                  <span
                    className="unread-dot"
                    title={t('common.label.unread')}
                    aria-label={t('common.label.unread')}
                  />
                ) : null}
                <span
                  className={`session-mark session-mark--${mark}`}
                  title={markLabel}
                  aria-label={markLabel}
                  role="img"
                />
                <span className="session-time">{formatRelative(session.updatedAt)}</span>
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
