import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import '../i18n/dialogCatalogs';
import { ArrowRight, ChevronRight, ListTodo, RefreshCw, Square, X } from 'lucide-react';
import {
  api,
  ApiError,
  type Host,
  type TaskItem,
  type TaskKind,
  type TaskOperation,
} from '../lib/api';
import { formatRelative, shortId } from '../lib/format';
import {
  TASK_CENTER_FILTERS,
  filterTaskCenter,
  taskAvailabilityLabel,
  taskConversationLabel,
  taskFilterCounts,
  taskFilterLabel,
  taskKindLabel,
  taskOperationOutcomeLabel,
  taskProviderLabel,
  taskSourceLine,
  taskStateLabel,
  taskStateTone,
  taskTitle,
  type TaskCenterFilter,
  type TaskKindFilter,
} from '../lib/taskCenter';
import { IconButton, Spinner } from '../components/ui';
import { useDialogFocus } from '../lib/dialogFocus';
import { useT } from '../i18n/store';
import { startVisibilityInterval } from '../lib/visibilityInterval';
import type { Translator } from '../i18n/store';
import {
  cancelTaskRuntime,
  taskRuntimeCancelTarget,
  type TaskCancelFeedback,
} from '../lib/taskCancellation';

const REFRESH_INTERVAL_MS = 15_000;

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

interface TaskOperationsView {
  items: TaskOperation[] | null;
  loading: boolean;
  error: string;
}

export function TaskOperationHistory({
  t,
  view,
}: {
  t: Translator['t'];
  view: TaskOperationsView;
}) {
  return (
    <section
      className="tasks-operation-history"
      aria-label={t('dialog.tasks.operations.title')}
    >
      <div className="tasks-operation-history-head">
        {t('dialog.tasks.operations.title')}
        {view.items ? <span>{view.items.length}</span> : null}
      </div>
      {view.loading ? (
        <div className="tasks-operation-empty" role="status">
          <Spinner size={11} /> {t('dialog.tasks.operations.loading')}
        </div>
      ) : view.error ? (
        <div className="field-error" role="alert">{view.error}</div>
      ) : view.items && view.items.length > 0 ? (
        <div className="tasks-operation-list">
          {view.items.map((operation) => (
            <div className="tasks-operation-row" key={operation.operationId}>
              <span
                className={`tasks-operation-outcome tasks-operation-outcome--${operation.outcome}`}
              >
                {taskOperationOutcomeLabel(operation.outcome, t)}
              </span>
              <span className="tasks-operation-action">
                {t('dialog.tasks.operations.cancelRuntime')}
              </span>
              <time dateTime={new Date(operation.createdAt).toISOString()}>
                {formatRelative(operation.createdAt)}
              </time>
              {operation.providerCode ? (
                <code title={operation.providerCode}>
                  {shortId(operation.providerCode, 28)}
                </code>
              ) : null}
            </div>
          ))}
        </div>
      ) : (
        <div className="tasks-operation-empty">
          {t('dialog.tasks.operations.empty')}
        </div>
      )}
    </section>
  );
}

