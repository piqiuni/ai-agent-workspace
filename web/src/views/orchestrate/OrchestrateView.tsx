import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, ArrowUpRight, Bot, ChevronDown, ChevronRight, GitBranch, Plus, RefreshCw, Workflow } from 'lucide-react';
import { ActivityCanvasHead } from '../../components/ActivityCanvasHead';
import {
  api,
  ApiError,
  type CodexWorkerSnapshot,
  type DelegationPlanRecord,
  type DelegationReview,
  type Host,
  type MemoryIndexResponse,
  type PluginWorkflowPreset,
  type TaskItem,
  type WorkerSupervisorStatus,
} from '../../lib/api';
import { formatRelative, shortId } from '../../lib/format';
import { usePluginEcosystem, type ContributedWorkflowPreset } from '../../lib/pluginContributions';
import { Spinner, StatusDot } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/dialogCatalogs';
import { NAVIGATE_ACTIVITY_EVENT } from '../../components/composer/AggregateMentionHelpers';
import { OrchestrateGuidanceCard } from './OrchestrateGuidanceCard';
import { OrchestrateMemoryCard } from './OrchestrateMemoryCard';
import { OrchestrateTasksCard } from './OrchestrateTasksCard';
import { WorkflowPresetsCard } from './WorkflowPresetsCard';
import { DelegationPresetPanel } from './DelegationPresetPanel';

export type OrchestrateTabId = 'all' | 'workers' | 'delegations' | 'tasks' | 'memory';

