import { ChevronDown, ChevronRight, ExternalLink, Filter } from 'lucide-react';
import type { AgySwarmBoardMessage, AgySwarmMember, SessionSummary } from '../../lib/api';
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
  onToggleExpand: (name: string) => void;
  onFilterBoard: (name: string) => void;
  onOpenSession?: (hostId: string, sessionId: string) => void;
}

const MEMBER_STATE_KEY: Record<AgySwarmMember['state'], MessageKey> = {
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

export function deriveWorkerProgress(
  member: AgySwarmMember,
  memberMessages: readonly AgySwarmBoardMessage[],
): { percent: number; isDone: boolean; summary: string | null; tone: 'working' | 'done' | 'waiting' | 'killed' } {
  const latest = memberMessages.length > 0 ? memberMessages[memberMessages.length - 1] : null;
  const hasDonePost = memberMessages.some((m) => /\[done\]/i.test(m.text));
  const isDone = member.state === 'stopped' || (member.state !== 'working' && hasDonePost);
  const rawSummary = latest?.text?.replace(/\s+/g, ' ').trim() || member.briefPreview?.replace(/\s+/g, ' ').trim() || null;
  const summary = rawSummary ? clampText(rawSummary, 96) : null;

  if (member.state === 'killed') {
    return { percent: 100, isDone: false, summary, tone: 'killed' };
  }
  if (isDone) {
    return { percent: 100, isDone: true, summary, tone: 'done' };
  }
  if (member.state === 'working') {
    const activityBoost = Math.min(35, memberMessages.length * 8);
    return { percent: Math.min(90, 45 + activityBoost), isDone: false, summary, tone: 'working' };
  }
  if (member.state === 'waiting') {
    return { percent: memberMessages.length > 0 ? 55 : 20, isDone: false, summary, tone: 'waiting' };
  }
  return { percent: 10, isDone: false, summary, tone: 'waiting' };
}

export function SwarmWorkerRow({
  member,
  memberMessages,
  expanded,
  selectedForFilter,
  drillSession,
  hostId,
  onToggleExpand,
  onFilterBoard,
  onOpenSession,
}: SwarmWorkerRowProps) {
  const { t } = useT();
  const progress = deriveWorkerProgress(member, memberMessages);
  const stateLabel = progress.isDone && member.role === 'worker'
    ? t('swarm.members.state.done')
    : t(MEMBER_STATE_KEY[member.state]);
  const recentMessages = memberMessages.slice(-4).reverse();

  return (
    <div
      className={`swarm-worker-row${expanded ? ' is-expanded' : ''}${selectedForFilter ? ' is-selected' : ''}`}
      data-swarm-member={member.name}
      data-swarm-state={member.state}
      data-swarm-member-expanded={expanded ? 'true' : 'false'}
    >
      <div className="swarm-worker-row__top">
        <button
          type="button"
          className="swarm-worker-row__toggle"
          aria-expanded={expanded}
          aria-label={expanded ? t('swarm.members.collapseDetails') : t('swarm.members.expandDetails')}
          onClick={() => onToggleExpand(member.name)}
        >
          <span className="swarm-worker-row__chevron" aria-hidden="true">
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
          <span
            className={`swarm-state-dot swarm-state-dot--${member.state}`}
            title={stateLabel}
            aria-hidden="true"
          />
          <span className="swarm-worker-row__name">{member.name}</span>
          <span className={`swarm-worker-row__badge swarm-worker-row__badge--${progress.tone}`}>
            {stateLabel}
          </span>
          <span className="swarm-worker-row__summary" title={progress.summary ?? undefined}>
            {progress.summary || t('swarm.members.idleSummary')}
          </span>
          {member.lastActiveAt ? (
            <span className="swarm-worker-row__time">{formatRelative(member.lastActiveAt)}</span>
          ) : null}
        </button>

        {drillSession && hostId && onOpenSession ? (
          <button
            type="button"
            className="swarm-member-card__drill swarm-worker-row__drill"
            onClick={() => onOpenSession(hostId, drillSession.id)}
          >
            <ExternalLink size={10} aria-hidden="true" />
            <span>{t('swarm.members.openSession')}</span>
          </button>
        ) : null}
      </div>

      <div
        className="swarm-worker-row__bar"
        role="progressbar"
        aria-valuenow={progress.percent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`${member.name} ${stateLabel}`}
      >
        <div
          className={`swarm-worker-row__fill swarm-worker-row__fill--${progress.tone}`}
          style={{ width: `${progress.percent}%` }}
        />
      </div>

      {expanded ? (
        <div className="swarm-worker-row__details" data-swarm-member-details={member.name}>
          <div className="swarm-worker-row__meta">
            <span className={`swarm-member-card__role${member.role === 'coordinator' ? ' swarm-member-card__role--coordinator' : ''}`}>
              {t(member.role === 'coordinator' ? 'swarm.members.role.coordinator' : 'swarm.members.role.worker')}
            </span>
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
