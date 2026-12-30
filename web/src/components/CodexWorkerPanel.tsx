import { useEffect, useMemo, useState } from 'react';
import { startVisibilityInterval } from '../lib/visibilityInterval';
import {
  Bot,
  Copy,
  FileDiff,
  GitBranch,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  api,
  ApiError,
  type CodexWorkerCheckReceipt,
  type CodexWorkerDiff,
  type CodexWorkerReview,
  type CodexWorkerSnapshot,
  type DelegationPlan,
  type SessionUsage,
  type WorkerSupervisorStatus,
} from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { formatRelative } from '../lib/format';
import { IconButton, Spinner } from './ui';
import { useT } from '../i18n/store';
import { SessionRelationSection } from './worker/SessionRelationSection';
import { WorkerCost } from './worker/WorkerCost';
import { WorkerLauncher } from './worker/WorkerLauncher';
import { WorkerDiff } from './worker/WorkerDiff';
import { WorkerLog } from './worker/WorkerLog';
import { WorkerReview } from './worker/WorkerReview';
import { WorkerSupervisor } from './worker/WorkerSupervisor';

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError || cause instanceof Error) {
    return cause.message || fallback;
  }
  return fallback;
}

function stateTone(state: string): 'ok' | 'bad' | 'warn' | 'idle' {
  if (state === 'succeeded') return 'ok';
  if (state === 'failed' || state === 'outcome_unknown') return 'bad';
  if (
    state === 'queued' ||
    state === 'dispatching' ||
    state === 'running' ||
    state === 'cancel_requested'
  ) {
    return 'warn';
  }
  return 'idle';
}

function checkTone(
  status: CodexWorkerCheckReceipt['status'],
): 'ok' | 'bad' | 'warn' | 'idle' {
  if (status === 'passed') return 'ok';
  if (status === 'failed' || status === 'error') return 'bad';
  if (
    status === 'timed_out' ||
    status === 'dependencies_missing' ||
    status === 'unsupported'
  ) {
    return 'warn';
  }
  return 'idle';
}