export function TaskStopConfirm({
  task,
  t,
  busy,
  onClose,
  onConfirm,
}: {
  task: TaskItem;
  t: Translator['t'];
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const titleId = `task-stop-title-${task.id}`;
  const descriptionId = `task-stop-description-${task.id}`;
  const { dialogRef, close, onKeyDown } = useDialogFocus<HTMLDivElement>(
    onClose,
    '[data-confirm-default]',
  );

  return (
    <div className="tasks-stop-confirm-layer">
      <div
        className="tasks-stop-confirm"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        ref={dialogRef}
        onKeyDown={(event) => {
          if (event.key === 'Escape') event.stopPropagation();
          onKeyDown(event);
        }}
      >
        <strong id={titleId}>{t('dialog.tasks.stop.title')}</strong>
        <p id={descriptionId}>
          {t('dialog.tasks.stop.description', {
            title: taskTitle(task, t),
            host: task.hostName,
          })}
        </p>
        <div className="tasks-stop-confirm-actions">
          <button
            type="button"
            className="button button--small"
            data-confirm-default
            onClick={close}
          >
            {t('dialog.tasks.stop.keepRunning')}
          </button>
          <button
            type="button"
            className="button button--small button--danger"
            disabled={busy}
            onClick={onConfirm}
          >
            {busy ? <Spinner size={11} /> : <Square size={11} aria-hidden="true" />}
            {busy ? t('dialog.tasks.stop.pending') : t('dialog.tasks.stop.confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}

function TaskCancelFeedbackLine({
  feedback,
  t,
}: {
  feedback: TaskCancelFeedback;
  t: Translator['t'];
}) {
  const label =
    feedback.outcome === 'accepted'
      ? t('dialog.tasks.cancelFeedback.accepted')
      : feedback.outcome === 'outcome_unknown'
        ? t('dialog.tasks.cancelFeedback.unknown')
        : t('dialog.tasks.cancelFeedback.rejected');
  return (
    <div
      className={`tasks-cancel-feedback tasks-cancel-feedback--${feedback.outcome}`}
      role="status"
      aria-live="polite"
    >
      <span>{label}</span>
      {feedback.providerCode ? <code>{feedback.providerCode}</code> : null}
      {feedback.message && feedback.message !== label ? (
        <span className="tasks-cancel-feedback-message">{feedback.message}</span>
      ) : null}
    </div>
  );
}

export function TaskRow({
  task,
  t,
  canStop,
  stopBusy,
  onRequestStop,
  operationsExpanded,
  onToggleOperations,
  operations,
  feedback,
  onOpenApprovalInbox,
}: {
  task: TaskItem;
  t: Translator['t'];
  canStop?: boolean;
  stopBusy?: boolean;
  onRequestStop?: (task: TaskItem, trigger: HTMLElement) => void;
  operationsExpanded?: boolean;
  onToggleOperations?: (task: TaskItem) => void;
  operations?: TaskOperationsView;
  feedback?: TaskCancelFeedback | null;
  onOpenApprovalInbox?: () => void;
}) {
  const availability = taskAvailabilityLabel(task.availability, t);
  const conversation = taskConversationLabel(task, t);
  const updated = formatRelative(task.updatedAt);

  return (
    <article className="tasks-row" aria-label={taskTitle(task, t)}>
      <div className="tasks-row-head">
        <span className={`task-state task-state--${taskStateTone(task.state)}`}>
          {taskStateLabel(task.state, t)}
        </span>
        {availability ? (
          <span
            className={`task-availability task-availability--${task.availability}`}
          >
            {availability}
          </span>
        ) : null}
        <span className="tasks-row-title" title={taskTitle(task, t)}>{taskTitle(task, t)}</span>
        {updated ? <time dateTime={new Date(task.updatedAt).toISOString()}>{updated}</time> : null}
      </div>
      <div className="tasks-row-meta">
        <span className="task-kind">{taskKindLabel(task.kind, t)}</span>
        <span className="task-provider">{taskProviderLabel(task, t)}</span>
        <span className="tasks-row-host" title={task.hostName}>{task.hostName}</span>
        {conversation ? (
          <span title={task.conversationId}>{conversation}</span>
        ) : null}
        {task.nativeId && task.nativeId !== task.conversationId ? (
          <span className="tasks-row-native">
            {shortId(task.nativeId, 24)}
          </span>
        ) : null}
        <span className="tasks-row-source">{taskSourceLine(task, t)}</span>
      </div>
      {task.state === "failed" && (task.errorCode || task.errorMessage) ? (
        <div className="field-error" data-testid="tasks-row-error">
          {[task.errorCode, task.errorMessage].filter(Boolean).join(": ")}
        </div>
      ) : null}
      <div className="tasks-row-actions">
        {task.state === "waiting_approval" && onOpenApprovalInbox ? (
          <button
            type="button"
            className="tasks-disclosure"
            onClick={onOpenApprovalInbox}
          >
            <ArrowRight size={12} aria-hidden="true" />
            {t("dialog.tasks.openApproval")}
          </button>
        ) : null}
        {canStop && onRequestStop ? (
          <button
            type="button"
            className="button button--small button--danger"
            onClick={(event: MouseEvent<HTMLButtonElement>) =>
              onRequestStop(task, event.currentTarget)
            }
          >
            {stopBusy ? <Spinner size={11} /> : <Square size={11} aria-hidden="true" />}
            {stopBusy ? t('dialog.tasks.stop.pending') : t('dialog.tasks.stop.action')}
          </button>
        ) : null}
        {onToggleOperations ? (
          <button
            type="button"
            className="tasks-disclosure"
            aria-expanded={operationsExpanded ?? false}
            onClick={() => onToggleOperations(task)}
          >
            <ChevronRight
              size={12}
              aria-hidden="true"
              className={operationsExpanded ? 'is-expanded' : undefined}
            />
            {operationsExpanded
              ? t('dialog.tasks.operations.hide')
              : t('dialog.tasks.operations.show')}
          </button>
        ) : null}
      </div>
      {feedback ? <TaskCancelFeedbackLine feedback={feedback} t={t} /> : null}
      {operationsExpanded && operations
        ? <TaskOperationHistory t={t} view={operations} />
        : null}
    </article>
  );
}

/**
 * A read-only index over the current user's persisted task evidence. The API
 * owns state, availability, and allowed actions; this dialog does not turn an
 * offline Host into a task failure or execute anything the server did not list.
 */
export function TasksDialog({
  hosts,
  onClose,
  onOpenApprovalInbox,
}: {
  hosts: Host[];
  onClose: () => void;
  onOpenApprovalInbox?: () => void;
}) {
  const { t } = useT();
  const [tasks, setTasks] = useState<TaskItem[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<TaskCenterFilter>('all');
  const [kind, setKind] = useState<TaskKindFilter>('all');
  const [hostId, setHostId] = useState('');
  const [confirmTask, setConfirmTask] = useState<TaskItem | null>(null);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelFeedback, setCancelFeedback] = useState<Record<string, TaskCancelFeedback>>({});
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [operationViews, setOperationViews] = useState<Record<string, TaskOperationsView>>({});
  const confirmTriggerRef = useRef<HTMLElement | null>(null);
  const operationRequestRef = useRef<Record<string, number>>({});
  const { dialogRef, close, onKeyDown } = useDialogFocus<HTMLDivElement>(
    onClose,
    '.dialog-head h2',
  );

  const load = async () => {
    setLoading(true);
    try {
      const result = await api.listTasks({ limit: 200 });
      setTasks(result.tasks);
      setNextCursor(result.nextCursor ?? null);
      setTotal(
        result.total ??
          (result.nextCursor ? null : result.tasks.length),
      );
      setCheckedAt(result.generatedAt ?? Date.now());
      setError('');
    } catch (cause) {
      setError(messageOf(cause, t('dialog.tasks.error')));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    return startVisibilityInterval(() => void load(), REFRESH_INTERVAL_MS, {
      pauseOnBlur: true,
      immediate: true,
    });
  }, []);

  const loadOperationHistory = async (taskId: string) => {
    const requestId = (operationRequestRef.current[taskId] ?? 0) + 1;
    operationRequestRef.current[taskId] = requestId;
    setOperationViews((current) => ({
      ...current,
      [taskId]: {
        items: current[taskId]?.items ?? null,
        loading: true,
        error: '',
      },
    }));
    try {
      const result = await api.taskOperations(taskId);
      if (operationRequestRef.current[taskId] !== requestId) return;
      setOperationViews((current) => ({
        ...current,
        [taskId]: { items: result.operations, loading: false, error: '' },
      }));
    } catch (cause) {
      if (operationRequestRef.current[taskId] !== requestId) return;
      setOperationViews((current) => ({
        ...current,
        [taskId]: {
          items: current[taskId]?.items ?? null,
          loading: false,
          error: messageOf(cause, t('dialog.tasks.operations.error')),
        },
      }));
    }
  };

  const closeStopConfirm = () => {
    const trigger = confirmTriggerRef.current;
    confirmTriggerRef.current = null;
    setCancelBusy(false);
    setConfirmTask(null);
    window.requestAnimationFrame(() => {
      if (trigger?.isConnected) {
        trigger.focus();
      } else {
        dialogRef.current
          ?.querySelector<HTMLElement>('.dialog-head h2')
          ?.focus();
      }
    });
  };

  const requestStop = (task: TaskItem, trigger: HTMLElement) => {
    if (!taskRuntimeCancelTarget(task) || cancelBusy) return;
    confirmTriggerRef.current = trigger;
    setConfirmTask(task);
  };

  const confirmStop = async () => {
    if (!confirmTask || cancelBusy) return;
    const task = confirmTask;
    setCancelBusy(true);
    const feedback = await cancelTaskRuntime(task, {
      cancelDelegationRuntime: api.cancelDelegationRuntime,
      refreshTasks: async () => {
        await load();
        if (expandedTaskId === task.id) {
          await loadOperationHistory(task.id);
        }
      },
    });
    if (feedback) {
      setCancelFeedback((current) => ({ ...current, [task.id]: feedback }));
    }
    closeStopConfirm();
  };

  const toggleOperations = (task: TaskItem) => {
    if (expandedTaskId === task.id) {
      setExpandedTaskId(null);
      return;
    }
    setExpandedTaskId(task.id);
    void loadOperationHistory(task.id);
  };

  const loaded = tasks ?? [];
  const visible = useMemo(
    () => filterTaskCenter(loaded, { filter, kind, hostId }),
    [loaded, filter, kind, hostId],
  );
  const counts = useMemo(
    () => taskFilterCounts(loaded, kind, hostId),
    [loaded, kind, hostId],
  );
  useEffect(() => {
    dialogRef.current?.querySelector('.tasks-list')?.scrollTo({ top: 0 });
    dialogRef.current?.querySelector('.tasks-center-body')?.scrollTo({ top: 0 });
  }, [filter, kind, hostId, dialogRef]);

  const hostNames = new Map<string, string>();
  for (const host of hosts) hostNames.set(host.id, host.name);
  for (const task of loaded) hostNames.set(task.hostId, task.hostName);
  const hostsForFilter = [...hostNames.entries()].sort((left, right) =>
    left[1].localeCompare(right[1]),
  );

  const countLabel =
    tasks === null
      ? loading
        ? t('dialog.tasks.loading')
        : t('dialog.tasks.unavailable')
      : total === null
        ? t('dialog.tasks.countsPartial', { loaded: loaded.length })
        : t('dialog.tasks.counts', { total, loaded: loaded.length });

  return (
    <div className="dialog-layer" role="presentation" onKeyDown={onKeyDown}>
      <div
        className="dialog tasks-center"
        role="dialog"
        aria-modal="true"
        aria-label={t('dialog.tasks.title')}
        ref={dialogRef}
      >
        <header className="dialog-head">
          <ListTodo size={14} aria-hidden="true" />
          <h2 tabIndex={-1}>{t('dialog.tasks.title')}</h2>
          <div className="dialog-head-meta tasks-center-headline">
            <span>{countLabel}</span>
            {checkedAt ? (
              <span className="tasks-center-checked">{formatRelative(checkedAt)}</span>
            ) : null}
          </div>
          <IconButton
            icon={RefreshCw}
            label={t('dialog.tasks.refresh')}
            disabled={loading}
            onClick={() => void load()}
          />
          <IconButton
            icon={X}
            label={t('dialog.tasks.close')}
            onClick={close}
          />
        </header>

        <div className="dialog-body tasks-center-body">
          <p className="canvas-note tasks-center-intro">
            {t('shell.orchestrate.tasks.readOnlyNote')}
          </p>
          <div className="tasks-toolbar">
            <div
              className="tasks-filters"
              role="group"
              aria-label={t('dialog.tasks.title')}
            >
              {TASK_CENTER_FILTERS.map((entry) => (
                <button
                  type="button"
                  key={entry}
                  className={`tasks-filter${filter === entry ? ' is-active' : ''}`}
                  aria-pressed={filter === entry}
                  onClick={() => setFilter(entry)}
                >
                  <span>{taskFilterLabel(entry, t)}</span>
                  <span className="tasks-filter-count">{counts[entry]}</span>
                </button>
              ))}
            </div>
            <div className="tasks-selects">
              <label className="tasks-select">
                <span>{t('dialog.tasks.kind.label')}</span>
                <select
                  value={kind}
                  onChange={(event) =>
                    setKind(event.target.value as TaskKindFilter)
                  }
                >
                  <option value="all">{t('dialog.tasks.kind.all')}</option>
                  {(['turn', 'queued_message', 'delegation_run', 'host_operation'] as TaskKind[]).map(
                    (entry) => (
                      <option value={entry} key={entry}>
                        {taskKindLabel(entry, t)}
                      </option>
                    ),
                  )}
                </select>
              </label>
              <label className="tasks-select">
                <span>{t('dialog.tasks.host.label')}</span>
                <select
                  value={hostId}
                  onChange={(event) => setHostId(event.target.value)}
                >
                  <option value="">{t('dialog.tasks.host.all')}</option>
                  {hostsForFilter.map(([id, name]) => (
                    <option value={id} key={id}>{name}</option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          <div className="tasks-summary" role="status">
            <span>{t('dialog.tasks.showing', { shown: visible.length })}</span>
            {nextCursor ? (
              <span className="tasks-summary-more">
                {t('dialog.tasks.moreAvailable')}
              </span>
            ) : null}
          </div>

          {error ? <div className="field-error">{error}</div> : null}

          {tasks === null && loading ? (
            <div className="settings-loading">
              <Spinner size={13} /> <span>{t('dialog.tasks.loading')}</span>
            </div>
          ) : tasks === null ? (
            <div className="empty-state">{t('dialog.tasks.unavailable')}</div>
          ) : visible.length === 0 ? (
            <div className="empty-state">
              {filter === 'all' && kind === 'all' && !hostId
                ? t('dialog.tasks.empty')
                : t('dialog.tasks.emptyFiltered')}
            </div>
          ) : (
            <div className="tasks-list" tabIndex={0} role="region" aria-label={t('dialog.tasks.title')}>
              {visible.map((task) => (
                <TaskRow
                  task={task}
                  t={t}
                  key={task.id}
                  canStop={taskRuntimeCancelTarget(task) !== null}
                  stopBusy={cancelBusy && confirmTask?.id === task.id}
                  onRequestStop={requestStop}
                  operationsExpanded={expandedTaskId === task.id}
                  onToggleOperations={toggleOperations}
                  operations={operationViews[task.id]}
                  feedback={cancelFeedback[task.id] ?? null}
                  onOpenApprovalInbox={onOpenApprovalInbox}
                />
              ))}
            </div>
          )}
        </div>
        {confirmTask ? (
          <TaskStopConfirm
            task={confirmTask}
            t={t}
            busy={cancelBusy}
            onClose={closeStopConfirm}
            onConfirm={() => void confirmStop()}
          />
        ) : null}
      </div>
    </div>
  );
}
