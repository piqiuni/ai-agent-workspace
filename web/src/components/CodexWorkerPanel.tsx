import { useEffect, useState } from 'react';
import { Bot, Copy, RefreshCw, Square, Terminal, X } from 'lucide-react';
import {
  api,
  ApiError,
  type CodexWorkerSnapshot,
  type DelegationPlan,
  type WorkerSupervisorStatus,
} from '../lib/api';
import { desktopBridge } from '../lib/desktop';
import { formatRelative } from '../lib/format';
import { IconButton, Spinner } from './ui';
import { useT } from '../i18n/store';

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

export function CodexWorkerPanel({ onClose }: { onClose: () => void }) {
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
  const [maxWorkers, setMaxWorkers] = useState('2');
  const [maxRuns, setMaxRuns] = useState('8');
  const [maxTokens, setMaxTokens] = useState('200000');

  const refresh = async () => {
    try {
      const [workerResult, delegationResult] = await Promise.all([
        api.workers(),
        api.delegations(),
      ]);
      setWorkers(workerResult.workers);
      setDelegations(delegationResult.delegations);
      setSupervisor(await api.workerSupervisor());
      setError('');
    } catch (cause) {
      setError(messageOf(cause, t('worker.error.load')));
    }
  };

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 4_000);
    return () => window.clearInterval(timer);
  }, []);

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
        <section className="worker-launcher">
          <div className="worker-launcher__row">
            <label>
              <span>{t('worker.delegation')}</span>
              <select
                value={selected}
                onChange={(event) => selectDelegation(event.target.value)}
              >
                <option value="">{t('worker.selectDelegation')}</option>
                {delegations
                  .filter((plan) => plan.status === 'planned')
                  .map((plan) => (
                    <option value={plan.id} key={plan.id}>
                      {plan.id.slice(0, 8)} · {plan.taskPrompt.slice(0, 60)}
                    </option>
                  ))}
              </select>
            </label>
            <button
              type="button"
              className="button button--small button--accent"
              disabled={!selected || !taskPrompt.trim() || busy}
              onClick={() => void start()}
            >
              {busy ? <Spinner /> : <Bot size={12} aria-hidden="true" />}
              {t('worker.start')}
            </button>
          </div>
          {selectedPlan ? (
            <textarea
              className="worker-launcher__prompt"
              value={taskPrompt}
              onChange={(event) => setTaskPrompt(event.target.value)}
              rows={3}
              aria-label={t('worker.taskPrompt')}
            />
          ) : null}
        </section>

        <section className="worker-supervisor">
          <span className="worker-supervisor__title">{t('worker.continuous')}</span>
          <label>
            {t('worker.maxWorkers')}
            <input
              value={maxWorkers}
              onChange={(event) => setMaxWorkers(event.target.value)}
              inputMode="numeric"
            />
          </label>
          <label>
            {t('worker.maxRuns')}
            <input
              value={maxRuns}
              onChange={(event) => setMaxRuns(event.target.value)}
              inputMode="numeric"
            />
          </label>
          <label>
            {t('worker.maxTokens')}
            <input
              value={maxTokens}
              onChange={(event) => setMaxTokens(event.target.value)}
              inputMode="numeric"
            />
          </label>
          <button
            type="button"
            className="button button--small"
            disabled={busy}
            onClick={() => void setContinuous(!supervisor?.enabled)}
          >
            {supervisor?.enabled ? t('worker.disable') : t('worker.enable')}
          </button>
          {supervisor?.lastError ? (
            <span className="field-hint">{supervisor.lastError}</span>
          ) : null}
        </section>

        {error ? <div className="field-hint">{error}</div> : null}

        <section className="worker-runs" aria-label={t('worker.runs')}>
          {workers.length === 0 ? (
            <div className="worker-empty">{t('worker.empty')}</div>
          ) : (
            workers.map((snapshot) => (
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
                </div>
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
                </div>
              </article>
            ))
          )}
        </section>

        {logWorker ? (
          <section className="worker-log" aria-label={t('worker.logTitle')}>
            <header className="worker-log__head">
              <span>
                {t('worker.logTitle')} · {logStream} · {logWorker.execution.executionId.slice(0, 8)}
              </span>
              <button
                type="button"
                className="button button--small"
                onClick={() => void openLog(logWorker, logStream)}
              >
                <RefreshCw size={12} aria-hidden="true" />
                {t('common.action.refresh')}
              </button>
              <button
                type="button"
                className="button button--small"
                onClick={() => setLogWorker(null)}
              >
                {t('common.action.close')}
              </button>
            </header>
            {logTruncated ? (
              <div className="field-hint">{t('worker.logTruncated')}</div>
            ) : null}
            <pre className="worker-log__text">{logText}</pre>
          </section>
        ) : null}
      </div>
    </section>
  );
}
