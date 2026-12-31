import { useMemo, useState } from 'react';
import { Archive, ChevronDown, ChevronRight, GitFork } from 'lucide-react';
import type { Host, LogicalProject, SessionSummary, Workspace } from '../../lib/api';
import { desktopBridge } from '../../lib/desktop';
import { formatRelative } from '../../lib/format';
import { forkOriginLabel } from '../../lib/sessionArchive';
import { resolveSessionMark } from '../../lib/sessionStatus';
import { sanitizeSessionDisplayTitle } from '../../lib/sessionTitle';
import { isSessionRowActive } from '../../lib/workspaceTabsReconcile';
import { resolveWorkspaceKeyForSession } from '../../lib/workspaceTabs';
import { AgentProviderBadge, type AgentBadgeProviderId } from '../AgentProviderBadge';
import { SessionPinBadge, SessionTagPills } from '../SessionMarks';
import { SessionDelegationBadge } from '../SessionDelegationBadge';
import { useT } from '../../i18n/store';
import '../../i18n/uxOverhaulCatalogs';

const COLLAPSED_STORAGE_KEY = 'sovrel.rail.recentCollapsed.v1';
const DEFAULT_VISIBLE = 5;

export interface CollapsibleRecentSectionProps {
  hosts: readonly Host[];
  sessionsByHost: ReadonlyMap<string, readonly SessionSummary[]>;
  workspaces?: readonly Workspace[];
  logicalProjects?: readonly LogicalProject[];
  selectedHostId: string | null;
  selectedSessionId: string | null;
  archiveFilter?: 'active' | 'archived' | 'all';
  storageKey?: string;
  unread: ReadonlySet<string>;
  onSelectSession: (hostId: string, sessionId: string) => void;
  onOpenSessionInNewTab?: (hostId: string, sessionId: string, workspaceKey: string) => void;
}

interface RecentEntry {
  host: Host;
  session: SessionSummary;
  workspaceKey: string;
  workspaceName: string;
  isRunning: boolean;
  linkedProviders: AgentBadgeProviderId[];
  linkedCount: number;
}

function readInitialCollapsed(storageKey: string): boolean {
  try {
    return desktopBridge.storage.getItem(storageKey) === '1';
  } catch {
    return false;
  }
}

function workspaceBasename(cwd: string | null | undefined): string {
  if (!cwd) return '';
  return cwd.trim().replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1) ?? '';
}

/**
 * Collapsible "Recent & Running" box mounted above the grouped Rail tree so
 * users can always see active/running conversations across hosts & workspaces
 * without switching away from the grouped tree.
 */
