import * as React from 'react';
import {
  Activity,
  ArrowRight,
  FileText,
  FolderGit2,
  GitBranch,
  Layers,
  Plus,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import type {
  PhaseSummary,
  PmDocEntry,
  ProjectPmConfig,
  WorkItem,
  WorkItemPriority,
  WorkItemStatus,
} from '../../lib/api';
import type { PmRunView } from '../../lib/api/types/pmRuns';
import { formatRelative } from '../../lib/format';
import { useT } from '../../i18n/store';
import { parseItemRef } from './workItemEdit';
import { filterPlanItems, runStateTone } from './planProgressStats';

export function hasUnresolvedDependency(
  item: WorkItem,
  items: WorkItem[],
  projectId: string,
  tracker: string,
): boolean {
  return item.dependsOn.some((ref) => {
    const canonical = parseItemRef(ref);
    if (
      ref.startsWith('sovrel-ref:') &&
      (!canonical || canonical.projectId !== projectId || canonical.tracker !== tracker)
    ) {
      return true;
    }
    const nativeRef = canonical?.ref ?? ref;
    return !items.some(
      (other) => other.ref === nativeRef && ['done', 'cancelled'].includes(other.status),
    );
  });
}

export interface PlanOverviewProps {
  items: WorkItem[];
  phases: PhaseSummary[];
  docs: PmDocEntry[];
  runs: PmRunView[];
  projectId: string;
  tracker: string;
  config?: ProjectPmConfig | null;
  statusFilter?: '' | WorkItemStatus;
  priorityFilter?: '' | WorkItemPriority;
  phaseFilter?: string;
  onSelect: (item: WorkItem) => void;
  onDocs: () => void;
  onCreateFirst?: () => void;
  onOpenSettings?: () => void;
  onOpenTemplates?: () => void;
  onOpenIntake?: () => void;
  onRefresh?: () => void;
  onClearFilters?: () => void;
}

export function PlanOverview({
  items,
  phases,
  docs,
  runs,
  config = null,
  statusFilter = '',
  priorityFilter = '',
  phaseFilter = '',
  onSelect,
  onDocs,
  onCreateFirst,
  onOpenSettings,
  onOpenTemplates,
  onOpenIntake,
  onRefresh,
  onClearFilters,
}: PlanOverviewProps) {
  const { t } = useT();
  const hasFilters = Boolean(statusFilter || priorityFilter || phaseFilter);
  const visibleItems = hasFilters
    ? filterPlanItems(items, {
        status: statusFilter,
        priority: priorityFilter,
        phase: phaseFilter,
      })
    : items;
  const recent = [...visibleItems].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8);
  const visiblePhases = phaseFilter
    ? phases.filter((phase) => phase.id === phaseFilter)
    : phases;
  const signals = items.length + phases.length + runs.length + docs.length;
  const hasGithubContext = Boolean(config?.githubRepo || items.some((i) => i.githubIssue));

  const renderItemRow = (item: WorkItem) => (
    <button
      type="button"
      key={item.ref}
      className="plan-overview-row"
      onClick={() => onSelect(item)}
    >
      <code>{item.ref}</code>
      {item.githubIssue && item.githubIssue !== item.ref ? (
        <em className="plan-overview-gh">{item.githubIssue}</em>
      ) : null}
      <span>{item.title}</span>
      <b className={`plan-prio plan-prio--${item.priority}`}>{item.priority.toUpperCase()}</b>
      <small>{t(`pm.board.col.${item.status}`)}</small>
      <ArrowRight size={12} aria-hidden="true" />
    </button>
  );

  if (signals === 0) {
    return (
      <div className="plan-overview" data-testid="plan-overview">
        <section className="plan-empty-guide" data-testid="plan-overview-empty-guide">
          <div className="plan-empty-guide__head">
            <FolderGit2 size={18} aria-hidden="true" />
            <div>
              <h3>{t('pm.empty.title')}</h3>
              <p>{t('pm.empty.desc')}</p>
            </div>
          </div>
          <div className="plan-empty-guide__actions">
            {onCreateFirst ? (
              <button
                type="button"
                className="button button--small button--accent"
                onClick={onCreateFirst}
              >
                <Plus size={13} aria-hidden="true" />
                <span>{t('pm.empty.createFirst')}</span>
              </button>
            ) : null}
            {onOpenTemplates ? (
              <button
                type="button"
                className="button button--small button--ghost"
                data-testid="plan-open-templates-btn"
                onClick={onOpenTemplates}
              >
                <FileText size={13} aria-hidden="true" />
                <span>{t('pm.templates.open')}</span>
              </button>
            ) : null}
            {onOpenSettings ? (
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={onOpenSettings}
              >
                <GitBranch size={13} aria-hidden="true" />
                <span>{t('pm.empty.linkRepo')}</span>
              </button>
            ) : null}
            {onOpenIntake ? (
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={onOpenIntake}
              >
                <Sparkles size={13} aria-hidden="true" />
                <span>{t('pm.actions.intakeChat')}</span>
              </button>
            ) : null}
            {onRefresh ? (
              <button
                type="button"
                className="button button--small button--ghost"
                onClick={onRefresh}
              >
                <RefreshCw size={13} aria-hidden="true" />
                <span>{t('pm.empty.syncNow')}</span>
              </button>
            ) : null}
          </div>
        </section>
      </div>
    );
  }

  return (
    <div
      className="plan-overview plan-overview--signals"
      data-testid="plan-overview"
    >
      {items.length > 0 ? (
        <section data-testid="plan-overview-issues">
          <h3>
            <GitBranch size={13} aria-hidden="true" />
            <span>
              {hasGithubContext ? t('pm.overview.githubIssues') : t('pm.overview.recent')}
            </span>
          </h3>
          {recent.length > 0 ? (
            recent.map(renderItemRow)
          ) : (
            <div className="plan-overview__filtered-empty">
              <p className="plan-muted-note">{t('pm.empty.filteredTitle')}</p>
              {onClearFilters ? (
                <button
                  type="button"
                  className="button button--small button--ghost"
                  onClick={onClearFilters}
                >
                  {t('pm.kpi.clearFilters')}
                </button>
              ) : null}
            </div>
          )}
        </section>
      ) : null}

      {visiblePhases.length > 0 ? (
        <section data-testid="plan-overview-phases">
          <h3>
            <Layers size={13} aria-hidden="true" />
            <span>{t('pm.overview.phases')}</span>
          </h3>
          {visiblePhases.map((phase) => {
            const pct = phase.total > 0 ? Math.round((phase.done / phase.total) * 100) : 0;
            return (
              <div className="plan-overview-row plan-overview-row--phase" key={phase.id}>
                <span>{phase.title}</span>
                <div className="plan-overview-phase-meter">
                  <progress value={phase.done} max={phase.total || 1} aria-label={phase.title} />
                  <small>
                    {phase.done}/{phase.total} ({pct}%)
                  </small>
                  {phase.blocked > 0 ? (
                    <em className="plan-overview-blocked-pill">
                      {phase.blocked} {t('pm.kpi.blocked')}
                    </em>
                  ) : null}
                </div>
              </div>
            );
          })}
        </section>
      ) : null}

      {runs.length > 0 ? (
        <section data-testid="plan-overview-runs">
          <h3>
            <Activity size={13} aria-hidden="true" />
            <span>{t('pm.overview.runs')}</span>
          </h3>
          {runs.slice(0, 6).map((run) => {
            const rel = run.createdAt > 0 ? formatRelative(run.createdAt) : '';
            return (
              <div className="plan-overview-row" key={run.id}>
                <code>{run.nativeRef}</code>
                <span>{run.branch ?? run.id}</span>
                {rel ? <em className="plan-overview-time">{rel}</em> : null}
                <small className={`plan-run-pill plan-run-pill--${runStateTone(run.state)}`}>
                  {t(`pm.run.${run.state}`)}
                </small>
              </div>
            );
          })}
        </section>
      ) : null}

      {docs.length > 0 ? (
        <section data-testid="plan-overview-docs">
          <h3>
            <FileText size={13} aria-hidden="true" />
            <span>{t('pm.tabs.docs')}</span>
          </h3>
          {docs.slice(0, 5).map((doc) => (
            <button
              type="button"
              className="plan-overview-row"
              key={doc.path}
              onClick={onDocs}
            >
              <FileText size={13} aria-hidden="true" />
              <span>{doc.title}</span>
              <small>{t(`pm.docs.category.${doc.category}`)}</small>
              <ArrowRight size={12} aria-hidden="true" />
            </button>
          ))}
        </section>
      ) : null}
    </div>
  );
}
