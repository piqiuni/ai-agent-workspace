import { Fragment, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  Folder,
  GitFork,
  ListFilter,
  MoreHorizontal,
  Plus,
  Search,
  Settings,
  SquareTerminal,
  X,
} from 'lucide-react';
import type {
  Host,
  LogicalProject,
  ProjectInfo,
  ProviderId,
  SessionStatus,
  SessionSummary,
  User,
} from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { basename, formatRelative } from '../lib/format';
import {
  countUnimportedSessions,
  groupImportedProjects,
  groupProjectSessions,
} from '../lib/projectGroups';
import {
  archiveAncestors,
  archiveOriginUnresolved,
  forkOriginLabel,
} from '../lib/sessionArchive';
import { SessionDelegationBadge } from './SessionDelegationBadge';
import type { SessionIndexWarningSummary } from '../lib/sessionIndexWarnings';
import { RailModeTabs, type RailMode } from './RailModeTabs';
import { EmptyState, IconButton, StatusDot } from './ui';
import { useT } from '../i18n/store';

const COLLAPSED_PROJECTS_KEY = 'codex.rail.collapsedProjects';

function loadCollapsedSet(key: string): Set<string> {
  try {
    const raw = desktopBridge.storage.getItem(key);
    return raw ? new Set(JSON.parse(raw) as string[]) : new Set<string>();
  } catch {
    return new Set<string>();
  }
}

function saveCollapsedSet(key: string, value: Set<string>): void {
  try {
    desktopBridge.storage.setItem(key, JSON.stringify([...value]));
  } catch {
    /* private mode */
  }
}

