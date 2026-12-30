import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FolderPlus } from 'lucide-react';
import type { Host, LogicalProject, SessionSummary, TaskWorkspace, Workspace } from '../../lib/api';
import { isSessionRowActive, type SessionAliasIndex } from '../../lib/workspaceTabsReconcile';
import { TaskWorkspaceList } from '../../views/workspace/TaskWorkspaceList';
import {
  buildBoundSessionKeySet,
  isSessionBoundToAnyTask,
  matchTaskWorkspacesToHostNodes,
} from '../../views/workspace/taskWorkspaceMatch';
import {
  formatAbsoluteTimestamp,
  formatRelative,
  normalizeTimestamp,
} from '../../lib/format';
import type { PaseoHostNode, PaseoWorkspaceNode } from '../../lib/projectGroups';
import { buildProjectFirstGroups } from '../../lib/projectFirstGroups';
import { normalizeSessionOwnership } from '../../lib/readonlySession';
import { resolveSessionMark } from '../../lib/sessionStatus';
import { sanitizeSessionDisplayTitle } from '../../lib/sessionTitle';
import type { SidebarGrouping } from '../../lib/uiAppearancePrefs';
import type { SessionIndexHostWarning } from '../../lib/sessionIndexWarnings';
import { IconButton } from '../ui';
import { HostStatusDot } from '../HostStatusDot';
import { SessionDelegationBadge } from '../SessionDelegationBadge';
import { AgentProviderBadge, resolveAgentProvider, tagToneIndex, type AgentBadgeProviderId } from '../AgentProviderBadge';
import { useT } from '../../i18n/store';
import { localizedWorkspaceError } from '../../lib/workspaceVerification';
import {
  subscribeVerifyingWorkspaces,
  verifyWorkspaceAndRefresh,
} from '../../lib/workspaceState';
import { sortWorkspaceNodesWithPins } from '../../lib/standaloneWorkspaces';
import {
  HIDDEN_UNMANAGED_DIRS_EVENT,
  hideUnmanagedDir,
  isUnmanagedDirHidden,
  loadHiddenUnmanagedDirs,
  restoreHiddenUnmanagedDirs,
} from '../../lib/hiddenUnmanagedPrefs';
import { WorkspaceTreeRow } from './WorkspaceTreeRow';
import { ProjectFirstWorkspaceTree } from './ProjectFirstWorkspaceTree';
import { HostWarningPopover } from './HostWarningPopover';
import { COLLAPSED_PROJECTS_KEY, loadCollapsedSet, saveCollapsedSet, toggled } from './railTreeStorage';

export const INLINE_SESSION_PAGE_SIZE = 15;

export interface PaseoHostTreeProps {
  hostNodes: readonly PaseoHostNode[];
  logicalProjects?: readonly LogicalProject[];
  workspaces?: readonly Workspace[];
  taskWorkspaces?: readonly TaskWorkspace[];
  sessionIndex?: SessionAliasIndex;
  expandedTasks?: ReadonlySet<string>;
  sidebarGrouping?: SidebarGrouping;
  selectedWorkspaceKey: string | null;
  selectedHostId?: string | null;
  selectedSessionId?: string | null;
  archivedView?: boolean;
  unread?: ReadonlySet<string>;
  collapsedHosts: ReadonlySet<string>;
  expandedUnmanaged: ReadonlySet<string>;
  expandedWorkspaces?: ReadonlySet<string>;
  ignoredWorkspaceWarnings?: ReadonlySet<string>;
  onToggleHost: (hostId: string) => void;
  onToggleUnmanaged: (hostId: string) => void;
  onToggleWorkspace?: (workspaceKey: string) => void;
  onToggleTask?: (taskWorkspaceId: string) => void;
  onSelectWorkspace: (node: PaseoWorkspaceNode) => void;
  onSelectSession?: (hostId: string, sessionId: string) => void;
  onSelectTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onSelectTaskSession?: (workspace: TaskWorkspace, session: SessionSummary) => void;
  onNewSessionForTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onOpenSessionInNewTab?: (hostId: string, sessionId: string, workspaceKey: string) => void;
  onAddWorkspace: (host: Host) => void;
  onNewSessionForWorkspace: (node: PaseoWorkspaceNode) => void;
  onManageWorkspace?: (node: PaseoWorkspaceNode) => void;
  onToggleWorkspaceWarning?: (node: PaseoWorkspaceNode, ignored: boolean) => void;
  onCreateStandaloneWorkspace?: (hostId: string) => void;
  onToggleWorkspacePin?: (node: PaseoWorkspaceNode, pinned: boolean) => void;
  onRequestArchiveWorkspace?: (node: PaseoWorkspaceNode) => void;
  onOpenSettings?: () => void;
  hostWarnings?: readonly SessionIndexHostWarning[];
  onRetryHost?: (hostId: string) => void;
  onRetryAllWarnings?: () => void;
  /** false hides TaskWorkspaceList sub-tasks (View 1 two-tier mode). Default true. */
  showSubtasks?: boolean;
  /** true renders unmanaged folders with sessions as sibling folder rows (no wrapper). Default false. */
  flattenUnmanaged?: boolean;
  hideAddWorkspace?: boolean;
}

