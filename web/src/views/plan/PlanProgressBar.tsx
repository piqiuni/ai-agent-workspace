import * as React from 'react';
import { useMemo } from 'react';
import {
  Activity,
  AlertOctagon,
  CheckCircle2,
  FolderGit2,
  GitBranch,
  Kanban,
  Layers,
  ListChecks,
  Play,
  RefreshCw,
  Settings,
  X,
} from 'lucide-react';
import type {
  PhaseSummary,
  PmCapabilities,
  ProjectPmConfig,
  WorkItem,
  WorkItemPriority,
  WorkItemStatus,
} from '../../lib/api';
import type { PmRunView } from '../../lib/api/types/pmRuns';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';
import {
  computePlanProgressStats,
  extractMilestoneOptions,
  filterPlanItems,
} from './planProgressStats';

export interface PlanProgressBarProps {
  items: readonly WorkItem[];
  phases: readonly PhaseSummary[];
  runs: readonly PmRunView[];
  config: ProjectPmConfig | null;
  capabilities: PmCapabilities | null;
  statusFilter: '' | WorkItemStatus;
  priorityFilter: '' | WorkItemPriority;
  phaseFilter: string;
  onStatusFilterChange: (next: '' | WorkItemStatus) => void;
  onPriorityFilterChange: (next: '' | WorkItemPriority) => void;
  onPhaseFilterChange: (next: string) => void;
  onClearFilters: () => void;
  onOpenSettings?: () => void;
  onRefresh?: () => void;
  onOpenBoard?: () => void;
  showBoardJump?: boolean;
}

