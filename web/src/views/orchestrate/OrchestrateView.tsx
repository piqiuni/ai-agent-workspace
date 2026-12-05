import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight, BookOpen, Bot, FileDiff, GitBranch, ListTodo, Plus, RefreshCw, Search,
} from 'lucide-react';
import {
  api, ApiError, type CodexWorkerSnapshot, type DelegationPlanRecord, type DelegationReview,
  type Host, type MemoryIndexResponse, type PluginWorkflowPreset, type TaskItem,
  type WorkerSupervisorStatus,
} from '../../lib/api';
import { formatRelative, shortId } from '../../lib/format';
import { usePluginEcosystem, type ContributedWorkflowPreset } from '../../lib/pluginContributions';
import {
  taskKindLabel, taskProviderLabel, taskStateLabel, taskStateTone, taskTitle,
} from '../../lib/taskCenter';
import { Spinner, StatusDot } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/dialogCatalogs';
import { WorkflowPresetsCard } from './WorkflowPresetsCard';

export interface OrchestrateViewProps {
  hosts: Host[];
  onOpenSession: (hostId: string, sessionId: string) => void;
  onOpenTasks: () => void;
  onOpenInbox: () => void;
  onOpenDelegationCompose: (preset?: PluginWorkflowPreset) => void;
  onOpenDelegationReview: (delegationId: string | null) => void;
  onOpenWorkerInspector: () => void;
  onOpenSettings: () => void;
  workflowPresets?: readonly ContributedWorkflowPreset[];
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function workerTone(state: string): 'online' | 'error' | 'waiting' | 'unknown' {
  if (state === 'succeeded') return 'online';
  if (state === 'failed' || state === 'outcome_unknown') return 'error';
  if (
    state === 'queued' ||
    state === 'dispatching' ||
    state === 'running' ||
    state === 'cancel_requested'
  ) {
    return 'waiting';
  }
  return 'unknown';
}

function toneChipClass(tone: ReturnType<typeof taskStateTone>): string {
  if (tone === 'ok') return 'canvas-chip canvas-chip--ok';
  if (tone === 'bad') return 'canvas-chip canvas-chip--danger';
  if (tone === 'warn') return 'canvas-chip canvas-chip--warn';
  return 'canvas-chip';
}

/**
 * Full-canvas Plan & Orchestrate control center (Activity Bar domain ②).
 * Aggregates read-only views over delegations/WP8.9 rounds, task center,
 * Codex Workers, and cross-project memory with one-click navigation back to
 * domain ① sessions. Obeys ADR 0017, ADR 0019, and ADR 0022.
 */
export function OrchestrateView({
  hosts, onOpenSession, onOpenTasks, onOpenInbox, onOpenDelegationCompose,
  onOpenDelegationReview, onOpenWorkerInspector, onOpenSettings, workflowPresets,
}: OrchestrateViewProps) {
  const { t } = useT();
  const ecosystem = usePluginEcosystem();
  const activePresets = workflowPresets ?? ecosystem.contributions.workflowPresets;
  const [loading, setLoading] = useState(true);
  const [delegations, setDelegations] = useState<DelegationPlanRecord[]>([]);
  const [reviews, setReviews] = useState<DelegationReview[]>([]);
  const [delegationsError, setDelegationsError] = useState('');
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [tasksError, setTasksError] = useState('');
  const [workers, setWorkers] = useState<CodexWorkerSnapshot[]>([]);
  const [supervisor, setSupervisor] = useState<WorkerSupervisorStatus | null>(null);
  const [workersError, setWorkersError] = useState('');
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
        const result = await api.memoryIndex({
          q: query.trim() || undefined,
          limit: 10,
        });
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
      const [
        delegationsRes,
        reviewsRes,
        tasksRes,
        workersRes,
        supervisorRes,
        memoryRes,
      ] = await Promise.allSettled([
        api.delegations(),
        api.delegationReviews(),
        api.listTasks({ limit: 30 }),
        api.workers(),
        api.workerSupervisor(),
        api.memoryIndex({ q: query.trim() || undefined, limit: 10 }),
      ]);

      if (delegationsRes.status === 'fulfilled') {
        setDelegations(delegationsRes.value.delegations);
        setDelegationsError('');
      } else {
        setDelegationsError(
          messageOf(delegationsRes.reason, t('shell.orchestrate.delegations.error')),
        );
      }

      if (reviewsRes.status === 'fulfilled') {
        setReviews(reviewsRes.value.reviews);
      }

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
        setWorkersError(
          messageOf(workersRes.reason, t('shell.orchestrate.workers.error')),
        );
      }

