import * as React from 'react';
import { useState } from 'react';
import type { SessionSummary } from '../../lib/api';
import type { PaseoWorkspaceNode } from '../../lib/projectGroups';
import { formatRelative } from '../../lib/format';
import { useT } from '../../i18n/store';

const DEFAULT_VISIBLE_SESSIONS = 8;

const PROVIDER_BADGE_LABELS: Record<string, string> = {
  codex: 'Codex',
  agy: 'AGY',
  'claude-code': 'Claude',
};

export interface WorkspaceCardSessionListProps {
  ws: PaseoWorkspaceNode;
  sessions: readonly SessionSummary[];
  selectedSessionId?: string | null;
  onSelectSession?: (node: PaseoWorkspaceNode, session: SessionSummary) => void;
}

/**
 * Compact expandable session list shown under workspace cards that have no
 * explicit task workspaces (including remote SSH workspaces such as ZGCA).
 */
export function WorkspaceCardSessionList({
  ws,
  sessions,
  selectedSessionId,
  onSelectSession,
}: WorkspaceCardSessionListProps) {
  const { t } = useT();
  const [showAll, setShowAll] = useState(false);

  if (sessions.length === 0) return null;

  const sorted = sessions
    .slice()
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
  const visible = showAll ? sorted : sorted.slice(0, DEFAULT_VISIBLE_SESSIONS);
  const hiddenCount = Math.max(0, sorted.length - visible.length);

  return (
    <div
      className="ws-card-sessions"
      role="group"
      data-ws-card-sessions={ws.workspaceKey}
    >
      {visible.map((session) => {
        const provider = session.provider ?? 'codex';
        const providerLabel = PROVIDER_BADGE_LABELS[provider] ?? provider;
        const active = selectedSessionId === session.id;
        const statusClass =
          session.status === 'running'
            ? ' is-running'
            : session.status === 'waiting'
              ? ' is-waiting'
              : session.status === 'error'
                ? ' is-error'
                : '';
        const title = session.customTitle || session.title || session.preview || session.id;
        const when = session.updatedAt ? formatRelative(session.updatedAt) : '';

        return (
          <button
            key={session.id}
            type="button"
            className={`ws-card-session-row${active ? ' is-selected' : ''}`}
            data-ws-card-session={session.id}
            title={title}
            onClick={() => onSelectSession?.(ws, session)}
          >
            <span className={`ws-card-session-row__dot${statusClass}`} aria-hidden="true" />
            <span className="ws-card-session-row__title">{title}</span>
            <span className="ws-card-session-row__provider">{providerLabel}</span>
            {when ? <span className="ws-card-session-row__time">{when}</span> : null}
          </button>
        );
      })}
      {hiddenCount > 0 ? (
        <button
          type="button"
          className="ws-card-sessions__more"
          data-ws-card-sessions-more={ws.workspaceKey}
          onClick={() => setShowAll(true)}
        >
          {t('rail.workspace.showMoreSessions', { count: sorted.length })}
        </button>
      ) : null}
    </div>
  );
}
