import type { WorkerSupervisorStatus } from '../../lib/api';
import { useT } from '../../i18n/store';

export function WorkerSupervisor({
  supervisor,
  maxWorkers,
  maxRuns,
  maxTokens,
  busy,
  onMaxWorkers,
  onMaxRuns,
  onMaxTokens,
  onToggle,
}: {
  supervisor: WorkerSupervisorStatus | null;
  maxWorkers: string;
  maxRuns: string;
  maxTokens: string;
  busy: boolean;
  onMaxWorkers: (value: string) => void;
  onMaxRuns: (value: string) => void;
  onMaxTokens: (value: string) => void;
  onToggle: () => void;
}) {
  const { t } = useT();
  return (
    <section className="worker-supervisor">
      <span className="worker-supervisor__title">{t('worker.continuous')}</span>
      <label>
        {t('worker.maxWorkers')}
        <input
          value={maxWorkers}
          onChange={(event) => onMaxWorkers(event.target.value)}
          inputMode="numeric"
        />
      </label>
      <label>
        {t('worker.maxRuns')}
        <input
          value={maxRuns}
          onChange={(event) => onMaxRuns(event.target.value)}
          inputMode="numeric"
        />
      </label>
      <label>
        {t('worker.maxTokens')}
        <input
          value={maxTokens}
          onChange={(event) => onMaxTokens(event.target.value)}
          inputMode="numeric"
        />
      </label>
      <button
        type="button"
        className="button button--small"
        disabled={busy}
        onClick={onToggle}
      >
        {supervisor?.enabled ? t('worker.disable') : t('worker.enable')}
      </button>
      {supervisor?.lastError ? (
        <span className="field-hint">{supervisor.lastError}</span>
      ) : null}
    </section>
  );
}
