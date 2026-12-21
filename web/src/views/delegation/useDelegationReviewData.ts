import { useEffect, useState } from 'react';
import {
  api,
  ApiError,
  type DelegationApplyPreflight,
  type DelegationDispatchIntent,
  type DelegationExecution,
  type DelegationPlanRecord,
  type DelegationQueueProjection,
  type DelegationReview,
  type DelegationRuntimeExecution,
  type DelegationScheduleEntry,
  type Host,
  type Workspace,
} from '../../lib/api';
import {
  canConfirmDelegationIntents,
  canPrepareDelegationIntents,
  describeDelegationDispatchIntent,
  describeDelegationReview,
} from '../../lib/delegationReview';
import { describeDelegationRuntimeReadiness } from '../../lib/delegationRuntimeReadiness';
import {
  mergeWorkspaceState,
  refreshWorkspaceState,
  subscribeWorkspaceState,
} from '../../lib/workspaceState';
import type { Translator } from '../../i18n/store';
import { messageOf } from './ReviewField';

export function useDelegationReviewData({
  hosts,
  initialDelegationId,
  t,
}: {
  hosts: Host[];
  initialDelegationId: string | null;
  t: Translator['t'];
}) {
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
  const [selectedIntents, setSelectedIntents] = useState<Record<string, DelegationDispatchIntent>>(
    {},
  );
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
    void loadList();
  }, []);

  useEffect(() => {
    let active = true;
    const unsubscribe = subscribeWorkspaceState((detail) => {
      if (active) {
        setWorkspaces((current) => mergeWorkspaceState(current, detail));
      }
    });
    void refreshWorkspaceState()
      .then((result) => {
        if (active && result.published) setWorkspaces(result.workspaces);
      })
      .catch(() => {
        /* preserve the last accepted Workspace snapshot */
      });
    return () => {
      active = false;
      unsubscribe();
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
    void Promise.all(
      [...selectedIds].map(async (id) => {
        try {
          return [id, (await api.delegationDispatchIntent(id)).intent] as const;
        } catch {
          return null;
        }
      }),
    ).then((entries) => {
      if (!active) return;
      setSelectedIntents(
        Object.fromEntries(
          entries.filter(
            (entry): entry is readonly [string, DelegationDispatchIntent] => entry !== null,
          ),
        ),
      );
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

  return {
    delegations,
    workspaces,
    reviewError,
    selectedId,
    setSelectedId,
    delegation,
    queueError,
    schedule,
    selectedIds,
    selectedIntents,
    selectedTasks,
    prepareError,
    batchConfirmError,
    schedulePolicy,
    runtime,
    applyPreflight,
    applyPreflightError,
    applyPreflightLoading,
    intentError,
    intentBusy,
    confirmIntentOpen,
    setConfirmIntentOpen,
    loading,
    detailLoading,
    error,
    canPrepare,
    canConfirmBatch,
    batchConfirmIds,
    review,
    intentView,
    runtimeReadiness,
    linkedReview,
    queueEntryOf,
    refresh,
    toggleSelected,
    prepareIntents,
    confirmSelectedIntents,
    createIntent,
    confirmIntent,
    cancelIntent,
    handleReviewUpdated,
  };
}
