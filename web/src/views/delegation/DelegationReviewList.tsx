import type { DelegationPlanRecord, DelegationQueueEntry } from '../../lib/api';
import { shortId } from '../../lib/format';
import { Spinner } from '../../components/ui';
import type { Translator } from '../../i18n/store';
import { queueTone } from './ReviewField';

export function DelegationReviewList({
  loading,
  delegations,
  selectedId,
  selectedIds,
  queueEntryOf,
  onSelectId,
  onToggleSelected,
  t,
}: {
  loading: boolean;
  delegations: DelegationPlanRecord[];
  selectedId: string | null;
  selectedIds: Set<string>;
  queueEntryOf: (id: string | null) => DelegationQueueEntry | null;
  onSelectId: (id: string) => void;
  onToggleSelected: (id: string) => void;
  t: Translator['t'];
}) {
  return (
    <div className="delegation-review-list">
      {loading ? (
        <div className="settings-loading">
          <Spinner size={12} />
          Loading plans
        </div>
      ) : delegations.length === 0 ? (
        <div className="settings-loading">{t('dialog.review.noPlans')}</div>
      ) : (
        delegations.map((entry) => {
          const selected = entry.id === selectedId;
          const queueEntry = queueEntryOf(entry.id);
          const queueState = queueEntry?.queueState ?? 'unknown';
          const queueHint = queueEntry
            ? `queue state: ${queueEntry.queueState}; plan: ${queueEntry.planStatus}; execution: ${queueEntry.executionStatus ?? 'none'}`
            : 'queue projection unavailable';
          return (
            <button
              type="button"
              key={entry.id}
              className={`delegation-review-item${selected ? ' is-selected' : ''}`}
              aria-pressed={selected}
              onClick={() => onSelectId(entry.id)}
            >
              <span className="delegation-review-item-name">
                {entry.sourceAgentName}
              </span>
              <span className="delegation-review-item-meta">
                <input
                  type="checkbox"
                  checked={selectedIds.has(entry.id)}
                  onChange={() => onToggleSelected(entry.id)}
                  onClick={(event) => event.stopPropagation()}
                  aria-label={`Select ${entry.sourceAgentName}`}
                />
                {entry.targetProviderId} / {entry.permission}
              </span>
              <span className="delegation-review-item-foot">
                <span className={`chip${queueTone(queueState)}`} title={queueHint}>
                  {queueState}
                </span>
                <span className="muted">{shortId(entry.id, 8)}</span>
              </span>
            </button>
          );
        })
      )}
    </div>
  );
}
