import { useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderKanban,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Plus,
  Search,
  Settings,
  X,
} from 'lucide-react';
import type { Host, LogicalProject, ProjectInfo, SessionSummary, Workspace } from '../../lib/api';
import { desktopBridge } from '../../lib/desktop';
import {
  groupHostWorkspaces,
  type PaseoHostNode,
  type PaseoWorkspaceNode,
} from '../../lib/projectGroups';
import type { SessionIndexWarningSummary } from '../../lib/sessionIndexWarnings';
import { EmptyState, IconButton, StatusDot } from '../../components/ui';
import { useT } from '../../i18n/store';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/46-workspace-mode.css');
}

const COLLAPSED_HOSTS_KEY = 'sovrel.workspaceMode.collapsedHosts';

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

function workspaceMatchesQuery(
  node: PaseoWorkspaceNode,
  hostName: string,
  needle: string,
): boolean {
  const haystack = [node.name, node.cwd ?? '', node.branch ?? '', hostName]
    .join(' ')
    .toLowerCase();
  return haystack.includes(needle);
}

/**
 * Pure keyword filter over Host -> Workspace nodes. Matches workspace display
 * name, directory path, git branch, or host name without ever inspecting or
 * expanding nested session trees.
 */
export function filterWorkspaceHostNodes(
  hostNodes: readonly PaseoHostNode[],
  query: string,
): PaseoHostNode[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...hostNodes];

  const filtered: PaseoHostNode[] = [];
  for (const hostNode of hostNodes) {
    const hostName = hostNode.host.name;
    const hostNameMatch = hostName.toLowerCase().includes(needle);
    if (hostNameMatch) {
      filtered.push(hostNode);
      continue;
    }
    const workspaces = hostNode.workspaces.filter((ws) =>
      workspaceMatchesQuery(ws, hostName, needle),
    );
    const unmanaged = hostNode.unmanaged.filter((ws) =>
      workspaceMatchesQuery(ws, hostName, needle),
    );
    if (workspaces.length > 0 || unmanaged.length > 0) {
      filtered.push({
        ...hostNode,
        workspaces,
        unmanaged,
      });
    }
  }
  return filtered;
}

function compactPathHint(cwd: string | null): string {
  if (!cwd) return '';
  const cleaned = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length <= 2) return cleaned;
  return `…/${parts.slice(-2).join('/')}`;
}

export interface WorkspaceOnlyRailProps {
  hosts: Host[];
  sessionsByHost: Map<string, SessionSummary[]>;
  projectsByHost: Map<string, ProjectInfo[]>;
  logicalProjects: LogicalProject[];
  workspaces?: Workspace[];
  loadingSessions: boolean;
  hostFilter: string;
  selectedWorkspaceKey: string | null;
  unread: ReadonlySet<string>;
  approvalCounts?: ReadonlyMap<string, number>;
  openTabCounts?: ReadonlyMap<string, number>;
  indexWarning: SessionIndexWarningSummary | null;
  drawer?: boolean;
  initialFilter?: string;
  onHostFilter: (value: string) => void;
  onRetrySessions: () => void;
  onSelectWorkspace: (node: PaseoWorkspaceNode) => void;
  onNewSessionForWorkspace: (node: PaseoWorkspaceNode) => void;
  onManageWorkspace?: (node: PaseoWorkspaceNode) => void;
  onImportProjects: () => void;
  onAddHost: () => void;
  onOpenSettings: () => void;
  onCloseDrawer?: () => void;
}

/**
 * Paseo-style pure Workspace Rail for "Workspace Chat" mode.
 * Shows ONLY Hosts and Workspace/Project cards — never expands nested session
 * trees — so users stay focused on project-level switching while managing all
 * conversations in the top tab bar.
 */