export function visibleWorkspaceSessions(
  sessions: readonly SessionSummary[],
  archivedView = false,
): SessionSummary[] {
  return sessions
    .filter((entry) => (archivedView ? entry.archived === true : entry.archived !== true))
    .slice()
    .sort(
      (left, right) =>
        (normalizeTimestamp(right.updatedAt) ?? 0) -
        (normalizeTimestamp(left.updatedAt) ?? 0),
    );
}

export function providerBadgeOf(session: SessionSummary): { id: string; label: string } {
  return resolveAgentProvider(session);
}

function WorkspaceSessionsList({
  node,
  hostName,
  sessionsOverride,
  suppressEmpty = false,
  selectedHostId,
  selectedSessionId,
  archivedView,
  unread,
  visibleLimit,
  onShowMore,
  onSelectSession,
  onOpenSessionInNewTab,
}: {
  node: PaseoWorkspaceNode;
  hostName: string;
  sessionsOverride?: readonly SessionSummary[];
  suppressEmpty?: boolean;
  selectedHostId: string | null;
  selectedSessionId: string | null;
  archivedView: boolean;
  unread: ReadonlySet<string>;
  visibleLimit: number;
  onShowMore: () => void;
  onSelectSession?: (hostId: string, sessionId: string) => void;
  onOpenSessionInNewTab?: (
    hostId: string,
    sessionId: string,
    workspaceKey: string,
  ) => void;
}) {
  const { t } = useT();
  const rawSessions = sessionsOverride
    ? visibleWorkspaceSessions(sessionsOverride, archivedView)
    : visibleWorkspaceSessions(node.sessions, archivedView);
  const chainMap = new Map<string, { session: SessionSummary; providers: AgentBadgeProviderId[] }>();
  const sessions: SessionSummary[] = [];
  for (const s of rawSessions) {
    const gid = s.turnLinkGroupId;
    if (!gid) { sessions.push(s); continue; }
    const provs = (s.linkedProviders ?? []).filter(Boolean) as AgentBadgeProviderId[];
    const cur = (s.provider ?? 'codex') as AgentBadgeProviderId;
    const prev = chainMap.get(gid);
    if (!prev) {
      const merged = [...new Set<AgentBadgeProviderId>([...provs, cur])];
      chainMap.set(gid, { session: s, providers: merged });
      sessions.push(s);
      continue;
    }
    for (const p of [...provs, cur]) if (!prev.providers.includes(p)) prev.providers.push(p);
    if (isSessionRowActive(node.hostId, s, selectedHostId, selectedSessionId)) {
      const idx = sessions.indexOf(prev.session);
      if (idx >= 0) sessions[idx] = s;
      prev.session = s;
    }
  }
  const projectId = node.logicalProjectId ?? node.workspaceId ?? node.workspaceKey;

  if (sessions.length === 0) {
    if (suppressEmpty) return null;
    return (
      <div
        className="paseo-workspace-sessions"
        role="group"
        data-workspace-sessions={node.workspaceKey}
      >
        <div className="paseo-workspace-sessions__empty">
          {t('rail.workspace.noSessions')}
        </div>
      </div>
    );
  }

  const activeIdx = sessions.findIndex((session) =>
    isSessionRowActive(node.hostId, session, selectedHostId, selectedSessionId),
  );
  const effectiveLimit = activeIdx >= visibleLimit ? activeIdx + 1 : visibleLimit;
  const shown = sessions.slice(0, effectiveLimit);
  const remaining = Math.max(0, sessions.length - shown.length);

  return (
    <div
      className="paseo-workspace-sessions"
      role="group"
      data-workspace-sessions={node.workspaceKey}
    >
      {shown.map((session) => {
        const key = `${node.hostId}:${session.id}`;
        const isSelected = isSessionRowActive(
          node.hostId,
          session,
          selectedHostId,
          selectedSessionId,
        );
        const normalized = normalizeSessionOwnership(session);
        const externalActive =
          normalized.externalBusy === true &&
          normalized.liveOwner === 'external';
        const mark = resolveSessionMark(normalized);
        const showStatusDot = mark === 'running' || mark === 'error';
        const markLabel =
          externalActive
            ? t('rail.session.externalRunning')
            : mark === 'running'
            ? t('rail.session.inProgress')
            : t('rail.session.failed');
        const title = sanitizeSessionDisplayTitle(session.title, { fallbackText: session.preview, workspaceName: node.name, cwd: session.cwd, updatedAt: session.updatedAt, untitledLabel: t('common.label.untitledSession') });
        const isUnread =
          session.markedUnread === true || (unread.has(key) && !isSelected);
        const tags = session.tags ?? [];
        const visibleTags = tags.slice(0, 2);
        const hiddenTagCount = Math.max(0, tags.length - visibleTags.length);
        const openInNewTab = () => {
          if (onOpenSessionInNewTab) {
            onOpenSessionInNewTab(node.hostId, session.id, node.workspaceKey);
          } else {
            onSelectSession?.(node.hostId, session.id);
          }
        };

        return (
          <button
            key={key}
            type="button"
            role="treeitem"
            className={`paseo-session-row${isSelected ? ' is-selected' : ''}`}
            data-context-type="session"
            data-context-id={session.id}
            data-context-label={title}
            data-session-id={session.id}
            data-host-id={node.hostId}
            data-project-id={projectId}
            data-workspace-key={node.workspaceKey}
            data-activity-at={normalizeTimestamp(session.updatedAt) ?? undefined}
            data-live-owner={normalized.liveOwner ?? undefined}
            data-external-busy={externalActive ? 'true' : 'false'}
            aria-current={isSelected ? 'true' : undefined}
            title={[
              t('workspace.hierarchy.nativeSession', {
                host: hostName,
                project: node.name,
                session: title,
              }),
              session.cwd || node.cwd,
            ]
              .filter(Boolean)
              .join('\n')}
            onClick={() => onSelectSession?.(node.hostId, session.id)}
            onDoubleClick={(event) => {
              event.preventDefault();
              openInNewTab();
            }}
            onMouseDown={(event) => {
              if (event.button === 1) event.preventDefault();
            }}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.preventDefault();
                openInNewTab();
              }
            }}
          >
            <span className="paseo-session-row__headline">
              {showStatusDot ? (
                <span
                  className={`paseo-session-row__status paseo-session-row__status--${mark}`}
                  title={markLabel}
                  aria-label={markLabel}
                  role="img"
                />
              ) : null}
              <span className="paseo-session-row__title">{title}</span>
              {isUnread ? (
                <span
                  className="unread-dot paseo-session-row__unread"
                  title={t('common.label.unread')}
                  aria-label={t('common.label.unread')}
                />
              ) : null}
            </span>
            <span className="paseo-session-row__meta">
              {(() => {
                const chain = session.turnLinkGroupId ? chainMap.get(session.turnLinkGroupId) : undefined;
                if (chain && chain.providers.length > 1) {
                  return (
                    <span className="rail-chain-icons" title={t('handoff.foldedCount', { count: chain.providers.length })}>
                      {chain.providers.map((p) => <AgentProviderBadge key={p} provider={p} compact />)}
                    </span>
                  );
                }
                return <AgentProviderBadge session={session} compact className="paseo-session-row__provider" />;
              })()}
              {externalActive ? (
                <span
                  className="paseo-session-row__owner"
                  title={t('rail.session.externalRunning')}
                >
                  {t('rail.session.externalShort')}
                </span>
              ) : null}
              <SessionDelegationBadge
                count={session.delegationCount}
                activeCount={session.activeDelegationCount}
              />
              {session.heartbeatActive === true ? (
                <span
                  className="paseo-heartbeat-dot"
                  title={t('rail.session.heartbeatActive')}
                  aria-label={t('rail.session.heartbeatActive')}
                  role="img"
                />
              ) : null}
              {(session.waitingCount ?? 0) > 0 ? (
                <span
                  className="paseo-badge paseo-badge--waiting"
                  title={t('rail.session.waitingCount', { count: session.waitingCount ?? 0 })}
                  aria-label={t('rail.session.waitingCount', { count: session.waitingCount ?? 0 })}
                >
                  {session.waitingCount}
                </span>
              ) : null}
              <span
                className="paseo-session-row__time"
                title={formatAbsoluteTimestamp(session.updatedAt)}
              >
                {formatRelative(session.updatedAt)}
              </span>
            </span>
            {visibleTags.length > 0 ? (
              <span className="session-tags" aria-label={tags.join(', ')}>
                {visibleTags.map((tag) => (
                  <span
                    key={tag}
                    className={`session-tag session-tag--tone-${tagToneIndex(tag)}`}
                    title={tag}
                  >
                    {tag}
                  </span>
                ))}
                {hiddenTagCount > 0 ? (
                  <span className="session-tag session-tag--more">
                    +{hiddenTagCount}
                  </span>
                ) : null}
              </span>
            ) : null}
          </button>
        );
      })}
      {remaining > 0 ? (
        <button
          type="button"
          className="paseo-workspace-sessions__more"
          data-workspace-more={node.workspaceKey}
          onClick={onShowMore}
        >
          {t('rail.workspace.showMoreSessions', { count: remaining })}
        </button>
      ) : null}
    </div>
  );
}

