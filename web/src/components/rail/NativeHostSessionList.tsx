import * as React from 'react';
import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Plus } from 'lucide-react';
import type { Host, LogicalProject, SessionSummary, Workspace } from '../../lib/api';
import { formatAbsoluteTimestamp, formatRelative, normalizeTimestamp } from '../../lib/format';
import { normalizeSessionOwnership } from '../../lib/readonlySession';
import { resolveSessionMark } from '../../lib/sessionStatus';
import { sanitizeSessionDisplayTitle } from '../../lib/sessionTitle';
import type { SessionIndexHostWarning } from '../../lib/sessionIndexWarnings';
import { mergeManagedWorkspaces } from '../../lib/workspaceIdentity';
import { resolveWorkspaceKeyForSession } from '../../lib/workspaceTabs';
import { isSessionRowActive } from '../../lib/workspaceTabsReconcile';
import { AgentProviderBadge } from '../AgentProviderBadge';
import { HostStatusDot } from '../HostStatusDot';
import { IconButton } from '../ui';
import { HostWarningPopover } from './HostWarningPopover';
import { useT } from '../../i18n/store';

export const NATIVE_SESSION_PAGE_SIZE = 40;

export function folderName(cwd: string | null | undefined): string {
  if (!cwd) return '';
  const trimmed = cwd.trim().replace(/[\\/]+$/, '');
  if (!trimmed || /^[A-Za-z]:$/.test(trimmed)) return '';
  const last = trimmed.split(/[\\/]/).filter(Boolean).at(-1) ?? '';
  if (!last || last === '.' || last === '..' || /^[A-Za-z]:$/.test(last)) return '';
  return last;
}

export function visibleNativeHostSessions(
  sessions: readonly SessionSummary[],
  archivedView = false,
): SessionSummary[] {
  const byId = new Map<string, SessionSummary>();
  for (const session of sessions) {
    if (archivedView ? session.archived !== true : session.archived === true) continue;
    const prev = byId.get(session.id);
    if (!prev || (normalizeTimestamp(session.updatedAt) ?? 0) >= (normalizeTimestamp(prev.updatedAt) ?? 0)) {
      byId.set(session.id, session);
    }
  }
  return [...byId.values()].sort(
    (left, right) =>
      (normalizeTimestamp(right.updatedAt) ?? 0) -
      (normalizeTimestamp(left.updatedAt) ?? 0),
  );
}

export interface NativeHostSessionListProps {
  hosts: readonly Host[];
  sessionsByHost: ReadonlyMap<string, readonly SessionSummary[]>;
  workspaces?: readonly Workspace[];
  logicalProjects?: readonly LogicalProject[];
  archivedView?: boolean;
  selectedHostId: string | null;
  selectedSessionId: string | null;
  unread: ReadonlySet<string>;
  collapsedHosts: ReadonlySet<string>;
  hostWarnings?: readonly SessionIndexHostWarning[];
  onToggleHost: (hostId: string) => void;
  onRetryHost?: (hostId: string) => void;
  onRetryAllWarnings?: () => void;
  onNewSessionForHost: (host: Host) => void;
  onSelectSession: (hostId: string, sessionId: string) => void;
  onOpenSessionInNewTab?: (hostId: string, sessionId: string, workspaceKey: string) => void;
}

