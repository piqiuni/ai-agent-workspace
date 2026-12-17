import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronUp, Network, Pause, Play, RefreshCw, X } from 'lucide-react';
import {
  api,
  ApiError,
  type AgySwarmBoardMessage,
  type AgySwarmSnapshot,
  type AgySwarmUpdateEvent,
  type SessionStatus,
  type SessionSummary,
} from '../../lib/api';
import {
  applyAgySwarmUpdate,
  deriveSwarmLifecycle,
  filterBoardMessages,
  findMemberDrilldownSession,
  mergeSwarmSnapshots,
  sortSwarmMembers,
  summarizeSwarmCounts,
  tokenizeBoardMessage,
  type SwarmBoardTagFilter,
  type SwarmLifecycle,
} from '../../lib/agySwarmModel';
import { formatRelative } from '../../lib/format';
import { IconButton, Spinner } from '../ui';
import { useT } from '../../i18n/store';
import type { MessageKey } from '../../i18n/types';
import { SwarmWorkerRow } from './SwarmWorkerRow';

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
  sessionStatus?: SessionStatus;
  onOpenSession?: (hostId: string, sessionId: string) => void;
  onClose: () => void;
}

const LIFECYCLE_KEY: Record<SwarmLifecycle, MessageKey> = {
  live: 'swarm.lifecycle.live',
  ended: 'swarm.lifecycle.ended',
  unknown: 'swarm.lifecycle.unknown',
};

