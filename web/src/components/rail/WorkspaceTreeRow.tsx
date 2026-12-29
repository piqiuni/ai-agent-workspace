import type { ReactNode } from 'react';
import {
  AlertTriangle,
  Archive,
  ChevronDown,
  ChevronRight,
  EyeOff,
  Folder,
  FolderOpen,
  GitBranch,
  Pin,
  Plus,
  Settings,
  ShieldCheck,
} from 'lucide-react';
import type { Host } from '../../lib/api';
import { swarmLiveActiveCount } from '../../lib/agySwarmModel';
import type { PaseoWorkspaceNode } from '../../lib/projectGroups';
import { normalizeSessionOwnership } from '../../lib/readonlySession';
import { workspaceWarningKey } from '../../lib/workspaceWarningPrefs';
import { describeWorkspaceVerificationSnapshot } from '../../lib/workspaceVerification';
import { IconButton } from '../ui';
import { useT } from '../../i18n/store';
import { HostBadge } from './HostBadge';

export function WorkspaceBadges({
  node,
  selected,
}: {
  node: PaseoWorkspaceNode;
  selected: boolean;
}) {
  const { t } = useT();
  const { runningCount, waitingCount, approvalCount, unreadCount, sessionCount, heartbeatActive } =
    node.status;
  const swarmActiveCount = node.sessions.reduce(
    (sum, session) =>
      sum + swarmLiveActiveCount(session.swarmSummary, normalizeSessionOwnership(session).status),
    0,
  );
  const delegationActiveCount = node.sessions.reduce(
    (sum, session) => sum + Math.max(0, session.activeDelegationCount ?? 0),
    0,
  );

  const primaryStatusBadge =
    approvalCount > 0 ? (
      <span
        className="paseo-badge paseo-badge--approval"
        title={t('rail.workspace.approvalBadge', { count: approvalCount })}
        aria-label={t('rail.workspace.approvalBadge', { count: approvalCount })}
      >
        {approvalCount}
      </span>
    ) : runningCount > 0 ? (
      <span
        className="paseo-badge paseo-badge--running"
        title={t('rail.workspace.runningBadge', { count: runningCount })}
        aria-label={t('rail.workspace.runningBadge', { count: runningCount })}
      >
        {runningCount}
      </span>
    ) : waitingCount > 0 ? (
      <span
        className="paseo-badge paseo-badge--waiting"
        title={t('rail.workspace.waitingBadge', { count: waitingCount })}
        aria-label={t('rail.workspace.waitingBadge', { count: waitingCount })}
      >
        {waitingCount}
      </span>
    ) : swarmActiveCount > 0 ? (
      <span
        className="paseo-badge paseo-badge--swarm"
        title={t('swarm.badge.workspaceActive', { count: swarmActiveCount })}
        aria-label={t('swarm.badge.workspaceActive', { count: swarmActiveCount })}
      >
        {swarmActiveCount}
      </span>
    ) : delegationActiveCount > 0 ? (
      <span
        className="paseo-badge paseo-badge--delegation"
        title={t('rail.workspace.activeDelegations', { count: delegationActiveCount })}
        aria-label={t('rail.workspace.activeDelegations', { count: delegationActiveCount })}
      >
        {delegationActiveCount}
      </span>
    ) : unreadCount > 0 && !selected ? (
      <span
        className="paseo-badge paseo-badge--unread"
        title={t('rail.workspace.unreadBadge', { count: unreadCount })}
        aria-label={t('rail.workspace.unreadBadge', { count: unreadCount })}
      />
    ) : heartbeatActive ? (
      <span
        className="paseo-heartbeat-dot"
        title={t('rail.workspace.heartbeatActive')}
        aria-label={t('rail.workspace.heartbeatActive')}
        role="img"
      />
    ) : null;

  return (
    <span className="paseo-workspace__badges">
      {primaryStatusBadge}
      {sessionCount > 0 ? (
        <span
          className="paseo-workspace__count"
          title={t('rail.workspace.sessionsCount', { count: sessionCount })}
          aria-label={t('rail.workspace.sessionsCount', { count: sessionCount })}
        >
          {sessionCount}
        </span>
      ) : null}
    </span>
  );
}

export interface WorkspaceTreeRowProps {
  ws: PaseoWorkspaceNode;
  unmanaged: boolean;
  host: Host;
  showHostBadge: boolean;
  flattenedProjectId?: string | null;
  selected: boolean;
  expanded: boolean;
  verifying: boolean;
  verifyError?: string;
  ignoredWorkspaceWarnings: ReadonlySet<string>;
  onToggleWorkspace?: (workspaceKey: string) => void;
  onSelectWorkspace: (node: PaseoWorkspaceNode) => void;
  onNewSessionForWorkspace: (node: PaseoWorkspaceNode) => void;
  onManageWorkspace?: (node: PaseoWorkspaceNode) => void;
  onHideUnmanagedWorkspace?: (node: PaseoWorkspaceNode) => void;
  onToggleWorkspaceWarning?: (node: PaseoWorkspaceNode, ignored: boolean) => void;
  onToggleWorkspacePin?: (node: PaseoWorkspaceNode, pinned: boolean) => void;
  onRequestArchiveWorkspace?: (node: PaseoWorkspaceNode) => void;
  onVerifyWorkspace: (workspaceId: string) => void;
  onVerifyingChange: (workspaceId: string, active: boolean) => void;
  onOpenSettings?: () => void;
  renderSessions: () => ReactNode;
}

