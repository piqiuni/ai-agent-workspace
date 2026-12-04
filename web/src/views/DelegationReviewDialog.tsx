import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import '../i18n/dialogCatalogs';
import { FileDiff, RefreshCw, X } from 'lucide-react';
import {
  api,
  ApiError,
  type DelegationDispatchIntent,
  type DelegationApplyPreflight,
  type DelegationExecution,
  type DelegationPlanRecord,
  type DelegationQueueProjection,
  type DelegationReview,
  type DelegationScheduleEntry,
  type DelegationRuntimeExecution,
  type Host,
  type Workspace,
} from '../lib/api';
import {
  dependencyLabel,
  describeDelegationDispatchIntent,
  describeDelegationReview,
  receiptCommitLabel,
  delegationScheduleView,
  canPrepareDelegationIntents,
  canConfirmDelegationIntents,
} from '../lib/delegationReview';
import {
  DELEGATION_DIALOG_TAB_STOP_SELECTOR,
  nextTabStopIndex,
} from '../lib/delegationCompose';
import { describeDelegationRuntimeReadiness } from '../lib/delegationRuntimeReadiness';
import { formatRelative, shortId } from '../lib/format';
import { DelegationRoundsSection } from '../components/DelegationRoundsSection';
import { RoundControllerSection } from './delegation/RoundControllerSection';
import { DelegationApplyPreflightPanel } from '../components/DelegationApplyPreflightPanel';
import { DelegationCapabilityIssuer } from '../components/DelegationCapabilityIssuer';
import { EmptyState, IconButton, Spinner } from '../components/ui';
import { desktopBridge } from '../lib/desktop';
import { useT } from '../i18n/store';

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
  const [delegations, setDelegations] = useState<DelegationPlanRecord[]>([]);
  const [reviews, setReviews] = useState<DelegationReview[]>([]);
  const [reviewError, setReviewError] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(initialDelegationId);
  const [delegation, setDelegation] = useState<DelegationPlanRecord | null>(null);
  const [execution, setExecution] = useState<DelegationExecution | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [queue, setQueue] = useState<DelegationQueueProjection | null>(null);
  const [queueError, setQueueError] = useState('');
  const [schedule, setSchedule] = useState<DelegationScheduleEntry | null>(null);
  const [scheduleTasks, setScheduleTasks] = useState<DelegationScheduleEntry[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selectedIntents, setSelectedIntents] = useState<Record<string, DelegationDispatchIntent>>({});
  const [prepareError, setPrepareError] = useState('');
  const [batchConfirmError, setBatchConfirmError] = useState('');
  const [schedulePolicy, setSchedulePolicy] = useState<string[]>([]);
  const [intent, setIntent] = useState<DelegationDispatchIntent | null>(null);
  const [runtime, setRuntime] = useState<DelegationRuntimeExecution | null>(null);
  const [applyPreflight, setApplyPreflight] = useState<DelegationApplyPreflight | null>(null);
  const [applyPreflightError, setApplyPreflightError] = useState('');
  const [applyPreflightLoading, setApplyPreflightLoading] = useState(false);
  const [intentError, setIntentError] = useState('');
  const [intentBusy, setIntentBusy] = useState(false);
  const [confirmIntentOpen, setConfirmIntentOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState('');

  const loadReviews = async () => {
    try {
      const result = await api.delegationReviews();
      setReviews(result.reviews);
      setReviewError('');
    } catch (cause) {
      setReviews([]);
      setReviewError(messageOf(cause, t('dialog.review.rounds.unavailable')));
    }
  };

  const loadQueue = async () => {
    try {
      const result = await api.delegationQueue();
      setQueue(result.queue);
      setQueueError('');
    } catch (cause) {
      setQueue(null);
      setQueueError(messageOf(cause, t('dialog.review.error.queue')));
    }
  };

  const loadList = async () => {
    setLoading(true);
    setError('');
    void loadQueue();
    void loadReviews();
    try {
      const result = await api.delegations();
      setDelegations(result.delegations);
      setSelectedId((current) =>
        current && result.delegations.some((entry) => entry.id === current)
          ? current
          : result.delegations[0]?.id ?? null,
      );
    } catch (cause) {
      setError(messageOf(cause, t('dialog.review.error.loadPlans')));
    } finally {
      setLoading(false);
    }
  };

  const loadDetail = async (id: string) => {
    setDetailLoading(true);
    setError('');
    try {
      const detail = await api.delegation(id);
      let run: DelegationExecution | null = detail.delegation.execution;
      try {
        run = (await api.delegationExecution(id)).execution;
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 404) {
          run = null;
        } else {
          throw cause;
        }
      }
      let dispatchIntent: DelegationDispatchIntent | null = null;
      try {
        dispatchIntent = (await api.delegationDispatchIntent(id)).intent;
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 404) {
          dispatchIntent = null;
        } else {
          throw cause;
        }
      }
      setDelegation(detail.delegation);
      setExecution(run);
      setIntent(dispatchIntent);
      setRuntime((await api.delegationRuntime(id)).execution);
      setApplyPreflightLoading(true);
      setApplyPreflight(null);
      setApplyPreflightError('');
      try {
        setApplyPreflight((await api.delegationApplyPreflight(id)).preflight);
      } catch (cause) {
        setApplyPreflightError(messageOf(cause, t('dialog.review.error.preflight')));
      } finally {
        setApplyPreflightLoading(false);
      }
      try {
        const projection = await api.delegationSchedule();
        setScheduleTasks(projection.tasks);
        setSchedule(projection.tasks.find((entry) => entry.delegationId === id) ?? null);
        setSchedulePolicy([
          `model=${projection.policy.model}`,
          `reasoning=${projection.policy.reasoning}`,
          `deepseek=${projection.policy.deepseek}`,
          `execution=${projection.policy.execution}`,
        ]);
      } catch {
        setSchedule(null);
        setSchedulePolicy([]);
      }
      setIntentError('');
      setConfirmIntentOpen(false);
    } catch (cause) {
      setDelegation(null);
      setExecution(null);
      setIntent(null);
      setRuntime(null);
      setApplyPreflight(null);
      setApplyPreflightLoading(false);
      setSchedule(null);
      setSchedulePolicy([]);
      setConfirmIntentOpen(false);
      setError(messageOf(cause, t('dialog.review.error.loadExecution')));
    } finally {
      setDetailLoading(false);
    }
  };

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

  useEffect(() => {
    void loadList();
  }, []);

  useEffect(() => {
    let active = true;
    void api
      .workspaces()
      .then((result) => {
        if (active) setWorkspaces(result.workspaces);
      })
      .catch(() => {
        if (active) setWorkspaces([]);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!selectedId) {
      setDelegation(null);
      setExecution(null);
      setIntent(null);
      setRuntime(null);
      setApplyPreflight(null);
      setApplyPreflightLoading(false);
      setConfirmIntentOpen(false);
      return;
    }
    void loadDetail(selectedId);
  }, [selectedId]);

  useEffect(() => {
    let active = true;
    if (selectedIds.size === 0) {
      setSelectedIntents({});
      return;
    }
    void Promise.all([...selectedIds].map(async (id) => {
      try {
        return [id, (await api.delegationDispatchIntent(id)).intent] as const;
      } catch {
        return null;
      }
    })).then((entries) => {
      if (!active) return;
      setSelectedIntents(Object.fromEntries(entries.filter((entry): entry is readonly [string, DelegationDispatchIntent] => entry !== null)));
    });
    return () => {
      active = false;
    };
  }, [selectedIds]);

  const refresh = async () => {
    await loadList();
    if (selectedId) await loadDetail(selectedId);
  };

  const toggleSelected = (id: string) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectedTasks = [...selectedIds]
    .map((id) => scheduleTasks.find((task) => task.delegationId === id))
    .filter((task): task is DelegationScheduleEntry => Boolean(task));
  const canPrepare = canPrepareDelegationIntents(
    scheduleTasks,
    selectedIds,
    intent && selectedId ? new Set([selectedId]) : new Set(),
  );
  const canConfirmBatch = canConfirmDelegationIntents(scheduleTasks, selectedIds, selectedIntents);
  const batchConfirmIds = canConfirmBatch ? [...selectedIds] : [];

  const prepareIntents = async () => {
    if (!canPrepare) return;
    setPrepareError('');
    setIntentBusy(true);
    try {
      await api.prepareDelegationScheduleIntents([...selectedIds]);
      setSelectedIds(new Set());
      await refresh();
    } catch (cause) {
      setPrepareError(messageOf(cause, t('dialog.review.error.prepare')));
    } finally {
      setIntentBusy(false);
    }
  };

  const confirmSelectedIntents = async () => {
    if (batchConfirmIds.length === 0) return;
    setIntentBusy(true);
    setBatchConfirmError('');
    try {
      await api.confirmDelegationScheduleIntents(batchConfirmIds);
      setSelectedIds(new Set());
      await loadQueue();
      const projection = await api.delegationSchedule();
      setScheduleTasks(projection.tasks);
      if (selectedId) {
        try {
          setIntent((await api.delegationDispatchIntent(selectedId)).intent);
        } catch {
          setIntent(null);
        }
      }
    } catch (cause) {
      setBatchConfirmError(messageOf(cause, t('dialog.review.error.confirmBatch')));
    } finally {
      setIntentBusy(false);
    }
  };

  const createIntent = async () => {
    if (!selectedId) return;
    setIntentBusy(true);
    setIntentError('');
    try {
      setIntent((await api.createDelegationDispatchIntent(selectedId)).intent);
    } catch (cause) {
      setIntentError(messageOf(cause, t('dialog.review.error.createIntent')));
    } finally {
      setIntentBusy(false);
    }
  };

  const confirmIntent = async () => {
    if (!selectedId) return;
    setIntentBusy(true);
    setIntentError('');
    try {
      setIntent((await api.confirmDelegationDispatchIntent(selectedId)).intent);
      setConfirmIntentOpen(false);
    } catch (cause) {
      setIntentError(messageOf(cause, t('dialog.review.error.confirmIntent')));
    } finally {
      setIntentBusy(false);
    }
  };

  const cancelIntent = async () => {
    if (!selectedId) return;
    setIntentBusy(true);
    setIntentError('');
    setConfirmIntentOpen(false);
    try {
      setIntent((await api.cancelDelegationDispatchIntent(selectedId)).intent);
    } catch (cause) {
      setIntentError(messageOf(cause, t('dialog.review.error.cancelIntent')));
    } finally {
      setIntentBusy(false);
    }
  };

  const queueEntryOf = (id: string | null) =>
    id ? queue?.entries.find((entry) => entry.delegationId === id) ?? null : null;

  const review = delegation
    ? describeDelegationReview(
        delegation,
        execution,
        hosts,
        workspaces,
        queueEntryOf(delegation.id),
      )
    : null;
  const intentView = delegation ? describeDelegationDispatchIntent(intent) : null;
  const runtimeReadiness = delegation
    ? describeDelegationRuntimeReadiness(
        delegation,
        runtime,
        hosts.find((entry) => entry.id === delegation.targetHostId) ?? null,
      )
    : null;
  const linkedReview = selectedId
    ? reviews.find((entry) => entry.planIds.includes(selectedId)) ?? null
    : null;
  const handleReviewUpdated = (updated: DelegationReview) => {
    setReviews((current) =>
      current.map((entry) => (entry.id === updated.id ? updated : entry)),
    );
  };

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
            <span>{delegations.length} plans</span>
          </div>
          <IconButton
            icon={RefreshCw}
            label={t('dialog.review.refresh')}
            onClick={() => void refresh()}
          />
          <IconButton icon={X} label={t('dialog.review.close')} onClick={closeDialog} />
        </header>

        <div className="dialog-body delegation-review-body">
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
                    onClick={() => setSelectedId(entry.id)}
                  >
                    <span className="delegation-review-item-name">
                      {entry.sourceAgentName}
                    </span>
                    <span className="delegation-review-item-meta">
                      <input
                        type="checkbox"
                        checked={selectedIds.has(entry.id)}
                        onChange={() => toggleSelected(entry.id)}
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

          <div className="delegation-review-detail">
            {error ? <div className="field-error">{error}</div> : null}
            {queueError ? (
              <div className="delegation-review-caption">
                Queue projection unavailable: {queueError}
              </div>
            ) : null}
            {selectedIds.size > 0 ? (
              <div className="delegation-review-caption">
                Selected {selectedIds.size}; admitted {selectedTasks.length}
                <button type="button" disabled={!canPrepare || intentBusy} onClick={() => void prepareIntents()}>
                  Prepare intents
                </button>
                {selectedIds.size > 0 && [...selectedIds].some((id) => selectedIntents[id]) ? (
                  <button type="button" disabled={!canConfirmBatch || intentBusy} onClick={() => void confirmSelectedIntents()}>
                    Confirm intents ({batchConfirmIds.length}/{selectedIds.size})
                  </button>
                ) : null}
              </div>
            ) : null}
            {prepareError ? <div className="field-error">{prepareError}</div> : null}
            {batchConfirmError ? <div className="field-error">{batchConfirmError}</div> : null}
            {!selectedId ? (
              <EmptyState>{t('dialog.review.selectPlan')}</EmptyState>
            ) : detailLoading && !review ? (
              <div className="settings-loading">
                <Spinner size={12} />
                Loading execution
              </div>
            ) : review ? (
              <>
                <section className="delegation-review-section">
                  <h3 className="delegation-review-title">{t('dialog.review.runtime')}</h3>
                  {runtime ? (
                    <>
                      <div className="delegation-review-grid">
                        <ReviewField label={t('dialog.review.field.state')} value={runtime.state} />
                        <ReviewField label={t('dialog.review.field.revision')} value={String(runtime.revision)} />
                        <ReviewField label={t('dialog.review.field.started')} value={formatRelative(runtime.startedAt)} />
                        <ReviewField label={t('dialog.review.field.ended')} value={formatRelative(runtime.endedAt)} />
                        <ReviewField label={t('dialog.review.field.adapter')} value={runtime.adapterVersion ?? 'unknown'} />
                      </div>
                      {runtime.result?.summary ? (
                        <div className="delegation-review-caption">{runtime.result.summary}</div>
                      ) : null}
                      {runtime.error ? (
                        <div className="delegation-review-error">
                          <span className="chip chip--bad">{runtime.errorCode ?? 'error'}</span>
                          <span>{runtime.error}</span>
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <div className="settings-loading">{t('dialog.review.noRuntime')}</div>
                  )}
                  {runtimeReadiness ? (
                    <div className="delegation-review-readiness">
                      <div className="delegation-review-caption">
                        {t('dialog.review.caption.runtimeReadiness')}
                      </div>
                      <div className="delegation-review-grid">
                        <ReviewField label={t('dialog.review.field.state')} value={runtimeReadiness.state} />
                        <ReviewField label={t('dialog.review.field.adapterContract')} value={runtimeReadiness.adapterContract} />
                        <ReviewField label={t('dialog.review.field.providerEventStream')} value={runtimeReadiness.providerEventStream} />
                        <ReviewField label={t('dialog.review.field.syntheticFixture')} value={runtimeReadiness.syntheticFixture} />
                        <ReviewField label={t('dialog.review.field.executionAuthority')} value={runtimeReadiness.executionAuthority} />
                      </div>
                      <div className="delegation-review-caption">
                        {runtimeReadiness.reason} No automatic dispatch or execution is enabled.
                      </div>
                    </div>
                  ) : null}
                </section>

                <section className="delegation-review-section">
                  <h3 className="delegation-review-title">{t('dialog.review.plan')}</h3>
                  <div className="delegation-review-grid">
                    <ReviewField label={t('dialog.review.field.status')} value={review.plan.status} />
                    <ReviewField label={t('dialog.review.field.queueState')} value={review.queue.queueState} />
                    <ReviewField
                      label={t('dialog.review.field.queueExecution')}
                      value={
                        review.queue.available
                          ? review.queue.executionStatus ?? 'none'
                          : 'unknown'
                      }
                    />
                    <ReviewField label={t('dialog.review.field.permission')} value={review.plan.permission} />
                    <ReviewField label={t('dialog.review.field.sourceAgent')} value={review.plan.sourceAgentName} />
                    <ReviewField label="Provider" value={review.plan.targetProviderId} />
                    <ReviewField label="Host" value={review.plan.hostLabel} />
                    <ReviewField label="Workspace" value={review.plan.workspaceLabel} />
                    <ReviewField label={t('dialog.review.field.workspaceRoot')} value={review.plan.targetWorkspaceRoot} />
                    <ReviewField
                      label={t('dialog.review.field.task')}
                      value={review.plan.taskPrompt || 'none recorded'}
                      wide
                    />
                    <ReviewField
                      label={t('dialog.review.field.dependsOn')}
                      value={dependencyLabel(review.queue.dependsOn)}
                      wide
                    />
                    <ReviewField
                      label={t('dialog.review.field.blockedBy')}
                      value={
                        review.queue.available
                          ? dependencyLabel(review.queue.blockedByDependencies)
                          : 'unknown'
                      }
                      wide
                    />
                    <ReviewField
                      label={t('dialog.review.field.expires')}
                      value={formatRelative(review.plan.expiresAt)}
                    />
                  </div>
                  {delegationScheduleView(schedule) ? (
                    <div className="delegation-review-readiness">
                      <div className="delegation-review-caption">
                        {t('dialog.review.caption.scheduler')}
                      </div>
                      <div className="delegation-review-caption">{schedulePolicy.join(' · ')}</div>
                      <div className="delegation-review-grid">
                        <ReviewField label={t('dialog.review.field.decision')} value={delegationScheduleView(schedule)!.decision} />
                        <ReviewField label={t('dialog.review.field.reason')} value={delegationScheduleView(schedule)!.reason} />
                        <ReviewField label={t('dialog.review.field.conflictGroup')} value={delegationScheduleView(schedule)!.conflictGroup} />
                        <ReviewField label={t('dialog.review.field.owner')} value={delegationScheduleView(schedule)!.owner} />
                        <ReviewField label={t('dialog.review.field.ownerAgent')} value={delegationScheduleView(schedule)!.ownerAgent} />
                        <ReviewField label={t('dialog.review.field.timeout')} value={delegationScheduleView(schedule)!.timeout} />
                        <ReviewField label={t('dialog.review.field.planExpires')} value={formatRelative(delegationScheduleView(schedule)!.expiresAt)} />
                        <ReviewField label={t('dialog.review.field.acceptance')} value={delegationScheduleView(schedule)!.acceptance} />
                      </div>
                    </div>
                  ) : null}
                  <div className="delegation-review-caption">
                    Read-only scheduling projection. Plans are not started automatically.
                  </div>
                  {review.plan.acceptanceCommands.length > 0 ? (
                    <div className="delegation-review-files">
                      <span className="delegation-review-caption">
                        Acceptance commands (recorded, not run)
                      </span>
                      <ul className="delegation-review-file-list">
                        {review.plan.acceptanceCommands.map((command, index) => (
                          <li key={`${index}-${command}`}>{command}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </section>

                {desktopBridge.hasNativeShell &&
                delegation &&
                userId &&
                delegation.sourceHostId &&
                delegation.sourceSessionId ? (
                  <section className="delegation-review-section">
                    <h3 className="delegation-review-title">
                      {t('dialog.delegation.capability.title')}
                    </h3>
                    <DelegationCapabilityIssuer
                      binding={{
                        userId,
                        sourceAgentId: delegation.sourceAgentId,
                        sourceHostId: delegation.sourceHostId,
                        sourceSessionId: delegation.sourceSessionId,
                      }}
                    />
                  </section>
                ) : null}

                <DelegationRoundsSection
                  review={linkedReview}
                  planId={selectedId}
                  error={reviewError}
                  t={t}
                />

                <RoundControllerSection
                  review={linkedReview}
                  onReviewUpdated={handleReviewUpdated}
                  t={t}
                />

                {intentView ? (
                  <section className="delegation-review-section">
                    <h3 className="delegation-review-title">{t('dialog.review.dispatch')}</h3>
                    <div className="delegation-review-grid">
                      <ReviewField
                        label={t('dialog.review.field.intent')}
                        value={intentView.available ? intentView.status ?? 'unknown' : 'not created'}
                      />
                      <ReviewField
                        label={t('dialog.review.field.currentState')}
                        value={intentView.available ? intentView.currentState ?? 'unknown' : 'unknown'}
                      />
                      <ReviewField label={t('dialog.review.field.authority')} value="none (decision only)" />
                      <ReviewField
                        label={t('dialog.review.field.automaticDispatch')}
                        value={intentView.automaticDispatch ? 'true' : 'false'}
                      />
                      <ReviewField
                        label={t('dialog.review.field.automaticReplay')}
                        value={intentView.automaticReplay ? 'true' : 'false'}
                      />
                      <ReviewField
                        label={t('dialog.review.field.evaluated')}
                        value={
                          intentView.evaluatedAt ? formatRelative(intentView.evaluatedAt) : 'not yet'
                        }
                      />
                      <ReviewField
                        label={t('dialog.review.field.confirmed')}
                        value={intentView.confirmedAt ? formatRelative(intentView.confirmedAt) : 'never'}
                      />
                      <ReviewField
                        label={t('dialog.review.field.canceled')}
                        value={intentView.canceledAt ? formatRelative(intentView.canceledAt) : 'never'}
                      />
                    </div>
                    {intentView.available ? (
                      <div className="delegation-review-files">
                        <span className="delegation-review-caption">
                          {t('dialog.review.caption.preconditions')}
                        </span>
                        <ul className="delegation-review-file-list">
                          {intentView.checks.map((check) => (
                            <li key={check.id} className="delegation-review-check">
                              <span className={`chip chip--${check.tone}`}>{check.state}</span>
                              <span>{check.id}</span>
                              {check.detail ? (
                                <span className="muted">{check.detail}</span>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {intentView.unknownChecks.length > 0 ? (
                      <div className="delegation-review-error">
                        <span className="chip chip--warn">
                          {t('dialog.review.unknownOutcome')}
                        </span>
                        <span>
                          Unknown checks block this intent and will not be replayed:{" "}
                          {dependencyLabel(intentView.unknownChecks, 32)}
                        </span>
                      </div>
                    ) : null}
                    {intentView.blockers.length > 0 ? (
                      <div className="delegation-review-caption">
                        Blocked by: {dependencyLabel(intentView.blockers, 32)}
                      </div>
                    ) : null}
                    <div className="delegation-review-actions">
                      {intentView.canCreate ? (
                        <button
                          type="button"
                          className="button button--small"
                          disabled={intentBusy}
                          onClick={() => void createIntent()}
                        >
                          Create pending intent
                        </button>
                      ) : null}
                      {intentView.canConfirm && !confirmIntentOpen ? (
                        <button
                          type="button"
                          className="button button--small"
                          disabled={intentBusy}
                          onClick={() => setConfirmIntentOpen(true)}
                        >
                          Confirm intent
                        </button>
                      ) : null}
                      {intentView.canCancel ? (
                        <button
                          type="button"
                          className="button button--small button--ghost"
                          disabled={intentBusy}
                          onClick={() => void cancelIntent()}
                        >
                          Cancel intent
                        </button>
                      ) : null}
                    </div>
                    {intentView.canConfirm && confirmIntentOpen ? (
                      <div className="confirm-bar">
                        <span>
                          Confirm intent? This records your decision only. No task starts and no
                          Provider is contacted.
                        </span>
                        <button
                          type="button"
                          className="button button--small"
                          onClick={() => setConfirmIntentOpen(false)}
                        >
                          Back
                        </button>
                        <button
                          type="button"
                          className="button button--small button--accent"
                          disabled={intentBusy}
                          onClick={() => void confirmIntent()}
                        >
                          Confirm decision
                        </button>
                      </div>
                    ) : null}
                    <div className="delegation-review-caption">
                      Recording an intent never dispatches, executes, merges, applies a patch, or
                      runs acceptance commands.
                    </div>
                    {intentError ? <div className="field-error">{intentError}</div> : null}
                  </section>
                ) : null}

                <section className="delegation-review-section">
                  <h3 className="delegation-review-title">{t('dialog.review.execution')}</h3>
                  {review.execution.status ? (
                    <>
                      <div className="delegation-review-grid">
                        <ReviewField label={t('dialog.review.field.status')} value={review.execution.status} />
                        <ReviewField
                          label={t('dialog.review.field.executor')}
                          value={review.execution.executor ?? 'unknown'}
                        />
                        <ReviewField
                          label={t('dialog.review.field.started')}
                          value={formatRelative(review.execution.startedAt)}
                        />
                        <ReviewField
                          label={t('dialog.review.field.ended')}
                          value={formatRelative(review.execution.endedAt)}
                        />
                      </div>
                      {review.execution.error ? (
                        <div className="delegation-review-error">
                          <span className="chip chip--bad">
                            {review.execution.errorCode ?? 'error'}
                          </span>
                          <span>{review.execution.error}</span>
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <div className="settings-loading">{t('dialog.review.noRecord')}</div>
                  )}
                </section>

                <section className="delegation-review-section">
                  <h3 className="delegation-review-title">{t('dialog.review.receipt')}</h3>
                  {review.receipt ? (
                    <>
                      <div className="delegation-review-grid">
                        <ReviewField
                          label={t('dialog.review.field.baseBranch')}
                          value={review.receipt.baseBranch}
                        />
                        <ReviewField
                          label={t('dialog.review.field.baseCommit')}
                          value={receiptCommitLabel(review.receipt)}
                        />
                        <ReviewField label={t('dialog.review.field.branch')} value={review.receipt.branch} />
                        <ReviewField
                          label={t('dialog.review.field.created')}
                          value={formatRelative(review.receipt.createdAt)}
                        />
                        <ReviewField
                          label={t('dialog.review.field.worktree')}
                          value={review.receipt.worktreePath}
                          wide
                        />
                      </div>
                      <div className="delegation-review-files">
                        <span className="delegation-review-caption">
                          {review.receipt.changedFiles.length} changed file
                          {review.receipt.changedFiles.length === 1 ? '' : 's'}
                        </span>
                        <ul className="delegation-review-file-list">
                          {review.receipt.changedFiles.map((file) => (
                            <li key={file}>{file}</li>
                          ))}
                        </ul>
                      </div>
                      <pre className="delegation-stat">{review.receipt.stat}</pre>
                      {review.receipt.patchTruncated ? (
                        <div className="delegation-review-error">
                          <span className="chip chip--warn">
                            {t('dialog.review.patchTruncated')}
                          </span>
                        </div>
                      ) : null}
                      <pre className="delegation-patch">{review.receipt.patch}</pre>
                    </>
                  ) : (
                    <div className="settings-loading">
                      {review.execution.status
                        ? t('dialog.review.noReceiptDiff')
                        : t('dialog.review.noReceipt')}
                    </div>
                  )}
                </section>

                <section className="delegation-review-section">
                  <h3 className="delegation-review-title">{t('dialog.review.cleanup')}</h3>
                  {review.cleanup ? (
                    <>
                      <div className="delegation-review-grid">
                        <ReviewField label={t('dialog.review.field.status')} value={review.cleanup.status} />
                        <ReviewField
                          label={t('dialog.review.field.requested')}
                          value={formatRelative(review.cleanup.requestedAt)}
                        />
                        <ReviewField
                          label={t('dialog.review.field.completed')}
                          value={formatRelative(review.cleanup.completedAt)}
                        />
                        <ReviewField
                          label={t('dialog.review.field.worktreeRemoved')}
                          value={review.cleanup.worktreeRemoved ? 'true' : 'false'}
                        />
                        <ReviewField
                          label={t('dialog.review.field.branchRemoved')}
                          value={review.cleanup.branchRemoved ? 'true' : 'false'}
                        />
                      </div>
                      {review.cleanup.error ? (
                        <div className="delegation-review-error">{review.cleanup.error}</div>
                      ) : null}
                    </>
                  ) : (
                    <div className="settings-loading">{t('dialog.review.noCleanup')}</div>
                  )}
                </section>

                <DelegationApplyPreflightPanel
                  preflight={applyPreflight}
                  loading={applyPreflightLoading}
                  error={applyPreflightError}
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

function ReviewField({
  label,
  value,
  wide = false,
}: {
  label: string;
  value: string;
  wide?: boolean;
}) {
  return (
    <div className={`delegation-review-field${wide ? ' is-wide' : ''}`}>
      <span className="delegation-review-label">{label}</span>
      <span className="delegation-review-value">{value}</span>
    </div>
  );
}

function queueTone(state: string): string {
  if (state === 'ready') return ' chip--ok';
  if (state === 'active') return ' chip--accent';
  if (state === 'blocked_by_dependencies' || state === 'unknown') return ' chip--warn';
  return '';
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
