import { Terminal } from 'lucide-react';
import type { CodexWorkerSnapshot, DelegationPlan, SessionUsage } from '../../lib/api';
import { useT } from '../../i18n/store';

export interface WorkerCostRow {
  plan: DelegationPlan;
  runs: CodexWorkerSnapshot[];
  tokens: number;
  unknownTokens: boolean;
  usage: SessionUsage | null;
}

export function WorkerCost({
  activeUsage,
  rows,
  onOpenLog,
}: {
  activeUsage: SessionUsage | null;
  rows: WorkerCostRow[];
  onOpenLog: (snapshot: CodexWorkerSnapshot) => void;
}) {
  const { t } = useT();
  return (
    <section className="worker-cost" aria-label={t('worker.cost.title')}>
      <div className="worker-cost__head">
        <span className="worker-supervisor__title">{t('worker.cost.title')}</span>
        <span className="worker-cost__meta">
          {activeUsage ? t('worker.cost.active') : t('worker.cost.noActive')}
        </span>
      </div>
      {activeUsage ? (
        <div className="worker-cost__active">
          <span>{t('worker.cost.steps', { count: activeUsage.steps })}</span>
          <span>
            {t('worker.cost.context', {
              used:
                activeUsage.used === null
                  ? t('worker.unknown')
                  : activeUsage.used.toLocaleString(),
              size:
                activeUsage.size === null
                  ? t('worker.unknown')
                  : activeUsage.size.toLocaleString(),
            })}
          </span>
          <span>
            {t('worker.cost.peak', {
              count:
                activeUsage.peakUsed == null
                  ? t('worker.unknown')
                  : activeUsage.peakUsed.toLocaleString(),
            })}
          </span>
          <span>
            {t('worker.cost.totalTokens', {
              count:
                activeUsage.totalTokens === null
                  ? t('worker.unknown')
                  : activeUsage.totalTokens.toLocaleString(),
            })}
          </span>
        </div>
      ) : null}
      {rows.length === 0 ? (
        <div className="worker-empty">{t('worker.cost.empty')}</div>
      ) : (
        rows.map((row) => (
          <article className="worker-cost__row" key={row.plan.id}>
            <div
              className="worker-cost__session"
              title={row.plan.sourceSessionId ?? undefined}
            >
              {row.plan.sourceSessionId
                ? `${row.plan.sourceHostId?.slice(0, 8) ?? ''} · ${row.plan.sourceSessionId.slice(0, 28)}`
                : t('worker.cost.unbound')}
            </div>
            <div className="worker-cost__meta">
              <span>{t('worker.cost.runs', { count: row.runs.length })}</span>
              <span>
                {t('worker.tokens', {
                  count: `${row.tokens.toLocaleString()}${row.unknownTokens ? '+' : ''}`,
                })}
              </span>
              {row.usage ? (
                <span>{t('worker.cost.steps', { count: row.usage.steps })}</span>
              ) : null}
              {row.usage?.peakUsed != null ? (
                <span>
                  {t('worker.cost.peak', {
                    count: row.usage.peakUsed.toLocaleString(),
                  })}
                </span>
              ) : null}
            </div>
            <button
              type="button"
              className="button button--small"
              onClick={() => {
                const latest = row.runs[0];
                if (latest) onOpenLog(latest);
              }}
            >
              <Terminal size={12} aria-hidden="true" />
              {t('worker.cost.openLog')}
            </button>
          </article>
        ))
      )}
    </section>
  );
}
