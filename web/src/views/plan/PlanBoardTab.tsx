import * as React from 'react';
import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  GitBranch,
  Kanban,
  Plus,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  OwnerFileConflict,
  ProjectPmConfig,
  WorkItem,
  WorkItemInput,
  WorkItemPriority,
  WorkItemStatus,
  WorkItemType,
} from '../../lib/api';
import type { PmRunView } from '../../lib/api/types/pmRuns';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';
import { AgentProposalPanel } from './agent/AgentProposalPanel';
import { TASK_STATUSES } from './tasks/model';
import { PlanBoardCard } from './PlanBoardCard';
import { filterPlanItems, latestRunByItemRef } from './planProgressStats';

const COLUMNS = TASK_STATUSES;

export interface PlanBoardTabProps {
  projectId?: string;
  items: readonly WorkItem[];
  conflicts: readonly OwnerFileConflict[];
  phases: readonly string[];
  runs?: readonly PmRunView[];
  config?: ProjectPmConfig | null;
  statusFilter?: '' | WorkItemStatus;
  priorityFilter?: '' | WorkItemPriority;
  phaseFilter?: string;
  onStatusFilterChange?: (next: '' | WorkItemStatus) => void;
  onPriorityFilterChange?: (next: '' | WorkItemPriority) => void;
  onPhaseFilterChange?: (next: string) => void;
  onCreateItem: (input: WorkItemInput) => Promise<void>;
  onUpdateStatus: (ref: string, status: WorkItemStatus) => Promise<void>;
  onToggleDod: (ref: string, dodIndex: number, checked: boolean) => Promise<void>;
  onSelectItem?: (item: WorkItem) => void;
  onStartWorkItem?: (item: WorkItem) => void;
  onOpenSettings?: () => void;
  onRefresh?: () => void;
  onOpenIntake?: () => void;
  initialCreating?: boolean;
}