export function WorkspaceOnlyRail({
  hosts,
  sessionsByHost,
  projectsByHost,
  logicalProjects,
  workspaces = [],
  loadingSessions,
  hostFilter,
  selectedWorkspaceKey,
  unread,
  approvalCounts,
  openTabCounts,
  indexWarning,
  drawer = false,
  initialFilter = '',
  onHostFilter,
  onRetrySessions,
  onSelectWorkspace,
  onNewSessionForWorkspace,
  onManageWorkspace,
  onImportProjects,
  onAddHost,
  onOpenSettings,
  onCloseDrawer,
}: WorkspaceOnlyRailProps) {
  const { t } = useT();
  const [query, setQuery] = useState(initialFilter);
  const [collapsedHosts, setCollapsedHosts] = useState<Set<string>>(() =>
    loadCollapsedSet(COLLAPSED_HOSTS_KEY),
  );
  const [expandedUnmanaged, setExpandedUnmanaged] = useState<Set<string>>(
    () => new Set<string>(),
  );
  const searchInputRef = useRef<HTMLInputElement>(null);

  const visibleHosts =
    hostFilter === 'all' ? hosts : hosts.filter((host) => host.id === hostFilter);
  const focusedHost = hosts.find((host) => host.id === hostFilter) ?? hosts[0] ?? null;

  const hostNodes = useMemo(
    () =>
      groupHostWorkspaces(visibleHosts, sessionsByHost, projectsByHost, logicalProjects, {
        workspaces,
        unread,
        approvalCounts,
        ungroupedLabel: t('common.label.chats'),
      }),
    [
      visibleHosts,
      sessionsByHost,
      projectsByHost,
      logicalProjects,
      workspaces,
      unread,
      approvalCounts,
      t,
    ],
  );

  const filteredHostNodes = useMemo(
    () => filterWorkspaceHostNodes(hostNodes, query),
    [hostNodes, query],
  );

  const totalWorkspaces = hostNodes.reduce(
    (sum, node) => sum + node.workspaces.length + node.unmanaged.length,
    0,
  );
  const filteredTotal = filteredHostNodes.reduce(
    (sum, node) => sum + node.workspaces.length + node.unmanaged.length,
    0,
  );
  const filtering = Boolean(query.trim());

  const renderWorkspaceCard = (ws: PaseoWorkspaceNode, unmanaged: boolean) => {
    const selected = ws.workspaceKey === selectedWorkspaceKey;
    const Icon = unmanaged ? FolderOpen : ws.kind === 'worktree' ? GitBranch : Folder;
    const { sessionCount, runningCount, approvalCount, unreadCount } = ws.status;
    const openTabs = openTabCounts?.get(ws.workspaceKey) ?? 0;
    const tooltip = ws.cwd ? `${ws.name}\n${ws.cwd}` : ws.name;
    const pathHint = compactPathHint(ws.cwd);

    return (
      <div
        key={ws.workspaceKey}
        className={`ws-rail-card${selected ? ' is-selected' : ''}${
          unmanaged ? ' ws-rail-card--unmanaged' : ''
        }`}
        data-workspace-card={ws.workspaceKey}
        data-managed={unmanaged ? 'false' : 'true'}
        data-host-id={ws.hostId}
      >
        <button
          type="button"
          className="ws-rail-card__main"
          aria-current={selected ? 'true' : undefined}
          title={tooltip}
          onClick={() => onSelectWorkspace(ws)}
        >
          <span className="ws-rail-card__top">
            <span className="ws-rail-card__identity">
              <Icon size={14} aria-hidden="true" className="ws-rail-card__icon" />
              <span className="ws-rail-card__name">{ws.name}</span>
              {!unmanaged && ws.branch ? (
                <span className="ws-rail-card__branch" title={ws.branch}>
                  {ws.branch}
                </span>
              ) : null}
            </span>
            <span className="ws-rail-card__indicators">
              {unreadCount > 0 && !selected ? (
                <span
                  className="ws-rail-card__unread"
                  title={t('rail.workspace.unreadBadge', { count: unreadCount })}
                  aria-label={t('rail.workspace.unreadBadge', { count: unreadCount })}
                />
              ) : null}
              {approvalCount > 0 ? (
                <span
                  className="ws-rail-pill ws-rail-pill--approval"
                  title={t('rail.workspace.approvalBadge', { count: approvalCount })}
                  aria-label={t('rail.workspace.approvalBadge', { count: approvalCount })}
                >
                  {approvalCount}
                </span>
              ) : null}
              {runningCount > 0 ? (
                <span
                  className="ws-rail-pill ws-rail-pill--running"
                  title={t('rail.workspace.runningBadge', { count: runningCount })}
                  aria-label={t('rail.workspace.runningBadge', { count: runningCount })}
                >
                  {t('workspace.mode.activeSessions', { count: runningCount })}
                </span>
              ) : null}
            </span>
          </span>

          <span className="ws-rail-card__meta">
            <span className="ws-rail-card__path" title={ws.cwd ?? ''}>
              {pathHint}
            </span>
            <span className="ws-rail-card__counts">
              {openTabs > 0 ? (
                <span className="ws-rail-card__tabs-count">
                  {t('workspace.mode.openTabsCount', { count: openTabs })}
                </span>
              ) : null}
              <span className="ws-rail-card__total-count">
                {t('workspace.mode.totalSessions', { count: sessionCount })}
              </span>
            </span>
          </span>
        </button>

        {unmanaged ? (
          ws.cwd && onManageWorkspace ? (
            <button
              type="button"
              className="ws-rail-card__adopt"
              title={t('rail.workspace.manageTitle', { name: ws.name })}
              aria-label={t('rail.workspace.manageTitle', { name: ws.name })}
              onClick={() => onManageWorkspace(ws)}
            >
              {t('rail.workspace.manage')}
            </button>
          ) : null
        ) : (
          <IconButton
            className="ws-rail-card__new"
            icon={Plus}
            iconSize={13}
            label={t('workspace.mode.newChatInWorkspace', { name: ws.name })}
            onClick={() => onNewSessionForWorkspace(ws)}
          />
        )}
      </div>
    );
  };

  return (
    <aside
      className={`rail ws-only-rail${drawer ? ' rail--drawer' : ''}`}
      aria-label={t('workspace.mode.railLabel')}
      data-testid="workspace-only-rail"
    >
      <div className="rail-top ws-only-rail__top">
        {drawer ? (
          <IconButton
            icon={X}
            label={t('common.action.closeSessions')}
            onClick={onCloseDrawer}
          />
        ) : null}
        <div className="rail-title ws-only-rail__title">
          <FolderKanban size={14} aria-hidden="true" />
          <span>{t('workspace.mode.railTitle')}</span>
          {totalWorkspaces > 0 ? (
            <span className="rail-title-count">{totalWorkspaces}</span>
          ) : null}
        </div>
        <IconButton
          icon={FolderPlus}
          label={t('workspace.mode.addWorkspace')}
          variant="solid"
          onClick={onImportProjects}
        />
      </div>

      <div className="rail-search ws-only-rail__search">
        <Search size={13} aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="search"
          data-workspace-rail-search="true"
          value={query}
          placeholder={t('workspace.mode.searchPlaceholder')}
          aria-label={t('workspace.mode.searchLabel')}
          onChange={(event) => setQuery(event.target.value)}
        />
        {filtering ? (
          <button
            type="button"
            className="icon-button ws-only-rail__clear"
            aria-label={t('workspace.mode.clearFilter')}
            title={t('workspace.mode.clearFilter')}
            onClick={() => {
              setQuery('');
              searchInputRef.current?.focus();
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div className="rail-list ws-only-rail__list" role="navigation" aria-label={t('workspace.mode.railLabel')}>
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
        ) : loadingSessions && totalWorkspaces === 0 ? (
          <div className="rail-loading">{t('rail.empty.loadingSessions')}</div>
        ) : totalWorkspaces === 0 ? (
          <EmptyState
            action={
              <button
                type="button"
                className="button button--small"
                onClick={onImportProjects}
              >
                {t('workspace.mode.addWorkspaceShort')}
              </button>
            }
          >
            {t('workspace.mode.emptyWorkspaces')}
          </EmptyState>
        ) : filtering && filteredTotal === 0 ? (
          <div className="rail-empty">
            <div className="rail-empty-note">{t('workspace.mode.emptyFilter')}</div>
            <div className="rail-empty-actions">
              <button
                type="button"
                className="button button--small"
                onClick={() => setQuery('')}
              >
                {t('workspace.mode.clearFilter')}
              </button>
            </div>
          </div>
        ) : (
          <div className="ws-rail-hosts">
            {filteredHostNodes.map((hostNode) => {
              const { host, workspaces: managed, unmanaged } = hostNode;
              const collapsed = !filtering && collapsedHosts.has(host.id);
              const unmanagedOpen = filtering || expandedUnmanaged.has(host.id);

              return (
                <section
                  key={host.id}
                  className="ws-rail-host"
                  data-ws-rail-host={host.id}
                >
                  <div className="ws-rail-host__head">
                    <button
                      type="button"
                      className="ws-rail-host__toggle"
                      aria-expanded={!collapsed}
                      title={host.name}
                      onClick={() => {
                        const next = toggled(collapsedHosts, host.id);
                        setCollapsedHosts(next);
                        saveCollapsedSet(COLLAPSED_HOSTS_KEY, next);
                      }}
                    >
                      {collapsed ? (
                        <ChevronRight size={12} aria-hidden="true" />
                      ) : (
                        <ChevronDown size={12} aria-hidden="true" />
                      )}
                      <StatusDot status={host.status} />
                      <span className="ws-rail-host__name">{host.name}</span>
                    </button>
                    <IconButton
                      className="ws-rail-host__add"
                      icon={FolderPlus}
                      iconSize={13}
                      label={t('rail.host.addWorkspace', { name: host.name })}
                      onClick={onImportProjects}
                    />
                  </div>

                  {!collapsed ? (
                    <div className="ws-rail-host__cards">
                      {managed.length === 0 && unmanaged.length === 0 ? (
                        <div className="paseo-host__empty">{t('rail.host.noWorkspaces')}</div>
                      ) : null}

                      {managed.map((ws) => renderWorkspaceCard(ws, false))}

                      {unmanaged.length > 0 ? (
                        <div className="ws-rail-unmanaged" data-ws-unmanaged-host={host.id}>
                          <button
                            type="button"
                            className="ws-rail-unmanaged__toggle"
                            aria-expanded={unmanagedOpen}
                            onClick={() =>
                              setExpandedUnmanaged((current) => toggled(current, host.id))
                            }
                          >
                            {unmanagedOpen ? (
                              <ChevronDown size={11} aria-hidden="true" />
                            ) : (
                              <ChevronRight size={11} aria-hidden="true" />
                            )}
                            <span>
                              {t('rail.host.unmanaged', { count: unmanaged.length })}
                            </span>
                          </button>

                          {unmanagedOpen ? (
                            <div className="ws-rail-unmanaged__list">
                              {unmanaged.map((dir) => renderWorkspaceCard(dir, true))}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </section>
              );
            })}
          </div>
        )}

        {indexWarning && !loadingSessions ? (
          <div className="rail-loading" title={indexWarning.detail}>
            <span>{indexWarning.summary}</span>
            <button
              type="button"
              className="button button--small"
              onClick={onRetrySessions}
            >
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
        <IconButton
          icon={Settings}
          label={t('common.label.settings')}
          onClick={onOpenSettings}
        />
      </footer>
    </aside>
  );
}
