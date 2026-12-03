import { Bot } from 'lucide-react';
import type { DelegationPlan } from '../../lib/api';
import { useT } from '../../i18n/store';
import { Spinner } from '../ui';

export function WorkerLauncher({
  delegations,
  selected,
  taskPrompt,
  busy,
  onSelect,
  onPrompt,
  onStart,
}: {
  delegations: DelegationPlan[];
  selected: string;
  taskPrompt: string;
  busy: boolean;
  onSelect: (id: string) => void;
  onPrompt: (value: string) => void;
  onStart: () => void;
}) {
  const { t } = useT();
  const selectedPlan = delegations.find((plan) => plan.id === selected) ?? null;
  return (
    <section className="worker-launcher">
      <div className="worker-launcher__row">
        <label>
          <span>{t('worker.delegation')}</span>
          <select
            value={selected}
            onChange={(event) => onSelect(event.target.value)}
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
          onClick={onStart}
        >
          {busy ? <Spinner /> : <Bot size={12} aria-hidden="true" />}
          {t('worker.start')}
        </button>
      </div>
      {selectedPlan ? (
        <textarea
          className="worker-launcher__prompt"
          value={taskPrompt}
          onChange={(event) => onPrompt(event.target.value)}
          rows={3}
          aria-label={t('worker.taskPrompt')}
        />
      ) : null}
    </section>
  );
}