export function CodexWorkerPanel({
  onClose,
  activeHostId = null,
  activeSessionId = null,
  activeIdentityKey = null,
  onOpenSession,
}: {
  onClose: () => void;
  activeHostId?: string | null;
  activeSessionId?: string | null;
  activeIdentityKey?: string | null;
  onOpenSession?: (hostId: string, sessionId: string) => void;
}) {
  const { t } = useT();
  const [workers, setWorkers] = useState<CodexWorkerSnapshot[]>([]);
  const [delegations, setDelegations] = useState<DelegationPlan[]>([]);
  const [supervisor, setSupervisor] = useState<WorkerSupervisorStatus | null>(null);
  const [selected, setSelected] = useState<string>('');
  const [taskPrompt, setTaskPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [logText, setLogText] = useState('');
  const [logTruncated, setLogTruncated] = useState(false);
  const [logStream, setLogStream] = useState<'stdout' | 'stderr' | 'result'>('stdout');
  const [logWorker, setLogWorker] = useState<CodexWorkerSnapshot | null>(null);
  const [diffWorker, setDiffWorker] = useState<CodexWorkerSnapshot | null>(null);
  const [diff, setDiff] = useState<CodexWorkerDiff | null>(null);
  const [diffError, setDiffError] = useState('');
  const [diffLoading, setDiffLoading] = useState(false);
  const [reviewWorker, setReviewWorker] = useState<CodexWorkerSnapshot | null>(null);
  const [workerReview, setWorkerReview] = useState<CodexWorkerReview | null>(null);
  const [reviewError, setReviewError] = useState('');
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewChecked, setReviewChecked] = useState(false);
  const [checkName, setCheckName] = useState<'typecheck' | 'unit'>('typecheck');
  const [maxWorkers, setMaxWorkers] = useState('2');
  const [maxRuns, setMaxRuns] = useState('8');
  const [maxTokens, setMaxTokens] = useState('200000');
  const [activeUsage, setActiveUsage] = useState<SessionUsage | null>(null);
  const [boundUsage, setBoundUsage] = useState<Record<string, SessionUsage | null>>({});

  const refresh = async () => {
    try {
      const [workerResult, delegationResult] = await Promise.all([
        api.workers(),
        api.delegations(),
      ]);
      setWorkers(workerResult.workers);
      setDelegations(delegationResult.delegations);
      setSupervisor(await api.workerSupervisor());
      if (activeHostId && activeSessionId) {
        const detail = await api.session(activeHostId, activeSessionId, { turns: 1 });
        setActiveUsage(detail.usage ?? null);
      } else {
        setActiveUsage(null);
      }
      setError('');
    } catch (cause) {
      setError(messageOf(cause, t('worker.error.load')));
    }
  };

  useEffect(() => {
    return startVisibilityInterval(() => void refresh(), 4_000, {
      pauseOnBlur: true,
      immediate: true,
    });
  }, []);

  useEffect(() => {
    const missing = delegations
      .filter((plan) => plan.sourceHostId && plan.sourceSessionId)
      .map((plan) => `${plan.sourceHostId}:${plan.sourceSessionId}`)
      .filter((key) => !(key in boundUsage));
    if (missing.length === 0) return;
    void Promise.all(
      missing.slice(0, 8).map(async (key) => {
        const split = key.indexOf(':');
        const hostId = key.slice(0, split);
        const sessionId = key.slice(split + 1);
        try {
          const detail = await api.session(hostId, sessionId, { turns: 1 });
          return [key, detail.usage ?? null] as const;
        } catch {
          return [key, null] as const;
        }
      }),
    ).then((entries) => {
      setBoundUsage((current) => {
        const next = { ...current };
        for (const [key, usage] of entries) next[key] = usage;
        return next;
      });
    });
  }, [delegations, boundUsage]);

  const selectDelegation = (id: string) => {
    setSelected(id);
    const plan = delegations.find((entry) => entry.id === id);
    setTaskPrompt(plan?.taskPrompt ?? '');
  };

  const start = async () => {
    if (!selected || !taskPrompt.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await api.startWorker(selected, taskPrompt.trim());
      await refresh();
    } catch (cause) {
      setError(messageOf(cause, t('worker.error.start')));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async (snapshot: CodexWorkerSnapshot) => {
    setBusy(true);
    try {
      await api.cancelWorker(
        snapshot.execution.delegationId,
        snapshot.execution.executionId,
      );
      await refresh();
    } catch (cause) {
      setError(messageOf(cause, t('worker.error.cancel')));
    } finally {
      setBusy(false);
    }
  };

  const openLog = async (
    snapshot: CodexWorkerSnapshot,
    stream: 'stdout' | 'stderr' | 'result',
  ) => {
    setLogWorker(snapshot);
    setLogStream(stream);
    try {
      const result = await api.workerLog(
        snapshot.execution.delegationId,
        snapshot.execution.executionId,
        stream,
        { tail: true },
      );
      setLogText(result.text || t('worker.emptyLog'));
      setLogTruncated(result.truncated);
    } catch (cause) {
      setLogText(messageOf(cause, t('worker.error.log')));
      setLogTruncated(false);
    }
  };

  const copySummary = async (snapshot: CodexWorkerSnapshot) => {
    const summary = snapshot.execution.result?.summary;
    if (!summary) return;
    try {
      await desktopBridge.copyText(summary);
      setError(t('worker.copied'));
    } catch (cause) {
      setError(messageOf(cause, t('worker.error.copy')));
    }
  };

  const reinjectSummary = async (snapshot: CodexWorkerSnapshot) => {
    setBusy(true);
    setError('');
    try {
      await api.reinjectWorkerSummary(
        snapshot.execution.delegationId,
        snapshot.execution.executionId,
      );
      setError(t('worker.reinjectDone'));
    } catch (cause) {
      setError(messageOf(cause, t('worker.error.reinject')));
    } finally {
      setBusy(false);
    }
  };

  const cleanupWorktree = async (snapshot: CodexWorkerSnapshot) => {
    setBusy(true);
    setError('');
    try {
      await api.cleanupWorkerWorktree(
        snapshot.execution.delegationId,
        snapshot.execution.executionId,
      );
      await refresh();
    } catch (cause) {
      setError(messageOf(cause, t('worker.error.cleanupWorktree')));
    } finally {
      setBusy(false);
    }
  };

  const openDiff = async (snapshot: CodexWorkerSnapshot) => {
    setDiffWorker(snapshot);
    setDiff(null);
    setDiffError('');
    setDiffLoading(true);
    try {
      setDiff(
        await api.workerDiff(
          snapshot.execution.delegationId,
          snapshot.execution.executionId,
        ),
      );
    } catch (cause) {
      setDiffError(messageOf(cause, t('worker.error.diff')));
    } finally {
      setDiffLoading(false);
    }
  };

  const openReview = async (snapshot: CodexWorkerSnapshot) => {
    setReviewWorker(snapshot);
    setWorkerReview(null);
    setReviewError('');
    setReviewChecked(false);
    setReviewLoading(true);
    try {
      const result = await api.createWorkerReview(
        snapshot.execution.delegationId,
        snapshot.execution.executionId,
      );
      setWorkerReview(result.review);
    } catch (cause) {
      setReviewError(messageOf(cause, t('worker.error.review')));
    } finally {
      setReviewLoading(false);
    }
  };

  const confirmReview = async () => {
    if (!workerReview || workerReview.state !== 'draft' || !reviewChecked || reviewBusy) return;
    setReviewBusy(true);
    setReviewError('');
    try {
      const result = await api.confirmWorkerReview(
        workerReview.delegationId,
        workerReview.executionId,
        {
          reviewId: workerReview.id,
          expectedTreeHash: workerReview.treeHash,
          expectedSourceHead: workerReview.sourceHead,
          expectedWorkerHead: workerReview.workerHead,
        },
      );
      setWorkerReview(result.review);
    } catch (cause) {
      setReviewError(messageOf(cause, t('worker.error.reviewConfirm')));
    } finally {
      setReviewBusy(false);
    }
  };

  const createReviewCandidate = async () => {
    if (!workerReview || workerReview.state !== 'confirmed' || reviewBusy) return;
    setReviewBusy(true);
    setReviewError('');
    try {
      const result = await api.createWorkerReviewCandidate(
        workerReview.delegationId,
        workerReview.executionId,
        workerReview.id,
      );
      setWorkerReview(result.review);
    } catch (cause) {
      setReviewError(messageOf(cause, t('worker.error.reviewCandidate')));
    } finally {
      setReviewBusy(false);
    }
  };

  const abandonReview = async () => {
    if (
      !workerReview
      || (workerReview.state !== 'draft' && workerReview.state !== 'confirmed')
      || reviewBusy
    ) {
      return;
    }
    setReviewBusy(true);
    setReviewError('');
    try {
      const result = await api.abandonWorkerReview(
        workerReview.delegationId,
        workerReview.executionId,
        workerReview.id,
      );
      setWorkerReview(result.review);
    } catch (cause) {
      setReviewError(messageOf(cause, t('worker.error.reviewAbandon')));
    } finally {
      setReviewBusy(false);
    }
  };

  const runCheck = async (snapshot: CodexWorkerSnapshot) => {
    setBusy(true);
    setError('');
    try {
      await api.runWorkerCheck(
        snapshot.execution.delegationId,
        snapshot.execution.executionId,
        checkName,
      );
      await refresh();
    } catch (cause) {
      setError(messageOf(cause, t('worker.error.check')));
    } finally {
      setBusy(false);
    }
  };

  const setContinuous = async (enabled: boolean) => {
    setBusy(true);
    try {
      setSupervisor(
        await api.setWorkerSupervisor({
          enabled,
          maxWorkers: Number(maxWorkers) || 2,
          maxRuns: Number(maxRuns) || 8,
          maxTokens: Number(maxTokens) || 200_000,
          maxWallMs: 30 * 60_000,
        }),
      );
    } catch (cause) {
      setError(messageOf(cause, t('worker.error.supervisor')));
    } finally {
      setBusy(false);
    }
  };

  const selectedPlan = delegations.find((entry) => entry.id === selected) ?? null;
  const planFor = (snapshot: CodexWorkerSnapshot) =>
    delegations.find((entry) => entry.id === snapshot.execution.delegationId) ?? null;
  const activeDelegationCount =
    activeHostId && activeSessionId
      ? delegations.filter(
          (plan) =>
            plan.sourceHostId === activeHostId &&
            plan.sourceSessionId === activeSessionId,
        ).length
      : 0;

  const costRows = useMemo(() => {
    const rows: Array<{
      plan: DelegationPlan;
      runs: CodexWorkerSnapshot[];
      tokens: number;
      unknownTokens: boolean;
      usage: SessionUsage | null;
    }> = [];
    for (const plan of delegations) {
      const runs = workers.filter(
        (worker) => worker.execution.delegationId === plan.id,
      );
      if (runs.length === 0) continue;
      const tokens = runs.reduce(
        (sum, worker) => sum + (worker.worker?.tokensUsed ?? 0),
        0,
      );
      rows.push({
        plan,
        runs,
        tokens,
        unknownTokens: runs.some((worker) => worker.worker?.tokensUsed == null),
        usage:
          plan.sourceHostId && plan.sourceSessionId
            ? boundUsage[`${plan.sourceHostId}:${plan.sourceSessionId}`] ?? null
            : null,
      });
    }
    return rows
      .sort((left, right) => right.runs.length - left.runs.length)
      .slice(0, 8);
  }, [delegations, workers, boundUsage]);

  return (
    <section className="worker-panel" aria-label={t('worker.title')}>
      <header className="worker-panel__head">
        <div className="worker-panel__title">
          <Bot size={14} aria-hidden="true" />
          <span>{t('worker.title')}</span>
        </div>
        <div className="worker-panel__head-meta">
          {supervisor?.enabled
            ? `${t('worker.supervisorActive', {
                count: supervisor.activeWorkers,
                tokens: supervisor.spentTokens,
              })} · ${t('worker.runsStarted', {
                count: supervisor.runsStarted,
                max: supervisor.maxRuns ?? '?',
              })}`
            : t('worker.supervisorOff')}
        </div>
        <IconButton icon={X} label={t('common.action.close')} onClick={onClose} />
      </header>

      <div className="worker-panel__body">
        <SessionRelationSection
          identityKey={activeIdentityKey}
          delegationCount={activeDelegationCount}
          onOpenSession={onOpenSession}
        />

        <WorkerLauncher
          delegations={delegations}
          selected={selected}
          taskPrompt={taskPrompt}
          busy={busy}
          onSelect={selectDelegation}
          onPrompt={setTaskPrompt}
          onStart={() => void start()}
        />

        <WorkerSupervisor
          supervisor={supervisor}
          maxWorkers={maxWorkers}
          maxRuns={maxRuns}
          maxTokens={maxTokens}
          busy={busy}
          onMaxWorkers={setMaxWorkers}
          onMaxRuns={setMaxRuns}
          onMaxTokens={setMaxTokens}
          onToggle={() => void setContinuous(!supervisor?.enabled)}
        />

        <WorkerCost
          activeUsage={activeUsage}
          rows={costRows}
          onOpenLog={(snapshot) => void openLog(snapshot, 'stdout')}
        />

        {error ? <div className="field-hint">{error}</div> : null}

        <section className="worker-runs" aria-label={t('worker.runs')}>
          {workers.length === 0 ? (
            <div className="worker-empty">{t('worker.empty')}</div>
          ) : (
            workers.map((snapshot) => {
              const checkReceipts = (['typecheck', 'unit'] as const)
                .map((check) => snapshot.execution.checks?.[check])
                .filter(
                  (receipt): receipt is CodexWorkerCheckReceipt =>
                    receipt !== undefined,
                );
              return (
              <article className="worker-run" key={snapshot.execution.executionId}>
                <div className="worker-run__head">
                  <span className={`status-dot status-dot--${stateTone(snapshot.execution.state)}`} />
                  <span className="worker-run__state">{snapshot.execution.state}</span>
                  <span className="worker-run__delegation">
                    {snapshot.execution.delegationId.slice(0, 8)}
                  </span>
                  <span className="worker-run__time">
                    {formatRelative(snapshot.execution.updatedAt)}
                  </span>
                </div>
                <div className="worker-run__meta">
                  <span>
                    {snapshot.worker?.tokensUsed == null
                      ? t('worker.tokensUnknown')
                      : t('worker.tokens', { count: snapshot.worker.tokensUsed })}
                  </span>
                  <span>
                    {t('worker.logBytes', {
                      bytes: snapshot.worker?.logBytes.stdout ?? 0,
                    })}
                  </span>
                  {snapshot.worker?.writePolicy ? (
                    <span>
                      {snapshot.worker.writePolicy.writable
                        ? t('worker.writePolicy', {
                            sandbox: snapshot.worker.writePolicy.sandbox,
                          })
                        : t('worker.writePolicyFallback', {
                            sandbox: snapshot.worker.writePolicy.sandbox,
                          })}
                    </span>
                  ) : null}
                </div>
                {snapshot.worker?.worktree ? (
                  <div className="worker-run__worktree">
                    <span>
                      {t('worker.worktree', {
                        branch: snapshot.worker.worktree.branch,
                        count: snapshot.worker.worktree.changedFiles.length,
                      })}
                    </span>
                    {snapshot.execution.worktreeCleanup ? (
                      <span className="field-hint">{t('worker.worktreeCleaned')}</span>
                    ) : null}
                    {snapshot.worker.worktree.diffStat ? (
                      <pre className="worker-run__diffstat">
                        {snapshot.worker.worktree.diffStat}
                      </pre>
                    ) : null}
                    {['succeeded', 'failed', 'canceled', 'outcome_unknown'].includes(
                      snapshot.execution.state,
                    ) && !snapshot.execution.worktreeCleanup ? (
                      <>
                        <button
                          type="button"
                          className="button button--small"
                          onClick={() => void openDiff(snapshot)}
                        >
                          <FileDiff size={12} aria-hidden="true" />
                          {t('worker.worktreeDiff')}
                        </button>
                        <button
                          type="button"
                          className="button button--small"
                          onClick={() => void openReview(snapshot)}
                        >
                          <GitBranch size={12} aria-hidden="true" />
                          {t('worker.worktreeReview')}
                        </button>
                        <button
                          type="button"
                          className="button button--small button--danger"
                          disabled={busy}
                          onClick={() => void cleanupWorktree(snapshot)}
                        >
                          {busy ? <Spinner /> : <Trash2 size={12} aria-hidden="true" />}
                          {t('worker.worktreeCleanup')}
                        </button>
                      </>
                    ) : null}
                  </div>
                ) : null}
                {checkReceipts.length > 0 ? (
                  <div className="worker-run__checks">
                    {checkReceipts.map((receipt) => (
                      <div className="worker-run__check" key={receipt.check}>
                        <div className="worker-run__check-head">
                          <span
                            className={`status-dot status-dot--${checkTone(receipt.status)}`}
                          />
                          <span className="worker-run__check-state">
                            {t(`worker.check.status.${receipt.status}`)}
                          </span>
                          <span>
                            {t('worker.check.meta', {
                              check: t(`worker.check.${receipt.check}`),
                              exit: receipt.exitCode ?? '-',
                              duration: receipt.durationMs,
                            })}
                          </span>
                          {receipt.dependencySource ? (
                            <span>
                              {t('worker.check.dependencyMeta', {
                                source: t(
                                  `worker.check.dependency.${receipt.dependencySource}`,
                                ),
                              })}
                            </span>
                          ) : null}
                          {receipt.truncated ? (
                            <span>{t('worker.check.outputTruncated')}</span>
                          ) : null}
                        </div>
                        {receipt.summary ? (
                          <pre className="worker-run__check-summary">
                            {receipt.summary}
                          </pre>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
                {snapshot.worker?.readonlyFallback ? (
                  <div className="field-hint">{t('worker.readonlyFallback')}</div>
                ) : null}
                {snapshot.execution.result?.summary ? (
                  <pre className="worker-run__summary">
                    {snapshot.execution.result.summary}
                  </pre>
                ) : null}
                {snapshot.execution.error ? (
                  <div className="field-error">{snapshot.execution.error}</div>
                ) : null}
                <div className="worker-run__actions">
                  <button
                    type="button"
                    className="button button--small"
                    onClick={() => void openLog(snapshot, 'stdout')}
                  >
                    <Terminal size={12} aria-hidden="true" />
                    {t('worker.logs')}
                  </button>
                  <button
                    type="button"
                    className="button button--small"
                    onClick={() => void openLog(snapshot, 'result')}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    {t('worker.result')}
                  </button>
                  {snapshot.execution.result?.summary ? (
                    <button
                      type="button"
                      className="button button--small"
                      onClick={() => void copySummary(snapshot)}
                    >
                      <Copy size={12} aria-hidden="true" />
                      {t('worker.copySummary')}
                    </button>
                  ) : null}
                  {snapshot.execution.state === 'succeeded' &&
                  snapshot.worker?.mode === 'semi-auto' &&
                  planFor(snapshot)?.sourceSessionId ? (
                    <button
                      type="button"
                      className="button button--small"
                      disabled={busy}
                      onClick={() => void reinjectSummary(snapshot)}
                    >
                      {busy ? <Spinner /> : <RotateCcw size={12} aria-hidden="true" />}
                      {t('worker.reinject')}
                    </button>
                  ) : null}
                  {['running', 'dispatching', 'queued'].includes(
                    snapshot.execution.state,
                  ) ? (
                    <button
                      type="button"
                      className="button button--small button--danger"
                      disabled={busy}
                      onClick={() => void cancel(snapshot)}
                    >
                      <Square size={12} aria-hidden="true" />
                      {t('worker.cancel')}
                    </button>
                  ) : null}
                  {['succeeded', 'failed', 'canceled', 'outcome_unknown'].includes(
                    snapshot.execution.state,
                  ) &&
                  snapshot.worker?.worktree &&
                  !snapshot.execution.worktreeCleanup ? (
                    <span className="worker-run__check-control">
                      <select
                        value={checkName}
                        aria-label={t('worker.check.label')}
                        onChange={(event) =>
                          setCheckName(
                            event.target.value === 'unit' ? 'unit' : 'typecheck',
                          )
                        }
                      >
                        <option value="typecheck">{t('worker.check.typecheck')}</option>
                        <option value="unit">{t('worker.check.unit')}</option>
                      </select>
                      <button
                        type="button"
                        className="button button--small"
                        disabled={busy}
                        onClick={() => void runCheck(snapshot)}
                      >
                        {busy ? (
                          <Spinner />
                        ) : (
                          <ShieldCheck size={12} aria-hidden="true" />
                        )}
                        {t('worker.check.run')}
                      </button>
                    </span>
                  ) : null}
                </div>
              </article>
              );
            })
          )}
        </section>

        {logWorker ? (
          <WorkerLog
            worker={logWorker}
            stream={logStream}
            text={logText}
            truncated={logTruncated}
            onRefresh={() => void openLog(logWorker, logStream)}
            onClose={() => setLogWorker(null)}
          />
        ) : null}

        {diffWorker ? (
          <WorkerDiff
            worker={diffWorker}
            diff={diff}
            error={diffError}
            loading={diffLoading}
            onClose={() => setDiffWorker(null)}
          />
        ) : null}

        {reviewWorker ? (
          <WorkerReview
            worker={reviewWorker}
            review={workerReview}
            error={reviewError}
            loading={reviewLoading}
            busy={reviewBusy}
            checked={reviewChecked}
            onChecked={setReviewChecked}
            onConfirm={() => void confirmReview()}
            onCreateCandidate={() => void createReviewCandidate()}
            onAbandon={() => void abandonReview()}
            onClose={() => setReviewWorker(null)}
          />
        ) : null}
      </div>
    </section>
  );
}