      if (supervisorRes.status === 'fulfilled') {
        setSupervisor(supervisorRes.value);
      }

      if (memoryRes.status === 'fulfilled') {
        setMemoryIndex(memoryRes.value);
        setMemoryError('');
      } else {
        setMemoryError(
          messageOf(memoryRes.reason, t('shell.orchestrate.memory.error')),
        );
      }

      setLoading(false);
    },
    [memoryQuery, t],
  );

  useEffect(() => {
    void loadAll('');
  }, []);

  const delegationById = useMemo(() => {
    const map = new Map<string, DelegationPlanRecord>();
    for (const plan of delegations) map.set(plan.id, plan);
    return map;
  }, [delegations]);

  const reviewByPlanId = useMemo(() => {
    const map = new Map<string, DelegationReview>();
    for (const review of reviews) {
      for (const planId of review.planIds ?? []) {
        map.set(planId, review);
      }
    }
    return map;
  }, [reviews]);

  const runningTaskCount = tasks.filter(
    (entry) => entry.state === 'running' || entry.state === 'cancel_requested',
  ).length;
  const activeWorkerCount = workers.filter((entry) =>
    ['queued', 'dispatching', 'running', 'cancel_requested'].includes(
      entry.execution.state,
    ),
  ).length;

  return (
    <div className="activity-canvas-stack">
      <div className="activity-canvas-toolbar">
        <div className="activity-canvas-toolbar__group">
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
            className="button button--small"
            onClick={() => onOpenDelegationReview(null)}
          >
            <FileDiff size={12} aria-hidden="true" />
            <span>{t('shell.orchestrate.openReview')}</span>
          </button>
          <button
            type="button"
            className="button button--small"
            aria-label={t('console.action.tasks')}
            onClick={onOpenTasks}
          >
            <ListTodo size={12} aria-hidden="true" />
            <span>{t('shell.orchestrate.openTasksDialog')}</span>
          </button>
          <button
            type="button"
            className="button button--small"
            onClick={onOpenWorkerInspector}
          >
            <Bot size={12} aria-hidden="true" />
            <span>{t('shell.orchestrate.openWorkerInspector')}</span>
          </button>
        </div>

        <button
          type="button"
          className="button button--small button--ghost"
          disabled={loading}
          onClick={() => void loadAll()}
        >
          {loading ? (
            <Spinner size={12} />
          ) : (
            <RefreshCw size={12} aria-hidden="true" />
          )}
          <span>{t('shell.orchestrate.refresh')}</span>
        </button>
      </div>

      <WorkflowPresetsCard
        presets={activePresets}
        onApplyPreset={(preset) => onOpenDelegationCompose(preset)}
      />

      <div className="activity-canvas-grid activity-canvas-grid--two">
        <section
          className="canvas-card"
          aria-label={t('shell.orchestrate.section.delegations')}
        >
          <header className="canvas-card__head">
            <div className="canvas-card__title-group">
              <GitBranch size={14} aria-hidden="true" />
              <h2 className="canvas-card__title">
                {t('shell.orchestrate.section.delegations')}
              </h2>
            </div>
            <div className="canvas-card__actions">
              <span className="canvas-chip">
                {t('shell.orchestrate.delegations.count', {
                  count: delegations.length,
                })}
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

          {delegationsError ? (
            <div className="field-error">{delegationsError}</div>
          ) : null}

          {delegations.length === 0 ? (
            <p className="canvas-note">{t('shell.orchestrate.delegations.empty')}</p>
          ) : (
            <div className="canvas-list">
              {delegations.slice(0, 8).map((plan) => {
                const review = reviewByPlanId.get(plan.id);
                const hostLabel =
                  hostNames.get(plan.targetHostId) ?? shortId(plan.targetHostId, 12);
                const hasSourceSession = Boolean(
                  plan.sourceHostId && plan.sourceSessionId,
                );
                return (
                  <article className="canvas-row" key={plan.id}>
                    <div className="canvas-row__main">
                      <div className="canvas-row__head">
                        <span className="canvas-row__title">
                          {plan.taskPrompt}
                        </span>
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
                        {hostLabel} · {plan.permission} ·{' '}
                        {formatRelative(plan.updatedAt ?? plan.createdAt)}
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
                          onClick={() =>
                            onOpenSession(
                              plan.sourceHostId!,
                              plan.sourceSessionId!,
                            )
                          }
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

        <section
          className="canvas-card"
          aria-label={t('shell.orchestrate.section.tasks')}
        >
          <header className="canvas-card__head">
            <div className="canvas-card__title-group">
              <ListTodo size={14} aria-hidden="true" />
              <h2 className="canvas-card__title">
                {t('shell.orchestrate.section.tasks')}
              </h2>
            </div>
            <div className="canvas-card__actions">
              <span className="canvas-chip">
                {t('shell.orchestrate.tasks.count', {
                  running: runningTaskCount,
                  total: tasks.length,
                })}
              </span>
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={onOpenTasks}
              >
                {t('shell.orchestrate.openTasksDialog')}
              </button>
            </div>
          </header>

          <p className="canvas-note">{t('shell.orchestrate.tasks.readOnlyNote')}</p>

          {tasksError ? <div className="field-error">{tasksError}</div> : null}

          {tasks.length === 0 ? (
            <p className="canvas-note">{t('shell.orchestrate.tasks.empty')}</p>
          ) : (
            <div className="canvas-list">
              {tasks.slice(0, 8).map((task) => {
                const canOpenSession = Boolean(task.hostId && task.conversationId);
                return (
                  <article className="canvas-row" key={task.id}>
                    <div className="canvas-row__main">
                      <div className="canvas-row__head">
                        <span className={toneChipClass(taskStateTone(task.state))}>
                          {taskStateLabel(task.state, t)}
                        </span>
                        <span className="canvas-chip">
                          {taskKindLabel(task.kind, t)}
                        </span>
                        <span className="canvas-row__title">
                          {taskTitle(task, t)}
                        </span>
                      </div>
                      <p className="canvas-row__meta">
                        {task.hostName} · {taskProviderLabel(task, t)} ·{' '}
                        {formatRelative(task.updatedAt)}
                      </p>
                    </div>
                    <div className="canvas-row__actions">
                      {task.state === 'waiting_approval' ? (
                        <button
                          type="button"
                          className="button button--small button--ghost"
                          onClick={onOpenInbox}
                        >
                          {t('dialog.tasks.openApproval')}
                        </button>
                      ) : null}
                      {canOpenSession ? (
                        <button
                          type="button"
                          className="button button--small"
                          onClick={() =>
                            onOpenSession(task.hostId, task.conversationId!)
                          }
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

        <section
          className="canvas-card"
          aria-label={t('shell.orchestrate.section.workers')}
        >
          <header className="canvas-card__head">
            <div className="canvas-card__title-group">
              <Bot size={14} aria-hidden="true" />
              <h2 className="canvas-card__title">
                {t('shell.orchestrate.section.workers')}
              </h2>
            </div>
            <div className="canvas-card__actions">
              <span className="canvas-chip">
                {t('shell.orchestrate.workers.count', {
                  active: activeWorkerCount,
                  total: workers.length,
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
            {supervisor?.enabled
              ? t('shell.orchestrate.workers.supervisorOn', {
                  active: supervisor.activeWorkers,
                  tokens: supervisor.spentTokens,
                })
              : t('shell.orchestrate.workers.supervisorOff')}
          </p>

          {workersError ? <div className="field-error">{workersError}</div> : null}

          {workers.length === 0 ? (
            <p className="canvas-note">{t('shell.orchestrate.workers.empty')}</p>
          ) : (
            <div className="canvas-list">
              {workers.slice(0, 8).map((snapshot) => {
                const plan = delegationById.get(snapshot.execution.delegationId);
                const canJump = Boolean(plan?.sourceHostId && plan?.sourceSessionId);
                return (
                  <article
                    className="canvas-row"
                    key={snapshot.execution.executionId}
                  >
                    <StatusDot status={workerTone(snapshot.execution.state)} />
                    <div className="canvas-row__main">
                      <div className="canvas-row__head">
                        <span className="canvas-row__title">
                          {plan?.taskPrompt ??
                            shortId(snapshot.execution.delegationId, 12)}
                        </span>
                        <span className="canvas-chip">
                          {snapshot.execution.state}
                        </span>
                      </div>
                      <p className="canvas-row__meta">
                        {snapshot.worker?.worktree
                          ? t('shell.orchestrate.workers.worktree', {
                              branch: snapshot.worker.worktree.branch,
                              files: snapshot.worker.worktree.changedFiles.length,
                            })
                          : shortId(snapshot.execution.executionId, 12)}{' '}
                        · {formatRelative(snapshot.execution.updatedAt)}
                      </p>
                    </div>
                    {canJump ? (
                      <div className="canvas-row__actions">
                        <button
                          type="button"
                          className="button button--small"
                          onClick={() =>
                            onOpenSession(
                              plan!.sourceHostId!,
                              plan!.sourceSessionId!,
                            )
                          }
                        >
                          <ArrowUpRight size={12} aria-hidden="true" />
                          <span>{t('shell.orchestrate.openSession')}</span>
                        </button>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}
        </section>

        <section
          className="canvas-card"
          aria-label={t('shell.orchestrate.section.memory')}
        >
          <header className="canvas-card__head">
            <div className="canvas-card__title-group">
              <BookOpen size={14} aria-hidden="true" />
              <h2 className="canvas-card__title">
                {t('shell.orchestrate.section.memory')}
              </h2>
            </div>
            <div className="canvas-card__actions">
              {memoryIndex ? (
                <span className="canvas-chip">
                  {t('shell.orchestrate.memory.stats', {
                    scanned: memoryIndex.totals.workspacesScanned,
                    matched: memoryIndex.totals.entriesMatched,
                  })}
                </span>
              ) : null}
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={onOpenSettings}
              >
                {t('shell.orchestrate.memory.manageInSettings')}
              </button>
            </div>
          </header>

          <form
            className="canvas-search"
            onSubmit={(event) => {
              event.preventDefault();
              void loadMemory(memoryQuery);
            }}
          >
            <input
              type="search"
              value={memoryQuery}
              placeholder={t('shell.orchestrate.memory.searchPlaceholder')}
              aria-label={t('shell.orchestrate.memory.searchLabel')}
              onChange={(event) => setMemoryQuery(event.target.value)}
            />
            <button type="submit" className="button button--small">
              <Search size={12} aria-hidden="true" />
              <span>{t('common.action.refresh')}</span>
            </button>
          </form>

          {memoryError ? <div className="field-error">{memoryError}</div> : null}

          {!memoryIndex || memoryIndex.entries.length === 0 ? (
            <p className="canvas-note">{t('shell.orchestrate.memory.empty')}</p>
          ) : (
            <div className="canvas-list">
              {memoryIndex.entries.slice(0, 8).map((entry) => (
                <article
                  className="canvas-row"
                  key={`${entry.workspaceId}:${entry.id}`}
                >
                  <div className="canvas-row__main">
                    <div className="canvas-row__head">
                      <span className="canvas-row__title">{entry.title}</span>
                      <span
                        className={`canvas-chip${
                          entry.status === 'active'
                            ? ' canvas-chip--ok'
                            : ' canvas-chip--warn'
                        }`}
                      >
                        {entry.status === 'active'
                          ? t('shell.orchestrate.memory.statusActive')
                          : t('shell.orchestrate.memory.statusStale')}
                      </span>
                    </div>
                    <p className="canvas-row__meta">
                      {entry.hostName} · {entry.appliesTo || entry.source}
                    </p>
                    {entry.summary ? (
                      <p className="canvas-row__meta">{entry.summary}</p>
                    ) : null}
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
