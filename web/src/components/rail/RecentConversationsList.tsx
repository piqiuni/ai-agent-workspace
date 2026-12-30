import { useMemo, useState } from 'react';
import { Archive, GitFork } from 'lucide-react';
import type { Host, LogicalProject, SessionSummary, Workspace } from '../../lib/api';
import { formatRelative } from '../../lib/format';
import { forkOriginLabel } from '../../lib/sessionArchive';
import { resolveSessionMark } from '../../lib/sessionStatus';
import { sanitizeSessionDisplayTitle } from '../../lib/sessionTitle';
import {
  groupSessionsByRecency,
  type RecencyBucketId,
  type SearchableSessionEntry,
} from '../../lib/sessionSearch';
import { resolveWorkspaceKeyForSession } from '../../lib/workspaceTabs';
import { AgentProviderBadge } from '../AgentProviderBadge';
import { SessionDelegationBadge } from '../SessionDelegationBadge';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/93-recent-search-naming.css');
}

const BUCKET_LABELS: Record<RecencyBucketId, MessageKey> = {
  today: 'rail.recent.today',
  yesterday: 'rail.recent.yesterday',
  week: 'rail.recent.week',
  earlier: 'rail.recent.earlier',
};

const PAGE_SIZE = 50;

export interface RecentConversationsListProps {
  hosts: readonly Host[];
  sessionsByHost: ReadonlyMap<string, readonly SessionSummary[]>;
  workspaces?: readonly Workspace[];
  logicalProjects?: readonly LogicalProject[];
  selectedHostId: string | null;
  selectedSessionId: string | null;
  unread: ReadonlySet<string>;
  onSelectSession: (hostId: string, sessionId: string) => void;
  onOpenSessionInNewTab?: (hostId: string, sessionId: string, workspaceKey: string) => void;
}

function workspaceBasename(cwd: string | null | undefined): string {
  if (!cwd) return '';
  const cleaned = cwd.trim().replace(/[\\/]+$/, '');
  return cleaned.split(/[\\/]/).filter(Boolean).at(-1) ?? '';
}

export function RecentConversationsList({
  hosts,
  sessionsByHost,
  workspaces = [],
  logicalProjects = [],
  selectedHostId,
  selectedSessionId,
  unread,
  onSelectSession,
  onOpenSessionInNewTab,
}: RecentConversationsListProps) {
  const { t } = useT();
  const [limit, setLimit] = useState(PAGE_SIZE);

  const projectNames = useMemo(
    () => new Map(logicalProjects.map((project) => [project.id, project.name])),
    [logicalProjects],
  );

  const entries = useMemo<SearchableSessionEntry[]>(() => {
    const out: SearchableSessionEntry[] = [];
    for (const host of hosts) {
      const list = sessionsByHost.get(host.id) ?? [];
      for (const session of list) {
        const projectName = session.projectId ? projectNames.get(session.projectId) ?? null : null;
        const wsName = projectName || workspaceBasename(session.cwd) || t('common.label.chats');
        const wsKey = resolveWorkspaceKeyForSession(host.id, session.cwd, workspaces, session.workspaceId);
        out.push({
          host,
          session,
          workspaceKey: wsKey,
          workspaceName: wsName,
          projectName,
        });
      }
    }
    return out.sort((a, b) => (b.session.updatedAt ?? 0) - (a.session.updatedAt ?? 0));
  }, [hosts, projectNames, sessionsByHost, t, workspaces]);

  const visible = entries.slice(0, limit);
  const grouped = useMemo(() => groupSessionsByRecency(visible), [visible]);

  if (entries.length === 0) {
    return <div className="rail-empty-note">{t('rail.recent.empty')}</div>;
  }

  return (
    <div
      className="recent-list"
      role="list"
      data-testid="rail-recent-conversations"
      aria-label={t('rail.view.recent')}
    >
      {grouped.map(({ bucket, items }) => (
        <section key={bucket} className="recent-group" data-recency-bucket={bucket}>
          <div className="recent-group__head">
            <span>{t(BUCKET_LABELS[bucket])}</span>
            <span className="recent-group__count">{items.length}</span>
          </div>
          {items.map(({ host, session, workspaceKey, workspaceName }) => {
            const key = `${host.id}:${session.id}`;
            const selected = host.id === selectedHostId && session.id === selectedSessionId;
            const mark = resolveSessionMark(session);
            const showStatusDot = mark === 'running' || mark === 'error';
            const isUnread = session.markedUnread === true || (unread.has(key) && !selected);
            const title = sanitizeSessionDisplayTitle(session.title, {
              fallbackText: session.preview,
              workspaceName,
              cwd: session.cwd,
              updatedAt: session.updatedAt,
              untitledLabel: t('common.label.untitledSession'),
            });
            const lineageLabel = forkOriginLabel(session);

            return (
              <button
                key={key}
                type="button"
                role="listitem"
                className={`paseo-session-row recent-conv-row${selected ? ' is-selected' : ''}`}
                data-context-type="session"
                data-context-id={session.id}
                data-context-label={title}
                data-host-id={host.id}
                data-session-id={session.id}
                aria-current={selected ? 'true' : undefined}
                title={`${title}\n${host.name} · ${workspaceName}`}
                onClick={() => onSelectSession(host.id, session.id)}
                onAuxClick={(event) => {
                  if (event.button === 1 && onOpenSessionInNewTab) {
                    event.preventDefault();
                    onOpenSessionInNewTab(host.id, session.id, workspaceKey);
                  }
                }}
              >
                <span className="paseo-session-row__headline">
                  {showStatusDot ? (
                    <span
                      className={`paseo-session-row__status paseo-session-row__status--${mark}`}
                      aria-label={mark}
                      role="img"
                    />
                  ) : null}
                  <span className="paseo-session-row__title">{title}</span>
                  {session.archived ? (
                    <span className="recent-archived-pill" title={t('rail.filter.archivedBadge')}>
                      <Archive size={10} aria-hidden="true" />
                      <span>{t('rail.filter.archivedBadge')}</span>
                    </span>
                  ) : null}
                  {isUnread ? (
                    <span className="unread-dot paseo-session-row__unread" aria-label={t('common.label.unread')} />
                  ) : null}
                </span>
                <span className="paseo-session-row__meta">
                  <span className="recent-conv-row__scope">
                    {host.name} · {workspaceName}
                  </span>
                  <span className="paseo-search-row__badges">
                    <AgentProviderBadge session={session} compact />
                    {lineageLabel ? (
                      <span className="session-fork-mark" title={lineageLabel}>
                        <GitFork size={11} aria-hidden="true" />
                      </span>
                    ) : null}
                    {session.delegationCount ? (
                      <SessionDelegationBadge count={session.delegationCount} />
                    ) : null}
                    <span className="paseo-session-row__time">{formatRelative(session.updatedAt)}</span>
                  </span>
                </span>
              </button>
            );
          })}
        </section>
      ))}
      {entries.length > limit ? (
        <button
          type="button"
          className="button button--small button--ghost recent-show-more"
          onClick={() => setLimit((current) => current + PAGE_SIZE)}
        >
          {t('rail.recent.showMore', { remaining: entries.length - limit })}
        </button>
      ) : null}
    </div>
  );
}