function FlatSessionRows({
  host,
  sessions,
  managedWorkspaces,
  selectedHostId,
  selectedSessionId,
  archivedView,
  unread,
  visibleLimit,
  onShowMore,
  onSelectSession,
  onOpenSessionInNewTab,
}: {
  host: Host;
  sessions: readonly SessionSummary[];
  managedWorkspaces: readonly Workspace[];
  selectedHostId: string | null;
  selectedSessionId: string | null;
  archivedView: boolean;
  unread: ReadonlySet<string>;
  visibleLimit: number;
  onShowMore: () => void;
  onSelectSession: (hostId: string, sessionId: string) => void;
  onOpenSessionInNewTab?: (hostId: string, sessionId: string, workspaceKey: string) => void;
}) {
  const { t } = useT();

  if (sessions.length === 0) {
    return (
      <div className="paseo-native-sessions__empty">
        {archivedView ? t('rail.empty.noArchivedSessions') : t('rail.empty.noSessions')}
      </div>
    );
  }

  const activeIdx = sessions.findIndex((session) =>
    isSessionRowActive(host.id, session, selectedHostId, selectedSessionId),
  );
  const effectiveLimit = activeIdx >= visibleLimit ? activeIdx + 1 : visibleLimit;
  const shown = sessions.slice(0, effectiveLimit);
  const remaining = Math.max(0, sessions.length - shown.length);

  return (
    <div
      className="paseo-native-sessions"
      role="list"
      data-native-host-sessions={host.id}
    >
      {shown.map((session) => {
        const key = `${host.id}:${session.id}`;
        const workspaceKey = resolveWorkspaceKeyForSession(
          host.id,
          session.cwd,
          managedWorkspaces,
          session.workspaceId,
        );
        const workspaceChip = folderName(session.cwd);
        const isSelected = isSessionRowActive(host.id, session, selectedHostId, selectedSessionId);
        const normalized = normalizeSessionOwnership(session);
        const externalActive =
          normalized.externalBusy === true && normalized.liveOwner === 'external';
        const mark = resolveSessionMark(normalized);
        const showStatusDot = mark === 'running' || mark === 'error';
        const markLabel = externalActive
          ? t('rail.session.externalRunning')
          : mark === 'running'
            ? t('rail.session.inProgress')
            : t('rail.session.failed');
        const title = sanitizeSessionDisplayTitle(session.customTitle || session.title, {
          fallbackText: session.preview,
          workspaceName: workspaceChip || undefined,
          cwd: session.cwd,
          updatedAt: session.updatedAt,
          untitledLabel: t('common.label.untitledSession'),
        });
        const isUnread =
          session.markedUnread === true || (unread.has(key) && !isSelected);
        const openInNewTab = () => {
          if (onOpenSessionInNewTab) {
            onOpenSessionInNewTab(host.id, session.id, workspaceKey);
          } else {
            onSelectSession(host.id, session.id);
          }
        };

        return (
          <button
            key={key}
            type="button"
            role="listitem"
            className={`paseo-session-row paseo-session-row--flat${isSelected ? ' is-selected' : ''}`}
            data-context-type="session"
            data-context-id={session.id}
            data-context-label={title}
            data-session-id={session.id}
            data-host-id={host.id}
            data-workspace-key={workspaceKey}
            data-activity-at={normalizeTimestamp(session.updatedAt) ?? undefined}
            data-live-owner={normalized.liveOwner ?? undefined}
            data-external-busy={externalActive ? 'true' : 'false'}
            aria-current={isSelected ? 'true' : undefined}
            title={title}
            onClick={() => onSelectSession(host.id, session.id)}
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
              {workspaceChip ? (
                <span
                  className="paseo-session-row__workspace"
                  title={session.cwd ?? workspaceChip}
                >
                  {workspaceChip}
                </span>
              ) : null}
              <span
                className="paseo-session-row__time"
                title={formatAbsoluteTimestamp(session.updatedAt)}
              >
                {formatRelative(session.updatedAt)}
              </span>
            </span>
          </button>
        );
      })}
      {remaining > 0 ? (
        <button
          type="button"
          className="paseo-native-sessions__more"
          data-native-host-more={host.id}
          onClick={onShowMore}
        >
          {t('rail.workspace.showMoreSessions', { count: remaining })}
        </button>
      ) : null}
    </div>
  );
}

/**
 * View 1 ("原生会话") flat chronological conversation list.
 * Groups strictly by Host when multiple hosts are visible, or renders the
 * uniform flat list directly for a single host. Never renders workspace folders
 * or subtask folders.
 */
