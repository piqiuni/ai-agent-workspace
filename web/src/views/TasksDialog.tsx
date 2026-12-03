import { useEffect, useMemo, useState } from 'react';
import { ListTodo, RefreshCw, X } from 'lucide-react';
import { api, ApiError, type Host, type TaskItem, type TaskKind } from '../lib/api';
import { formatRelative, shortId } from '../lib/format';
import {
  TASK_CENTER_FILTERS,
  filterTaskCenter,
  taskAllowedActionHint,
  taskAvailabilityLabel,
  taskConversationLabel,
  taskFilterCounts,
  taskFilterLabel,
  taskKindLabel,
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
import type { Translator } from '../i18n/store';

const REFRESH_INTERVAL_MS = 15_000;

function messageOf(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

export function TaskRow({
  task,
  t,
}: {
  task: TaskItem;
  t: Translator['t'];
}) {
  const availability = taskAvailabilityLabel(task.availability, t);
  const actionHint = taskAllowedActionHint(task, t);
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
        <span className="task-kind">{taskKindLabel(task.kind, t)}</span>
        <span className="task-provider">{taskProviderLabel(task, t)}</span>
        <span className="tasks-row-title">{taskTitle(task, t)}</span>
      </div>
      <div className="tasks-row-meta">
        <span className="tasks-row-host">{task.hostName}</span>
        {conversation ? (
          <span title={task.conversationId}>{conversation}</span>
        ) : null}
        {task.nativeId && task.nativeId !== task.conversationId ? (
          <span className="tasks-row-native">
            {shortId(task.nativeId, 24)}
          </span>
        ) : null}
        {updated ? <span>{updated}</span> : null}
        <span className="tasks-row-source">{taskSourceLine(task, t)}</span>
      </div>
      {actionHint ? <div className="tasks-row-hint">{actionHint}</div> : null}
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
}: {
  hosts: Host[];
  onClose: () => void;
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
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, []);

  const loaded = tasks ?? [];
  const visible = useMemo(
    () => filterTaskCenter(loaded, { filter, kind, hostId }),
    [loaded, filter, kind, hostId],
  );
  const counts = useMemo(
    () => taskFilterCounts(loaded, kind, hostId),
    [loaded, kind, hostId],
  );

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

          <div className="tasks-summary">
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
            <div className="tasks-list">
              {visible.map((task) => (
                <TaskRow task={task} t={t} key={task.id} />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