export function PaseoHostTree({
  hostNodes,
  logicalProjects = [],
  workspaces = [],
  taskWorkspaces = [],
  sessionIndex,
  expandedTasks,
  sidebarGrouping = 'by-host',
  selectedWorkspaceKey,
  selectedHostId = null,
  selectedSessionId = null,
  archivedView = false,
  unread = new Set(),
  collapsedHosts,
  expandedUnmanaged,
  expandedWorkspaces,
  ignoredWorkspaceWarnings = new Set(),
  onToggleHost,
  onToggleUnmanaged,
  onToggleWorkspace,
  onToggleTask,
  onSelectWorkspace,
  onSelectSession,
  onSelectTaskWorkspace,
  onSelectTaskSession,
  onNewSessionForTaskWorkspace,
  onOpenSessionInNewTab,
  onAddWorkspace,
  onNewSessionForWorkspace,
  onManageWorkspace,
  onToggleWorkspaceWarning,
  onToggleWorkspacePin,
  onRequestArchiveWorkspace,
  onOpenSettings,
  hostWarnings = [], onRetryHost, onRetryAllWarnings,
  showSubtasks = true,
  flattenUnmanaged = false,
  hideAddWorkspace = false,
}: PaseoHostTreeProps) {
  const { t } = useT();
  const [visibleLimits, setVisibleLimits] = useState<Record<string, number>>({});
  const [verifyingWorkspaceIds, setVerifyingWorkspaceIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [globalVerifyingIds, setGlobalVerifyingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  useEffect(() => subscribeVerifyingWorkspaces(setGlobalVerifyingIds), []);
  const [verifyErrors, setVerifyErrors] = useState<Record<string, string>>({});
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() =>
    loadCollapsedSet(COLLAPSED_PROJECTS_KEY),
  );
  const [unmanagedAllExpanded, setUnmanagedAllExpanded] = useState(false);
  const [hiddenUnmanaged, setHiddenUnmanaged] = useState<Set<string>>(() =>
    loadHiddenUnmanagedDirs(),
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setHiddenUnmanaged(loadHiddenUnmanagedDirs());
    window.addEventListener(HIDDEN_UNMANAGED_DIRS_EVENT, sync);
    return () => window.removeEventListener(HIDDEN_UNMANAGED_DIRS_EVENT, sync);
  }, []);

  const handleHideUnmanaged = (node: PaseoWorkspaceNode) => {
    setHiddenUnmanaged(hideUnmanagedDir(node.hostId, node.cwd));
  };

  const verifyWorkspaceById = async (workspaceId: string) => {
    if (verifyingWorkspaceIds.has(workspaceId)) return;
    setVerifyingWorkspaceIds((current) => new Set(current).add(workspaceId));
    setVerifyErrors((current) => {
      const next = { ...current };
      delete next[workspaceId];
      return next;
    });
    try {
      await verifyWorkspaceAndRefresh(workspaceId);
    } catch (cause) {
      setVerifyErrors((current) => ({
        ...current,
        [workspaceId]: localizedWorkspaceError(
          cause,
          t,
          'common.workspaceStatus.failedDetail',
        ),
      }));
    } finally {
      setVerifyingWorkspaceIds((current) => {
        const next = new Set(current);
        next.delete(workspaceId);
        return next;
      });
    }
  };

  const isWorkspaceExpanded = (wsKey: string): boolean => {
    if (expandedWorkspaces) return expandedWorkspaces.has(wsKey);
    return wsKey === selectedWorkspaceKey;
  };

  const showMoreFor = (wsKey: string) => {
    setVisibleLimits((current) => ({
      ...current,
      [wsKey]: (current[wsKey] ?? INLINE_SESSION_PAGE_SIZE) + INLINE_SESSION_PAGE_SIZE,
    }));
  };

  const taskMatch = useMemo(
    () =>
      showSubtasks && taskWorkspaces.length > 0
        ? matchTaskWorkspacesToHostNodes(taskWorkspaces, hostNodes, workspaces, sessionIndex)
        : null,
    [showSubtasks, taskWorkspaces, hostNodes, workspaces, sessionIndex],
  );

  const renderWorkspaceNode = (
    ws: PaseoWorkspaceNode,
    unmanaged: boolean,
    host: PaseoHostNode['host'],
    showHostBadge: boolean,
    flattenedProjectId: string | null = null,
  ) => {
    const childTasks = taskMatch?.byWorkspaceKey.get(ws.workspaceKey) ?? [];
    const boundKeys =
      childTasks.length > 0
        ? buildBoundSessionKeySet(childTasks, sessionIndex)
        : null;
    const unboundSessions = boundKeys
      ? ws.sessions.filter((session) => !isSessionBoundToAnyTask(ws.hostId, session, boundKeys))
      : undefined;

    return (
      <WorkspaceTreeRow
        key={ws.workspaceKey}
        ws={ws}
        unmanaged={unmanaged}
        host={host}
        showHostBadge={showHostBadge}
        flattenedProjectId={flattenedProjectId}
        selected={ws.workspaceKey === selectedWorkspaceKey}
        expanded={isWorkspaceExpanded(ws.workspaceKey)}
        verifying={Boolean(
          ws.workspaceId &&
            (verifyingWorkspaceIds.has(ws.workspaceId) ||
              globalVerifyingIds.has(ws.workspaceId)),
        )}
        verifyError={ws.workspaceId ? verifyErrors[ws.workspaceId] : undefined}
        ignoredWorkspaceWarnings={ignoredWorkspaceWarnings}
        onToggleWorkspace={onToggleWorkspace}
        onSelectWorkspace={onSelectWorkspace}
        onNewSessionForWorkspace={onNewSessionForWorkspace}
        onManageWorkspace={onManageWorkspace}
        onHideUnmanagedWorkspace={unmanaged ? handleHideUnmanaged : undefined}
        onToggleWorkspaceWarning={onToggleWorkspaceWarning}
        onToggleWorkspacePin={onToggleWorkspacePin}
        onRequestArchiveWorkspace={onRequestArchiveWorkspace}
        onVerifyWorkspace={(workspaceId) => void verifyWorkspaceById(workspaceId)}
        onVerifyingChange={(id, active) =>
          setVerifyingWorkspaceIds((current) => {
            const next = new Set(current);
            if (active) next.add(id);
            else next.delete(id);
            return next;
          })
        }
        onOpenSettings={onOpenSettings}
        renderSessions={() => (
          <>
            {childTasks.length > 0 ? (
              <TaskWorkspaceList
                listKey={ws.workspaceKey}
                items={childTasks}
                hostName={host.name}
                projectName={ws.name}
                selectedWorkspaceKey={selectedWorkspaceKey}
                selectedHostId={selectedHostId}
                selectedSessionId={selectedSessionId}
                sessionIndex={sessionIndex}
                expandedTasks={expandedTasks}
                includeArchivedSessions={archivedView}
                onToggleTask={onToggleTask}
                onSelectTaskWorkspace={onSelectTaskWorkspace}
                onSelectTaskSession={onSelectTaskSession}
                onNewSessionForTaskWorkspace={onNewSessionForTaskWorkspace}
              />
            ) : null}
            <WorkspaceSessionsList
              node={ws}
              hostName={host.name}
              sessionsOverride={unboundSessions}
              suppressEmpty={childTasks.length > 0}
              selectedHostId={selectedHostId}
              selectedSessionId={selectedSessionId}
              archivedView={archivedView}
              unread={unread}
              visibleLimit={visibleLimits[ws.workspaceKey] ?? INLINE_SESSION_PAGE_SIZE}
              onShowMore={() => showMoreFor(ws.workspaceKey)}
              onSelectSession={onSelectSession}
              onOpenSessionInNewTab={onOpenSessionInNewTab}
            />
          </>
        )}
      />
    );
  };

  if (sidebarGrouping === 'by-project') {
    const rawModel = buildProjectFirstGroups(hostNodes, logicalProjects);
    const visibleUnmanaged = rawModel.unmanaged.filter(
      ({ node, host }) => !isUnmanagedDirHidden(hiddenUnmanaged, host.id, node.cwd),
    );
    const hiddenCount = rawModel.unmanaged.length - visibleUnmanaged.length;
    const model = { ...rawModel, unmanaged: visibleUnmanaged };
    return (
      <ProjectFirstWorkspaceTree
        model={model}
        collapsedProjects={collapsedProjects}
        unmanagedExpanded={unmanagedAllExpanded}
        hiddenUnmanagedCount={hiddenCount}
        onToggleProject={(projectId) => {
          setCollapsedProjects((current) => {
            const next = toggled(current, projectId);
            saveCollapsedSet(COLLAPSED_PROJECTS_KEY, next);
            return next;
          });
        }}
        onToggleUnmanaged={() => setUnmanagedAllExpanded((current) => !current)}
        onRestoreHiddenUnmanaged={() => setHiddenUnmanaged(restoreHiddenUnmanagedDirs())}
        renderWorkspace={renderWorkspaceNode}
      />
    );
  }

  const unmanagedHint = t('rail.host.unmanagedHint');

  return (
    <div
      className="paseo-tree paseo-tree--by-host"
      role="tree"
      data-sidebar-grouping="by-host"
      aria-label={t('rail.title.workspaces')}
    >
      {hostNodes.map((hostNode) => {
        const { host, workspaces, unmanaged } = hostNode;
        const hostCollapsed = collapsedHosts.has(host.id);
        const unmanagedOpen = expandedUnmanaged.has(host.id);
        const hostWarning = hostWarnings.find((entry) => entry.hostId === host.id);
        const activeWorkspaces = sortWorkspaceNodesWithPins(
          workspaces.filter((ws) => ws.archived !== true),
        );
        const visibleUnmanaged = unmanaged.filter(
          (dir) => !isUnmanagedDirHidden(hiddenUnmanaged, host.id, dir.cwd),
        );
        const hiddenHostUnmanagedCount = unmanaged.length - visibleUnmanaged.length;
        const flatUnmanaged = flattenUnmanaged
          ? visibleUnmanaged.filter(
              (dir) => visibleWorkspaceSessions(dir.sessions, archivedView).length > 0,
            )
          : [];
        const flatRows = flattenUnmanaged
          ? sortWorkspaceNodesWithPins([...activeWorkspaces, ...flatUnmanaged])
          : activeWorkspaces;
        const unmanagedKeys = new Set(flatUnmanaged.map((dir) => dir.workspaceKey));

        return (
          <section
            className="paseo-host"
            key={host.id}
            data-host-id={host.id}
            role="treeitem"
            aria-expanded={!hostCollapsed}
          >
            <div className="paseo-host__head">
              <button
                type="button"
                className="paseo-host__toggle"
                aria-expanded={!hostCollapsed}
                title={host.name}
                onClick={() => onToggleHost(host.id)}
              >
                {hostCollapsed ? (
                  <ChevronRight size={12} aria-hidden="true" />
                ) : (
                  <ChevronDown size={12} aria-hidden="true" />
                )}
                <HostStatusDot status={host.status} hostName={host.name} />
                <span className="paseo-host__name">{host.name}</span>
              </button>
              {hostWarning ? <HostWarningPopover warning={hostWarning} onRetryHost={onRetryHost} onRetryAll={onRetryAllWarnings} placement="right" /> : null}
              {hideAddWorkspace ? null : <IconButton
                className="paseo-host__add"
                icon={FolderPlus}
                iconSize={13}
                label={t('rail.host.addWorkspace', { name: host.name })}
                onClick={() => onAddWorkspace(host)}
              />}
            </div>

            {!hostCollapsed ? (
              <div className="paseo-workspaces" role="group">
                {flatRows.length === 0 &&
                (flattenUnmanaged || (visibleUnmanaged.length === 0 &&
                hiddenHostUnmanagedCount === 0)) ? (
                  <div className="paseo-host__empty">
                    {t('rail.host.noWorkspaces')}
                  </div>
                ) : null}

                {flatRows.map((ws) =>
                  renderWorkspaceNode(ws, unmanagedKeys.has(ws.workspaceKey), host, false),
                )}

                {taskMatch
                  ? [...taskMatch.orphansByProjectKey.entries()]
                      .filter(([key, list]) => list.length > 0 && key.startsWith(`${host.id}::`))
                      .map(([projectKey, list]) => {
                        const cwd = list[0]?.projectCwd ?? '';
                        const label = cwd.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean).at(-1) || cwd;
                        return (
                          <TaskWorkspaceList
                            key={projectKey}
                            listKey={projectKey}
                            items={list}
                            hostName={host.name}
                            projectName={label}
                            selectedWorkspaceKey={selectedWorkspaceKey}
                            selectedHostId={selectedHostId}
                            selectedSessionId={selectedSessionId}
                            sessionIndex={sessionIndex}
                            expandedTasks={expandedTasks}
                            includeArchivedSessions={archivedView}
                            orphanLabel={label}
                            orphanCwd={cwd}
                            onToggleTask={onToggleTask}
                            onSelectTaskWorkspace={onSelectTaskWorkspace}
                            onSelectTaskSession={onSelectTaskSession}
                            onNewSessionForTaskWorkspace={onNewSessionForTaskWorkspace}
                          />
                        );
                      })
                  : null}

                {!flattenUnmanaged && (visibleUnmanaged.length > 0 || hiddenHostUnmanagedCount > 0) ? (
                  <div className="paseo-unmanaged" data-unmanaged-host={host.id}>
                    {visibleUnmanaged.length > 0 ? (
                      <>
                        <button
                          type="button"
                          className="paseo-unmanaged__toggle"
                          aria-expanded={unmanagedOpen}
                          data-unmanaged-toggle={host.id}
                          title={unmanagedHint}
                          onClick={() => onToggleUnmanaged(host.id)}
                        >
                          {unmanagedOpen ? (
                            <ChevronDown size={11} aria-hidden="true" />
                          ) : (
                            <ChevronRight size={11} aria-hidden="true" />
                          )}
                          <span>
                            {t('rail.host.unmanaged', { count: visibleUnmanaged.length })}
                          </span>
                        </button>

                        {unmanagedOpen ? (
                          <div className="paseo-unmanaged__list" role="group">
                            <div className="paseo-unmanaged__hint">{unmanagedHint}</div>
                            {visibleUnmanaged.map((dir) => renderWorkspaceNode(dir, true, host, false))}
                            {hiddenHostUnmanagedCount > 0 ? (
                              <button
                                type="button"
                                className="paseo-unmanaged__restore"
                                data-unmanaged-restore={host.id}
                                onClick={() =>
                                  setHiddenUnmanaged(restoreHiddenUnmanagedDirs(host.id))
                                }
                              >
                                {t('rail.host.unmanagedRestoreHidden', {
                                  count: hiddenHostUnmanagedCount,
                                })}
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <button
                        type="button"
                        className="paseo-unmanaged__restore"
                        data-unmanaged-restore={host.id}
                        onClick={() =>
                          setHiddenUnmanaged(restoreHiddenUnmanagedDirs(host.id))
                        }
                      >
                        {t('rail.host.unmanagedRestoreHidden', {
                          count: hiddenHostUnmanagedCount,
                        })}
                      </button>
                    )}
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