export function NativeHostSessionList({
  hosts,
  sessionsByHost,
  workspaces = [],
  logicalProjects = [],
  archivedView = false,
  selectedHostId,
  selectedSessionId,
  unread,
  collapsedHosts,
  hostWarnings = [],
  onToggleHost,
  onRetryHost,
  onRetryAllWarnings,
  onNewSessionForHost,
  onSelectSession,
  onOpenSessionInNewTab,
}: NativeHostSessionListProps) {
  const { t } = useT();
  const [visibleLimits, setVisibleLimits] = useState<Record<string, number>>({});

  const hostEntries = useMemo(
    () =>
      hosts.map((host) => ({
        host,
        sessions: visibleNativeHostSessions(sessionsByHost.get(host.id) ?? [], archivedView),
        managedWorkspaces: mergeManagedWorkspaces(logicalProjects, workspaces, host.id),
      })),
    [hosts, sessionsByHost, logicalProjects, workspaces, archivedView],
  );

  const showMoreFor = (hostId: string) => {
    setVisibleLimits((current) => ({
      ...current,
      [hostId]: (current[hostId] ?? NATIVE_SESSION_PAGE_SIZE) + NATIVE_SESSION_PAGE_SIZE,
    }));
  };

  if (hostEntries.length === 1) {
    const entry = hostEntries[0]!;
    return (
      <div
        className="paseo-native-list"
        data-testid="native-session-list"
        data-native-flat="single-host"
      >
        <FlatSessionRows
          host={entry.host}
          sessions={entry.sessions}
          managedWorkspaces={entry.managedWorkspaces}
          selectedHostId={selectedHostId}
          selectedSessionId={selectedSessionId}
          archivedView={archivedView}
          unread={unread}
          visibleLimit={visibleLimits[entry.host.id] ?? NATIVE_SESSION_PAGE_SIZE}
          onShowMore={() => showMoreFor(entry.host.id)}
          onSelectSession={onSelectSession}
          onOpenSessionInNewTab={onOpenSessionInNewTab}
        />
      </div>
    );
  }

  return (
    <div
      className="paseo-tree paseo-tree--native-hosts"
      data-testid="native-session-list"
      data-native-flat="by-host"
      aria-label={t('shell.activity.sessions')}
    >
      {hostEntries.map(({ host, sessions, managedWorkspaces }) => {
        const hostCollapsed = collapsedHosts.has(host.id);
        const hostWarning = hostWarnings.find((entry) => entry.hostId === host.id);

        return (
          <section
            key={host.id}
            className="paseo-host"
            data-host-id={host.id}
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
                <span
                  className="paseo-host__count"
                  title={t('rail.workspace.sessionsCount', { count: sessions.length })}
                  aria-label={t('rail.workspace.sessionsCount', { count: sessions.length })}
                >
                  {sessions.length}
                </span>
              </button>
              {hostWarning ? (
                <HostWarningPopover
                  warning={hostWarning}
                  onRetryHost={onRetryHost}
                  onRetryAll={onRetryAllWarnings}
                  placement="right"
                />
              ) : null}
              <IconButton
                className="paseo-host__add"
                icon={Plus}
                iconSize={13}
                label={t('rail.session.newOnHost', { name: host.name })}
                onClick={() => onNewSessionForHost(host)}
              />
            </div>

            {!hostCollapsed ? (
              <FlatSessionRows
                host={host}
                sessions={sessions}
                managedWorkspaces={managedWorkspaces}
                selectedHostId={selectedHostId}
                selectedSessionId={selectedSessionId}
                archivedView={archivedView}
                unread={unread}
                visibleLimit={visibleLimits[host.id] ?? NATIVE_SESSION_PAGE_SIZE}
                onShowMore={() => showMoreFor(host.id)}
                onSelectSession={onSelectSession}
                onOpenSessionInNewTab={onOpenSessionInNewTab}
              />
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
