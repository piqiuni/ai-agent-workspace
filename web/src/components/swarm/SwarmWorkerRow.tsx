import { ChevronDown, ChevronRight, ExternalLink, Filter } from 'lucide-react';
import type {
  AgySwarmBoardMessage,
  AgySwarmMember,
  SessionSummary,
} from '../../lib/api';
import type { SwarmLifecycle } from '../../lib/agySwarmModel';
import { swarmMemberState, type SwarmDisplayState } from '../../lib/swarmPresentation';
import { clampText, formatRelative } from '../../lib/format';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';

export interface SwarmWorkerRowProps {
  member: AgySwarmMember;
  memberMessages: readonly AgySwarmBoardMessage[];
  expanded: boolean;
  selectedForFilter: boolean;
  drillSession: SessionSummary | null;
  hostId: string | null;
  lifecycle: SwarmLifecycle;
  onToggleExpand: (name: string) => void;
  onFilterBoard: (name: string) => void;
  onOpenSession?: (hostId: string, sessionId: string) => void;
}

const MEMBER_STATE_KEY: Record<SwarmDisplayState, MessageKey> = {
  done: 'swarm.members.state.done',
  blocked: 'swarm.members.state.blocked',
  working: 'swarm.members.state.working',
  waiting: 'swarm.members.state.waiting',
  stopped: 'swarm.members.state.stopped',
  killed: 'swarm.members.state.killed',
  unknown: 'swarm.members.state.unknown',
};

const WORKSPACE_MODE_KEY: Record<AgySwarmMember['workspaceMode'], MessageKey> = {
  inherit: 'swarm.members.workspace.inherit',
  share: 'swarm.members.workspace.share',
  branch: 'swarm.members.workspace.branch',
  unknown: 'swarm.members.workspace.unknown',
};

export function SwarmWorkerRow({
  member,
  memberMessages,
  expanded,
  selectedForFilter,
  drillSession,
  hostId,
  lifecycle,
  onToggleExpand,
  onFilterBoard,
  onOpenSession,
}: SwarmWorkerRowProps) {
  const { t } = useT();
  const latest = memberMessages.at(-1);
  const displayState = swarmMemberState(member, lifecycle, latest);
  const stateLabel = t(MEMBER_STATE_KEY[displayState]);
  const summary = latest?.text || member.briefPreview ||
    (displayState === 'waiting' ? t('swarm.members.idleSummary') : t('swarm.members.noRecentMessages'));
  const recentMessages = memberMessages.slice(-4).reverse();

  return (
    <div
      className={`swarm-worker-row${expanded ? ' is-expanded' : ''}${selectedForFilter ? ' is-selected' : ''}`}
      data-swarm-member={member.name}
      data-swarm-state={displayState}
      data-swarm-lifecycle={lifecycle}
      data-swarm-member-expanded={expanded ? 'true' : 'false'}
    >
      <div className="swarm-worker-row__main">
        <button
          type="button"
          className="swarm-worker-row__toggle"
          aria-expanded={expanded}
          aria-label={`${member.name} · ${expanded ? t('swarm.members.collapseDetails') : t('swarm.members.expandDetails')}`}
          title={member.name}
          onClick={() => onToggleExpand(member.name)}
        >
          <span className="swarm-worker-row__chevron" aria-hidden="true">
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
          <span
            className={`swarm-state-dot swarm-state-dot--${displayState}`}
            title={stateLabel}
            aria-hidden="true"
          />
          <span className="swarm-worker-row__name">{member.name}</span>
        </button>
        <span className={`swarm-worker-row__badge swarm-worker-row__badge--${displayState}`}>
          {stateLabel}
        </span>

        {drillSession && hostId && onOpenSession ? (
          <button
            type="button"
            className="swarm-worker-row__drill"
            aria-label={t('swarm.members.openSession')}
            title={t('swarm.members.openSession')}
            onClick={() => onOpenSession(hostId, drillSession.id)}
          >
            <ExternalLink size={10} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div className="swarm-worker-row__attribution">
        <span>{t(member.role === 'coordinator' ? 'swarm.members.role.coordinator' : 'swarm.members.role.worker')}</span>
        {member.lastActiveAt ? (
          <time title={new Date(member.lastActiveAt).toLocaleString()}>{formatRelative(member.lastActiveAt)}</time>
        ) : null}
      </div>
      <div className="swarm-worker-row__task" title={summary}>
        {expanded ? summary : clampText(summary, 120)}
      </div>

      {expanded ? (
        <div className="swarm-worker-row__details" data-swarm-member-details={member.name}>
          <div className="swarm-worker-row__meta">
            {member.model ? <span className="canvas-chip">{member.model}</span> : null}
            <span className="canvas-chip">{t(WORKSPACE_MODE_KEY[member.workspaceMode])}</span>
            <span className="canvas-chip">
              {member.lastSeq !== null ? t('swarm.members.cursor', { seq: member.lastSeq }) : '—'}
            </span>
            <button
              type="button"
              className={`button button--small button--ghost${selectedForFilter ? ' is-active' : ''}`}
              aria-pressed={selectedForFilter}
              onClick={() => onFilterBoard(member.name)}
            >
              <Filter size={11} aria-hidden="true" />
              <span>{t('swarm.members.filterBoard', { name: member.name })}</span>
            </button>
          </div>

          {member.briefPreview ? (
            <p className="swarm-worker-row__brief">{member.briefPreview}</p>
          ) : null}

          <div className="swarm-worker-row__logs">
            <div className="swarm-worker-row__logs-title">{t('swarm.members.recentMessages')}</div>
            {recentMessages.length === 0 ? (
              <p className="canvas-note">{t('swarm.members.noRecentMessages')}</p>
            ) : (
              <ul className="swarm-worker-row__log-list">
                {recentMessages.map((msg) => (
                  <li key={msg.seq} className="swarm-worker-row__log-item">
                    <span className="swarm-board-msg__seq">#{msg.seq}</span>
                    <span className="swarm-worker-row__log-text">{msg.text}</span>
                    {msg.timestamp ? (
                      <span className="swarm-board-msg__time">{formatRelative(msg.timestamp)}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