export interface OrchestrateViewProps {
  userId?: string | null;
  hosts: Host[];
  onOpenSession: (hostId: string, sessionId: string) => void;
  onOpenTasks: () => void;
  onOpenInbox: () => void;
  onOpenDelegationCompose: (preset?: PluginWorkflowPreset) => void;
  onOpenDelegationReview: (delegationId: string | null) => void;
  onOpenWorkerInspector: () => void;
  onOpenSettings: () => void;
  onOpenPlan?: () => void;
  onOpenChatDelegation?: () => void;
  workflowPresets?: readonly ContributedWorkflowPreset[];
  initialTab?: OrchestrateTabId;
  initialDelegations?: DelegationPlanRecord[];
  initialTasks?: TaskItem[];
  initialWorkers?: CodexWorkerSnapshot[];
  autoLoad?: boolean;
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function workerTone(state: string): 'online' | 'error' | 'waiting' | 'unknown' {
  if (state === 'succeeded') return 'online';
  if (state === 'failed' || state === 'outcome_unknown') return 'error';
  if (state === 'queued' || state === 'dispatching' || state === 'running' || state === 'cancel_requested') {
    return 'waiting';
  }
  return 'unknown';
}

function workerBadgeTone(state: string): 'working' | 'done' | 'waiting' | 'killed' {
  if (state === 'succeeded') return 'done';
  if (state === 'failed' || state === 'canceled' || state === 'outcome_unknown') return 'killed';
  if (state === 'running' || state === 'cancel_requested') return 'working';
  return 'waiting';
}

const WORKER_STATE_KEY: Record<string, string> = {
  queued: 'shell.orchestrate.workers.state.queued',
  dispatching: 'shell.orchestrate.workers.state.dispatching',
  running: 'shell.orchestrate.workers.state.running',
  cancel_requested: 'shell.orchestrate.workers.state.cancel_requested',
  succeeded: 'shell.orchestrate.workers.state.succeeded',
  failed: 'shell.orchestrate.workers.state.failed',
  canceled: 'shell.orchestrate.workers.state.canceled',
  outcome_unknown: 'shell.orchestrate.workers.state.outcome_unknown',
};

const PERMISSION_LABEL_KEY: Record<string, string> = {
  readonly: 'dialog.delegation.permissionReadonly',
  workspace: 'dialog.delegation.permissionWorkspace',
  full: 'dialog.delegation.permissionFull',
};

export function summarizeOrchestrateWorkers(workers: readonly CodexWorkerSnapshot[]) {
  let running = 0;
  let waiting = 0;
  let done = 0;
  for (const item of workers) {
    const state = item.execution.state;
    if (state === 'running' || state === 'cancel_requested') running += 1;
    else if (state === 'queued' || state === 'dispatching') waiting += 1;
    else if (state === 'succeeded') done += 1;
  }
  return { total: workers.length, running, waiting, done };
}

export function OrchestrateView({
  userId = null,
  hosts,
  onOpenSession,
  onOpenTasks,
  onOpenInbox,
  onOpenDelegationCompose,
  onOpenDelegationReview,
  onOpenWorkerInspector,
  onOpenSettings,
  onOpenPlan,
  onOpenChatDelegation,
  workflowPresets,
  initialTab = 'all',
  initialDelegations,
  initialTasks,
  initialWorkers,
  autoLoad = true,
}: OrchestrateViewProps) {
  const { t } = useT();
  const ecosystem = usePluginEcosystem();
  const activePresets = workflowPresets ?? ecosystem.contributions.workflowPresets;
  const [activeTab, setActiveTab] = useState<OrchestrateTabId>(initialTab);
  const [loading, setLoading] = useState(autoLoad);
  const [delegations, setDelegations] = useState<DelegationPlanRecord[]>(initialDelegations ?? []);
  const [reviews, setReviews] = useState<DelegationReview[]>([]);
  const [delegationsError, setDelegationsError] = useState('');
  const [tasks, setTasks] = useState<TaskItem[]>(initialTasks ?? []);
  const [tasksError, setTasksError] = useState('');
  const [clearingFailed, setClearingFailed] = useState(false);
  const [workers, setWorkers] = useState<CodexWorkerSnapshot[]>(initialWorkers ?? []);
  const [supervisor, setSupervisor] = useState<WorkerSupervisorStatus | null>(null);
  const [workersError, setWorkersError] = useState('');
  const [expandedWorkers, setExpandedWorkers] = useState<Record<string, boolean>>({});
  const [memoryQuery, setMemoryQuery] = useState('');
  const [memoryIndex, setMemoryIndex] = useState<MemoryIndexResponse | null>(null);
  const [memoryError, setMemoryError] = useState('');

  const hostNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const host of hosts) map.set(host.id, host.name);
    return map;
  }, [hosts]);

  const loadMemory = useCallback(
    async (query: string) => {
      try {
        const result = await api.memoryIndex({ q: query.trim() || undefined, limit: 10 });
        setMemoryIndex(result);
        setMemoryError('');
      } catch (cause) {
        setMemoryError(messageOf(cause, t('shell.orchestrate.memory.error')));
      }
    },
    [t],
  );

  const loadAll = useCallback(
    async (query = memoryQuery) => {
      setLoading(true);
      const [delegationsRes, reviewsRes, tasksRes, workersRes, supervisorRes, memoryRes] =
        await Promise.allSettled([
          api.delegations(),
          api.delegationReviews(),
          api.listTasks({ limit: 50 }),
          api.workers(),
          api.workerSupervisor(),
          api.memoryIndex({ q: query.trim() || undefined, limit: 10 }),
        ]);

      if (delegationsRes.status === 'fulfilled') {
        setDelegations(delegationsRes.value.delegations);
        setDelegationsError('');
      } else {
        setDelegationsError(messageOf(delegationsRes.reason, t('shell.orchestrate.delegations.error')));
      }
      if (reviewsRes.status === 'fulfilled') setReviews(reviewsRes.value.reviews);
      if (tasksRes.status === 'fulfilled') {
        setTasks(tasksRes.value.tasks);
        setTasksError('');
      } else {
        setTasksError(messageOf(tasksRes.reason, t('shell.orchestrate.tasks.error')));
      }
      if (workersRes.status === 'fulfilled') {
        setWorkers(workersRes.value.workers);
        setWorkersError('');
      } else {
        setWorkersError(messageOf(workersRes.reason, t('shell.orchestrate.workers.error')));
      }
      if (supervisorRes.status === 'fulfilled') setSupervisor(supervisorRes.value);
      if (memoryRes.status === 'fulfilled') {
        setMemoryIndex(memoryRes.value);
        setMemoryError('');
      } else {
        setMemoryError(messageOf(memoryRes.reason, t('shell.orchestrate.memory.error')));
      }
      setLoading(false);
    },
    [memoryQuery, t],
  );

  useEffect(() => {
    if (!autoLoad) return;
    void loadAll('');
  }, [autoLoad]);

  const delegationById = useMemo(() => {
    const map = new Map<string, DelegationPlanRecord>();
    for (const plan of delegations) map.set(plan.id, plan);
    return map;
  }, [delegations]);

  const reviewByPlanId = useMemo(() => {
    const map = new Map<string, DelegationReview>();
    for (const review of reviews) {
      for (const planId of review.planIds ?? []) map.set(planId, review);
    }
    return map;
  }, [reviews]);

  const workerStats = useMemo(() => summarizeOrchestrateWorkers(workers), [workers]);

  const handleClearFailedTasks = useCallback(async () => {
    setClearingFailed(true);
    try {
      await api.clearFailedTasks();
      const refreshed = await api.listTasks({ limit: 50 });
      setTasks(refreshed.tasks);
      setTasksError('');
    } catch (cause) {
      setTasksError(messageOf(cause, t('shell.orchestrate.tasks.error')));
    } finally {
      setClearingFailed(false);
    }
  }, [t]);

  const showWorkers = activeTab === 'all' || activeTab === 'workers';
  const showDelegations = activeTab === 'all' || activeTab === 'delegations';
  const showTasks = activeTab === 'all' || activeTab === 'tasks';
  const showMemory = activeTab === 'all' || activeTab === 'memory';

  const tabs: Array<{ id: OrchestrateTabId; label: string; count?: number }> = [
    { id: 'all', label: t('shell.orchestrate.tab.all') },
    { id: 'workers', label: t('shell.orchestrate.tab.workers'), count: workerStats.total },
    { id: 'delegations', label: t('shell.orchestrate.tab.delegations'), count: delegations.length },
    { id: 'tasks', label: t('shell.orchestrate.tab.tasks'), count: tasks.length },
    { id: 'memory', label: t('shell.orchestrate.tab.memory'), count: memoryIndex?.totals.entriesMatched },
  ];

  const toggleWorkerExpand = (executionId: string) => {
    setExpandedWorkers((cur) => ({ ...cur, [executionId]: !cur[executionId] }));
  };

  const handleOpenChatDelegation = () => {
    if (onOpenChatDelegation) {
      onOpenChatDelegation();
      return;
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent(NAVIGATE_ACTIVITY_EVENT, { detail: { activity: 'sessions' } }),
      );
    }
  };

  const handleOpenPlan = () => {
    if (onOpenPlan) return onOpenPlan();
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(NAVIGATE_ACTIVITY_EVENT, { detail: { activity: 'plan' } }));
  };

  return (
    <div className="activity-canvas-stack" data-testid="orchestrate-view">
      <ActivityCanvasHead
        icon={<Workflow size={16} />}
        title={t('shell.orchestrate.title')}
        description={t('shell.orchestrate.subtitle')}
        flowIndicator={
          <span className="plan-orch-flow" data-testid="orchestrate-plan-flow">
            <span className="plan-orch-flow__step">{t('shell.orchestrate.flowStepPlan')}</span>
            <ArrowRight size={11} className="plan-orch-flow__arrow" aria-hidden="true" />
            <span className="plan-orch-flow__step is-current">{t('shell.orchestrate.flowStepOrchestrate')}</span>
          </span>
        }
        actions={
          <button type="button" className="button button--small button--ghost" data-testid="orchestrate-nav-plan-btn" onClick={handleOpenPlan}>
            <ArrowLeft size={12} aria-hidden="true" /><span>{t('shell.orchestrate.goPlan')}</span>
          </button>
        }
      />
      <section className="canvas-card orchestrate-hero" data-testid="orchestrate-hero">
        <div className="orchestrate-hero__bar">
          <div
            className="orchestrate-tabs"
            role="tablist"
            aria-label={t('shell.orchestrate.tabsLabel')}
            data-testid="orchestrate-tabs"
          >
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                className={`orchestrate-tabs__btn${activeTab === tab.id ? ' is-active' : ''}`}
                data-orchestrate-tab={tab.id}
                onClick={() => setActiveTab(tab.id)}
              >
                <span>{tab.label}</span>
                {typeof tab.count === 'number' && tab.count > 0 ? (
                  <span className="orchestrate-tabs__count">{tab.count}</span>
                ) : null}
              </button>
            ))}
          </div>

          <div className="orchestrate-hero__right">
            <div className="orchestrate-hero__stats" data-testid="orchestrate-worker-stats">
              {workerStats.total === 0 ? (
                <span className="orchestrate-stat-strip__idle">
                  {t('shell.orchestrate.workers.statTotal', { count: 0 })}
                </span>
              ) : (
                <>
                  <span className="orchestrate-stat-strip__item">
                    {t('shell.orchestrate.workers.statTotal', { count: workerStats.total })}
                  </span>
                  {workerStats.running > 0 ? (
                    <span className="orchestrate-stat-strip__item is-accent">
                      {t('shell.orchestrate.workers.statRunning', { count: workerStats.running })}
                    </span>
                  ) : null}
                  {workerStats.waiting > 0 ? (
                    <span className="orchestrate-stat-strip__item is-warn">
                      {t('shell.orchestrate.workers.statWaiting', { count: workerStats.waiting })}
                    </span>
                  ) : null}
                  {workerStats.done > 0 ? (
                    <span className="orchestrate-stat-strip__item is-ok">
                      {t('shell.orchestrate.workers.statDone', { count: workerStats.done })}
                    </span>
                  ) : null}
                </>
              )}
            </div>

            <div className="orchestrate-hero__actions">
              <button
                type="button"
                className="button button--small button--accent"
                onClick={() => onOpenDelegationCompose()}
              >
                <Plus size={12} aria-hidden="true" />
                <span>{t('shell.orchestrate.newPlan')}</span>
              </button>
              <button
                type="button"
                className="button button--small button--ghost"
                disabled={loading}
                onClick={() => void loadAll()}
              >
                {loading ? <Spinner size={12} /> : <RefreshCw size={12} aria-hidden="true" />}
                <span>{t('shell.orchestrate.refresh')}</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      <OrchestrateGuidanceCard
        onApplyTemplate={(preset) => onOpenDelegationCompose(preset)}
        onOpenChatDelegation={handleOpenChatDelegation}
      />

      <div className={`activity-canvas-grid${activeTab === 'all' ? ' activity-canvas-grid--two' : ''}`}>
        {showWorkers ? (
          <section className="canvas-card" aria-label={t('shell.orchestrate.section.workers')}>
            <header className="canvas-card__head">
              <div className="canvas-card__title-group">
                <Bot size={14} aria-hidden="true" />
                <h2 className="canvas-card__title">{t('shell.orchestrate.section.workers')}</h2>
              </div>
              <div className="canvas-card__actions">
                <span className="canvas-chip">
                  {t('shell.orchestrate.workers.count', {
                    active: workerStats.running + workerStats.waiting,
                    total: workerStats.total,
                  })}
                </span>
                <button
                  type="button"
                  className="button button--small button--ghost"
                  onClick={onOpenWorkerInspector}
                >
                  {t('shell.orchestrate.openWorkerInspector')}
                </button>
              </div>
            </header>

            <p className="canvas-note">
              {t('shell.orchestrate.workers.intro')}
              {supervisor?.enabled
                ? ` · ${t('shell.orchestrate.workers.supervisorOn', {
                    active: supervisor.activeWorkers,
                    tokens: supervisor.spentTokens,
                  })}`
                : ''}
            </p>

            {workersError ? <div className="field-error">{workersError}</div> : null}

            {workers.length === 0 ? (
              <p className="canvas-note">{t('shell.orchestrate.workers.empty')}</p>
            ) : (
              <div className="swarm-workers-list" data-testid="orchestrate-workers-list">
                {workers.map((snapshot) => {
                  const execId = snapshot.execution.executionId;
                  const plan = delegationById.get(snapshot.execution.delegationId);
                  const canJump = Boolean(plan?.sourceHostId && plan?.sourceSessionId);
                  const expanded = Boolean(expandedWorkers[execId]);
                  const tone = workerBadgeTone(snapshot.execution.state);
                  const stateKey = WORKER_STATE_KEY[snapshot.execution.state];
                  const stateLabel = stateKey ? t(stateKey as never) : snapshot.execution.state;
                  const title = plan?.taskPrompt ?? shortId(snapshot.execution.delegationId, 16);
                  const hostLabel = plan?.targetHostId
                    ? hostNames.get(plan.targetHostId) ?? shortId(plan.targetHostId, 12)
                    : null;
                  const changedFiles = snapshot.worker?.worktree?.changedFiles ?? [];
                  const summaryText = snapshot.worker?.worktree
                    ? t('shell.orchestrate.workers.worktree', {
                        branch: snapshot.worker.worktree.branch,
                        files: changedFiles.length,
                      })
                    : shortId(execId, 12);

                  return (
                    <article
                      key={execId}
                      className={`swarm-worker-row swarm-worker-row--${tone}${expanded ? ' is-expanded' : ''}`}
                      data-orchestrate-worker={execId}
                      data-orchestrate-worker-expanded={expanded ? 'true' : 'false'}
                    >
                      <div className="swarm-worker-row__top">
                        <button
                          type="button"
                          className="swarm-worker-row__toggle"
                          aria-expanded={expanded}
                          aria-label={expanded ? t('shell.orchestrate.workers.collapse') : t('shell.orchestrate.workers.expand')}
                          onClick={() => toggleWorkerExpand(execId)}
                        >
                          <span className="swarm-worker-row__chevron" aria-hidden="true">
                            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                          </span>
                          <StatusDot status={workerTone(snapshot.execution.state)} />
                          <span className="swarm-worker-row__name" title={title}>{title}</span>
                          <span className={`swarm-worker-row__badge swarm-worker-row__badge--${tone}`}>
                            {stateLabel}
                          </span>
                          <span className="swarm-worker-row__summary">{summaryText}</span>
                          <span className="swarm-worker-row__time">
                            {formatRelative(snapshot.execution.updatedAt)}
                          </span>
                        </button>
                      </div>

                      {expanded ? (
                        <div className="swarm-worker-row__details">
                          {plan?.taskPrompt ? (
                            <p className="swarm-worker-row__brief">{plan.taskPrompt}</p>
                          ) : null}
                          <div className="swarm-worker-row__meta">
                            <code className="canvas-code">{shortId(execId, 18)}</code>
                            {hostLabel ? (
                              <span className="canvas-chip">
                                {t('shell.orchestrate.workers.hostLabel', { host: hostLabel })}
                              </span>
                            ) : null}
                            <span className="canvas-chip">{summaryText}</span>
                            {canJump ? (
                              <button
                                type="button"
                                className="button button--small"
                                onClick={() => onOpenSession(plan!.sourceHostId!, plan!.sourceSessionId!)}
                              >
                                <ArrowUpRight size={12} aria-hidden="true" />
                                <span>{t('shell.orchestrate.openSession')}</span>
                              </button>
                            ) : null}
                          </div>
                          {changedFiles.length > 0 ? (
                            <div className="swarm-worker-row__logs">
                              <span className="swarm-worker-row__logs-title">
                                {t('shell.orchestrate.workers.changedFilesLabel', { count: changedFiles.length })}
                              </span>
                              <ul className="swarm-worker-row__log-list">
                                {changedFiles.slice(0, 12).map((file) => (
                                  <li className="swarm-worker-row__log-item" key={file}>
                                    <code className="swarm-worker-row__log-text">{file}</code>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        ) : null}

        {showTasks ? (
          <OrchestrateTasksCard
            tasks={tasks}
            tasksError={tasksError}
            clearingFailed={clearingFailed}
            onClearFailed={() => void handleClearFailedTasks()}
            onOpenTasks={onOpenTasks}
            onOpenInbox={onOpenInbox}
            onOpenSession={onOpenSession}
          />
        ) : null}

        {showDelegations ? (
          <section className="canvas-card" aria-label={t('shell.orchestrate.section.delegations')}>
            <header className="canvas-card__head">
              <div className="canvas-card__title-group">
                <GitBranch size={14} aria-hidden="true" />
                <h2 className="canvas-card__title">{t('shell.orchestrate.section.delegations')}</h2>
              </div>
              <div className="canvas-card__actions">
                <span className="canvas-chip">
                  {t('shell.orchestrate.delegations.count', { count: delegations.length })}
                </span>
                <button
                  type="button"
                  className="button button--small button--ghost"
                  onClick={() => onOpenDelegationReview(null)}
                >
                  {t('shell.orchestrate.openReview')}
                </button>
              </div>
            </header>

            <p className="canvas-note">{t('shell.orchestrate.delegations.intro')}</p>

            {delegationsError ? <div className="field-error">{delegationsError}</div> : null}

            {delegations.length === 0 ? (
              <p className="canvas-note">{t('shell.orchestrate.delegations.empty')}</p>
            ) : (
              <div className="canvas-list">
                {delegations.slice(0, 8).map((plan) => {
                  const review = reviewByPlanId.get(plan.id);
                  const hostLabel = hostNames.get(plan.targetHostId) ?? shortId(plan.targetHostId, 12);
                  const hasSourceSession = Boolean(plan.sourceHostId && plan.sourceSessionId);
                  return (
                    <article className="canvas-row" key={plan.id}>
                      <div className="canvas-row__main">
                        <div className="canvas-row__head">
                          <span className="canvas-row__title">{plan.taskPrompt}</span>
                          <span className="canvas-chip">{plan.targetProviderId}</span>
                          {review ? (
                            <span className="canvas-chip canvas-chip--accent">
                              {t('shell.orchestrate.delegations.rounds', {
                                completed: review.rounds.completed,
                                limit: review.rounds.limit,
                              })}
                            </span>
                          ) : null}
                        </div>
                        <p className="canvas-row__meta">
                          {hostLabel} · {PERMISSION_LABEL_KEY[plan.permission] ? t(PERMISSION_LABEL_KEY[plan.permission] as never) : plan.permission} · {formatRelative(plan.updatedAt ?? plan.createdAt)}
                        </p>
                      </div>
                      <div className="canvas-row__actions">
                        <button
                          type="button"
                          className="button button--small button--ghost"
                          onClick={() => onOpenDelegationReview(plan.id)}
                        >
                          {t('shell.orchestrate.reviewPlan')}
                        </button>
                        {hasSourceSession ? (
                          <button
                            type="button"
                            className="button button--small"
                            onClick={() => onOpenSession(plan.sourceHostId!, plan.sourceSessionId!)}
                          >
                            <ArrowUpRight size={12} aria-hidden="true" />
                            <span>{t('shell.orchestrate.openSession')}</span>
                          </button>
                        ) : null}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        ) : null}

        {showMemory ? (
          <OrchestrateMemoryCard
            memoryIndex={memoryIndex}
            memoryQuery={memoryQuery}
            memoryError={memoryError}
            onQueryChange={setMemoryQuery}
            onRefresh={(query) => void loadMemory(query)}
            onOpenSettings={onOpenSettings}
          />
        ) : null}
      </div>

      {showDelegations ? (
        <DelegationPresetPanel
          userId={userId}
          hosts={hosts}
          onOpenDelegationReview={onOpenDelegationReview}
        />
      ) : null}

      {showDelegations ? (
        <WorkflowPresetsCard
          presets={activePresets}
          onApplyPreset={(preset) => onOpenDelegationCompose(preset)}
        />
      ) : null}
    </div>
  );
}
