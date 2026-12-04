import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ExternalLink,
  Network,
  Pause,
  Play,
  RefreshCw,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  type AgySwarmBoardMessage,
  type AgySwarmMember,
  type AgySwarmSnapshot,
  type AgySwarmUpdateEvent,
  type SessionSummary,
} from '../../lib/api';
import {
  applyAgySwarmUpdate,
  filterBoardMessages,
  findMemberDrilldownSession,
  mergeSwarmSnapshots,
  sortSwarmMembers,
  summarizeSwarmCounts,
  tokenizeBoardMessage,
  type SwarmBoardTagFilter,
} from '../../lib/agySwarmModel';
import { formatRelative } from '../../lib/format';
import { IconButton, Spinner } from '../ui';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';

if ((import.meta as ImportMeta & { env?: Record<string, unknown> }).env) {
  void import('../../styles/components/15-agy-swarm.css');
}

export interface AgySwarmPanelProps {
  hostId: string | null;
  conversationId: string | null;
  initialSnapshot?: AgySwarmSnapshot | null;
  liveUpdate?: AgySwarmUpdateEvent | null;
  hostSessions?: readonly SessionSummary[];
  currentSessionId?: string | null;
  onOpenSession?: (hostId: string, sessionId: string) => void;
  onClose: () => void;
}

const PLAN_STATUS_KEY: Record<string, MessageKey> = {
  pending: 'swarm.plan.status.pending',
  in_progress: 'swarm.plan.status.in_progress',
  done: 'swarm.plan.status.done',
  skipped: 'swarm.plan.status.skipped',
  failed: 'swarm.plan.status.failed',
};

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

const TAG_FILTERS: Array<{ id: SwarmBoardTagFilter; key: MessageKey }> = [
  { id: 'all', key: 'swarm.board.tag.all' },
  { id: 'done', key: 'swarm.board.tag.done' },
  { id: 'stall', key: 'swarm.board.tag.stall' },
  { id: 'brief', key: 'swarm.board.tag.brief' },
];

function errorText(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError || cause instanceof Error) {
    return cause.message || fallback;
  }
  return fallback;
}

function BoardMessageText({ text }: { text: string }) {
  const tokens = useMemo(() => tokenizeBoardMessage(text), [text]);
  return (
    <p className="swarm-board-msg__text">
      {tokens.map((token, index) =>
        token.kind === 'text' ? (
          <span key={index}>{token.value}</span>
        ) : (
          <span key={index} className={`swarm-token swarm-token--${token.kind}`}>
            {token.value}
          </span>
        ),
      )}
    </p>
  );
}

function BoardMessageRow({
  msg,
  onSelectAgent,
}: {
  msg: AgySwarmBoardMessage;
  onSelectAgent: (agent: string) => void;
}) {
  const { t } = useT();
  return (
    <article className="swarm-board-msg" data-swarm-seq={msg.seq}>
      <div className="swarm-board-msg__head">
        <span className="swarm-board-msg__seq">#{msg.seq}</span>
        <button
          type="button"
          className="swarm-board-msg__agent"
          title={t('swarm.members.filterBoard', { name: msg.agent })}
          onClick={() => onSelectAgent(msg.agent)}
        >
          {msg.agent}
        </button>
        {msg.kind === 'brief' ? (
          <span className="swarm-board-msg__kind">{t('swarm.board.kind.brief')}</span>
        ) : msg.kind === 'system' ? (
          <span className="swarm-board-msg__kind">{t('swarm.board.kind.system')}</span>
        ) : null}
        {msg.truncated ? (
          <span className="swarm-board-msg__kind">{t('swarm.board.truncated')}</span>
        ) : null}
        {msg.timestamp ? (
          <span className="swarm-board-msg__time">{formatRelative(msg.timestamp)}</span>
        ) : null}
      </div>
      <BoardMessageText text={msg.text} />
    </article>
  );
}

