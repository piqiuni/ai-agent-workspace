import * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { pmApi } from '../../../lib/api/pm';
import type { WorkItem } from '../../../lib/api/types/pm';
import { useT } from '../../../i18n/store';
import '../../../i18n/pmCatalogs';
import { taskDataset, filterTasks, reconcileSelection, statusCounts, TASK_STATUSES, type TaskProject } from './model';
import { defaultTaskView, parseTaskView, preferenceKey, serializeTaskView } from './preferences';
import { executeBulk, previewBulk, type BulkChange, type BulkPreview, type BulkResult } from './bulk';
import { PlanLoadIssueBanner } from '../PlanLoadIssueBanner';
import { classifyPlanLoadError, type ClassifiedPlanLoadError } from '../planLoadErrors';
import { TaskFilters } from './TaskFilters';
import { TaskRows } from './TaskRows';
import { TimeViews } from './time/TimeViews';
import { validZone, zoneOrUtc } from './time/dates';

export interface PlanTasksProps {
  userId: string;
  projects: readonly { id: string; name: string }[];
  onSelectItem?: (projectId: string, item: WorkItem) => void;
  onConfigureProject?: (projectId: string, kind: 'workspace' | 'github') => void;
}
export function PlanTasks(props: PlanTasksProps) {
  return <TaskScope key={props.userId} {...props} />;
}
interface TaskLoadFailure {
  projectId: string;
  projectName: string;
  error: ClassifiedPlanLoadError;
}
function TaskScope({ userId, projects, onSelectItem, onConfigureProject }: PlanTasksProps) {
  const { t } = useT();
  const storageKey = preferenceKey(userId, 'accessible-projects');
  const fenceKey = `${storageKey}:unknown`;
  const [view, setView] = useState(() => {
    try { return parseTaskView(localStorage.getItem(storageKey)); } catch { return defaultTaskView(); }
  });
  const [data, setData] = useState<TaskProject[]>([]);
  const [zones, setZones] = useState<Record<string, string>>(() => {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(preferenceKey(userId, 'time-zones')) ?? '{}');
      return value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).filter(([, zone]) => validZone(zone))) : {};
    } catch { return {}; }
  });
  const [selected, setSelected] = useState(new Set<string>());
  const [failures, setFailures] = useState<TaskLoadFailure[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [storageFailure, setStorageFailure] = useState(false);
  const [saved, setSaved] = useState(false);
  const [change, setChange] = useState<BulkChange>({});
  const [preview, setPreview] = useState<BulkPreview[] | null>(null);
  const [results, setResults] = useState<BulkResult[]>([]);
  const generation = useRef(0);
  const identity = JSON.stringify([userId, projects.map(project => project.id)]);
  const access = useRef(identity);
  access.current = identity;
  useEffect(() => {
    access.current = identity;
    return () => { access.current = ''; generation.current++; };
  }, [identity]);
  const allowedIds = new Set(projects.map(project => project.id));
  const visible = data.filter(project => allowedIds.has(project.id)).map(project => ({ ...project, timeZone: zoneOrUtc(zones[project.id]) }));
  const rows = useMemo(() => taskDataset(visible), [data, identity, zones]);
  const rowsRef = useRef(rows); rowsRef.current = rows;
  const filtered = useMemo(() => filterTasks(rows, view.filter, Date.now()), [rows, view.filter]);
  const counts = statusCounts(filtered);
  const load = useCallback(async () => {
    const token = ++generation.current;
    const before = identity;
    setLoading(true); setFailures([]); setPreview(null);
    const loaded = await Promise.all(projects.map(async project => {
      try {
        const { config } = await pmApi.pmConfig(project.id);
        const { items } = await pmApi.pmBoard(project.id);
        const { config: after } = await pmApi.pmConfig(project.id);
        const tracker = config.mode === 'markdown' ? 'markdown' : `github:${config.githubRepo}`;
        if (after.mode !== config.mode || after.githubRepo !== config.githubRepo) throw new Error('source_changed');
        return { project: { ...project, tracker, items } as TaskProject };
      } catch (cause) {
        return {
          failure: {
            projectId: project.id,
            projectName: project.name,
            error: classifyPlanLoadError(cause),
          } satisfies TaskLoadFailure,
        };
      }
    }));
    if (token !== generation.current || access.current !== before) return;
    setData(loaded.flatMap(result => result.project ? [result.project] : []));
    setFailures(loaded.flatMap(result => result.failure ? [result.failure] : []));
    setLoading(false);
  }, [identity]);
  useEffect(() => { void load(); return () => { generation.current++; }; }, [load]);
  useEffect(() => { setSelected(current => reconcileSelection(current, rows)); }, [rows]);
  // A changed access set invalidates confirmation immediately, before effects run.
  const previewAccess = useRef('');
  const unknown = () => {
    const raw = localStorage.getItem(fenceKey);
    if (!raw) return new Set<string>();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every(key => typeof key === 'string')) throw new Error('invalid_fence');
    return new Set<string>(parsed);
  };
  const persist = (keys: Set<string>) => {
    const raw = JSON.stringify([...keys]);
    localStorage.setItem(fenceKey, raw);
    if (localStorage.getItem(fenceKey) !== raw) throw new Error('storage_unavailable');
  };
  const toggle = (key: string) => setSelected(current => {
    const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next;
  });
  const makePreview = () => {
    try {
      setStorageFailure(false); setResults([]);
      setPreview(previewBulk(rows, selected, change, unknown()));
      previewAccess.current = identity;
    } catch { setStorageFailure(true); }
  };
  const confirm = async () => {
    if (!preview || busyRef.current || previewAccess.current !== access.current) return;
    busyRef.current = true;
    setBusy(true);
    const captured = previewAccess.current;
    const outcome = await executeBulk(preview, {
      allowed: row => captured === access.current && projects.some(project => project.id === row.projectId)
        && rowsRef.current.some(current =>
        current.key === row.key && current.item.contentDigest === row.item.contentDigest),
      fence: key => {
        const keys = unknown(); if (keys.has(key)) throw new Error('unknown_write');
        keys.add(key); persist(keys);
      },
      clearFence: key => { const keys = unknown(); keys.delete(key); persist(keys); },
      write: async (row, patch) => {
        const { config } = await pmApi.pmConfig(row.projectId);
        const current = rowsRef.current.find(item => item.key === row.key);
        if (captured !== access.current || !projects.some(project => project.id === row.projectId)
          || config.mode !== 'markdown' || row.tracker !== 'markdown'
          || current?.item.updatedAt !== patch.expectedUpdatedAt
          || current?.item.contentDigest !== patch.expectedDigest) throw { status: 403 };
        return pmApi.updatePmItem(row.projectId, row.item.ref, patch);
      },
    });
    if (captured === access.current) { setResults(outcome); setPreview(null); await load(); }
    setBusy(false);
    busyRef.current = false;
  };
  const displayPreview = previewAccess.current === identity ? preview : null;
  const timeMode = view.mode === 'timeline' || view.mode === 'calendar' || view.mode === 'dependencies' ? view.mode : null;
  const openRow = (row: typeof rows[number]) => {
    if (rowsRef.current.some(current => current.key === row.key)) onSelectItem?.(row.projectId, row.item);
  };
  return <section className="pm-tasks" data-testid="plan-tasks">
    <header><h3>{t('pm.tasks.title')}</h3><button title={t('pm.actions.refresh')} aria-label={t('pm.actions.refresh')}
      disabled={loading || busy} onClick={() => void load()}><RefreshCw size={16} /></button></header>
    <TaskFilters view={view} projects={visible} update={next => { setView(next); setSaved(false); setPreview(null); }}
      onSave={() => {
        try { localStorage.setItem(storageKey, serializeTaskView(view)); setSaved(true); setStorageFailure(false); }
        catch { setStorageFailure(true); }
      }} />
    {saved ? <p role="status">{t('pm.tasks.viewSaved')}</p> : null}
    {storageFailure ? <p role="alert">{t('pm.tasks.storageUnavailable')}</p> : null}
    <div className="pm-time-zones">{visible.map(project => <label key={project.id}>
      {project.name} · {t('pm.time.zone')}
      <input key={`${project.id}:${project.timeZone}`} defaultValue={project.timeZone}
        aria-label={`${project.name} ${t('pm.time.zone')}`} onBlur={event => {
          if (!validZone(event.target.value)) { event.target.value = project.timeZone; return; }
          const next = { ...zones, [project.id]: event.target.value }; setZones(next);
          try { localStorage.setItem(preferenceKey(userId, 'time-zones'), JSON.stringify(next)); }
          catch { setStorageFailure(true); }
        }} />
    </label>)}</div>
    {failures.filter(failure => allowedIds.has(failure.projectId)).length > 0 ? (
      <div className="pm-tasks__issues" data-testid="plan-tasks-issues">
        {failures
          .filter(failure => allowedIds.has(failure.projectId))
          .map(failure => (
            <PlanLoadIssueBanner
              key={failure.projectId}
              projectName={failure.projectName}
              error={failure.error}
              compact
              testId={
                failure.error.kind === 'error'
                  ? `plan-tasks-error-${failure.projectId}`
                  : `plan-tasks-unconfigured-${failure.projectId}`
              }
              onSelectWorkspace={
                onConfigureProject
                  ? () => onConfigureProject(failure.projectId, 'workspace')
                  : undefined
              }
              onLinkGithub={
                onConfigureProject
                  ? () => onConfigureProject(failure.projectId, 'github')
                  : undefined
              }
              onRetry={() => void load()}
              retryDisabled={loading || busy}
            />
          ))}
      </div>
    ) : null}
    <div className="pm-tasks__counts"><output data-testid="task-total">{filtered.length}</output>
      {TASK_STATUSES.map(status => <span key={status}>{t(`pm.board.col.${status}`)} <output>{counts[status]}</output></span>)}</div>
    {!timeMode ? <div className="pm-tasks__bulk">
      <label><input type="checkbox" disabled={!filtered.length || busy} checked={!!filtered.length && filtered.every(row => selected.has(row.key))}
        onChange={event => setSelected(current => {
          const next = new Set(current); for (const row of filtered) if (event.target.checked) next.add(row.key); else next.delete(row.key);
          return next;
        })} />{t('pm.tasks.selectFiltered')}</label>
      <output>{t('pm.tasks.selected', { count: selected.size })}</output>
      <select aria-label={t('pm.tasks.bulkStatus')} value={change.status ?? ''} disabled={busy}
        onChange={event => { setChange(current => ({ ...current, status: event.target.value as BulkChange['status'] || undefined })); setPreview(null); }}>
        <option value="">{t('pm.tasks.keepStatus')}</option>{TASK_STATUSES.map(status => <option key={status} value={status}>{t(`pm.board.col.${status}`)}</option>)}</select>
      <select aria-label={t('pm.tasks.bulkPriority')} value={change.priority ?? ''} disabled={busy}
        onChange={event => { setChange(current => ({ ...current, priority: event.target.value as BulkChange['priority'] || undefined })); setPreview(null); }}>
        <option value="">{t('pm.tasks.keepPriority')}</option>{['p0', 'p1', 'p2', 'p3'].map(priority => <option key={priority} value={priority}>{priority.toUpperCase()}</option>)}</select>
      <button disabled={!selected.size || (!change.status && !change.priority) || busy || loading} onClick={makePreview}>{t('pm.tasks.preview')}</button>
    </div> : null}
    {displayPreview ? <section className="pm-tasks__preview" aria-label={t('pm.tasks.preview')}>
      <ul>{displayPreview.map(entry => <li key={entry.row.key}>{entry.row.projectName} / {entry.row.item.ref}: {entry.blocked
        ? t(`pm.tasks.block.${entry.blocked}`) : `${change.status ? t(`pm.board.col.${change.status}`) : ''} ${change.priority?.toUpperCase() ?? ''}`}</li>)}</ul>
      <button disabled={busy || !displayPreview.some(entry => !entry.blocked)} onClick={() => void confirm()}>{t('pm.tasks.confirm')}</button>
      <button disabled={busy} onClick={() => setPreview(null)}>{t('pm.okr.cancel')}</button>
    </section> : null}
    {results.length ? <ul className="pm-tasks__results" role="status">{results.map(result => {
      const row = rows.find(candidate => candidate.key === result.key);
      return row ? <li key={result.key}>{row.projectName} / {row.item.ref}: {t(`pm.tasks.outcome.${result.outcome}`)}</li> : null;
    })}</ul> : null}
    {loading ? <p role="status">{t('pm.detail.loading')}</p> : timeMode
      ? <TimeViews rows={filtered} mode={timeMode} onOpen={openRow} />
      : <TaskRows rows={filtered} mode={view.mode} columns={view.columns}
        selected={selected} onToggle={toggle} onOpen={openRow} />}
  </section>;
}