export function PlanBoardTab({
  projectId,
  items,
  conflicts,
  phases,
  runs = [],
  config = null,
  statusFilter: controlledStatus,
  priorityFilter: controlledPriority,
  phaseFilter: controlledPhase,
  onStatusFilterChange,
  onPriorityFilterChange,
  onPhaseFilterChange,
  onCreateItem,
  onUpdateStatus,
  onToggleDod,
  onSelectItem,
  onStartWorkItem,
  onOpenSettings,
  onRefresh,
  onOpenIntake,
  initialCreating = false,
}: PlanBoardTabProps) {
  const { t } = useT();
  const [search, setSearch] = useState('');
  const [localStatus, setLocalStatus] = useState<'' | WorkItemStatus>('');
  const [localPhase, setLocalPhase] = useState('');
  const [localPriority, setLocalPriority] = useState<'' | WorkItemPriority>('');
  const [creating, setCreating] = useState(initialCreating);

  const statusFilter = controlledStatus !== undefined ? controlledStatus : localStatus;
  const phaseFilter = controlledPhase !== undefined ? controlledPhase : localPhase;
  const priorityFilter = controlledPriority !== undefined ? controlledPriority : localPriority;

  const setStatusFilter = (next: '' | WorkItemStatus) => {
    if (onStatusFilterChange) onStatusFilterChange(next);
    else setLocalStatus(next);
  };
  const setPhaseFilter = (next: string) => {
    if (onPhaseFilterChange) onPhaseFilterChange(next);
    else setLocalPhase(next);
  };
  const setPriorityFilter = (next: '' | WorkItemPriority) => {
    if (onPriorityFilterChange) onPriorityFilterChange(next);
    else setLocalPriority(next);
  };

  const [newTitle, setNewTitle] = useState('');
  const [newPhase, setNewPhase] = useState('');
  const [newType, setNewType] = useState<WorkItemType>('feature');
  const [newPriority, setNewPriority] = useState<WorkItemPriority>('p1');
  const [newOwnerFiles, setNewOwnerFiles] = useState('');
  const [newDodLines, setNewDodLines] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const filtered = useMemo(
    () =>
      filterPlanItems(items, {
        status: statusFilter,
        phase: phaseFilter,
        priority: priorityFilter,
        search,
      }),
    [items, phaseFilter, priorityFilter, search, statusFilter],
  );

  const runByRef = useMemo(() => latestRunByItemRef(runs), [runs]);

  const conflictRefs = useMemo(() => {
    const set = new Set<string>();
    for (const c of conflicts) {
      set.add(c.leftRef);
      set.add(c.rightRef);
    }
    return set;
  }, [conflicts]);

  const visibleColumns = useMemo(
    () => (statusFilter ? COLUMNS.filter((col) => col === statusFilter) : COLUMNS),
    [statusFilter],
  );

  const hasActiveFilters = Boolean(
    statusFilter || phaseFilter || priorityFilter || search.trim(),
  );

  const clearAllFilters = () => {
    setSearch('');
    setStatusFilter('');
    setPhaseFilter('');
    setPriorityFilter('');
  };

  const handleSubmitCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!newTitle.trim()) return;
    setSubmitting(true);
    try {
      const ownerFiles = newOwnerFiles
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const dod = newDodLines
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((text) => ({ text, checked: false }));
      await onCreateItem({
        title: newTitle.trim(),
        type: newType,
        phase: newPhase.trim() || null,
        status: 'ready',
        priority: newPriority,
        ownerFiles,
        dod,
      });
      setNewTitle('');
      setNewOwnerFiles('');
      setNewDodLines('');
      setCreating(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="plan-board-wrap" data-testid="plan-board-tab">
      {projectId && <AgentProposalPanel key={projectId} projectId={projectId} />}
      <div className="plan-board-toolbar">
        <input
          type="search"
          className="plan-board-search"
          aria-label={t('pm.board.search')}
          placeholder={t('pm.board.search')}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <select
          className="plan-board-filter"
          aria-label={t('pm.board.allPhases')}
          value={phaseFilter}
          onChange={(event) => setPhaseFilter(event.target.value)}
        >
          <option value="">{t('pm.board.allPhases')}</option>
          {phases.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <select
          className="plan-board-filter"
          aria-label={t('pm.board.allPriorities')}
          value={priorityFilter}
          onChange={(event) => setPriorityFilter(event.target.value as '' | WorkItemPriority)}
        >
          <option value="">{t('pm.board.allPriorities')}</option>
          <option value="p0">P0</option>
          <option value="p1">P1</option>
          <option value="p2">P2</option>
          <option value="p3">P3</option>
        </select>

        {statusFilter ? (
          <button
            type="button"
            className="plan-board-active-chip"
            data-testid="plan-board-status-chip"
            onClick={() => setStatusFilter('')}
          >
            <span>
              {t('pm.board.showingColumn', { status: t(`pm.board.col.${statusFilter}`) })}
            </span>
            <X size={12} aria-hidden="true" />
          </button>
        ) : null}

        <button
          type="button"
          className="button button--small button--accent"
          data-plan-new-issue-btn="true"
          onClick={() => setCreating((prev) => !prev)}
        >
          <Plus size={13} aria-hidden="true" />
          <span>{t('pm.actions.newIssue')}</span>
        </button>
      </div>

      {conflicts.length > 0 ? (
        <div className="plan-conflict-banner" role="status">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{t('pm.board.conflictAlert', { count: conflicts.length })}</span>
        </div>
      ) : null}

      {creating ? (
        <form className="plan-create-form" onSubmit={(e) => void handleSubmitCreate(e)}>
          <div className="plan-create-grid">
            <label className="plan-settings-field">
              <span>{t('pm.board.createTitle')}</span>
              <input
                type="text"
                required
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
              />
            </label>
            <label className="plan-settings-field">
              <span>{t('pm.board.createPhase')}</span>
              <input
                type="text"
                value={newPhase}
                onChange={(e) => setNewPhase(e.target.value)}
              />
            </label>
            <label className="plan-settings-field">
              <span>{t('pm.board.type')}</span>
              <select
                value={newType}
                onChange={(e) => setNewType(e.target.value as WorkItemType)}
              >
                <option value="feature">{t('pm.type.feature')}</option>
                <option value="bug">{t('pm.type.bug')}</option>
                <option value="epic">{t('pm.type.epic')}</option>
                <option value="chore">{t('pm.type.chore')}</option>
                <option value="doc">{t('pm.type.doc')}</option>
              </select>
            </label>
            <label className="plan-settings-field">
              <span>{t('pm.board.priority')}</span>
              <select
                value={newPriority}
                onChange={(e) => setNewPriority(e.target.value as WorkItemPriority)}
              >
                <option value="p0">P0</option>
                <option value="p1">P1</option>
                <option value="p2">P2</option>
                <option value="p3">P3</option>
              </select>
            </label>
            <label className="plan-settings-field plan-create-wide">
              <span>{t('pm.board.createOwnerFiles')}</span>
              <input
                type="text"
                placeholder={t('pm.board.ownerFilesPlaceholder')}
                value={newOwnerFiles}
                onChange={(e) => setNewOwnerFiles(e.target.value)}
              />
            </label>
            <label className="plan-settings-field plan-create-wide">
              <span>{t('pm.board.createDod')}</span>
              <textarea
                rows={2}
                value={newDodLines}
                onChange={(e) => setNewDodLines(e.target.value)}
              />
            </label>
          </div>
          <div className="plan-create-actions">
            <button
              type="button"
              className="button button--small button--ghost"
              onClick={() => setCreating(false)}
            >
              {t('pm.board.createCancel')}
            </button>
            <button
              type="submit"
              className="button button--small button--accent"
              disabled={submitting || !newTitle.trim()}
            >
              {t('pm.board.createSubmit')}
            </button>
          </div>
        </form>
      ) : null}

      {items.length === 0 && !creating ? (
        <section className="plan-empty-guide" data-testid="plan-board-empty-guide">
          <div className="plan-empty-guide__head">
            <Kanban size={18} aria-hidden="true" />
            <div>
              <h3>{t('pm.empty.title')}</h3>
              <p>{t('pm.empty.desc')}</p>
            </div>
          </div>
          <div className="plan-empty-guide__actions">
            <button
              type="button"
              className="button button--small button--accent"
              onClick={() => setCreating(true)}
            >
              <Plus size={13} aria-hidden="true" />
              <span>{t('pm.empty.createFirst')}</span>
            </button>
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
            {onRefresh && config?.githubRepo ? (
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
      ) : hasActiveFilters && filtered.length === 0 ? (
        <section className="plan-empty-guide plan-empty-guide--compact" data-testid="plan-board-filtered-empty">
          <p>{t('pm.empty.filteredTitle')}</p>
          <button
            type="button"
            className="button button--small button--ghost"
            onClick={clearAllFilters}
          >
            <X size={13} aria-hidden="true" />
            <span>{t('pm.kpi.clearFilters')}</span>
          </button>
        </section>
      ) : (
        <div
          className={`plan-columns${visibleColumns.length === 1 ? ' plan-columns--focused' : ''}`}
        >
          {visibleColumns.map((col) => {
            const colItems = filtered.filter((item) => item.status === col);
            return (
              <section
                className={`plan-col plan-col--${col}`}
                key={col}
                data-plan-col={col}
              >
                <header className="plan-col-head">
                  <span className="plan-col-title">{t(`pm.board.col.${col}`)}</span>
                  <span className="plan-col-count">{colItems.length}</span>
                </header>
                <div className="plan-col-cards">
                  {colItems.length === 0 ? (
                    <div className="plan-col-empty">{t('pm.board.emptyColumn')}</div>
                  ) : (
                    colItems.map((item) => (
                      <PlanBoardCard
                        key={item.ref}
                        item={item}
                        hasConflict={conflictRefs.has(item.ref)}
                        latestRun={runByRef.get(item.ref) ?? null}
                        onUpdateStatus={onUpdateStatus}
                        onToggleDod={onToggleDod}
                        onSelectItem={onSelectItem}
                        onStartWorkItem={onStartWorkItem}
                      />
                    ))
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
