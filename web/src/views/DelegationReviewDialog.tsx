import { useEffect, useState } from 'react';
import { FileDiff, RefreshCw, X } from 'lucide-react';
import {
  api,
  ApiError,
  type DelegationExecution,
  type DelegationPlanRecord,
  type DelegationQueueProjection,
  type Host,
  type Workspace,
} from '../lib/api';
import {
  dependencyLabel,
  describeDelegationReview,
  receiptCommitLabel,
} from '../lib/delegationReview';
import { formatRelative, shortId } from '../lib/format';
import { EmptyState, IconButton, Spinner } from '../components/ui';

export function DelegationReviewDialog({
  hosts,
  onClose,
}: {
  hosts: Host[];
  onClose: () => void;
}) {
  const [delegations, setDelegations] = useState<DelegationPlanRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [delegation, setDelegation] = useState<DelegationPlanRecord | null>(null);
  const [execution, setExecution] = useState<DelegationExecution | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [queue, setQueue] = useState<DelegationQueueProjection | null>(null);
  const [queueError, setQueueError] = useState('');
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
      setDelegation(detail.delegation);
      setExecution(run);
    } catch (cause) {
      setDelegation(null);
      setExecution(null);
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
      return;
    }
    void loadDetail(selectedId);
  }, [selectedId]);

  const refresh = async () => {
    await loadList();
    if (selectedId) await loadDetail(selectedId);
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
            <span className="chip">Read-only</span>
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
  if (state === 'blocked_by_dependencies') return ' chip--warn';
  return '';
}

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}
