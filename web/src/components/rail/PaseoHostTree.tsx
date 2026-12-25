import { useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  MessagesSquare,
  Pin,
  Plus,
  ShieldCheck,
} from 'lucide-react';
import type { Host, SessionSummary } from '../../lib/api';
import { swarmLiveActiveCount } from '../../lib/agySwarmModel';
import {
  formatAbsoluteTimestamp,
  formatRelative,
  normalizeTimestamp,
} from '../../lib/format';
import type { PaseoHostNode, PaseoWorkspaceNode } from '../../lib/projectGroups';
import {
  normalizeSessionOwnership,
} from '../../lib/readonlySession';
import { resolveSessionMark } from '../../lib/sessionStatus';
import { sanitizeSessionDisplayTitle } from '../../lib/sessionTitle';
import { IconButton, StatusDot } from '../ui';
import { SessionDelegationBadge } from '../SessionDelegationBadge';
import {
  AgentProviderBadge,
  resolveAgentProvider,
  tagToneIndex,
} from '../AgentProviderBadge';
import { useT } from '../../i18n/store';
import { workspaceWarningKey } from '../../lib/workspaceWarningPrefs';
import { describeWorkspaceVerificationSnapshot, localizedWorkspaceError } from '../../lib/workspaceVerification';
import { verifyWorkspaceAndRefresh } from '../../lib/workspaceState';
import { partitionWorkspaceNodes } from '../../lib/standaloneWorkspaces';
import { WorkspaceDirectoryPreview } from './WorkspaceDirectoryPreview';
import { NoProjectWorkspaceGroup } from './NoProjectWorkspaceGroup';

export const INLINE_SESSION_PAGE_SIZE = 15;

