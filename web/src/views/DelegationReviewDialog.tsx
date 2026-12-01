import { useEffect, useState } from 'react';
import { FileDiff, RefreshCw, X } from 'lucide-react';
import {
  api,
  ApiError,
  type DelegationDispatchIntent,
  type DelegationExecution,
  type DelegationPlanRecord,
  type DelegationQueueProjection,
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
import { describeDelegationRuntimeReadiness } from '../lib/delegationRuntimeReadiness';
import { formatRelative, shortId } from '../lib/format';
import { EmptyState, IconButton, Spinner } from '../components/ui';

export function DelegationReviewDialog({
  hosts,
  initialDelegationId = null,
  onClose,
}: {
  hosts: Host[];
  initialDelegationId?: string | null;
  onClose: () => void;
}) {
  const [delegations, setDelegations] = useState<DelegationPlanRecord[]>([]);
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
  const [intentError, setIntentError] = useState('');
  const [intentBusy, setIntentBusy] = useState(false);
  const [confirmIntentOpen, setConfirmIntentOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState('');

  const loadQueue = async () => {
    try {
      const result = await api.delegationQueue();
      setQueue(result.queue);
      setQueueError('');
    } catch (cause) {
      setQueue(null);
      setQueueError(messageOf(cause, 'Queue projection unavailable'));
    }
  };

  const loadList = async () => {
    setLoading(true);
    setError('');
    void loadQueue();
    try {
      const result = await api.delegations();
      setDelegations(result.delegations);
      setSelectedId((current) =>
        current && result.delegations.some((entry) => entry.id === current)
          ? current
          : result.delegations[0]?.id ?? null,
      );
    } catch (cause) {
      setError(messageOf(cause, 'Could not load delegation plans'));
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
      setSchedule(null);
      setSchedulePolicy([]);
      setConfirmIntentOpen(false);
      setError(messageOf(cause, 'Could not load delegation execution'));
    } finally {
      setDetailLoading(false);
    }
  };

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
      setPrepareError(messageOf(cause, 'Could not prepare dispatch intents'));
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
      setBatchConfirmError(messageOf(cause, 'Could not confirm dispatch intents'));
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
      setIntentError(messageOf(cause, 'Could not create dispatch intent'));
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
      setIntentError(messageOf(cause, 'Could not confirm dispatch intent'));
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
      setIntentError(messageOf(cause, 'Could not cancel dispatch intent'));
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

  return (
    <div className="dialog-layer" role="presentation">
      <div
        className="dialog delegation-review-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Delegation review"
      >
        <header className="dialog-head">
          <FileDiff size={14} aria-hidden="true" />
          <h2>Delegation review</h2>
          <div className="dialog-head-meta">
            <span className="chip">Review</span>
            <span className="chip">Decision only</span>
            <span>{delegations.length} plans</span>
          </div>
          <IconButton
            icon={RefreshCw}
            label="Refresh delegation review"
            onClick={() => void refresh()}
          />
          <IconButton icon={X} label="Close delegation review" onClick={onClose} />
        </header>

        <div className="dialog-body delegation-review-body">
          <div className="delegation-review-list">
            {loading ? (
              <div className="settings-loading">
                <Spinner size={12} />
                Loading plans
              </div>
            ) : delegations.length === 0 ? (
              <div className="settings-loading">No delegation plans</div>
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
              <EmptyState>Select a delegation plan</EmptyState>
            ) : detailLoading && !review ? (
              <div className="settings-loading">
                <Spinner size={12} />
                Loading execution
              </div>
            ) : review ? (
              <>
                <section className="delegation-review-section">
                  <h3 className="delegation-review-title">Runtime</h3>
                  {runtime ? (
                    <>
                      <div className="delegation-review-grid">
                        <ReviewField label="State" value={runtime.state} />
                        <ReviewField label="Revision" value={String(runtime.revision)} />
                        <ReviewField label="Started" value={formatRelative(runtime.startedAt)} />
                        <ReviewField label="Ended" value={formatRelative(runtime.endedAt)} />
                        <ReviewField label="Adapter" value={runtime.adapterVersion ?? 'unknown'} />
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
                    <div className="settings-loading">No runtime execution</div>
                  )}
                  {runtimeReadiness ? (
                    <div className="delegation-review-readiness">
                      <div className="delegation-review-caption">Runtime readiness</div>
                      <div className="delegation-review-grid">
                        <ReviewField label="State" value={runtimeReadiness.state} />
                        <ReviewField label="Adapter contract" value={runtimeReadiness.adapterContract} />
                        <ReviewField label="Provider event stream" value={runtimeReadiness.providerEventStream} />
                        <ReviewField label="Synthetic fixture" value={runtimeReadiness.syntheticFixture} />
                        <ReviewField label="Execution authority" value={runtimeReadiness.executionAuthority} />
                      </div>
                      <div className="delegation-review-caption">
                        {runtimeReadiness.reason} No automatic dispatch or execution is enabled.
                      </div>
                    </div>
                  ) : null}
                </section>

                <section className="delegation-review-section">
                  <h3 className="delegation-review-title">Plan</h3>
                  <div className="delegation-review-grid">
                    <ReviewField label="Status" value={review.plan.status} />
                    <ReviewField label="Queue state" value={review.queue.queueState} />
                    <ReviewField
                      label="Queue execution"
                      value={
                        review.queue.available
                          ? review.queue.executionStatus ?? 'none'
                          : 'unknown'
                      }
                    />
                    <ReviewField label="Permission" value={review.plan.permission} />
                    <ReviewField label="Source agent" value={review.plan.sourceAgentName} />
                    <ReviewField label="Provider" value={review.plan.targetProviderId} />
                    <ReviewField label="Host" value={review.plan.hostLabel} />
                    <ReviewField label="Workspace" value={review.plan.workspaceLabel} />
                    <ReviewField label="Workspace root" value={review.plan.targetWorkspaceRoot} />
                    <ReviewField
                      label="Task"
                      value={review.plan.taskPrompt || 'none recorded'}
                      wide
                    />
                    <ReviewField
                      label="Depends on"
                      value={dependencyLabel(review.queue.dependsOn)}
                      wide
                    />
                    <ReviewField
                      label="Blocked by"
                      value={
                        review.queue.available
                          ? dependencyLabel(review.queue.blockedByDependencies)
                          : 'unknown'
                      }
                      wide
                    />
                    <ReviewField
                      label="Expires"
                      value={formatRelative(review.plan.expiresAt)}
                    />
                  </div>
                  {delegationScheduleView(schedule) ? (
                    <div className="delegation-review-readiness">
                      <div className="delegation-review-caption">Scheduler projection (read-only)</div>
                      <div className="delegation-review-caption">{schedulePolicy.join(' · ')}</div>
                      <div className="delegation-review-grid">
                        <ReviewField label="Decision" value={delegationScheduleView(schedule)!.decision} />
                        <ReviewField label="Reason" value={delegationScheduleView(schedule)!.reason} />
                        <ReviewField label="Conflict group" value={delegationScheduleView(schedule)!.conflictGroup} />
                        <ReviewField label="Owner" value={delegationScheduleView(schedule)!.owner} />
                        <ReviewField label="Owner agent" value={delegationScheduleView(schedule)!.ownerAgent} />
                        <ReviewField label="Timeout" value={delegationScheduleView(schedule)!.timeout} />
                        <ReviewField label="Plan expires" value={formatRelative(delegationScheduleView(schedule)!.expiresAt)} />
                        <ReviewField label="Acceptance" value={delegationScheduleView(schedule)!.acceptance} />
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

                {intentView ? (
                  <section className="delegation-review-section">
                    <h3 className="delegation-review-title">Dispatch intent</h3>
                    <div className="delegation-review-grid">
                      <ReviewField
                        label="Intent"
                        value={intentView.available ? intentView.status ?? 'unknown' : 'not created'}
                      />
                      <ReviewField
                        label="Current state"
                        value={intentView.available ? intentView.currentState ?? 'unknown' : 'unknown'}
                      />
                      <ReviewField label="Authority" value="none (decision only)" />
                      <ReviewField
                        label="Automatic dispatch"
                        value={intentView.automaticDispatch ? 'true' : 'false'}
                      />
                      <ReviewField
                        label="Automatic replay"
                        value={intentView.automaticReplay ? 'true' : 'false'}
                      />
                      <ReviewField
                        label="Evaluated"
                        value={
                          intentView.evaluatedAt ? formatRelative(intentView.evaluatedAt) : 'not yet'
                        }
                      />
                      <ReviewField
                        label="Confirmed"
                        value={intentView.confirmedAt ? formatRelative(intentView.confirmedAt) : 'never'}
                      />
                      <ReviewField
                        label="Canceled"
                        value={intentView.canceledAt ? formatRelative(intentView.canceledAt) : 'never'}
                      />
                    </div>
                    {intentView.available ? (
                      <div className="delegation-review-files">
                        <span className="delegation-review-caption">Preconditions</span>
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
                        <span className="chip chip--warn">unknown outcome</span>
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
                  <h3 className="delegation-review-title">Execution</h3>
                  {review.execution.status ? (
                    <>
                      <div className="delegation-review-grid">
                        <ReviewField label="Status" value={review.execution.status} />
                        <ReviewField
                          label="Executor"
                          value={review.execution.executor ?? 'unknown'}
                        />
                        <ReviewField
                          label="Started"
                          value={formatRelative(review.execution.startedAt)}
                        />
                        <ReviewField
                          label="Ended"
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
                    <div className="settings-loading">No execution record</div>
                  )}
                </section>

                <section className="delegation-review-section">
                  <h3 className="delegation-review-title">Receipt</h3>
                  {review.receipt ? (
                    <>
                      <div className="delegation-review-grid">
                        <ReviewField
                          label="Base branch"
                          value={review.receipt.baseBranch}
                        />
                        <ReviewField
                          label="Base commit"
                          value={receiptCommitLabel(review.receipt)}
                        />
                        <ReviewField label="Branch" value={review.receipt.branch} />
                        <ReviewField
                          label="Created"
                          value={formatRelative(review.receipt.createdAt)}
                        />
                        <ReviewField
                          label="Worktree"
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
                          <span className="chip chip--warn">Patch truncated</span>
                        </div>
                      ) : null}
                      <pre className="delegation-patch">{review.receipt.patch}</pre>
                    </>
                  ) : (
                    <div className="settings-loading">
                      {review.execution.status
                        ? 'This execution has no diff receipt'
                        : 'No execution receipt yet'}
                    </div>
                  )}
                </section>

                <section className="delegation-review-section">
                  <h3 className="delegation-review-title">Cleanup</h3>
                  {review.cleanup ? (
                    <>
                      <div className="delegation-review-grid">
                        <ReviewField label="Status" value={review.cleanup.status} />
                        <ReviewField
                          label="Requested"
                          value={formatRelative(review.cleanup.requestedAt)}
                        />
                        <ReviewField
                          label="Completed"
                          value={formatRelative(review.cleanup.completedAt)}
                        />
                        <ReviewField
                          label="Worktree removed"
                          value={review.cleanup.worktreeRemoved ? 'true' : 'false'}
                        />
                        <ReviewField
                          label="Branch removed"
                          value={review.cleanup.branchRemoved ? 'true' : 'false'}
                        />
                      </div>
                      {review.cleanup.error ? (
                        <div className="delegation-review-error">{review.cleanup.error}</div>
                      ) : null}
                    </>
                  ) : (
                    <div className="settings-loading">No execution cleanup state</div>
                  )}
                </section>
              </>
            ) : (
              <div className="settings-loading">No delegation selected</div>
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