export function PlanProgressBar({
  items,
  phases,
  runs,
  config,
  capabilities,
  statusFilter,
  priorityFilter,
  phaseFilter,
  onStatusFilterChange,
  onPriorityFilterChange,
  onPhaseFilterChange,
  onClearFilters,
  onOpenSettings,
  onRefresh,
  onOpenBoard,
  showBoardJump = false,
}: PlanProgressBarProps) {
  const { t } = useT();
  const stats = useMemo(
    () => computePlanProgressStats(items, runs, config),
    [items, runs, config],
  );
  const milestoneOptions = useMemo(
    () => extractMilestoneOptions(items, phases),
    [items, phases],
  );
  const hasFilters = Boolean(statusFilter || priorityFilter || phaseFilter);
  const filteredCount = useMemo(
    () =>
      hasFilters
        ? filterPlanItems(items, {
            status: statusFilter,
            priority: priorityFilter,
            phase: phaseFilter,
          }).length
        : items.length,
    [hasFilters, items, phaseFilter, priorityFilter, statusFilter],
  );

  const toggleStatus = (target: '' | WorkItemStatus) => {
    onStatusFilterChange(statusFilter === target ? '' : target);
  };

  const gh = capabilities?.github;
  const repoLabel = config?.githubRepo
    ? t('pm.source.github', { repo: config.githubRepo })
    : config?.mode === 'markdown'
      ? t('pm.source.markdown', { root: config.mdRoot })
      : t('pm.source.unlinked');

  const doneWidth = Math.min(100, stats.completionRate);
  const progressWidth = Math.min(100 - doneWidth, stats.inProgressPct);
  const blockedWidth = Math.min(100 - doneWidth - progressWidth, stats.blockedPct);

  return (
    <section
      className="plan-kpi"
      data-testid="plan-progress-bar"
      aria-label={t('pm.kpi.summary')}
    >
      <div className="plan-kpi__source" aria-label={t('pm.overview.linkedRepo')}>
        <div className="plan-kpi__source-info">
          <span
            className={`plan-source-pill${
              config?.githubRepo ? ' plan-source-pill--linked' : ''
            }`}
            data-testid="plan-source-pill"
          >
            {config?.githubRepo ? (
              <GitBranch size={13} aria-hidden="true" />
            ) : (
              <FolderGit2 size={13} aria-hidden="true" />
            )}
            <span>{repoLabel}</span>
          </span>
          {config?.githubProjectNumber ? (
            <span className="plan-source-pill">
              {t('pm.source.githubProject', { number: config.githubProjectNumber })}
            </span>
          ) : null}
          {stats.githubLinkedCount > 0 ? (
            <span className="plan-source-pill">
              {t('pm.source.linkedIssues', { count: stats.githubLinkedCount })}
            </span>
          ) : null}
          {phases.length > 0 ? (
            <span className="plan-source-pill">
              <Layers size={12} aria-hidden="true" />
              <span>{t('pm.source.milestonesCount', { count: phases.length })}</span>
            </span>
          ) : null}
          {stats.activeRunCount > 0 ? (
            <span className="plan-source-pill plan-source-pill--running">
              <Activity size={12} aria-hidden="true" />
              <span>{t('pm.source.activeRuns', { count: stats.activeRunCount })}</span>
            </span>
          ) : runs.length > 0 ? (
            <span className="plan-source-pill">
              <Activity size={12} aria-hidden="true" />
              <span>{t('pm.source.recentRuns', { count: runs.length })}</span>
            </span>
          ) : null}
          {gh?.available && gh.authenticated && gh.login ? (
            <span className="plan-source-pill plan-source-pill--ok">
              @{gh.login}
            </span>
          ) : null}
        </div>
        <div className="plan-kpi__source-actions">
          {onOpenSettings ? (
            <button
              type="button"
              className="plan-kpi__action-btn"
              onClick={onOpenSettings}
              data-testid="plan-source-configure-btn"
            >
              <Settings size={13} aria-hidden="true" />
              <span>{t('pm.source.configure')}</span>
            </button>
          ) : null}
          {onRefresh ? (
            <button
              type="button"
              className="plan-kpi__action-btn"
              onClick={onRefresh}
              aria-label={t('pm.actions.refresh')}
              title={t('pm.actions.refresh')}
            >
              <RefreshCw size={13} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      <div className="plan-kpi__body">
        <div className="plan-kpi__metrics" role="group" aria-label={t('pm.kpi.filterStatus')}>
          <button
            type="button"
            className={`plan-kpi__tile${stats.total === 0 ? ' plan-kpi__tile--zero' : ''}${statusFilter === '' ? ' is-active' : ''}`}
            data-kpi-filter="all"
            aria-pressed={statusFilter === ''}
            onClick={() => onStatusFilterChange('')}
          >
            <span className="plan-kpi__tile-head">
              <ListChecks size={13} aria-hidden="true" />
              <span>{t('pm.kpi.total')}</span>
            </span>
            <strong className="plan-kpi__tile-value" data-kpi-value="total">
              {stats.total}
            </strong>
          </button>

          <button
            type="button"
            className={`plan-kpi__tile plan-kpi__tile--accent${stats.inProgress === 0 ? ' plan-kpi__tile--zero' : ''}${
              statusFilter === 'in_progress' ? ' is-active' : ''
            }`}
            data-kpi-filter="in_progress"
            aria-pressed={statusFilter === 'in_progress'}
            onClick={() => toggleStatus('in_progress')}
          >
            <span className="plan-kpi__tile-head">
              <Play size={13} aria-hidden="true" />
              <span>{t('pm.kpi.inProgress')}</span>
            </span>
            <strong className="plan-kpi__tile-value" data-kpi-value="in_progress">
              {stats.inProgress}
            </strong>
          </button>

          <button
            type="button"
            className={`plan-kpi__tile${stats.blocked > 0 ? ' plan-kpi__tile--danger' : ' plan-kpi__tile--zero'}${
              statusFilter === 'blocked' ? ' is-active' : ''
            }`}
            data-kpi-filter="blocked"
            aria-pressed={statusFilter === 'blocked'}
            onClick={() => toggleStatus('blocked')}
          >
            <span className="plan-kpi__tile-head">
              <AlertOctagon size={13} aria-hidden="true" />
              <span>{t('pm.kpi.blocked')}</span>
            </span>
            <strong className="plan-kpi__tile-value" data-kpi-value="blocked">
              {stats.blocked}
            </strong>
          </button>

          <button
            type="button"
            className={`plan-kpi__tile plan-kpi__tile--ok${stats.done === 0 ? ' plan-kpi__tile--zero' : ''}${
              statusFilter === 'done' ? ' is-active' : ''
            }`}
            data-kpi-filter="done"
            aria-pressed={statusFilter === 'done'}
            onClick={() => toggleStatus('done')}
          >
            <span className="plan-kpi__tile-head">
              <CheckCircle2 size={13} aria-hidden="true" />
              <span>{t('pm.kpi.done')}</span>
            </span>
            <strong className="plan-kpi__tile-value" data-kpi-value="done">
              {stats.done}
            </strong>
          </button>
        </div>

        <div className="plan-kpi__progress">
          <div className="plan-kpi__progress-head">
            <span className="plan-kpi__progress-label">{t('pm.kpi.completionRate')}</span>
            <span className="plan-kpi__progress-meta">
              {t('pm.kpi.completedOfTotal', {
                done: stats.done,
                total: stats.activeTotal,
                remaining: stats.remaining,
              })}
            </span>
            <strong className="plan-kpi__progress-pct" data-testid="plan-completion-rate">
              {stats.completionRate}%
            </strong>
          </div>
          <div
            className="plan-kpi__bar"
            role="progressbar"
            aria-label={t('pm.kpi.completionRate')}
            aria-valuenow={stats.completionRate}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            {doneWidth > 0 ? (
              <span className="plan-kpi__bar-seg plan-kpi__bar-seg--done" style={{ width: `${doneWidth}%` }} />
            ) : null}
            {progressWidth > 0 ? (
              <span className="plan-kpi__bar-seg plan-kpi__bar-seg--active" style={{ width: `${progressWidth}%` }} />
            ) : null}
            {blockedWidth > 0 ? (
              <span className="plan-kpi__bar-seg plan-kpi__bar-seg--blocked" style={{ width: `${blockedWidth}%` }} />
            ) : null}
          </div>

          <div className="plan-kpi__filters">
            <select
              className="plan-kpi__select"
              aria-label={t('pm.kpi.filterPriority')}
              data-testid="plan-kpi-priority-filter"
              value={priorityFilter}
              onChange={(event) =>
                onPriorityFilterChange(event.target.value as '' | WorkItemPriority)
              }
            >
              <option value="">{t('pm.board.allPriorities')}</option>
              <option value="p0">P0</option>
              <option value="p1">P1</option>
              <option value="p2">P2</option>
              <option value="p3">P3</option>
            </select>

            <select
              className="plan-kpi__select"
              aria-label={t('pm.kpi.filterMilestone')}
              data-testid="plan-kpi-milestone-filter"
              value={phaseFilter}
              onChange={(event) => onPhaseFilterChange(event.target.value)}
            >
              <option value="">{t('pm.kpi.allMilestones')}</option>
              {milestoneOptions.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>

            {hasFilters ? (
              <>
                <span className="plan-kpi__filter-count" data-testid="plan-kpi-filter-count">
                  {t('pm.kpi.activeFilterCount', { shown: filteredCount, total: items.length })}
                </span>
                <button
                  type="button"
                  className="plan-kpi__clear-btn"
                  data-testid="plan-kpi-clear-filters"
                  onClick={onClearFilters}
                >
                  <X size={12} aria-hidden="true" />
                  <span>{t('pm.kpi.clearFilters')}</span>
                </button>
              </>
            ) : null}

            {showBoardJump && onOpenBoard ? (
              <button
                type="button"
                className="plan-kpi__jump-btn"
                onClick={onOpenBoard}
              >
                <Kanban size={12} aria-hidden="true" />
                <span>{t('pm.kpi.viewBoard')}</span>
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}