function toggled(current: Set<string>, key: string): Set<string> {
  const next = new Set(current);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export interface RailProps {
  user: User;
  hosts: Host[];
  sessionsByHost: Map<string, SessionSummary[]>;
  loadingSessions: boolean;
  projectsByHost: Map<string, ProjectInfo[]>;
  logicalProjects: LogicalProject[];
  archivedView: boolean;
  hostFilter: string;
  providerFilter: ProviderId | 'all';
  statusFilter: SessionStatus | 'all';
  projectFilter: string;
  search: string;
  searchInputRef?: { current: HTMLInputElement | null };
  selectedSessionId: string | null;
  selectedHostId: string | null;
  unread: Set<string>;
  runningStarts: Map<string, number | null>;
  indexWarning: SessionIndexWarningSummary | null;
  drawer?: boolean;
  railMode?: RailMode;
  onSearch: (value: string) => void;
  onRetrySessions: () => void;
  onArchivedView: (value: boolean) => void;
  onHostFilter: (value: string) => void;
  onProviderFilter: (value: ProviderId | 'all') => void;
  onStatusFilter: (value: SessionStatus | 'all') => void;
  onProjectFilter: (value: string) => void;
  onSelectSession: (hostId: string, sessionId: string) => void;
  onToggleArchive: (hostId: string, session: SessionSummary, archived: boolean) => void;
  onNewSession: (projectId?: string | null) => void;
  onOpenWorkspace: () => void;
  onAddHost: () => void;
  onEditHost: (host: Host) => void;
  onOpenSettings: () => void;
  onCloseDrawer?: () => void;
  onRailModeChange?: (mode: RailMode) => void;
  onImportProjects?: () => void;
  onSearchAllSessions?: () => void;
}

function sessionKey(hostId: string, sessionId: string): string {
  return `${hostId}:${sessionId}`;
}

type SessionMark = 'running' | 'done' | 'error' | 'unknown';

function sessionMarkOf(session: SessionSummary): SessionMark {
  if (session.status === 'running' || session.status === 'waiting') return 'running';
  const last = (session.lastTurnStatus ?? '').toLowerCase();
  if (/fail|error/.test(last)) return 'error';
  if (session.status === 'error') return 'error';
  if (/abort|interrupt|cancel/.test(last)) return 'unknown';
  if (/inprogress|running|active/.test(last)) return 'running';
  if (session.status === 'idle') return 'done';
  return 'unknown';
}

function SessionMark({ session }: { session: SessionSummary }) {
  const { t } = useT();
  const mark = sessionMarkOf(session);
  const label =
    mark === 'running'
      ? t('rail.session.inProgress')
      : mark === 'done'
        ? t('rail.session.completed')
        : mark === 'error'
          ? t('rail.session.failed')
          : t('rail.session.unknown');
  return (
    <span
      className={`session-mark session-mark--${mark}`}
      title={label}
      aria-label={label}
      role="img"
    />
  );
}

export function Rail({
  user,
  hosts,
  sessionsByHost,
  loadingSessions,
  projectsByHost,
  logicalProjects,
  archivedView,
  hostFilter,
  providerFilter,
  statusFilter,
  projectFilter,
  search,
  searchInputRef,
  selectedSessionId,
  selectedHostId,
  unread,
  runningStarts,
  indexWarning,
  drawer = false,
  railMode = 'sessions',
  onSearch,
  onRetrySessions,
  onArchivedView,
  onHostFilter,
  onProviderFilter,
  onStatusFilter,
  onProjectFilter,
  onSelectSession,
  onToggleArchive,
  onNewSession,
  onOpenWorkspace,
  onAddHost,
  onEditHost,
  onOpenSettings,
  onCloseDrawer,
  onRailModeChange,
  onImportProjects,
  onSearchAllSessions,
}: RailProps) {
  const { t } = useT();
  const localSearchRef = useRef<HTMLInputElement>(null);
  const effectiveSearchRef = searchInputRef ?? localSearchRef;
  const visibleHosts =
    hostFilter === 'all' ? hosts : hosts.filter((host) => host.id === hostFilter);
  const focusedHost = hosts.find((host) => host.id === hostFilter) ?? hosts[0] ?? null;
  const groupedProjects =
    railMode === 'projects'
      ? groupImportedProjects(visibleHosts, sessionsByHost, logicalProjects)
      : groupProjectSessions(
          visibleHosts,
          sessionsByHost,
          projectsByHost,
          logicalProjects,
        );
  // Searching Projects mode is a result list, not a project directory. A
  // zero-session project still belongs in the directory, but it is not a search
  // result and must not hide the "search all sessions" fallback.
  const projectGroups =
    railMode === 'projects' && search.trim()
      ? groupedProjects.filter((group) => group.sessions.length > 0)
      : groupedProjects;
  const unimportedCount = countUnimportedSessions(
    visibleHosts,
    sessionsByHost,
    projectsByHost,
    logicalProjects,
  );
  const visibleSessionCount = projectGroups.reduce(
    (total, group) => total + group.sessions.length,
    0,
  );
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() =>
    loadCollapsedSet(COLLAPSED_PROJECTS_KEY),
  );
  const [searchCollapsedProjects, setSearchCollapsedProjects] = useState<Set<string>>(
    () => new Set<string>(),
  );
  const [extraVisible, setExtraVisible] = useState<Record<string, number>>({});
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [projectActionsOpen, setProjectActionsOpen] = useState(false);
  const filterCount = Number(providerFilter !== 'all') + Number(statusFilter !== 'all') +
    Number(projectFilter !== 'all');
  const searching = Boolean(search.trim());
  const switchToSessions = onSearchAllSessions ?? (() => onRailModeChange?.('sessions'));
  const openImport = onImportProjects ?? (() => {});

  return (
    <aside className={`rail${drawer ? ' rail--drawer' : ''}`} aria-label={t('common.label.sessions')}>
      <div className="rail-top">
        {drawer ? (
          <IconButton icon={X} label={t('common.action.closeSessions')} onClick={onCloseDrawer} />
        ) : (
          <IconButton
            icon={SquareTerminal}
            label={t('common.action.showWorkspace')}
            onClick={onOpenWorkspace}
          />
        )}
        <div className="rail-title">
          <Folder size={13} aria-hidden="true" />
          <span>{t('rail.title.projects')}</span>
          {visibleSessionCount > 0 ? (
            <span className="rail-title-count">{visibleSessionCount}</span>
          ) : null}
        </div>
        {drawer ? (
          <div className="session-actions rail-actions">
            <IconButton
              icon={MoreHorizontal}
              label={t('common.action.moreProjectActions')}
              aria-expanded={projectActionsOpen}
              aria-controls="rail-project-actions-menu"
              onClick={() => setProjectActionsOpen((open) => !open)}
            />
            {projectActionsOpen ? (
              <div className="session-actions__menu rail-actions__menu" id="rail-project-actions-menu">
                <button
                  type="button"
                  className={`session-actions__item${archivedView ? ' is-active' : ''}`}
                  onClick={() => {
                    setProjectActionsOpen(false);
                    onArchivedView(!archivedView);
                  }}
                >
                  <Archive size={14} aria-hidden="true" />
                  <span>
                    {archivedView
                      ? t('common.action.showActiveSessions')
                      : t('common.action.showArchivedSessions')}
                  </span>
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
        <IconButton
          icon={Plus}
          label={t('common.action.newSession')}
          variant={selectedHostId && selectedSessionId ? 'accent' : 'solid'}
          onClick={() => onNewSession()}
        />
      </div>

      <RailModeTabs
        mode={railMode}
        unimportedCount={unimportedCount}
        onMode={(mode) => onRailModeChange?.(mode)}
        onImportProjects={openImport}
      />

      <div className="rail-search">
        <Search size={13} aria-hidden="true" />
        <input
          ref={effectiveSearchRef}
          type="search"
          value={search}
          placeholder={t('rail.search.placeholder')}
          aria-label={t('common.label.searchSessions')}
          aria-keyshortcuts="Control+K Meta+K"
          onKeyDown={(event) => {
            if (event.altKey || event.shiftKey) return;
            if (event.key === 'ArrowDown') {
              const firstResult = event.currentTarget
                .closest('.rail')
                ?.querySelector<HTMLButtonElement>('.rail-list button.session-row:not(:disabled)');
              if (firstResult) {
                event.preventDefault();
                firstResult.focus();
              }
              return;
            }
            if (event.key === 'Enter' && search.trim()) {
              const firstResult = event.currentTarget
                .closest('.rail')
                ?.querySelector<HTMLButtonElement>('.rail-list button.session-row:not(:disabled)');
              if (firstResult) {
                event.preventDefault();
                firstResult.click();
              }
            }
          }}
          onChange={(event) => onSearch(event.target.value)}
        />
        <button
          type="button"
          className={`icon-button rail-filter-toggle${filterCount ? ' icon-button--solid' : ''}`}
          aria-label={t('rail.filter.title')}
          aria-expanded={filtersOpen}
          aria-controls="rail-session-filters"
          title={
            filterCount
              ? t('rail.filter.activeTitle', { count: filterCount })
              : t('rail.filter.title')
          }
          onClick={() => setFiltersOpen((open) => !open)}
        >
          <ListFilter size={15} aria-hidden="true" />
          {filterCount ? <span className="rail-filter-count" aria-hidden="true">{filterCount}</span> : null}
        </button>
      </div>

      {filtersOpen ? <div
        className="rail-filters"
        id="rail-session-filters"
        aria-label={t('common.label.sessionFilterOptions')}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            setFiltersOpen(false);
          }
        }}
      >
        <select
          value={providerFilter}
          aria-label={t('common.label.providerFilter')}
          onChange={(event) => onProviderFilter(event.target.value as ProviderId | 'all')}
        >
          <option value="all">{t('rail.filter.allProviders')}</option>
          <option value="codex">{t('rail.filter.providerCodex')}</option>
          <option value="agy">{t('rail.filter.providerAgy')}</option>
          <option value="claude-code">{t('rail.filter.providerClaude')}</option>
        </select>
        <select
          value={statusFilter}
          aria-label={t('common.label.statusFilter')}
          onChange={(event) => onStatusFilter(event.target.value as SessionStatus | 'all')}
        >
          <option value="all">{t('rail.filter.allStatuses')}</option>
          <option value="running">{t('rail.filter.running')}</option>
          <option value="waiting">{t('rail.filter.waiting')}</option>
          <option value="idle">{t('rail.filter.idle')}</option>
          <option value="error">{t('rail.filter.error')}</option>
          <option value="unknown">{t('rail.filter.unknown')}</option>
        </select>
        <select
          value={projectFilter}
          aria-label={t('common.label.projectFilter')}
          onChange={(event) => onProjectFilter(event.target.value)}
        >
          <option value="all">{t('rail.filter.allProjects')}</option>
          {logicalProjects.map((project) => (
            <option value={project.id} key={project.id}>
              {project.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          className={`rail-filters__archive${archivedView ? ' is-active' : ''}`}
          aria-pressed={archivedView}
          title={
            archivedView
              ? t('rail.filter.showArchivedTitle')
              : t('rail.filter.showArchived')
          }
          onClick={() => onArchivedView(!archivedView)}
        >
          <Archive size={12} aria-hidden="true" />
          <span>
            {archivedView ? t('rail.filter.archivedSessions') : t('rail.filter.archived')}
          </span>
          <span className="rail-filters__archive-state">
            {archivedView ? t('rail.filter.archivedOn') : t('rail.filter.archivedOff')}
          </span>
        </button>
      </div> : null}

      <div className="rail-list">
        {hosts.length === 0 ? (
          <EmptyState
            action={
              <button type="button" className="button button--small" onClick={onAddHost}>
                {t('common.action.addHostShort')}
              </button>
            }
          >
            {t('rail.empty.noHosts')}
          </EmptyState>
        ) : loadingSessions ? (
          <div className="rail-loading">{t('rail.empty.loadingSessions')}</div>
        ) : projectGroups.length === 0 ? (
          drawer ? (
            <EmptyState action={emptyRailActions()}>
              {emptyRailMessage()}
            </EmptyState>
          ) : (
            <div className="rail-empty">
              <div className="rail-empty-note">{emptyRailMessage()}</div>
              <div className="rail-empty-actions">{emptyRailActions()}</div>
            </div>
          )
        ) : (
          renderProjectGroups()
        )}
        {indexWarning && !loadingSessions ? (
          <div className="rail-loading" title={indexWarning.detail}>
            <span>{indexWarning.summary}</span>
            <button type="button" className="button button--small" onClick={onRetrySessions}>
              {t('rail.empty.retry')}
            </button>
          </div>
        ) : null}
      </div>

      <footer className="rail-foot rail-hostbar" aria-label={t('common.label.hostStatus')}>
        <StatusDot status={focusedHost?.status ?? 'unknown'} />
        {hosts.length > 0 ? (
          <select
            className="rail-hostbar__select"
            value={hostFilter}
            aria-label={t('common.label.host')}
            title={focusedHost?.name ?? t('rail.session.allHosts')}
            onChange={(event) => onHostFilter(event.target.value)}
          >
            <option value="all">{t('rail.host.allHosts')}</option>
            {hosts.map((host) => (
              <option value={host.id} key={host.id}>
                {host.name}
              </option>
            ))}
          </select>
        ) : (
          <span className="muted rail-status">{t('rail.session.noHost')}</span>
        )}
        <IconButton icon={Plus} label={t('common.action.addHost')} onClick={onAddHost} />
        <IconButton icon={Settings} label={t('common.label.settings')} onClick={onOpenSettings} />
      </footer>
    </aside>
  );

  function renderProjectGroups() {
    return (
      <>
        {projectGroups.map((group) => {
          const { hosts: groupHosts, name, sessions } = group;
          const projectCollapsed = searching
            ? searchCollapsedProjects.has(group.key)
            : collapsedProjects.has(group.key);
          return (
            <section className="project-scope-group" key={group.key}>
              <div className="project-head-row">
                <button
                  type="button"
                  className="project-head project-head--root"
                  aria-expanded={!projectCollapsed}
                  title={`${name} · ${groupHosts.map((host) => host.name).join(', ')}${group.root ? `\n${group.root}` : ''}`}
                  onClick={() => {
                    if (searching) {
                      setSearchCollapsedProjects((current) => toggled(current, group.key));
                      return;
                    }
                    const next = toggled(collapsedProjects, group.key);
                    setCollapsedProjects(next);
                    saveCollapsedSet(COLLAPSED_PROJECTS_KEY, next);
                  }}
                >
                  {projectCollapsed ? (
                    <ChevronRight size={12} aria-hidden="true" />
                  ) : (
                    <ChevronDown size={12} aria-hidden="true" />
                  )}
                  <Folder size={13} aria-hidden="true" />
                  <span className="project-name">{name}</span>
                  {groupHosts.length > 1 ? (
                    <span className="project-host" title={groupHosts.map((host) => host.name).join(', ')}>
                      {t('rail.project.hosts', { count: groupHosts.length })}
                    </span>
                  ) : null}
                  <span className="project-count">{sessions.length}</span>
                </button>
                {group.logicalProjectId ? (
                  <IconButton
                    className="project-new-task"
                    icon={Plus}
                    iconSize={12}
                    label={t('rail.project.newTask', { name })}
                    onClick={() => onNewSession(group.logicalProjectId)}
                  />
                ) : null}
              </div>

              {!projectCollapsed &&
                (() => {
                  const visibleSessions = sessions.slice(
                    0,
                    5 + (extraVisible[group.key] ?? 0),
                  );
                  const workspaceCounts = new Map<string, number>();
                  for (const { session } of visibleSessions) {
                    const key = session.cwd ?? '';
                    workspaceCounts.set(key, (workspaceCounts.get(key) ?? 0) + 1);
                  }
                  let previousWorkspace: string | null = null;
                  return visibleSessions.map(({ host, session }) => {
                    const workspaceKey = session.cwd ?? '';
                    const workspaceLabel = session.cwd
                      ? basename(session.cwd)
                      : t('common.label.chats');
                    const showWorkspace = workspaceKey !== previousWorkspace;
                    previousWorkspace = workspaceKey;
                    const key = sessionKey(host.id, session.id);
                    const selected =
                      host.id === selectedHostId && session.id === selectedSessionId;
                    const providerId =
                      session.provider ??
                      (session.id.startsWith('agy:') ? 'agy' : 'codex');
                    const providerLabel =
                      providerId === 'claude-code'
                        ? 'Claude'
                        : providerId === 'agy'
                          ? 'AGY'
                          : 'Codex';
                    const lineageLabel = forkOriginLabel(session);
                    const inheritedArchive =
                      archiveAncestors(session).length > 0 || archiveOriginUnresolved(session);
                    return (
                      <Fragment key={key}>
                        {showWorkspace ? (
                          <div
                            className="rail-workspace"
                            title={session.cwd ?? t('common.label.noWorkspace')}
                          >
                            <Folder size={11} aria-hidden="true" />
                            <span className="rail-workspace__name">{workspaceLabel}</span>
                            {session.cwd ? (
                              <span className="rail-workspace__path">{session.cwd}</span>
                            ) : null}
                            <span className="rail-workspace__count">
                              {workspaceCounts.get(workspaceKey) ?? 0}
                            </span>
                          </div>
                        ) : null}
                        <div className="session-row-wrap">
                        <button
                          type="button"
                          className={`session-row${selected ? ' session-row--selected' : ''}`}
                          aria-current={selected ? 'true' : undefined}
                          onClick={() => onSelectSession(host.id, session.id)}
                          title={session.title || session.id}
                        >
                          <span className="session-row-main">
                            <span className="session-title">
                              {session.title || t('common.label.untitledSession')}
                            </span>
                          </span>
                          <span className="session-row-meta">
                            <span className="session-meta-primary">
                              <span className={`provider-label provider-label--${providerId}`}>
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
                              {providerId === 'agy' && session.internal ? (
                                <span className="agy-badge">{t('rail.session.internal')}</span>
                              ) : null}
                              {unread.has(key) && !selected ? (
                                <span
                                  className="unread-dot"
                                  title={t('common.label.unread')}
                                  aria-label={t('common.label.unread')}
                                />
                              ) : null}
                              <SessionMark session={session} />
                            </span>
                            <span className="session-meta-secondary">
                              {groupHosts.length > 1 ? (
                                <span className="session-host-label" title={host.name}>{host.name}</span>
                              ) : null}
                              <span className="session-time">
                                {formatRelative(session.updatedAt)}
                              </span>
                            </span>
                          </span>
                        </button>
                        <button
                          type="button"
                          className={`session-archive${inheritedArchive ? ' session-archive--inherited' : ''}`}
                          title={
                            inheritedArchive
                              ? t('rail.session.inheritedArchive')
                              : session.archived
                                ? t('common.action.unarchiveSession')
                                : t('common.action.archiveSession')
                          }
                          aria-label={
                            inheritedArchive
                              ? t('rail.session.inheritedArchive')
                              : session.archived
                                ? t('rail.session.unarchiveTitle', {
                                    name: session.title || t('common.label.sessions'),
                                  })
                                : t('rail.session.archiveTitle', {
                                    name: session.title || t('common.label.sessions'),
                                  })
                          }
                          disabled={inheritedArchive}
                          onClick={() => {
                            if (inheritedArchive) return;
                            onToggleArchive(host.id, session, !session.archived);
                          }}
                        >
                          {session.archived ? (
                            inheritedArchive ? (
                              <CornerDownRight size={13} aria-hidden="true" />
                            ) : (
                              <ArchiveRestore size={13} aria-hidden="true" />
                            )
                          ) : (
                            <Archive size={13} aria-hidden="true" />
                          )}
                        </button>
                        </div>
                      </Fragment>
                    );
                  });
                })()}
              {!projectCollapsed && sessions.length > 5 + (extraVisible[group.key] ?? 0) ? (
                <button
                  type="button"
                  className="show-more"
                  onClick={() =>
                    setExtraVisible((current) => ({
                      ...current,
                      [group.key]: (current[group.key] ?? 0) + 5,
                    }))
                  }
                >
                  {t('rail.session.showMore')}
                  <span className="show-more-count">
                    {sessions.length - 5 - (extraVisible[group.key] ?? 0)}
                  </span>
                </button>
              ) : null}
            </section>
          );
        })}
      </>
    );
  }

  function emptyRailMessage(): string {
    if (railMode === 'projects') {
      if (search) return t('rail.empty.noMatchingImported');
      if (archivedView) return t('rail.empty.noImportedArchived');
      return logicalProjects.length === 0
        ? t('rail.empty.noImportedProjects')
        : t('rail.empty.noSessionsInImported');
    }
    return search
      ? t('rail.empty.noMatchingSessions')
      : archivedView
        ? t('rail.empty.noArchivedSessions')
        : t('rail.empty.noSessions');
  }

  function emptyRailActions() {
    if (railMode === 'projects') {
      return (
        <>
          {search ? (
            <button type="button" className="button button--small" onClick={switchToSessions}>
              {t('common.action.searchAllSessions')}
            </button>
          ) : (
            <button type="button" className="button button--small" onClick={openImport}>
              {t('common.action.importProjects')}
            </button>
          )}
          {search ? (
            <button type="button" className="button button--small button--ghost" onClick={() => onSearch('')}>
              {t('common.action.clearSearch')}
            </button>
          ) : null}
        </>
      );
    }
    return search ? (
      <button type="button" className="button button--small" onClick={() => onSearch('')}>
        {t('common.action.clearSearch')}
      </button>
    ) : undefined;
  }
}