const PLAN_STATUS_KEY: Record<string, MessageKey> = {
  pending: 'swarm.plan.status.pending',
  in_progress: 'swarm.plan.status.in_progress',
  done: 'swarm.plan.status.done',
  skipped: 'swarm.plan.status.skipped',
  failed: 'swarm.plan.status.failed',
  incomplete: 'swarm.plan.status.incomplete',
  unknown: 'swarm.plan.status.unknown',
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

export function AgySwarmPanel(props: AgySwarmPanelProps) {
  const initial = props.initialSnapshot;
  return <SwarmSessionPanel key={JSON.stringify([props.hostId, props.conversationId])} {...props}
    initialSnapshot={initial?.conversationId.toLowerCase() === props.conversationId?.toLowerCase() ? initial : null} />;
}

function SwarmSessionPanel({
  hostId,
  conversationId,
  initialSnapshot = null,
  liveUpdate = null,
  hostSessions = [],
  currentSessionId = null,
  sessionStatus,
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
  const [titleExpanded, setTitleExpanded] = useState(false);
  const [expandedMembers, setExpandedMembers] = useState<Record<string, boolean>>({});
  const [agentFilter, setAgentFilter] = useState('all');
  const [tagFilter, setTagFilter] = useState<SwarmBoardTagFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [boardLimit, setBoardLimit] = useState(50);
  const boardRef = useRef<HTMLElement>(null);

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
    if (!hostId || !conversationId || initialSnapshot) return;
    void loadSnapshot({ limit: 50, sinceSeq: 0 });
  }, [hostId, conversationId]);

  useEffect(() => {
    if (deriveSwarmLifecycle(sessionStatus) !== 'live' || !liveSync || !liveUpdate || !conversationId) return;
    if (liveUpdate.conversationId.toLowerCase() !== conversationId.toLowerCase()) return;
    setSnapshot((current) => applyAgySwarmUpdate(current, liveUpdate));
  }, [conversationId, liveSync, liveUpdate, sessionStatus]);

  const lifecycle = deriveSwarmLifecycle(sessionStatus);
  const counts = useMemo(() => summarizeSwarmCounts(snapshot, lifecycle), [lifecycle, snapshot]);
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

  const messagesByAgent = useMemo(() => {
    const map = new Map<string, AgySwarmBoardMessage[]>();
    for (const msg of snapshot?.board.messages ?? []) {
      const key = msg.agent.toLowerCase();
      const list = map.get(key) ?? [];
      list.push(msg);
      map.set(key, list);
    }
    return map;
  }, [snapshot?.board.messages]);

  const toggleMemberExpand = (name: string) => {
    setExpandedMembers((current) => ({ ...current, [name]: !current[name] }));
  };

  const toggleMemberFilter = (name: string) => {
    setAgentFilter((current) => (current === name ? 'all' : name));
  };

  const panelTitle =
    snapshot?.plan?.title?.trim() || snapshot?.summary.title?.trim() || t('swarm.panel.title');

  return (
    <section
      className="swarm-panel"
      aria-label={t('swarm.panel.title')}
      data-swarm-lifecycle={lifecycle}
    >
      <header className="swarm-panel__head">
        <button
          type="button"
          className={`swarm-panel__title${titleExpanded ? ' is-expanded' : ''}`}
          aria-expanded={titleExpanded}
          aria-label={
            titleExpanded ? t('swarm.panel.collapseTitle') : t('swarm.panel.expandTitle')
          }
          title={panelTitle}
          onClick={() => setTitleExpanded((open) => !open)}
        >
          <Network size={14} aria-hidden="true" />
          <span>{panelTitle}</span>
          {titleExpanded ? (
            <ChevronUp size={12} aria-hidden="true" />
          ) : (
            <ChevronDown size={12} aria-hidden="true" />
          )}
        </button>
        <div className="swarm-panel__actions">
          <span className={`swarm-lifecycle swarm-lifecycle--${sessionStatus === 'error' ? 'error' : lifecycle}`}>
            {t(sessionStatus === 'error' ? 'swarm.lifecycle.error' : LIFECYCLE_KEY[lifecycle])}
          </span>
          {lifecycle === 'live' ? (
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
          ) : null}
          <IconButton
            icon={RefreshCw}
            label={t('swarm.panel.refresh')}
            disabled={loading || !hostId || !conversationId}
            onClick={() => void loadSnapshot({ refresh: true })}
          />
          <IconButton icon={X} label={t('common.action.close')} onClick={onClose} />
        </div>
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
              <div className="swarm-overview-card" data-swarm-lifecycle={lifecycle}>
                <div className="swarm-stat-pills" data-testid="swarm-overview-counts">
                  <span className="swarm-pill">
                    {t('swarm.overview.membersTotal', { count: counts.totalMembers })}
                  </span>
                  {lifecycle === 'live' ? (
                    <>
                      <span className="swarm-pill swarm-pill--working">
                        {t('swarm.overview.active', { count: counts.activeCount })}
                      </span>
                      <span className="swarm-pill swarm-pill--waiting">
                        {t('swarm.overview.waiting', { count: counts.waitingCount - counts.blockedCount })}
                      </span>
                    </>
                  ) : null}
                  {counts.blockedCount > 0 ? (
                    <button type="button" className="swarm-pill swarm-pill--blocked" onClick={() => {
                      setAgentFilter('all');
                      setTagFilter('stall');
                      setSearchQuery('');
                      boardRef.current?.scrollIntoView({ block: 'start' });
                    }}>{t('swarm.overview.blocked', { count: counts.blockedCount })}</button>
                  ) : null}
                  {counts.unknownCount > 0 && <span className="swarm-pill">{t('swarm.overview.unknown', { count: counts.unknownCount })}</span>}
                  <span className="swarm-pill swarm-pill--done">
                    {t('swarm.overview.done', { count: counts.doneCount })}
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
                    {snapshot.plan.steps.map((step, index) => {
                      const status = lifecycle !== 'live' && (step.status === 'pending' || step.status === 'in_progress')
                        ? lifecycle === 'ended' ? 'incomplete' : 'unknown' : step.status;
                      return (
                        <li key={`${step.title}-${index}`} className={`swarm-plan-step swarm-plan-step--${status}`}>
                          <span className="swarm-plan-step__status">
                            {t(PLAN_STATUS_KEY[status] ?? 'swarm.plan.status.unknown')}
                          </span>
                          <details className="swarm-plan-step__title">
                            <summary title={step.title}>
                              <ChevronDown size={14} aria-hidden="true" />
                              {step.title}
                            </summary>
                          </details>
                        </li>
                      );
                    })}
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

            <section
              className="swarm-section"
              aria-label={t('swarm.members.title')}
              data-swarm-lifecycle={lifecycle}
            >
              <div className="swarm-section__head">
                <h3 className="swarm-section__title">{t('swarm.members.title')}</h3>
                <span className="swarm-section__meta">{sortedMembers.length}</span>
              </div>
              {sortedMembers.length === 0 ? (
                <div className="swarm-panel__empty">{t('swarm.members.empty')}</div>
              ) : (
                <div className="swarm-workers-list" data-testid="swarm-workers-list">
                  {sortedMembers.map((member) => {
                    const drillSession =
                      hostId && onOpenSession
                        ? findMemberDrilldownSession(member, hostSessions, currentSessionId)
                        : null;
                    return (
                      <SwarmWorkerRow
                        key={member.name}
                        member={member}
                        memberMessages={messagesByAgent.get(member.name.toLowerCase()) ?? []}
                        expanded={Boolean(expandedMembers[member.name])}
                        selectedForFilter={agentFilter === member.name}
                        drillSession={drillSession}
                        hostId={hostId}
                        lifecycle={lifecycle}
                        onToggleExpand={toggleMemberExpand}
                        onFilterBoard={toggleMemberFilter}
                        onOpenSession={onOpenSession}
                      />
                    );
                  })}
                </div>
              )}
            </section>

            <section
              ref={boardRef}
              className="swarm-section"
              aria-label={t(
                lifecycle === 'live' ? 'swarm.board.title' : 'swarm.board.historicalTitle',
              )}
              data-swarm-lifecycle={lifecycle}
            >
              <div className="swarm-section__head">
                <h3 className="swarm-section__title">
                  {t(lifecycle === 'live' ? 'swarm.board.title' : 'swarm.board.historicalTitle')}
                </h3>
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
