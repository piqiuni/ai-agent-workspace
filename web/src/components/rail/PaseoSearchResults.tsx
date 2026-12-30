import { Archive, GitFork } from 'lucide-react';
import type { GlobalSessionMatch } from '../../lib/projectGroups';
import { splitHighlightSegments } from '../../lib/sessionSearch';
import { formatRelative } from '../../lib/format';
import { forkOriginLabel } from '../../lib/sessionArchive';
import { resolveSessionMark } from '../../lib/sessionStatus';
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

export function PaseoSearchResults({
  matches,
  selectedHostId,
  selectedSessionId,
  unread,
  onSelectSession,
}: PaseoSearchResultsProps) {
  const { t } = useT();

  const renderHighlighted = (text: string, terms: readonly string[] | undefined) => {
    if (!terms || terms.length === 0) return text;
    return splitHighlightSegments(text, terms).map((seg, idx) =>
      seg.highlighted ? (
        <mark key={idx} className="search-hl">
          {seg.text}
        </mark>
      ) : (
        <span key={idx}>{seg.text}</span>
      ),
    );
  };

  return (
    <div className="paseo-search-results" role="list" aria-label={t('common.label.searchAllSessions')}>
      <div className="paseo-search-results__head">
        {t('rail.search.results', { count: matches.length })}
      </div>
      <div className="paseo-search-hint">{t('rail.search.syntaxHint')}</div>
      {matches.map(({ host, session, workspaceName, snippet, highlightTerms }) => {
        const key = `${host.id}:${session.id}`;
        const selected = host.id === selectedHostId && session.id === selectedSessionId;
        const lineageLabel = forkOriginLabel(session);
        const mark = resolveSessionMark(session);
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
            <span className="paseo-search-row__title">
              {renderHighlighted(title, highlightTerms)}
              {session.archived ? (
                <span className="recent-archived-pill" title={t('rail.filter.archivedBadge')}>
                  <Archive size={10} aria-hidden="true" />
                  <span>{t('rail.filter.archivedBadge')}</span>
                </span>
              ) : null}
            </span>
            {snippet && highlightTerms && highlightTerms.length > 0 ? (
              <span className="paseo-search-row__snippet">
                {renderHighlighted(snippet, highlightTerms)}
              </span>
            ) : null}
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