export interface PaseoHostTreeProps {
  hostNodes: readonly PaseoHostNode[];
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
  onSelectWorkspace: (node: PaseoWorkspaceNode) => void;
  onSelectSession?: (hostId: string, sessionId: string) => void;
  onOpenSessionInNewTab?: (
    hostId: string,
    sessionId: string,
    workspaceKey: string,
  ) => void;
  onAddWorkspace: (host: Host) => void;
  onNewSessionForWorkspace: (node: PaseoWorkspaceNode) => void;
  onManageWorkspace?: (node: PaseoWorkspaceNode) => void;
  onToggleWorkspaceWarning?: (node: PaseoWorkspaceNode, ignored: boolean) => void;
  onCreateStandaloneWorkspace?: (hostId: string) => void;
  onToggleWorkspacePin?: (node: PaseoWorkspaceNode, pinned: boolean) => void;
  onRequestArchiveWorkspace?: (node: PaseoWorkspaceNode) => void;
  onOpenSettings?: () => void;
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

function WorkspaceBadges({
  node,
  selected,
}: {
  node: PaseoWorkspaceNode;
  selected: boolean;
}) {
  const { t } = useT();
  const { runningCount, waitingCount, approvalCount, unreadCount, sessionCount, heartbeatActive } = node.status;
  const swarmActiveCount = node.sessions.reduce(
    (sum, session) => sum + swarmLiveActiveCount(session.swarmSummary, normalizeSessionOwnership(session).status),
    0,
  );
  const delegationActiveCount = node.sessions.reduce(
    (sum, session) => sum + Math.max(0, session.activeDelegationCount ?? 0),
    0,
  );

  return (
    <span className="paseo-workspace__badges">
      {swarmActiveCount > 0 ? (
        <span
          className="paseo-badge paseo-badge--swarm"
          title={t('swarm.badge.workspaceActive', { count: swarmActiveCount })}
          aria-label={t('swarm.badge.workspaceActive', { count: swarmActiveCount })}
        >
          {swarmActiveCount}
        </span>
      ) : null}
      {delegationActiveCount > 0 ? (
        <span
          className="paseo-badge paseo-badge--delegation"
          title={t('rail.workspace.activeDelegations', {
            count: delegationActiveCount,
          })}
          aria-label={t('rail.workspace.activeDelegations', {
            count: delegationActiveCount,
          })}
        >
          {delegationActiveCount}
        </span>
      ) : null}
      {heartbeatActive ? (
        <span
          className="paseo-heartbeat-dot"
          title={t('rail.workspace.heartbeatActive')}
          aria-label={t('rail.workspace.heartbeatActive')}
          role="img"
        />
      ) : null}
      {waitingCount > 0 ? (
        <span
          className="paseo-badge paseo-badge--waiting"
          title={t('rail.workspace.waitingBadge', { count: waitingCount })}
          aria-label={t('rail.workspace.waitingBadge', { count: waitingCount })}
        >
          {waitingCount}
        </span>
      ) : null}
      {runningCount > 0 ? (
        <span
          className="paseo-badge paseo-badge--running"
          title={t('rail.workspace.runningBadge', { count: runningCount })}
          aria-label={t('rail.workspace.runningBadge', { count: runningCount })}
        >
          {runningCount}
        </span>
      ) : null}
      {approvalCount > 0 ? (
        <span
          className="paseo-badge paseo-badge--approval"
          title={t('rail.workspace.approvalBadge', { count: approvalCount })}
          aria-label={t('rail.workspace.approvalBadge', { count: approvalCount })}
        >
          {approvalCount}
        </span>
      ) : null}
      {unreadCount > 0 && !selected ? (
        <span
          className="paseo-badge paseo-badge--unread"
          title={t('rail.workspace.unreadBadge', { count: unreadCount })}
          aria-label={t('rail.workspace.unreadBadge', { count: unreadCount })}
        />
      ) : null}
      {sessionCount > 0 ? (
        <span
          className="paseo-workspace__count"
          title={t('rail.workspace.sessionsCount', { count: sessionCount })}
          aria-label={t('rail.workspace.sessionsCount', { count: sessionCount })}
        >
          <MessagesSquare size={12} aria-hidden="true" />
          {sessionCount}
        </span>
      ) : null}
    </span>
  );
}

function WorkspaceSessionsList({
  node,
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
  const sessions = visibleWorkspaceSessions(node.sessions, archivedView);
  const projectId = node.logicalProjectId ?? node.workspaceId ?? node.workspaceKey;

  if (sessions.length === 0) {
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

  const shown = sessions.slice(0, visibleLimit);
  const remaining = Math.max(0, sessions.length - shown.length);

  return (
    <div
      className="paseo-workspace-sessions"
      role="group"
      data-workspace-sessions={node.workspaceKey}
    >
      {shown.map((session) => {
        const key = `${node.hostId}:${session.id}`;
        const isSelected =
          node.hostId === selectedHostId && session.id === selectedSessionId;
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
            title={title}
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
              <AgentProviderBadge
                session={session}
                compact
                className="paseo-session-row__provider"
              />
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
  onSelectWorkspace,
  onSelectSession,
  onOpenSessionInNewTab,
  onAddWorkspace,
  onNewSessionForWorkspace,
  onManageWorkspace,
  onToggleWorkspaceWarning,
  onCreateStandaloneWorkspace,
  onToggleWorkspacePin,
  onRequestArchiveWorkspace,
  onOpenSettings,
}: PaseoHostTreeProps) {
  const { t } = useT();
  const [visibleLimits, setVisibleLimits] = useState<Record<string, number>>({});
  const [verifyingWorkspaceIds, setVerifyingWorkspaceIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [verifyErrors, setVerifyErrors] = useState<Record<string, string>>({});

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

  const renderWorkspaceNode = (
    ws: PaseoWorkspaceNode,
    unmanaged: boolean,
    host: PaseoHostNode['host'],
  ) => {
    const selected = ws.workspaceKey === selectedWorkspaceKey;
    const expanded = isWorkspaceExpanded(ws.workspaceKey);
    const Icon = unmanaged ? FolderOpen : ws.kind === 'worktree' ? GitBranch : Folder;
    const tooltip = ws.cwd
      ? `${ws.name}\n${host.name}\n${ws.cwd}`
      : `${ws.name}\n${host.name}`;
    const projectId = ws.logicalProjectId ?? ws.workspaceId ?? ws.workspaceKey;
    const warningKey = workspaceWarningKey(ws.hostId, ws.workspaceId);
    const warningIgnored = Boolean(
      warningKey && ignoredWorkspaceWarnings.has(warningKey),
    );
    const verifying = Boolean(
      ws.workspaceId && verifyingWorkspaceIds.has(ws.workspaceId),
    );
    const rawState =
      ws.verification?.context?.state ??
      ws.verification?.state ??
      (unmanaged ? 'verified' : 'unverified');
    const verificationView = describeWorkspaceVerificationSnapshot(
      verifying ? 'verifying' : rawState,
      ws.verification?.context ?? null,
      t,
      host.name,
    );
    const unverified = !unmanaged && verificationView.state !== 'verified';
    const unverifiedTooltip = verificationView.detail ?? verificationView.label;

    return (
      <div
        key={ws.workspaceKey}
        className={`paseo-workspace-node${expanded ? ' is-expanded' : ''}`}
        role="treeitem"
        aria-expanded={expanded}
      >
        <div
          className={`paseo-workspace${unmanaged ? ' paseo-workspace--unmanaged' : ''}${
            selected ? ' is-selected' : ''
          }`}
          data-workspace-key={ws.workspaceKey}
          data-managed={unmanaged ? 'false' : 'true'}
          data-standalone={ws.logicalProjectId === null ? 'true' : undefined}
          data-pinned={ws.pinned ? 'true' : undefined}
          data-workspace-kind={!unmanaged ? ws.kind ?? 'checkout' : undefined}
          data-context-type="project"
          data-project-id={projectId}
          data-host-id={ws.hostId}
          data-workspace-host={host.id}
          data-workspace-verification-state={verificationView.state}
          data-cwd={ws.cwd ?? ''}
        >
          <button
            type="button"
            className="paseo-workspace__chevron"
            aria-expanded={expanded}
            aria-label={
              expanded
                ? t('rail.workspace.collapseSessions', { name: ws.name })
                : t('rail.workspace.expandSessions', { name: ws.name })
            }
            data-workspace-toggle={ws.workspaceKey}
            onClick={(event) => {
              event.stopPropagation();
              onToggleWorkspace?.(ws.workspaceKey);
            }}
          >
            {expanded ? (
              <ChevronDown size={11} aria-hidden="true" />
            ) : (
              <ChevronRight size={11} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className="paseo-workspace__main"
            aria-current={selected ? 'true' : undefined}
            title={tooltip}
            onClick={() => onSelectWorkspace(ws)}
          >
            <Icon size={unmanaged ? 12 : 13} aria-hidden="true" />
            {ws.pinned ? (
              <span className="ws-pin-badge" title={t('workspace.noProject.pinnedBadge')}>
                <Pin size={11} aria-hidden="true" />
              </span>
            ) : null}
            <span className="paseo-workspace__copy">
              <span className="paseo-workspace__name">{ws.name}</span>
              <span
                className="paseo-workspace__host"
                data-workspace-host-badge={host.id}
                title={host.name}
              >
                {host.name}
              </span>
              {!unmanaged && ws.branch ? (
                <span className="paseo-workspace__branch" title={ws.branch}>
                  {ws.branch}
                </span>
              ) : null}
            </span>
            {unverified && !warningIgnored ? (
              <span
                className="paseo-workspace__warning"
                title={unverifiedTooltip}
                aria-label={unverifiedTooltip}
              >
                <AlertTriangle size={11} aria-hidden="true" />
              </span>
            ) : null}
            <WorkspaceBadges node={ws} selected={selected} />
          </button>
          {unmanaged ? (
            ws.cwd && onManageWorkspace ? (
              <button
                type="button"
                className="paseo-workspace__adopt"
                title={t('rail.workspace.manageTitle', { name: ws.name })}
                aria-label={t('rail.workspace.manageTitle', { name: ws.name })}
                onClick={() => onManageWorkspace(ws)}
              >
                {t('rail.workspace.manage')}
              </button>
            ) : null
          ) : (
            <>
              {unverified && verificationView.canVerify && ws.workspaceId ? (
                <IconButton
                  className="paseo-workspace__new paseo-workspace__verify"
                  icon={ShieldCheck}
                  iconSize={12}
                  label={t('common.workspacePreview.verifyAction')}
                  data-workspace-verify={ws.workspaceId}
                  disabled={verifying}
                  onClick={() => void verifyWorkspaceById(ws.workspaceId!)}
                />
              ) : null}
              {ws.workspaceId && onToggleWorkspacePin ? (
                <IconButton
                  icon={Pin}
                  iconSize={11}
                  label={ws.pinned ? t('workspace.noProject.unpin') : t('workspace.noProject.pin')}
                  data-workspace-pin={ws.workspaceId}
                  onClick={() => onToggleWorkspacePin(ws, !ws.pinned)}
                />
              ) : null}
              {ws.workspaceId && onRequestArchiveWorkspace ? (
                <IconButton
                  icon={Archive}
                  iconSize={11}
                  label={t('workspace.noProject.archive')}
                  data-workspace-archive={ws.workspaceId}
                  onClick={() => onRequestArchiveWorkspace(ws)}
                />
              ) : null}
              <IconButton
                className="paseo-workspace__new"
                icon={Plus}
                iconSize={12}
                label={t('rail.workspace.newSession', { name: ws.name })}
                onClick={() => onNewSessionForWorkspace(ws)}
              />
            </>
          )}
        </div>
        {ws.workspaceId && verifyErrors[ws.workspaceId] ? (
          <div className="paseo-workspace__verify-error" role="alert">
            {verifyErrors[ws.workspaceId]}
          </div>
        ) : null}

        {expanded && unverified && ws.workspaceId ? (
          <WorkspaceDirectoryPreview
            workspaceId={ws.workspaceId}
            hostId={ws.hostId}
            hostName={host.name}
            cwd={ws.cwd ?? ''}
            compact
            verificationState={rawState}
            verificationContext={ws.verification?.context ?? null}
            warningIgnored={warningIgnored}
            onToggleWarning={(ignored) =>
              onToggleWorkspaceWarning?.(ws, ignored)
            }
            onOpenSettings={onOpenSettings}
            onVerifyingChange={(id, active) =>
              setVerifyingWorkspaceIds((current) => {
                const next = new Set(current);
                if (active) next.add(id);
                else next.delete(id);
                return next;
              })
            }
          />
        ) : null}

        {expanded ? (
          <WorkspaceSessionsList
            node={ws}
            selectedHostId={selectedHostId}
            selectedSessionId={selectedSessionId}
            archivedView={archivedView}
            unread={unread}
            visibleLimit={visibleLimits[ws.workspaceKey] ?? INLINE_SESSION_PAGE_SIZE}
            onShowMore={() => showMoreFor(ws.workspaceKey)}
            onSelectSession={onSelectSession}
            onOpenSessionInNewTab={onOpenSessionInNewTab}
          />
        ) : null}
      </div>
    );
  };

  return (
    <div className="paseo-tree" role="tree" aria-label={t('rail.title.workspaces')}>
      {hostNodes.map((hostNode) => {
        const { host, workspaces, unmanaged } = hostNode;
        const hostCollapsed = collapsedHosts.has(host.id);
        const unmanagedOpen = expandedUnmanaged.has(host.id);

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
                <StatusDot status={host.status} />
                <span className="paseo-host__name">{host.name}</span>
              </button>
              <IconButton
                className="paseo-host__add"
                icon={FolderPlus}
                iconSize={13}
                label={t('rail.host.addWorkspace', { name: host.name })}
                onClick={() => onAddWorkspace(host)}
              />
            </div>

            {!hostCollapsed ? (
              <div className="paseo-workspaces" role="group">
                {(() => {
                  const { projectWorkspaces, standaloneWorkspaces } = partitionWorkspaceNodes(workspaces);
                  return (
                    <>
                      {projectWorkspaces.length === 0 &&
                      standaloneWorkspaces.length === 0 &&
                      unmanaged.length === 0 ? (
                        <div className="paseo-host__empty">
                          {t('rail.host.noWorkspaces')}
                        </div>
                      ) : null}

                      {projectWorkspaces.map((ws) => renderWorkspaceNode(ws, false, host))}

                      <NoProjectWorkspaceGroup
                        hostId={host.id}
                        items={standaloneWorkspaces}
                        selectedWorkspaceKey={selectedWorkspaceKey}
                        renderItem={(ws) => renderWorkspaceNode(ws, false, host)}
                        onSelectWorkspace={onSelectWorkspace}
                        onNewSessionForWorkspace={onNewSessionForWorkspace}
                        onCreateStandalone={onCreateStandaloneWorkspace}
                        onTogglePin={onToggleWorkspacePin}
                        onRequestArchive={onRequestArchiveWorkspace}
                      />
                    </>
                  );
                })()}

                {unmanaged.length > 0 ? (
                  <div className="paseo-unmanaged" data-unmanaged-host={host.id}>
                    <button
                      type="button"
                      className="paseo-unmanaged__toggle"
                      aria-expanded={unmanagedOpen}
                      data-unmanaged-toggle={host.id}
                      onClick={() => onToggleUnmanaged(host.id)}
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
                      <div className="paseo-unmanaged__list" role="group">
                        {unmanaged.map((dir) => renderWorkspaceNode(dir, true, host))}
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
  );
}
