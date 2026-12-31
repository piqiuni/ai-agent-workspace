import * as React from 'react';
import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { SessionSummary } from '../../lib/api';
import type { PaseoWorkspaceNode } from '../../lib/projectGroups';
import { formatRelative } from '../../lib/format';
import { sanitizeSessionDisplayTitle } from '../../lib/sessionTitle';
import { isSessionRowActive } from '../../lib/workspaceTabsReconcile';
import { AgentProviderBadge } from '../../components/AgentProviderBadge';
import { SessionPinBadge, SessionTagPills, sortSessionsPinnedFirst } from '../../components/SessionMarks';
import { useT } from '../../i18n/store';
import '../../i18n/uxOverhaulCatalogs';

export const DEFAULT_VISIBLE_SESSIONS = 5;

export interface WorkspaceCardSessionListProps {
  ws: PaseoWorkspaceNode;
  hostName?: string;
  sessions: readonly SessionSummary[];
  selectedHostId?: string | null;
  selectedSessionId?: string | null;
  showStandaloneLabel?: boolean;
  onSelectSession?: (node: PaseoWorkspaceNode, session: SessionSummary) => void;
}

/**
 * Compact expandable session list shown under workspace cards (either all
 * active sessions when there are no subtasks, or remaining unbound sessions
 * rendered underneath the subtask list).
 */
export function WorkspaceCardSessionList({
  ws,
  hostName,
  sessions,
  selectedHostId,
  selectedSessionId,
  showStandaloneLabel = false,
  onSelectSession,
}: WorkspaceCardSessionListProps) {
  const { t } = useT();
  const [showAll, setShowAll] = useState(false);
  const [standaloneExpanded, setStandaloneExpanded] = useState(false);

  if (sessions.length === 0) return null;

  const activeHostId = selectedHostId === undefined ? ws.hostId : selectedHostId;
  const sorted = sortSessionsPinnedFirst(
    sessions.slice().sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0)),
  );
  const activeIdx = sorted.findIndex((session) =>
    isSessionRowActive(session.hostId ?? ws.hostId, session, activeHostId, selectedSessionId),
  );
  void activeIdx;
  const effectiveLimit = DEFAULT_VISIBLE_SESSIONS;
  const visible = showAll ? sorted : sorted.slice(0, effectiveLimit);
  const hiddenCount = Math.max(0, sorted.length - visible.length);
  const listVisible = !showStandaloneLabel || standaloneExpanded;

  return (
    <div
      className="ws-card-sessions"
      role="group"
      data-ws-card-sessions={ws.workspaceKey}
    >
      {showStandaloneLabel ? (
        <button
          type="button"
          className="ws-card-sessions__toggle"
          aria-expanded={listVisible}
          data-ws-standalone-label={ws.workspaceKey}
          onClick={() => setStandaloneExpanded((prev) => !prev)}
        >
          {listVisible ? <ChevronDown size={11} aria-hidden="true" /> : <ChevronRight size={11} aria-hidden="true" />}
          <span>{t('workspace.mode.standaloneSessionsLabel', { count: sorted.length })}</span>
        </button>
      ) : null}
      {listVisible ? visible.map((session) => {
        const provider = session.provider ?? 'codex';
        const rowHostId = session.hostId ?? ws.hostId;
        const active = isSessionRowActive(rowHostId, session, activeHostId, selectedSessionId);
        const statusClass =
          session.status === 'running'
            ? ' is-running'
            : session.status === 'waiting'
              ? ' is-waiting'
              : session.status === 'error'
                ? ' is-error'
                : '';
        const title = sanitizeSessionDisplayTitle(session.customTitle || session.title, {
          fallbackText: session.preview,
          workspaceName: ws.name,
          cwd: session.cwd,
          updatedAt: session.updatedAt,
          untitledLabel: t('common.label.untitledSession'),
        });
        const when = session.updatedAt ? formatRelative(session.updatedAt) : '';

        return (
          <button
            key={session.id}
            type="button"
            draggable
            className={`ws-card-session-row${active ? ' is-selected' : ''}`}
            data-ws-card-session={session.id}
            data-context-type="session"
            data-host-id={rowHostId}
            data-session-id={session.id}
            aria-current={active ? 'true' : undefined}
            onDragStart={(event) => {
              event.dataTransfer.setData(
                'application/x-sovrel-session',
                JSON.stringify({ hostId: rowHostId, sessionId: session.id, provider, cwd: session.cwd ?? ws.cwd ?? null }),
              );
              event.dataTransfer.effectAllowed = 'move';
            }}
            title={[
              t('workspace.hierarchy.standaloneSession', {
                host: hostName ?? rowHostId,
                project: ws.name,
                session: title,
              }),
              session.cwd || ws.cwd,
            ]
              .filter(Boolean)
              .join('\n')}
            onClick={() => onSelectSession?.(ws, session)}
          >
            <span className={`ws-card-session-row__dot${statusClass}`} aria-hidden="true" />
            <SessionPinBadge pinned={session.pinned} compact />
            <span className="ws-card-session-row__title">{title}</span>
            <AgentProviderBadge session={session} compact />
            {when ? <span className="ws-card-session-row__time">{when}</span> : null}
            <SessionTagPills tags={session.tags} maxVisible={2} compact className="ws-card-session-row__tags" />
          </button>
        );
      }) : null}
      {listVisible && hiddenCount > 0 ? (
        <button
          type="button"
          className="ws-card-sessions__more"
          data-ws-card-sessions-more={ws.workspaceKey}
          onClick={() => setShowAll(true)}
        >
          {t('rail.workspace.showMoreSessions', { count: hiddenCount })}
        </button>
      ) : null}
    </div>
  );
}
