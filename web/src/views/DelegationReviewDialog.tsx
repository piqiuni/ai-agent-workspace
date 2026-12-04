import { useEffect, useRef, type KeyboardEvent } from 'react';
import '../i18n/dialogCatalogs';
import { FileDiff, RefreshCw, X } from 'lucide-react';
import type { Host } from '../lib/api';
import {
  DELEGATION_DIALOG_TAB_STOP_SELECTOR,
  nextTabStopIndex,
} from '../lib/delegationCompose';
import { DelegationRoundsSection } from '../components/DelegationRoundsSection';
import { RoundControllerSection } from './delegation/RoundControllerSection';
import { DelegationApplyPreflightPanel } from '../components/DelegationApplyPreflightPanel';
import { DelegationCapabilityIssuer } from '../components/DelegationCapabilityIssuer';
import { EmptyState, IconButton, Spinner } from '../components/ui';
import { desktopBridge } from '../lib/desktop';
import { useT } from '../i18n/store';
import { DelegationReviewList } from './delegation/DelegationReviewList';
import { DelegationRuntimePlanSection } from './delegation/DelegationRuntimePlanSection';
import { DelegationDispatchIntentSection } from './delegation/DelegationDispatchIntentSection';
import { DelegationArtifactsSection } from './delegation/DelegationArtifactsSection';
import { useDelegationReviewData } from './delegation/useDelegationReviewData';

export function DelegationReviewDialog({
  hosts,
  initialDelegationId = null,
  userId,
  onClose,
}: {
  hosts: Host[];
  initialDelegationId?: string | null;
  userId?: string | null;
  onClose: () => void;
}) {
  const { t } = useT();
  const dialogRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const data = useDelegationReviewData({ hosts, initialDelegationId, t });

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previous = document.activeElement;
    restoreFocusRef.current =
      previous instanceof HTMLElement && !dialog.contains(previous) ? previous : null;
    const firstControl = dialog.querySelector<HTMLElement>(
      '.delegation-review-item, button:not([disabled])',
    );
    firstControl?.focus();
  }, []);

  const closeDialog = () => {
    onClose();
    const target = restoreFocusRef.current;
    if (target?.isConnected) target.focus();
  };

  const onDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDialog();
      return;
    }
    if (event.key !== 'Tab') return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const stops = Array.from(
      dialog.querySelectorAll<HTMLElement>(DELEGATION_DIALOG_TAB_STOP_SELECTOR),
    );
    const activeIndex = stops.findIndex((stop) => stop === document.activeElement);
    const next = nextTabStopIndex(activeIndex, stops.length, event.shiftKey);
    event.preventDefault();
    const target = next >= 0 ? stops[next] : null;
    target?.focus();
  };

  return (
    <div className="dialog-layer" role="presentation" onKeyDown={onDialogKeyDown}>
      <div
        className="dialog delegation-review-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('dialog.review.title')}
        ref={dialogRef}
      >
        <header className="dialog-head">
          <FileDiff size={14} aria-hidden="true" />
          <h2>{t('dialog.review.title')}</h2>
          <div className="dialog-head-meta">
            <span className="chip">{t('dialog.review.review')}</span>
            <span className="chip">{t('dialog.review.decisionOnly')}</span>
            <span>{data.delegations.length} plans</span>
          </div>
          <IconButton
            icon={RefreshCw}
            label={t('dialog.review.refresh')}
            onClick={() => void data.refresh()}
          />
          <IconButton icon={X} label={t('dialog.review.close')} onClick={closeDialog} />
        </header>

        <div className="dialog-body delegation-review-body">
          <DelegationReviewList
            loading={data.loading}
            delegations={data.delegations}
            selectedId={data.selectedId}
            selectedIds={data.selectedIds}
            queueEntryOf={data.queueEntryOf}
            onSelectId={data.setSelectedId}
            onToggleSelected={data.toggleSelected}
            t={t}
          />

          <div className="delegation-review-detail">
            {data.error ? <div className="field-error">{data.error}</div> : null}
            {data.queueError ? (
              <div className="delegation-review-caption">
                Queue projection unavailable: {data.queueError}
              </div>
            ) : null}
            {data.selectedIds.size > 0 ? (
              <div className="delegation-review-caption">
                Selected {data.selectedIds.size}; admitted {data.selectedTasks.length}
                <button
                  type="button"
                  disabled={!data.canPrepare || data.intentBusy}
                  onClick={() => void data.prepareIntents()}
                >
                  Prepare intents
                </button>
                {data.selectedIds.size > 0 &&
                [...data.selectedIds].some((id) => data.selectedIntents[id]) ? (
                  <button
                    type="button"
                    disabled={!data.canConfirmBatch || data.intentBusy}
                    onClick={() => void data.confirmSelectedIntents()}
                  >
                    Confirm intents ({data.batchConfirmIds.length}/{data.selectedIds.size})
                  </button>
                ) : null}
              </div>
            ) : null}
            {data.prepareError ? <div className="field-error">{data.prepareError}</div> : null}
            {data.batchConfirmError ? (
              <div className="field-error">{data.batchConfirmError}</div>
            ) : null}
            {!data.selectedId ? (
              <EmptyState>{t('dialog.review.selectPlan')}</EmptyState>
            ) : data.detailLoading && !data.review ? (
              <div className="settings-loading">
                <Spinner size={12} />
                Loading execution
              </div>
            ) : data.review ? (
              <>
                <DelegationRuntimePlanSection
                  runtime={data.runtime}
                  runtimeReadiness={data.runtimeReadiness}
                  review={data.review}
                  schedule={data.schedule}
                  schedulePolicy={data.schedulePolicy}
                  t={t}
                />

                {desktopBridge.hasNativeShell &&
                data.delegation &&
                userId &&
                data.delegation.sourceHostId &&
                data.delegation.sourceSessionId ? (
                  <section className="delegation-review-section">
                    <h3 className="delegation-review-title">
                      {t('dialog.delegation.capability.title')}
                    </h3>
                    <DelegationCapabilityIssuer
                      binding={{
                        userId,
                        sourceAgentId: data.delegation.sourceAgentId,
                        sourceHostId: data.delegation.sourceHostId,
                        sourceSessionId: data.delegation.sourceSessionId,
                      }}
                    />
                  </section>
                ) : null}

                <DelegationRoundsSection
                  review={data.linkedReview}
                  planId={data.selectedId}
                  error={data.reviewError}
                  t={t}
                />

                <RoundControllerSection
                  review={data.linkedReview}
                  onReviewUpdated={data.handleReviewUpdated}
                  t={t}
                />

                {data.intentView ? (
                  <DelegationDispatchIntentSection
                    intentView={data.intentView}
                    intentBusy={data.intentBusy}
                    intentError={data.intentError}
                    confirmIntentOpen={data.confirmIntentOpen}
                    onCreateIntent={() => void data.createIntent()}
                    onOpenConfirm={() => data.setConfirmIntentOpen(true)}
                    onCloseConfirm={() => data.setConfirmIntentOpen(false)}
                    onConfirmIntent={() => void data.confirmIntent()}
                    onCancelIntent={() => void data.cancelIntent()}
                    t={t}
                  />
                ) : null}

                <DelegationArtifactsSection review={data.review} t={t} />

                <DelegationApplyPreflightPanel
                  preflight={data.applyPreflight}
                  loading={data.applyPreflightLoading}
                  error={data.applyPreflightError}
                  t={t}
                />
              </>
            ) : (
              <div className="settings-loading">{t('dialog.review.noSelected')}</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
