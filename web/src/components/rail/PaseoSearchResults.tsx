import { GitFork } from 'lucide-react';
import type { SessionSummary } from '../../lib/api';
import type { GlobalSessionMatch } from '../../lib/projectGroups';
import { formatRelative } from '../../lib/format';
import { forkOriginLabel } from '../../lib/sessionArchive';
import { SessionDelegationBadge } from '../SessionDelegationBadge';
import { AgentProviderBadge, tagToneIndex } from '../AgentProviderBadge';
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
        const lineageLabel = forkOriginLabel(session);
        const mark = sessionMarkOf(session);
        const showStatusDot = mark === 'running' || mark === 'error';
        const markLabel =
          mark === 'running'
            ? t('rail.session.inProgress')
            : t('rail.session.failed');
        const title = session.title || t('common.label.untitledSession');
        const isUnread =
          session.markedUnread === true || (unread.has(key) && !selected);
        const tags = session.tags ?? [];

        return (
          <button
            key={key}
            type="button"
            role="listitem"
            className={`paseo-search-row${selected ? ' is-selected' : ''}`}
            data-context-type="session"
            data-context-id={session.id}
            data-context-label={title}
            data-host-id={host.id}
            data-session-id={session.id}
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
                <AgentProviderBadge session={session} compact />
                {tags.slice(0, 2).map((tag) => (
                  <span
                    key={tag}
                    className={`session-tag session-tag--tone-${tagToneIndex(tag)}`}
                    title={tag}
                  >
                    {tag}
                  </span>
                ))}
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
                {showStatusDot ? (
                  <span
                    className={`paseo-session-row__status paseo-session-row__status--${mark}`}
                    title={markLabel}
                    aria-label={markLabel}
                    role="img"
                  />
                ) : null}
                {isUnread ? (
                  <span
                    className="unread-dot paseo-session-row__unread"
                    title={t('common.label.unread')}
                    aria-label={t('common.label.unread')}
                  />
                ) : null}
                <span className="session-time">{formatRelative(session.updatedAt)}</span>
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