export function WorkspaceTreeRow({
  ws,
  unmanaged,
  host,
  showHostBadge,
  flattenedProjectId = null,
  selected,
  expanded,
  verifying,
  verifyError,
  ignoredWorkspaceWarnings,
  onToggleWorkspace,
  onSelectWorkspace,
  onNewSessionForWorkspace,
  onManageWorkspace,
  onHideUnmanagedWorkspace,
  onToggleWorkspaceWarning,
  onToggleWorkspacePin,
  onRequestArchiveWorkspace,
  onVerifyWorkspace,
  onVerifyingChange,
  onOpenSettings,
  renderSessions,
}: WorkspaceTreeRowProps) {
  const { t } = useT();
  const Icon = unmanaged ? FolderOpen : ws.kind === 'worktree' ? GitBranch : Folder;
  const kindHint = unmanaged
    ? t('workspace.projectKind.unmanaged')
    : ws.kind === 'worktree'
      ? t('workspace.projectKind.worktree')
      : t('workspace.projectKind.checkout');
  const tooltip = [
    t('workspace.hierarchy.workspaceProject', {
      host: host.name,
      project: ws.name,
    }),
    kindHint,
    ws.cwd,
  ]
    .filter(Boolean)
    .join('\n');
  const projectId = ws.logicalProjectId ?? ws.workspaceId ?? ws.workspaceKey;
  const warningKey = workspaceWarningKey(ws.hostId, ws.workspaceId);
  const warningIgnored = Boolean(warningKey && ignoredWorkspaceWarnings.has(warningKey));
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
        data-flattened-project={flattenedProjectId ?? undefined}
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
            {unverified && !warningIgnored ? (
              <span
                role="img"
                className="paseo-workspace__warning"
                data-workspace-warning={ws.workspaceKey}
                title={unverifiedTooltip}
                aria-label={unverifiedTooltip}
              >
                <AlertTriangle size={11} aria-hidden="true" />
              </span>
            ) : null}
            {showHostBadge ? <HostBadge host={host} /> : null}
            {!unmanaged && ws.branch ? (
              <span className="paseo-workspace__branch" title={ws.branch}>
                {ws.branch}
              </span>
            ) : null}
          </span>
          <WorkspaceBadges node={ws} selected={selected} />
        </button>
        {unmanaged ? (
          <span className="paseo-workspace__unmanaged-actions">
            {ws.cwd && onManageWorkspace ? (
              <button
                type="button"
                className="paseo-workspace__adopt"
                data-unmanaged-manage={ws.workspaceKey}
                title={t('rail.workspace.manageTitle', { name: ws.name })}
                aria-label={t('rail.workspace.manageTitle', { name: ws.name })}
                onClick={() => onManageWorkspace(ws)}
              >
                {t('rail.workspace.manage')}
              </button>
            ) : null}
            {onHideUnmanagedWorkspace ? (
              <button
                type="button"
                className="paseo-workspace__hide"
                data-unmanaged-hide={ws.workspaceKey}
                title={t('rail.workspace.hideUnmanagedTitle', { name: ws.name })}
                aria-label={t('rail.workspace.hideUnmanagedTitle', { name: ws.name })}
                onClick={() => onHideUnmanagedWorkspace(ws)}
              >
                <EyeOff size={11} aria-hidden="true" />
                <span>{t('rail.workspace.hideUnmanaged')}</span>
              </button>
            ) : null}
          </span>
        ) : (
          <span className="paseo-workspace__actions">
            {unverified && verificationView.canVerify && ws.workspaceId ? (
              <IconButton
                className="paseo-workspace__new paseo-workspace__verify"
                icon={ShieldCheck}
                iconSize={12}
                label={t('common.workspacePreview.verifyAction')}
                data-workspace-verify={ws.workspaceId}
                disabled={verifying}
                onClick={() => onVerifyWorkspace(ws.workspaceId!)}
              />
            ) : null}
            {unverified && onToggleWorkspaceWarning ? (
              <IconButton
                className="paseo-workspace__action"
                icon={EyeOff}
                iconSize={11}
                label={
                  warningIgnored
                    ? t('common.workspacePreview.restoreWarning')
                    : t('common.workspacePreview.ignoreWarning')
                }
                data-workspace-warning-toggle={ws.workspaceKey}
                aria-pressed={warningIgnored}
                onClick={() => onToggleWorkspaceWarning(ws, !warningIgnored)}
              />
            ) : null}
            {unverified && onOpenSettings ? (
              <IconButton
                className="paseo-workspace__action"
                icon={Settings}
                iconSize={11}
                label={t('common.workspacePreview.openSettings')}
                data-workspace-open-settings={ws.workspaceKey}
                onClick={onOpenSettings}
              />
            ) : null}
            {ws.workspaceId && onToggleWorkspacePin ? (
              <IconButton
                className="paseo-workspace__action"
                icon={Pin}
                iconSize={11}
                label={ws.pinned ? t('workspace.noProject.unpin') : t('workspace.noProject.pin')}
                data-workspace-pin={ws.workspaceId}
                onClick={() => onToggleWorkspacePin(ws, !ws.pinned)}
              />
            ) : null}
            {ws.workspaceId && onRequestArchiveWorkspace ? (
              <IconButton
                className="paseo-workspace__action"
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
          </span>
        )}
      </div>
      {verifyError ? (
        <div className="paseo-workspace__verify-error" role="alert">
          {verifyError}
        </div>
      ) : null}
      {expanded ? renderSessions() : null}
    </div>
  );
}
