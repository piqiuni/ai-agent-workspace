import { ArrowUpRight, ListTodo, Trash2 } from 'lucide-react';
import type { TaskItem } from '../../lib/api';
import { formatRelative } from '../../lib/format';
import {
  taskKindLabel,
  taskProviderLabel,
  taskStateLabel,
  taskStateTone,
  taskTitle,
} from '../../lib/taskCenter';
import { useT } from '../../i18n/store';

function toneChipClass(tone: ReturnType<typeof taskStateTone>): string {
  if (tone === 'ok') return 'canvas-chip canvas-chip--ok';
  if (tone === 'bad') return 'canvas-chip canvas-chip--danger';
  if (tone === 'warn') return 'canvas-chip canvas-chip--warn';
  return 'canvas-chip';
}

export interface OrchestrateTasksCardProps {
  tasks: readonly TaskItem[];
  tasksError: string;
  clearingFailed?: boolean;
  onClearFailed?: () => void;
  onOpenTasks: () => void;
  onOpenInbox: () => void;
  onOpenSession: (hostId: string, sessionId: string) => void;
}

const STALE_FAILED_MS = 24 * 60 * 60 * 1000;

export function OrchestrateTasksCard({
  tasks,
  tasksError,
  clearingFailed = false,
  onClearFailed,
  onOpenTasks,
  onOpenInbox,
  onOpenSession,
}: OrchestrateTasksCardProps) {
  const { t } = useT();
  const now = Date.now();
  const runningTaskCount = tasks.filter(
    (entry) => entry.state === 'running' || entry.state === 'cancel_requested',
  ).length;
  const failedTaskCount = tasks.filter((entry) => entry.state === 'failed').length;
  const staleFailedTasks = tasks.filter(
    (entry) => entry.state === 'failed' && now - entry.updatedAt > STALE_FAILED_MS,
  );
  const staleFailedIds = new Set(staleFailedTasks.map((entry) => entry.id));
  const primaryTasks = tasks.filter((entry) => !staleFailedIds.has(entry.id));

  const renderTaskRows = (rows: readonly TaskItem[]) =>
    rows.map((task) => {
      const canOpenSession = Boolean(task.hostId && task.conversationId);
      return (
        <tr key={task.id}>
          <td>
            <div className="orchestrate-tasks-badges">
              <span className={toneChipClass(taskStateTone(task.state))}>
                {taskStateLabel(task.state, t)}
              </span>
              <span className="canvas-chip">{taskKindLabel(task.kind, t)}</span>
            </div>
          </td>
          <td>
            <span className="orchestrate-tasks-title" title={taskTitle(task, t)}>
              {taskTitle(task, t)}
            </span>
            {task.state === 'failed' && (task.errorCode || task.errorMessage) ? (
              <div className="field-error" data-testid="orchestrate-task-error">
                {[task.errorCode, task.errorMessage].filter(Boolean).join(': ')}
              </div>
            ) : null}
          </td>
          <td>
            <span className="canvas-note">
              {task.hostName} · {taskProviderLabel(task, t)} · {formatRelative(task.updatedAt)}
            </span>
          </td>
          <td>
            <div className="canvas-row__actions">
              {task.state === 'waiting_approval' ? (
                <button
                  type="button"
                  className="button button--small button--ghost"
                  onClick={onOpenInbox}
                >
                  {t('dialog.tasks.openApproval')}
                </button>
              ) : null}
              {canOpenSession ? (
                <button
                  type="button"
                  className="button button--small"
                  onClick={() => onOpenSession(task.hostId, task.conversationId!)}
                >
                  <ArrowUpRight size={12} aria-hidden="true" />
                  <span>{t('shell.orchestrate.openSession')}</span>
                </button>
              ) : null}
            </div>
          </td>
        </tr>
      );
    });

  return (
    <section className="canvas-card" aria-label={t('shell.orchestrate.section.tasks')}>
      <header className="canvas-card__head">
        <div className="canvas-card__title-group">
          <ListTodo size={14} aria-hidden="true" />
          <h2 className="canvas-card__title">{t('shell.orchestrate.section.tasks')}</h2>
        </div>
        <div className="canvas-card__actions">
          <span className="canvas-chip">
            {t('shell.orchestrate.tasks.count', { running: runningTaskCount, total: tasks.length })}
          </span>
          {failedTaskCount > 0 && onClearFailed ? (
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={clearingFailed}
              data-testid="orchestrate-clear-failed-btn"
              onClick={onClearFailed}
            >
              <Trash2 size={12} aria-hidden="true" />
              <span>{t('shell.orchestrate.tasks.clearFailed', { count: failedTaskCount })}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="button button--small button--ghost"
            aria-label={t('console.action.tasks')}
            onClick={onOpenTasks}
          >
            {t('shell.orchestrate.openTasksDialog')}
          </button>
        </div>
      </header>

      <p className="canvas-note" data-testid="orchestrate-tasks-intro">
        {t('shell.orchestrate.tasks.readOnlyNote')}
      </p>

      {tasksError ? <div className="field-error">{tasksError}</div> : null}

      {tasks.length === 0 ? (
        <p className="canvas-note">{t('shell.orchestrate.tasks.empty')}</p>
      ) : (
        <>
          {primaryTasks.length > 0 ? (
            <div className="orchestrate-tasks-scroll" data-testid="orchestrate-tasks-scroll">
              <table className="orchestrate-tasks-table">
                <thead>
                  <tr>
                    <th>{t('shell.orchestrate.tasks.colStatus')}</th>
                    <th>{t('shell.orchestrate.tasks.colTask')}</th>
                    <th>{t('shell.orchestrate.tasks.colSource')}</th>
                    <th>{t('shell.orchestrate.tasks.colAction')}</th>
                  </tr>
                </thead>
                <tbody>{renderTaskRows(primaryTasks)}</tbody>
              </table>
            </div>
          ) : null}

          {staleFailedTasks.length > 0 ? (
            <details
              className="orchestrate-stale-failures"
              data-testid="orchestrate-stale-failures"
            >
              <summary className="orchestrate-stale-failures__summary">
                {t('shell.orchestrate.tasks.staleFailedSummary', {
                  count: staleFailedTasks.length,
                })}
              </summary>
              <div className="orchestrate-tasks-scroll">
                <table className="orchestrate-tasks-table">
                  <thead>
                    <tr>
                      <th>{t('shell.orchestrate.tasks.colStatus')}</th>
                      <th>{t('shell.orchestrate.tasks.colTask')}</th>
                      <th>{t('shell.orchestrate.tasks.colSource')}</th>
                      <th>{t('shell.orchestrate.tasks.colAction')}</th>
                    </tr>
                  </thead>
                  <tbody>{renderTaskRows(staleFailedTasks)}</tbody>
                </table>
              </div>
            </details>
          ) : null}
        </>
      )}
    </section>
  );
}
