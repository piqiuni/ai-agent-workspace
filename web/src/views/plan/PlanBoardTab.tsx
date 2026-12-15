import * as React from 'react';
import { useMemo, useState } from 'react';
import { AlertTriangle, CheckSquare, FileCode2, GitBranch, Play, Plus, Square } from 'lucide-react';
import type {
  OwnerFileConflict,
  WorkItem,
  WorkItemInput,
  WorkItemPriority,
  WorkItemStatus,
  WorkItemType,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';
import { AgentProposalPanel } from './agent/AgentProposalPanel';
import { TASK_STATUSES } from './tasks/model';

const COLUMNS = TASK_STATUSES;

export interface PlanBoardTabProps {
  projectId?: string;
  items: readonly WorkItem[];
  conflicts: readonly OwnerFileConflict[];
  phases: readonly string[];
  onCreateItem: (input: WorkItemInput) => Promise<void>;
  onUpdateStatus: (ref: string, status: WorkItemStatus) => Promise<void>;
  onToggleDod: (ref: string, dodIndex: number, checked: boolean) => Promise<void>;
  onSelectItem?: (item: WorkItem) => void;
  onStartWorkItem?: (item: WorkItem) => void;
  initialCreating?: boolean;
}

export function PlanBoardTab({
  projectId,
  items,
  conflicts,
  phases,
  onCreateItem,
  onUpdateStatus,
  onToggleDod,
  onSelectItem,
  onStartWorkItem,
  initialCreating = false,
}: PlanBoardTabProps) {
  const { t } = useT();
  const [search, setSearch] = useState('');
  const [phaseFilter, setPhaseFilter] = useState('');
  const [priorityFilter, setPriorityFilter] = useState<'' | WorkItemPriority>('');
  const [creating, setCreating] = useState(initialCreating);

  const [newTitle, setNewTitle] = useState('');
  const [newPhase, setNewPhase] = useState('');
  const [newType, setNewType] = useState<WorkItemType>('feature');
  const [newPriority, setNewPriority] = useState<WorkItemPriority>('p1');
  const [newOwnerFiles, setNewOwnerFiles] = useState('');
  const [newDodLines, setNewDodLines] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (phaseFilter && item.phase !== phaseFilter) return false;
      if (priorityFilter && item.priority !== priorityFilter) return false;
      if (q) {
        const hit =
          item.ref.toLowerCase().includes(q) ||
          item.title.toLowerCase().includes(q) ||
          item.ownerFiles.some((f) => f.toLowerCase().includes(q));
        if (!hit) return false;
      }
      return true;
    });
  }, [items, phaseFilter, priorityFilter, search]);

  const conflictRefs = useMemo(() => {
    const set = new Set<string>();
    for (const c of conflicts) {
      set.add(c.leftRef);
      set.add(c.rightRef);
    }
    return set;
  }, [conflicts]);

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

      <div className="plan-columns">
        {COLUMNS.map((col) => {
          const colItems = filtered.filter((item) => item.status === col);
          return (
            <section className="plan-col" key={col} data-plan-col={col}>
              <header className="plan-col-head">
                <span className="plan-col-title">{t(`pm.board.col.${col}`)}</span>
                <span className="plan-col-count">{colItems.length}</span>
              </header>
              <div className="plan-col-cards">
                {colItems.length === 0 ? (
                  <div className="plan-col-empty">{t('pm.board.emptyColumn')}</div>
                ) : (
                  colItems.map((item) => {
                    const dodDone = item.dod.filter((d) => d.checked).length;
                    const hasConflict = conflictRefs.has(item.ref);
                    return (
                      <article
                        className={`plan-card${hasConflict ? ' plan-card--conflict' : ''}`}
                        key={item.ref}
                        data-plan-card={item.ref}
                      >
                        <div className="plan-card-top">
                          <button
                            type="button"
                            className="plan-card-ref-btn"
                            onClick={() => onSelectItem?.(item)}
                          >
                            {item.ref}
                          </button>
                          <span className={`plan-prio plan-prio--${item.priority}`}>
                            {item.priority.toUpperCase()}
                          </span>
                          {item.phase ? <span className="plan-tag">{item.phase}</span> : null}
                          {item.githubIssue ? (
                            <span className="plan-tag">{item.githubIssue}</span>
                          ) : null}
                        </div>

                        <button
                          type="button"
                          className="plan-card-title"
                          onClick={() => onSelectItem?.(item)}
                        >
                          {item.title}
                        </button>

                        <div className="plan-card-meta">
                          {item.ownerFiles.length > 0 ? (
                            <span className="plan-meta-chip" title={item.ownerFiles.join(', ')}>
                              <FileCode2 size={11} aria-hidden="true" />
                              {t('pm.board.ownerFilesCount', { count: item.ownerFiles.length })}
                            </span>
                          ) : null}
                          {item.dod.length > 0 ? (
                            <span className="plan-meta-chip">
                              {t('pm.board.dodCount', { done: dodDone, total: item.dod.length })}
                            </span>
                          ) : null}
                          {item.bindings && item.bindings.length > 0 ? (
                            <span className="plan-meta-chip plan-meta-chip--bound">
                              <GitBranch size={11} aria-hidden="true" />
                              {t('pm.board.bindingsCount', { count: item.bindings.length })}
                            </span>
                          ) : null}
                        </div>

                        {item.dod.length > 0 ? (
                          <div className="plan-card-dod">
                            {item.dod.slice(0, 3).map((check, idx) => (
                              <button
                                key={`${item.ref}-dod-${idx}`}
                                type="button"
                                className="plan-dod-line"
                                onClick={() => void onToggleDod(item.ref, idx, !check.checked)}
                              >
                                {check.checked ? (
                                  <CheckSquare size={12} aria-hidden="true" />
                                ) : (
                                  <Square size={12} aria-hidden="true" />
                                )}
                                <span className={check.checked ? 'plan-dod-done' : ''}>
                                  {check.text}
                                </span>
                              </button>
                            ))}
                          </div>
                        ) : null}

                        <div className="plan-card-foot">
                          <select
                            className="plan-card-status-select"
                            aria-label={`${item.ref} status`}
                            value={item.status}
                            onChange={(e) =>
                              void onUpdateStatus(item.ref, e.target.value as WorkItemStatus)
                            }
                          >
                            {COLUMNS.map((s) => (
                              <option key={s} value={s}>
                                {t(`pm.board.col.${s}`)}
                              </option>
                            ))}
                          </select>
                          {onStartWorkItem ? (
                            <button
                              type="button"
                              className="button button--small button--ghost"
                              data-plan-start-work={item.ref}
                              onClick={() => onStartWorkItem(item)}
                            >
                              <Play size={11} aria-hidden="true" />
                              <span>{t('pm.board.startWork')}</span>
                            </button>
                          ) : null}
                        </div>
                      </article>
                    );
                  })
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
