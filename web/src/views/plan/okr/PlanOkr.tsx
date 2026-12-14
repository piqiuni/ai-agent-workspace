import * as React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUpRight, RefreshCw, TrendingUp } from 'lucide-react';
import { pmApi } from '../../../lib/api/pm';
import { pmOkrApi, type OkrDocument, type ProjectOkrView, type MetricValue } from '../../../lib/api/pmOkr';
import type { WorkItem } from '../../../lib/api/types/pm';
import { useT } from '../../../i18n/store';
import '../../../i18n/pmCatalogs';
import { MeasurementEditor } from './MeasurementEditor';
import { measurementHistory, parseTaskReference } from './model';

export interface PlanOkrProps {
  userId: string;
  projects: readonly { id: string; name: string }[];
  onSelectItem?: (projectId: string, item: WorkItem) => void;
  initialViews?: Record<string, ProjectOkrView>;
}
export function PlanOkr({ userId, projects, onSelectItem, initialViews }: PlanOkrProps) {
  const { t } = useT();
  const [views, setViews] = useState(initialViews ?? {});
  const [viewUser, setViewUser] = useState(userId);
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [project, setProject] = useState('');
  const [cycle, setCycle] = useState('');
  const [domain, setDomain] = useState('');
  const [archived, setArchived] = useState(false);
  const [loading, setLoading] = useState(false);
  const [linkFailure, setLinkFailure] = useState(false);
  const generation = useRef(0);
  const projectKey = JSON.stringify(projects.map(item => item.id));
  const load = useCallback(async () => {
    const current = ++generation.current;
    setLoading(true); setViews({}); setViewUser(userId); setUnavailable([]); setLinkFailure(false);
    const ids: string[] = JSON.parse(projectKey);
    const results = await Promise.all(ids.map(async id => {
      try { return { id, view: await pmOkrApi.read(id) }; }
      catch { return { id, view: null }; }
    }));
    if (generation.current !== current) return;
    setViews(Object.fromEntries(results.filter(result => result.view).map(result => [result.id, result.view!])));
    setUnavailable(results.filter(result => !result.view).map(result => result.id));
    setLoading(false);
  }, [projectKey, userId]);
  useEffect(() => {
    if (initialViews) { setViews(initialViews); setViewUser(userId); return; }
    void load();
    return () => { generation.current++; };
  }, [load, initialViews]);
  // Never render data belonging to a project removed from the current permission list.
  const allowed = new Set(projects.map(item => item.id));
  const access = useRef({ userId, projectKey });
  access.current = { userId, projectKey };
  const visibleViews = Object.entries(viewUser === userId ? views : {}).filter(([id]) => allowed.has(id));
  const scanFailures = new Set(visibleViews.filter(([, view]) => view.diagnostics.length).map(([id]) => id));
  const documents = visibleViews.flatMap(([, view]) => view.documents);
  const filtered = documents.filter(doc => (!project || doc.projectId === project)
    && (!cycle || doc.cycle === cycle) && (!domain || (doc.domain ?? '__none__') === domain)
    && (archived || !doc.archived));
  const display = (value: MetricValue) => value === null ? t('pm.okr.unmeasured') : String(value);
  const openTask = async (raw: string) => {
    const before = access.current;
    const ref = parseTaskReference(raw);
    if (!ref || !allowed.has(ref.projectId)) { setLinkFailure(true); return; }
    try {
      const { config } = await pmApi.pmConfig(ref.projectId);
      if (config.mode !== (ref.tracker === 'markdown' ? 'markdown' : 'github')
        || (ref.tracker !== 'markdown' && ref.tracker !== `github:${config.githubRepo}`)) throw new Error();
      const { item } = await pmApi.getPmItem(ref.projectId, ref.ref);
      if (before !== access.current) return;
      onSelectItem?.(ref.projectId, item);
    } catch {
      // Drop any previously successful payload for this project after permission changes.
      setViews(current => Object.fromEntries(Object.entries(current).filter(([id]) => id !== ref.projectId)));
      setLinkFailure(true);
    }
  };
  return <section className="pm-okr" data-testid="plan-okr">
    <header className="pm-okr__header"><h3>{t('pm.okr.title')}</h3>
      <button className="button button--small button--ghost" title={t('pm.okr.refresh')} aria-label={t('pm.okr.refresh')}
        disabled={loading} onClick={() => void load()}><RefreshCw size={15} /></button></header>
    <div className="pm-okr__filters">
      <select aria-label={t('pm.okr.allProjects')} value={project} onChange={event => setProject(event.target.value)}>
        <option value="">{t('pm.okr.allProjects')}</option>{projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
      <select aria-label={t('pm.okr.allCycles')} value={cycle} onChange={event => setCycle(event.target.value)}>
        <option value="">{t('pm.okr.allCycles')}</option>{[...new Set(documents.map(doc => doc.cycle))].sort().map(value => <option key={value}>{value}</option>)}</select>
      <select aria-label={t('pm.okr.allDomains')} value={domain} onChange={event => setDomain(event.target.value)}>
        <option value="">{t('pm.okr.allDomains')}</option>{[...new Set(documents.map(doc => doc.domain ?? '__none__'))].sort().map(value =>
          <option key={value} value={value}>{value === '__none__' ? t('pm.okr.noDomain') : value}</option>)}</select>
      <label><input type="checkbox" checked={archived} onChange={event => setArchived(event.target.checked)} />{t('pm.okr.includeArchived')}</label>
    </div>
    {unavailable.filter(id => allowed.has(id)).map(id => <p key={id} role="status">{t('pm.okr.unavailable')}</p>)}
    {projects.filter(item => scanFailures.has(item.id) && (!project || project === item.id)).map(item =>
      <p key={item.id} role="status" data-testid="okr-scan-failure">{item.name}: {t('pm.okr.scanIncomplete')}</p>)}
    {linkFailure ? <p role="status">{t('pm.okr.unavailable')}</p> : null}
    {!loading && !filtered.length && ![...scanFailures].some(id => !project || id === project) ? <p>{t('pm.okr.empty')}</p> : null}
    {filtered.map(document => <OkrDocumentView key={JSON.stringify([userId, document.projectId, document.path])}
      document={document} projectName={projects.find(item => item.id === document.projectId)?.name ?? ''}
      userId={userId} display={display} openTask={openTask} onSaved={() => void load()} allowed={allowed}
      scanBlocked={scanFailures.has(document.projectId)} />)}
  </section>;
}

function OkrDocumentView({ document, projectName, userId, display, openTask, onSaved, allowed, scanBlocked }: {
  document: OkrDocument; projectName: string; userId: string; display: (value: MetricValue) => string;
  openTask: (ref: string) => Promise<void>; onSaved: () => void; allowed: Set<string>;
  scanBlocked: boolean;
}) {
  const { t } = useT();
  return <section className="pm-okr__document">
    <header><strong>{projectName} · {document.cycle}</strong>
      <span>{document.domain ?? t('pm.okr.noDomain')}{document.archived ? ` · ${t('pm.okr.archived')}` : ''}</span></header>
    <p className="pm-okr__path">{document.path}</p>
    {document.diagnostics.length ? <p role="status">{t('pm.okr.invalid')}</p> : null}
    {document.objectives.map(objective => <div key={objective.id} className="pm-okr__objective">
      <h4>{objective.id} · {objective.title}</h4>
      {objective.keyResults.map(kr => <article key={kr.reference} className="pm-okr__kr">
        <header><strong>{kr.krId} · {kr.title}</strong><span>{kr.measurement.state === 'measured'
          ? `${kr.measurement.percentage?.toFixed(0)}%` : t(kr.measurement.state === 'invalid' ? 'pm.okr.invalid' : 'pm.okr.unmeasured')}</span></header>
        <dl className="pm-okr__metrics"><div><dt>{t('pm.okr.baseline')}</dt><dd>{display(kr.baseline)}</dd></div>
          <div><dt>{t('pm.okr.current')}</dt><dd>{display(kr.current)} {kr.currentUnit ?? kr.unit}</dd></div>
          <div><dt>{t('pm.okr.target')}</dt><dd>{display(kr.target)}</dd></div></dl>
        {kr.measurement.percentage !== null ? <progress max={100} value={kr.measurement.percentage} aria-label={kr.title} /> : null}
        {kr.dependsOn.length ? <div className="pm-okr__tasks"><span>{t('pm.okr.tasks')}</span>{kr.dependsOn.map(raw => {
          const task = parseTaskReference(raw);
          return task && allowed.has(task.projectId) ? <button key={raw} className="button button--small button--ghost"
            data-project-id={task.projectId} data-tracker={task.tracker} data-task-ref={task.ref}
            onClick={() => void openTask(raw)}><ArrowUpRight size={13} />{task.projectId} / {task.ref}</button>
            : <span key={raw}>{t('pm.okr.unavailable')}</span>;
        })}</div> : null}
        {kr.source ? <p><span>{t('pm.okr.originalSource')}</span>: {kr.source}</p> : null}
        <details><summary><TrendingUp size={14} />{t('pm.okr.trend')} · {kr.evidence.length}</summary>
          <ol>{measurementHistory(kr).map(({ event, value }) => <li key={event.eventId}>
            <time dateTime={event.timestamp}>{event.timestamp}</time><strong>{display(value)}</strong>
            <span>{event.source}</span>{event.note ? <span>{event.note}</span> : null}
          </li>)}</ol></details>
        <MeasurementEditor userId={userId} document={document} kr={kr} onSaved={onSaved} scanBlocked={scanBlocked} />
      </article>)}
    </div>)}
  </section>;
}
