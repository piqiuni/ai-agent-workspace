import * as React from 'react';
import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Layers } from 'lucide-react';
import {
  api,
  ApiError,
  type OwnerFileConflict,
  type PhaseSummary,
  type WorkItem,
} from '../../lib/api';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';

export interface PlanPhasesTabProps {
  projectId: string;
  phases: readonly PhaseSummary[];
  initialWaveConflicts?: readonly OwnerFileConflict[] | null;
  onSelectItem?: (item: WorkItem) => void;
}

export function PlanPhasesTab({
  projectId,
  phases,
  initialWaveConflicts = null,
  onSelectItem,
}: PlanPhasesTabProps) {
  const { t } = useT();
  const [selectedRefs, setSelectedRefs] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const phase of phases) {
      for (const item of phase.items) {
        if (item.status === 'ready') initial.add(item.ref);
      }
    }
    return initial;
  });
  const [checking, setChecking] = useState(false);
  const [waveConflicts, setWaveConflicts] = useState<readonly OwnerFileConflict[] | null>(
    initialWaveConflicts,
  );
  const [error, setError] = useState('');

  const toggleRef = (ref: string) => {
    setSelectedRefs((prev) => {
      const next = new Set(prev);
      if (next.has(ref)) next.delete(ref);
      else next.add(ref);
      return next;
    });
  };

  const handleWaveCheck = async () => {
    if (!projectId) return;
    setChecking(true);
    setError('');
    try {
      const res = await api.pmWaveCheck(projectId, [...selectedRefs]);
      setWaveConflicts(res.conflicts);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : t('pm.error.load'));
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="plan-phases-wrap" data-testid="plan-phases-tab">
      <div className="plan-wave-bar">
        <span className="plan-wave-count">
          {t('pm.phases.selectedCount', { count: selectedRefs.size })}
        </span>
        <button
          type="button"
          className="button button--small button--accent"
          disabled={!projectId || checking || selectedRefs.size === 0}
          onClick={() => void handleWaveCheck()}
        >
          {checking ? <Spinner size={12} /> : <Layers size={12} aria-hidden="true" />}
          <span>{t('pm.phases.checkConflicts')}</span>
        </button>
      </div>

      {error ? (
        <div className="plan-alert plan-alert--error" role="alert">
          {error}
        </div>
      ) : null}

      {waveConflicts !== null ? (
        waveConflicts.length === 0 ? (
          <div className="plan-alert plan-alert--ok" role="status">
            <CheckCircle2 size={14} aria-hidden="true" />
            <span>{t('pm.phases.clearWave')}</span>
          </div>
        ) : (
          <div className="plan-alert plan-alert--warn" role="status">
            <AlertTriangle size={14} aria-hidden="true" />
            <div className="plan-conflict-list">
              {waveConflicts.map((conflict, idx) => (
                <div key={`${conflict.leftRef}-${conflict.rightRef}-${idx}`}>
                  {t('pm.phases.conflictDetail', {
                    leftRef: conflict.leftRef,
                    rightRef: conflict.rightRef,
                    leftPattern: conflict.leftPattern,
                    rightPattern: conflict.rightPattern,
                    reason: conflict.reason,
                  })}
                </div>
              ))}
            </div>
          </div>
        )
      ) : null}

      {phases.length === 0 ? (
        <div className="plan-empty-box">{t('pm.phases.empty')}</div>
      ) : (
        <div className="plan-phases-list">
          {phases.map((phase) => {
            const pct = phase.total > 0 ? Math.round((phase.done / phase.total) * 100) : 0;
            return (
              <section className="plan-phase-card" key={phase.id} data-plan-phase={phase.id}>
                <header className="plan-phase-head">
                  <div>
                    <strong>{phase.title}</strong>
                    <span className="plan-phase-sub">
                      {t('pm.phases.progress', {
                        done: phase.done,
                        total: phase.total,
                        ready: phase.ready,
                        inProgress: phase.inProgress,
                        blocked: phase.blocked,
                      })}
                    </span>
                  </div>
                  <span className="plan-phase-pct">{pct}%</span>
                </header>

                <div className="plan-progress-track">
                  <div className="plan-progress-fill" style={{ width: `${pct}%` }} />
                </div>

                <div className="plan-phase-items">
                  {phase.items.map((item) => (
                    <div className="plan-phase-row" key={item.ref}>
                      <input
                        type="checkbox"
                        checked={selectedRefs.has(item.ref)}
                        aria-label={`Select ${item.ref} for wave check`}
                        onChange={() => toggleRef(item.ref)}
                      />
                      <button
                        type="button"
                        className="plan-card-ref-btn"
                        onClick={() => onSelectItem?.(item)}
                      >
                        {item.ref}
                      </button>
                      <span className="plan-phase-item-title">{item.title}</span>
                      <span className="plan-tag">{t(`pm.board.col.${item.status}`)}</span>
                      {item.ownerFiles.length > 0 ? (
                        <span className="plan-phase-files">{item.ownerFiles.join(', ')}</span>
                      ) : null}
                    </div>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
