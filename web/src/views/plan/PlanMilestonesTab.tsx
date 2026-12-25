import * as React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  Calendar,
  CheckCircle2,
  Clock,
  RefreshCw,
  Settings,
} from 'lucide-react';
import { ApiError } from '../../lib/api/core';
import { getPmMilestones } from '../../lib/api/pmMilestones';
import type { ProjectMilestoneView } from '../../lib/api/types/pmMilestones';
import type { WorkItem } from '../../lib/api/types/pm';
import { Spinner } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/milestonesCatalogs';
import { SOVREL_PM_CHANGED_EVENT, type PmChangedDetail } from '../console/usePmConsoleCoupling';
import { computeMilestoneProgress } from './planProgressStats';

export interface PlanMilestonesTabProps {
  projectId: string;
  mode: 'markdown' | 'github';
  initialData?: ProjectMilestoneView;
  onSelectItem?: (item: WorkItem) => void;
  onSettings?: () => void;
}

export function PlanMilestonesTab({
  projectId,
  mode,
  initialData,
  onSelectItem,
  onSettings,
}: PlanMilestonesTabProps) {
  const { t } = useT();
  const [storedView, setView] = useState(initialData ?? null);
  const view = storedView?.projectId === projectId ? storedView : null;
  const [loading, setLoading] = useState(false);
  const [storedFailure, setFailure] = useState<{
    projectId: string;
    mode: string;
    unavailable: boolean;
    message: string;
  } | null>(null);
  const failure =
    storedFailure?.projectId === projectId && storedFailure.mode === mode ? storedFailure : null;
  const generation = useRef(0);

  const load = useCallback(async () => {
    const current = ++generation.current;
    setView(null);
    setFailure(null);
    if (!projectId || mode === 'github') {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const result = await getPmMilestones(
        projectId,
        Intl.DateTimeFormat().resolvedOptions().timeZone,
      );
      if (current === generation.current) setView(result);
    } catch (error) {
      if (current === generation.current) {
        setFailure({
          projectId,
          mode,
          unavailable: error instanceof ApiError && error.status === 409,
          message: error instanceof Error ? error.message : t('pm.error.load'),
        });
      }
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }, [projectId, mode, t]);

  useEffect(() => {
    if (initialData?.projectId === projectId) {
      generation.current++;
      setFailure(null);
      setLoading(false);
      setView(initialData);
      return () => {
        generation.current++;
      };
    }
    void load();
    return () => {
      generation.current++;
    };
  }, [projectId, initialData, load]);

  useEffect(() => {
    const refresh = (event: Event) => {
      if ((event as CustomEvent<PmChangedDetail>).detail?.projectId === projectId) void load();
    };
    window.addEventListener(SOVREL_PM_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(SOVREL_PM_CHANGED_EVENT, refresh);
  }, [load, projectId]);

  const unavailable = mode === 'github' || failure?.unavailable || !projectId;

  return (
    <section className="pm-milestones" data-testid="plan-milestones">
      <header className="pm-milestones__header">
        <h3>{t('pm.milestones.title')}</h3>
        <button
          type="button"
          className="button button--small button--ghost"
          title={t('pm.milestones.retry')}
          aria-label={t('pm.milestones.retry')}
          disabled={loading || !projectId || mode === 'github'}
          onClick={() => void load()}
        >
          <RefreshCw size={14} aria-hidden="true" />
        </button>
      </header>

      {unavailable ? (
        <div className="plan-alert plan-alert--warn" role="status">
          <AlertTriangle size={16} aria-hidden="true" />
          <div>
            <strong>{t('pm.milestones.unavailable')}</strong>
            <p>
              {t(
                mode === 'github'
                  ? 'pm.milestones.githubUnavailable'
                  : 'pm.milestones.sourceUnavailable',
              )}
            </p>
            {onSettings ? (
              <button type="button" className="button button--small" onClick={onSettings}>
                <Settings size={14} aria-hidden="true" />
                <span>{t('pm.milestones.settings')}</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : loading ? (
        <div className="plan-loading">
          <Spinner size={18} />
        </div>
      ) : failure ? (
        <div className="plan-alert plan-alert--error" role="alert">
          {failure.message}
        </div>
      ) : view ? (
        <>
          {view.next ? (
            <p className="pm-milestones__next-banner">
              <Clock size={13} aria-hidden="true" />
              <span>{t('pm.milestones.next')}:</span>
              <a href={`#${encodeURIComponent(view.next)}`}>
                {view.nodes.find((node) => node.ref === view.next)?.title}
              </a>
            </p>
          ) : null}

          {view.diagnostics.length ? (
            <details className="pm-milestones__diagnostics">
              <summary>
                {t('pm.milestones.diagnostics')} ({view.diagnostics.length})
              </summary>
              <ul>
                {view.diagnostics.map((entry, i) => (
                  <li key={i}>
                    {t(`pm.milestones.diagnostic.${entry.code}`)}
                    <details>
                      <summary>{entry.path ?? entry.code}</summary>
                      <code>
                        {entry.code}: {entry.detail}
                      </code>
                    </details>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}

          {!view.nodes.length ? (
            <p className="plan-empty-box">{t('pm.milestones.empty')}</p>
          ) : (
            <div className="pm-milestones__timeline">
              {view.nodes.map((node) => {
                const progress = computeMilestoneProgress(node);
                const isNext = view.next === node.ref;
                return (
                  <article
                    className={`pm-milestones__node${
                      progress.hasBlocked ? ' pm-milestones__node--blocked' : ''
                    }${progress.isComplete ? ' pm-milestones__node--complete' : ''}${
                      isNext ? ' pm-milestones__node--next' : ''
                    }`}
                    key={`${node.ref}:${node.path}:${node.line}`}
                    id={encodeURIComponent(node.ref)}
                    data-planning-state={node.state}
                  >
                    <span
                      className={`pm-milestones__dot pm-milestones__dot--${node.state}`}
                      aria-hidden="true"
                    />
                    <header className="pm-milestones__node-head">
                      <div className="pm-milestones__node-title-wrap">
                        <h4>{node.title}</h4>
                        <span className="pm-milestones__source">
                          {node.path}:{node.line} · {node.id}
                        </span>
                      </div>
                      <div className="pm-milestones__badges">
                        <span
                          className={`pm-milestones__pill pm-milestones__pill--state-${node.state}`}
                        >
                          {t(`pm.milestones.state.${node.state}`)}
                        </span>
                        <span
                          className={`pm-milestones__pill pm-milestones__pill--sched-${node.scheduling}`}
                        >
                          {t(`pm.milestones.schedule.${node.scheduling}`)}
                        </span>
                      </div>
                    </header>

                    <div className="pm-milestones__progress-block">
                      <div className="pm-milestones__progress-meta">
                        <span className="pm-milestones__dates">
                          <Calendar size={12} aria-hidden="true" />
                          <span>
                            {t('pm.milestones.dates', {
                              start: node.startDate ?? t('pm.milestones.noDate'),
                              due: node.dueDate ?? t('pm.milestones.noDate'),
                            })}
                          </span>
                        </span>
                        <strong
                          className="pm-milestones__pct"
                          data-milestone-pct={node.id}
                        >
                          {t('pm.milestones.progressLabel', { pct: progress.completionRate })}
                        </strong>
                      </div>

                      <div
                        className="pm-milestones__bar"
                        role="progressbar"
                        aria-label={node.title}
                        aria-valuenow={progress.completionRate}
                        aria-valuemin={0}
                        aria-valuemax={100}
                      >
                        <span
                          className={`pm-milestones__bar-fill${
                            progress.hasBlocked
                              ? ' pm-milestones__bar-fill--blocked'
                              : progress.isComplete
                                ? ' pm-milestones__bar-fill--complete'
                                : ''
                          }`}
                          style={{ width: `${progress.completionRate}%` }}
                        />
                      </div>

                      <div className="pm-milestones__metrics">
                        <span className="pm-milestones__metric pm-milestones__metric--done">
                          <CheckCircle2 size={12} aria-hidden="true" />
                          <span>{t('pm.milestones.doneCount', { count: progress.done })}</span>
                        </span>
                        <span className="pm-milestones__metric">
                          <span>
                            {t('pm.milestones.remainingCount', { count: progress.remaining })}
                          </span>
                        </span>
                        {progress.blocked > 0 ? (
                          <span
                            className="pm-milestones__metric pm-milestones__metric--blocked"
                            data-milestone-blocked={node.id}
                          >
                            <AlertOctagon size={12} aria-hidden="true" />
                            <span>
                              {t('pm.milestones.blockedCount', { count: progress.blocked })}
                            </span>
                          </span>
                        ) : null}
                        {progress.cancelled > 0 ? (
                          <span className="pm-milestones__metric">
                            <span>
                              {t('pm.milestones.cancelledCount', { count: progress.cancelled })}
                            </span>
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {progress.hasBlocked ? (
                      <div className="pm-milestones__blocked-callout" role="status">
                        <AlertOctagon size={13} aria-hidden="true" />
                        <span>{t('pm.milestones.blockedAttention')}</span>
                      </div>
                    ) : null}

                    {node.scope.length ? (
                      <ul className="pm-milestones__scope">
                        {node.scope.map((text, i) => (
                          <li key={i}>{text}</li>
                        ))}
                      </ul>
                    ) : null}

                    {node.deliverables.length ? (
                      <div className="pm-milestones__section">
                        <strong>{t('pm.milestones.deliverables')}</strong>
                        <ul>
                          {node.deliverables.map((text) => (
                            <li key={text}>{text}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}

                    {node.acceptance.length ? (
                      <div className="pm-milestones__section">
                        <strong>{t('pm.milestones.acceptance')}</strong>
                        <ul className="pm-milestones__acceptance">
                          {node.acceptance.map((entry, i) => (
                            <li key={i}>
                              <label>
                                <input type="checkbox" checked={entry.checked} disabled readOnly />{' '}
                                {entry.text}
                              </label>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}

                    {node.items.length ? (
                      <ul className="pm-milestones__items">
                        {node.items.map((item) => {
                          const isBlocked = item.status === 'blocked';
                          return (
                            <li
                              key={JSON.stringify([projectId, 'work-item', 'markdown', item.ref])}
                              className={isBlocked ? 'pm-milestones__item--blocked' : undefined}
                            >
                              <button
                                type="button"
                                className="button button--small button--ghost"
                                onClick={() => onSelectItem?.(item)}
                              >
                                {item.ref}: {item.title}
                              </button>
                              <span
                                className={`pm-milestones__task-status pm-milestones__task-status--${item.status}`}
                              >
                                {t(`pm.milestones.task.${item.status}`)}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}

                    {node.diagnostics.length ? (
                      <ul className="pm-milestones__diagnostics">
                        {node.diagnostics.map((entry, i) => (
                          <li key={i}>
                            {t(`pm.milestones.diagnostic.${entry.code}`)}
                            <details>
                              <summary>{entry.path ?? entry.code}</summary>
                              <code>
                                {entry.code}: {entry.detail}
                              </code>
                            </details>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}

          {view.unscheduled.length ? (
            <section className="pm-milestones__node pm-milestones__node--unscheduled">
              <h4>
                {t('pm.milestones.unscheduled')} ({view.unscheduled.length})
              </h4>
              <ul className="pm-milestones__items">
                {view.unscheduled.map((item) => (
                  <li key={JSON.stringify([projectId, 'work-item', 'markdown', item.ref])}>
                    <button
                      type="button"
                      className="button button--small button--ghost"
                      onClick={() => onSelectItem?.(item)}
                    >
                      {item.ref}: {item.title}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