export function AgySwarmPanel({
  hostId,
  conversationId,
  initialSnapshot = null,
  liveUpdate = null,
  hostSessions = [],
  currentSessionId = null,
  onOpenSession,
  onClose,
}: AgySwarmPanelProps) {
  const { t } = useT();
  const [snapshot, setSnapshot] = useState<AgySwarmSnapshot | null>(initialSnapshot);
  const [warning, setWarning] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [liveSync, setLiveSync] = useState(true);
  const [showPlanSummary, setShowPlanSummary] = useState(false);
  const [agentFilter, setAgentFilter] = useState('all');
  const [tagFilter, setTagFilter] = useState<SwarmBoardTagFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [boardLimit, setBoardLimit] = useState(50);

  const loadSnapshot = useCallback(
    async (opts: { refresh?: boolean; limit?: number; sinceSeq?: number } = {}) => {
      if (!hostId || !conversationId) {
        setSnapshot(null);
        setWarning(null);
        setError('');
        return;
      }
      setLoading(true);
      setError('');
      try {
        const result = await api.getAgySwarm(hostId, conversationId, {
          sinceSeq: opts.sinceSeq ?? 0,
          limit: opts.limit ?? boardLimit,
          includePlan: true,
          refresh: opts.refresh,
        });
        setWarning(result.warning);
        if (!result.swarm) {
          setSnapshot(null);
        } else {
          setSnapshot((current) =>
            opts.refresh ? result.swarm : mergeSwarmSnapshots(current, result.swarm!),
          );
        }
      } catch (cause: unknown) {
        setError(errorText(cause, t('swarm.panel.errorLoad')));
      } finally {
        setLoading(false);
      }
    },
    [boardLimit, conversationId, hostId, t],
  );

  useEffect(() => {
    setAgentFilter('all');
    setTagFilter('all');
    setSearchQuery('');
    setShowPlanSummary(false);
    if (!hostId || !conversationId) {
      setSnapshot(initialSnapshot);
      setWarning(null);
      setError('');
      return;
    }
    if (initialSnapshot && initialSnapshot.conversationId.toLowerCase() === conversationId.toLowerCase()) {
      setSnapshot(initialSnapshot);
      return;
    }
    void loadSnapshot({ limit: 50, sinceSeq: 0 });
  }, [hostId, conversationId]);

  useEffect(() => {
    if (!liveSync || !liveUpdate || !conversationId) return;
    if (liveUpdate.conversationId.toLowerCase() !== conversationId.toLowerCase()) return;
    setSnapshot((current) => applyAgySwarmUpdate(current, liveUpdate));
  }, [conversationId, liveSync, liveUpdate]);

  const counts = useMemo(() => summarizeSwarmCounts(snapshot), [snapshot]);
  const sortedMembers = useMemo(
    () => sortSwarmMembers(snapshot?.members ?? []),
    [snapshot?.members],
  );
  const memberNames = useMemo(() => {
    const names = new Set<string>(sortedMembers.map((member) => member.name));
    for (const msg of snapshot?.board.messages ?? []) names.add(msg.agent);
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [sortedMembers, snapshot?.board.messages]);

  const filteredMessages = useMemo(
    () =>
      filterBoardMessages(snapshot?.board.messages ?? [], {
        agent: agentFilter,
        query: searchQuery,
        tag: tagFilter,
      }),
    [agentFilter, searchQuery, snapshot?.board.messages, tagFilter],
  );

  const loadMoreBoard = () => {
    const nextLimit = Math.min(100, boardLimit + 50);
    setBoardLimit(nextLimit);
    void loadSnapshot({ limit: nextLimit, sinceSeq: 0, refresh: true });
  };

  const toggleMemberFilter = (name: string) => {
    setAgentFilter((current) => (current === name ? 'all' : name));
  };

  const panelTitle = snapshot?.summary.title || t('swarm.panel.title');

  return (
    <section className="swarm-panel" aria-label={t('swarm.panel.title')}>
      <header className="swarm-panel__head">
        <div className="swarm-panel__title" title={panelTitle}>
          <Network size={14} aria-hidden="true" />
          <span>{panelTitle}</span>
        </div>
        <button
          type="button"
          className={`swarm-panel__live${liveSync ? ' is-live' : ''}`}
          aria-pressed={liveSync}
          aria-label={t('swarm.panel.toggleLive')}
          title={t('swarm.panel.toggleLive')}
          onClick={() => setLiveSync((value) => !value)}
        >
          <span className="swarm-panel__live-dot" aria-hidden="true" />
          {liveSync ? <Pause size={10} aria-hidden="true" /> : <Play size={10} aria-hidden="true" />}
          <span>{liveSync ? t('swarm.panel.liveOn') : t('swarm.panel.livePaused')}</span>
        </button>
        <IconButton
          icon={RefreshCw}
          label={t('swarm.panel.refresh')}
          disabled={loading || !hostId || !conversationId}
          onClick={() => void loadSnapshot({ refresh: true })}
        />
        <IconButton icon={X} label={t('common.action.close')} onClick={onClose} />
      </header>

      <div className="swarm-panel__body">
        {!hostId || !conversationId ? (
          <div className="swarm-panel__empty">{t('swarm.panel.emptyNoSession')}</div>
        ) : error ? (
          <div className="swarm-panel__error" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="button button--small"
              onClick={() => void loadSnapshot({ refresh: true })}
            >
              {t('common.action.retry')}
            </button>
          </div>
        ) : loading && !snapshot ? (
          <div className="swarm-panel__empty">
            <span className="session-loading">
              <Spinner />
              {t('swarm.panel.loading')}
            </span>
          </div>
        ) : !snapshot ? (
          <div className="swarm-panel__empty">{t('swarm.panel.emptyNoSwarm')}</div>
        ) : (
          <>
            {warning ? (
              <div className="swarm-panel__notice" role="status">
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{warning}</span>
              </div>
            ) : null}
            {snapshot.truncated ? (
              <div className="swarm-panel__notice" role="status">
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{t('swarm.panel.truncated')}</span>
              </div>
            ) : null}

            <section className="swarm-section" aria-label={t('swarm.overview.title')}>
              <div className="swarm-section__head">
                <h3 className="swarm-section__title">{t('swarm.overview.title')}</h3>
                <span className="swarm-section__meta">#{counts.boardHeadSeq}</span>
              </div>
              <div className="swarm-overview-card">
                <div className="swarm-overview-card__title">
                  {snapshot.plan?.title || snapshot.summary.title || t('swarm.overview.untitled')}
                </div>
                <div className="swarm-stat-pills">
                  <span className="swarm-pill swarm-pill--working">
                    {t('swarm.overview.active', { count: counts.activeCount })}
                  </span>
                  <span className="swarm-pill swarm-pill--waiting">
                    {t('swarm.overview.waiting', { count: counts.waitingCount })}
                  </span>
                  {counts.stoppedCount > 0 ? (
                    <span className="swarm-pill">
                      {t('swarm.overview.stopped', { count: counts.stoppedCount })}
                    </span>
                  ) : null}
                  {counts.killedCount > 0 ? (
                    <span className="swarm-pill swarm-pill--killed">
                      {t('swarm.overview.killed', { count: counts.killedCount })}
                    </span>
                  ) : null}
                  <span className="swarm-pill">
                    {t('swarm.overview.membersTotal', { count: counts.totalMembers })}
                  </span>
                </div>

                {counts.planTotal > 0 ? (
                  <div className="swarm-progress">
                    <div className="swarm-progress__head">
                      <span>
                        {t('swarm.overview.planProgress', {
                          done: counts.planDone,
                          total: counts.planTotal,
                        })}
                      </span>
                      <span>{counts.planPercent}%</span>
                    </div>
                    <div
                      className="swarm-progress__track"
                      role="progressbar"
                      aria-valuenow={counts.planPercent}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label={t('swarm.overview.planSteps')}
                    >
                      <div
                        className="swarm-progress__fill"
                        style={{ width: `${counts.planPercent}%` }}
                      />
                    </div>
                  </div>
                ) : null}

                {snapshot.plan && snapshot.plan.steps.length > 0 ? (
                  <ul className="swarm-plan-list" aria-label={t('swarm.overview.planSteps')}>
                    {snapshot.plan.steps.map((step, index) => (
                      <li
                        key={`${step.title}-${index}`}
                        className={`swarm-plan-step swarm-plan-step--${step.status}`}
                      >
                        <span className="swarm-plan-step__badge">
                          {t(PLAN_STATUS_KEY[step.status] ?? 'swarm.plan.status.pending')}
                        </span>
                        <span className="swarm-plan-step__title">{step.title}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}

                {snapshot.plan?.summaryMarkdown ? (
                  <div>
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      onClick={() => setShowPlanSummary((open) => !open)}
                    >
                      {showPlanSummary
                        ? t('swarm.overview.hideSummary')
                        : t('swarm.overview.showSummary')}
                    </button>
                    {showPlanSummary ? (
                      <pre className="swarm-plan-summary">{snapshot.plan.summaryMarkdown}</pre>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </section>

            <section className="swarm-section" aria-label={t('swarm.members.title')}>
              <div className="swarm-section__head">
                <h3 className="swarm-section__title">{t('swarm.members.title')}</h3>
                <span className="swarm-section__meta">{sortedMembers.length}</span>
              </div>
              {sortedMembers.length === 0 ? (
                <div className="swarm-panel__empty">{t('swarm.members.empty')}</div>
              ) : (
                <div className="swarm-members-grid">
                  {sortedMembers.map((member) => {
                    const selected = agentFilter === member.name;
                    const drillSession =
                      hostId && onOpenSession
                        ? findMemberDrilldownSession(member, hostSessions, currentSessionId)
                        : null;
                    return (
                      <div
                        key={member.name}
                        className={`swarm-member-card${selected ? ' is-selected' : ''}`}
                        data-swarm-member={member.name}
                        data-swarm-state={member.state}
                      >
                        <div className="swarm-member-card__head">
                          <button
                            type="button"
                            className="swarm-member-card__name-btn"
                            title={t('swarm.members.filterBoard', { name: member.name })}
                            aria-pressed={selected}
                            onClick={() => toggleMemberFilter(member.name)}
                          >
                            <span
                              className={`swarm-state-dot swarm-state-dot--${member.state}`}
                              title={t(MEMBER_STATE_KEY[member.state])}
                              aria-label={t(MEMBER_STATE_KEY[member.state])}
                            />
                            <span>{member.name}</span>
                          </button>
                          <span
                            className={`swarm-member-card__role${
                              member.role === 'coordinator'
                                ? ' swarm-member-card__role--coordinator'
                                : ''
                            }`}
                          >
                            {t(
                              member.role === 'coordinator'
                                ? 'swarm.members.role.coordinator'
                                : 'swarm.members.role.worker',
                            )}
                          </span>
                        </div>

                        <div className="swarm-member-card__meta">
                          <span>{t(MEMBER_STATE_KEY[member.state])}</span>
                          {member.model ? <span>{member.model}</span> : null}
                          <span>{t(WORKSPACE_MODE_KEY[member.workspaceMode])}</span>
                        </div>

                        {member.briefPreview ? (
                          <p className="swarm-member-card__brief" title={member.briefPreview}>
                            {member.briefPreview}
                          </p>
                        ) : null}

                        <div className="swarm-member-card__foot">
                          <span>
                            {member.lastSeq !== null
                              ? t('swarm.members.cursor', { seq: member.lastSeq })
                              : '—'}
                          </span>
                          {drillSession && hostId && onOpenSession ? (
                            <button
                              type="button"
                              className="swarm-member-card__drill"
                              onClick={() => onOpenSession(hostId, drillSession.id)}
                            >
                              <ExternalLink size={10} aria-hidden="true" />
                              <span>{t('swarm.members.openSession')}</span>
                            </button>
                          ) : member.lastActiveAt ? (
                            <span>{formatRelative(member.lastActiveAt)}</span>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="swarm-section" aria-label={t('swarm.board.title')}>
              <div className="swarm-section__head">
                <h3 className="swarm-section__title">{t('swarm.board.title')}</h3>
                <span className="swarm-section__meta">
                  {filteredMessages.length}/{snapshot.board.messages.length}
                </span>
              </div>

              <div className="swarm-board-toolbar">
                <div className="swarm-board-controls">
                  <select
                    aria-label={t('swarm.board.filterAgent')}
                    value={agentFilter}
                    onChange={(event) => setAgentFilter(event.target.value)}
                  >
                    <option value="all">{t('swarm.board.allMembers')}</option>
                    {memberNames.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                  <input
                    type="search"
                    aria-label={t('swarm.board.searchLabel')}
                    placeholder={t('swarm.board.searchPlaceholder')}
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                  />
                </div>
                <div className="swarm-board-tags">
                  {TAG_FILTERS.map((tag) => (
                    <button
                      key={tag.id}
                      type="button"
                      className={`swarm-tag-btn${tagFilter === tag.id ? ' is-active' : ''}`}
                      aria-pressed={tagFilter === tag.id}
                      onClick={() => setTagFilter(tag.id)}
                    >
                      {t(tag.key)}
                    </button>
                  ))}
                  {snapshot.board.hasMore ? (
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      disabled={loading}
                      onClick={loadMoreBoard}
                    >
                      {t('swarm.board.loadMore')}
                    </button>
                  ) : null}
                  {!liveSync ? (
                    <button
                      type="button"
                      className="button button--small"
                      disabled={loading}
                      onClick={() => void loadSnapshot({ refresh: true })}
                    >
                      {t('swarm.board.syncNow')}
                    </button>
                  ) : null}
                </div>
              </div>

              {filteredMessages.length === 0 ? (
                <div className="swarm-panel__empty">{t('swarm.board.empty')}</div>
              ) : (
                <div className="swarm-board-list">
                  {filteredMessages.map((msg) => (
                    <BoardMessageRow
                      key={msg.seq}
                      msg={msg}
                      onSelectAgent={toggleMemberFilter}
                    />
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </section>
  );
}