export function CollapsibleRecentSection({
  hosts,
  sessionsByHost,
  workspaces = [],
  logicalProjects = [],
  selectedHostId,
  selectedSessionId,
  archiveFilter = 'active',
  storageKey = COLLAPSED_STORAGE_KEY,
  unread,
  onSelectSession,
  onOpenSessionInNewTab,
}: CollapsibleRecentSectionProps) {
  const { t } = useT();
  const [collapsed, setCollapsed] = useState<boolean>(() => readInitialCollapsed(storageKey));
  const [expandedAll, setExpandedAll] = useState(false);

  const projectNames = useMemo(
    () => new Map(logicalProjects.map((project) => [project.id, project.name])),
    [logicalProjects],
  );

  const { entries, runningCount } = useMemo(() => {
    const raw: RecentEntry[] = [];
    for (const host of hosts) {
      for (const session of sessionsByHost.get(host.id) ?? []) {
        if ((archiveFilter === 'active' && session.archived === true) || (archiveFilter === 'archived' && session.archived !== true)) continue;
        const mark = resolveSessionMark(session);
        const projectName = session.projectId
          ? projectNames.get(session.projectId) ?? null
          : session.logicalProjectId
            ? projectNames.get(session.logicalProjectId) ?? null
            : null;
        const wsName = projectName || workspaceBasename(session.cwd) || t('common.label.chats');
        const wsKey = resolveWorkspaceKeyForSession(host.id, session.cwd, workspaces, session.workspaceId);
        const providers = (session.linkedProviders ?? []).filter(Boolean) as AgentBadgeProviderId[];
        raw.push({
          host,
          session,
          workspaceKey: wsKey,
          workspaceName: wsName,
          isRunning: mark === 'running' || session.status === 'waiting',
          linkedProviders: providers,
          linkedCount: providers.length,
        });
      }
    }

    // Fold sessions belonging to the same cross-agent handoff chain into one row.
    const chainMap = new Map<string, RecentEntry>();
    const deduped: RecentEntry[] = [];
    raw.sort((a, b) => {
      if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
      const aPin = a.session.pinned === true;
      const bPin = b.session.pinned === true;
      if (aPin !== bPin) return aPin ? -1 : 1;
      return (b.session.updatedAt ?? 0) - (a.session.updatedAt ?? 0);
    });
    for (const entry of raw) {
      const gid = entry.session.turnLinkGroupId;
      if (!gid) {
        deduped.push(entry);
        continue;
      }
      const existing = chainMap.get(gid);
      if (!existing) {
        chainMap.set(gid, entry);
        deduped.push(entry);
      } else {
        const mergedSet = new Set<AgentBadgeProviderId>([
          ...existing.linkedProviders,
          ...entry.linkedProviders,
          (existing.session.provider ?? 'codex') as AgentBadgeProviderId,
          (entry.session.provider ?? 'codex') as AgentBadgeProviderId,
        ]);
        existing.linkedProviders = [...mergedSet];
        existing.linkedCount = Math.max(existing.linkedCount, existing.linkedProviders.length);
        if (entry.isRunning && !existing.isRunning) existing.isRunning = true;
      }
    }

    const running = deduped.filter((item) => item.isRunning).length;
    return { entries: deduped, runningCount: running };
  }, [archiveFilter, hosts, projectNames, sessionsByHost, t, workspaces]);

  if (entries.length === 0) return null;

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        desktopBridge.storage.setItem(storageKey, next ? '1' : '0');
      } catch {
        /* ignore storage errors */
      }
      return next;
    });
  };

  const visibleCount = expandedAll ? Math.min(entries.length, 40) : DEFAULT_VISIBLE;
  const visible = entries.slice(0, visibleCount);
  const remaining = Math.max(0, entries.length - visible.length);

  return (
    <section
      className="rail-recent-box"
      data-testid="rail-recent-collapsible"
      aria-label={t('rail.recentBox.title')}
    >
      <button
        type="button"
        className="rail-recent-box__head"
        aria-expanded={!collapsed}
        aria-label={collapsed ? t('rail.recentBox.expand') : t('rail.recentBox.collapse')}
        data-testid="rail-recent-toggle"
        onClick={toggleCollapsed}
      >
        {collapsed ? <ChevronRight size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
        <span className="rail-recent-box__title">{t('rail.recentBox.title')}</span>
        {runningCount > 0 ? (
          <span className="rail-recent-box__running" data-testid="rail-recent-running-count">
            {t('rail.recentBox.running', { count: runningCount })}
          </span>
        ) : null}
        <span className="rail-recent-box__count">{entries.length}</span>
      </button>

      {!collapsed ? (
        <div className="rail-recent-box__body" role="list">
          {visible.map(({ host, session, workspaceKey, workspaceName, linkedProviders, linkedCount }) => {
            const key = `${host.id}:${session.id}`;
            const selected = isSessionRowActive(host.id, session, selectedHostId, selectedSessionId);
            const mark = resolveSessionMark(session);
            const showStatusDot = mark === 'running' || mark === 'error';
            const isUnread = session.markedUnread === true || (unread.has(key) && !selected);
            const title = sanitizeSessionDisplayTitle(session.customTitle || session.title, {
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
                title={`${title}\n${host.name} · ${workspaceName}${linkedCount > 1 ? ` · ${t('handoff.foldedCount', { count: linkedCount })}` : ''}`}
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
                  <SessionPinBadge pinned={session.pinned} compact />
                  <span className="paseo-session-row__title">{title}</span>
                  {session.archived ? (
                    <span className="recent-archived-pill" title={t('rail.filter.archivedBadge')}>
                      <Archive size={10} aria-hidden="true" />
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
                    {linkedProviders.length > 1 ? (
                      <span className="rail-chain-icons" title={t('handoff.foldedCount', { count: linkedCount })}>
                        {linkedProviders.map((prov) => (
                          <AgentProviderBadge key={prov} provider={prov} compact />
                        ))}
                      </span>
                    ) : (
                      <AgentProviderBadge session={session} compact />
                    )}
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
                <SessionTagPills tags={session.tags} maxVisible={2} compact />
              </button>
            );
          })}
          {remaining > 0 ? (
            <button
              type="button"
              className="rail-recent-box__more"
              onClick={() => setExpandedAll(true)}
            >
              {t('rail.recentBox.showMore', { remaining })}
            </button>
          ) : expandedAll && entries.length > DEFAULT_VISIBLE ? (
            <button
              type="button"
              className="rail-recent-box__more"
              onClick={() => setExpandedAll(false)}
            >
              {t('rail.recentBox.showLess')}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
