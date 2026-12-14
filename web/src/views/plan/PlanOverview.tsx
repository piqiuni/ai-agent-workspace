import * as React from 'react';
import { AlertTriangle, ArrowRight, FileText } from 'lucide-react';
import type { PhaseSummary, PmDocEntry, WorkItem } from '../../lib/api';
import type { PmRunView } from '../../lib/api/types/pmRuns';
import { useT } from '../../i18n/store';
import { parseItemRef } from './workItemEdit';

export function hasUnresolvedDependency(item: WorkItem, items: WorkItem[], projectId: string, tracker: string): boolean {
  return item.dependsOn.some(ref => {
    const canonical = parseItemRef(ref);
    if (ref.startsWith('sovrel-ref:') &&
        (!canonical || canonical.projectId !== projectId || canonical.tracker !== tracker)) return true;
    const nativeRef = canonical?.ref ?? ref;
    return !items.some(other => other.ref === nativeRef && ['done', 'cancelled'].includes(other.status));
  });
}

export function PlanOverview({ items, phases, docs, runs, projectId, tracker, onSelect, onDocs }: {
  items: WorkItem[]; phases: PhaseSummary[]; docs: PmDocEntry[]; runs: PmRunView[];
  projectId: string; tracker: string;
  onSelect: (item: WorkItem) => void; onDocs: () => void;
}) {
  const { t } = useT();
  const blocked = items.filter(item => item.status === 'blocked' || hasUnresolvedDependency(item, items, projectId, tracker));
  const recent = [...items].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 5);
  const next = items.filter(item => item.status === 'ready' && !blocked.includes(item)).slice(0, 5);
  const list = (entries: WorkItem[]) => entries.length ? entries.map(item =>
    <button key={item.ref} className="plan-overview-row" onClick={() => onSelect(item)}>
      <code>{item.ref}</code><span>{item.title}</span><small>{t(`pm.board.col.${item.status}`)}</small>
      <ArrowRight size={12} aria-hidden="true" />
    </button>) : <p className="plan-muted-note">{t('pm.overview.empty')}</p>;
  return <div className="plan-overview" data-testid="plan-overview">
    <section><h3>{t('pm.overview.next')}</h3>{list(next)}</section>
    <section><h3><AlertTriangle size={14} /> {t('pm.overview.blocked')}</h3>{list(blocked)}</section>
    <section><h3>{t('pm.overview.phases')}</h3>{phases.length ? phases.map(phase =>
      <div className="plan-overview-row" key={phase.id}><span>{phase.title}</span>
        <progress value={phase.done} max={phase.total || 1} aria-label={phase.title} />
        <small>{phase.done}/{phase.total}</small></div>) : <p>{t('pm.overview.empty')}</p>}</section>
    <section><h3>{t('pm.overview.recent')}</h3>{list(recent)}</section>
    <section><h3>{t('pm.overview.runs')}</h3>{runs.slice(0, 5).map(run =>
      <div className="plan-overview-row" key={run.id}><code>{run.nativeRef}</code>
        <span>{run.branch ?? run.id}</span><small>{t(`pm.run.${run.state}`)}</small></div>)}
      {!runs.length ? <p>{t('pm.overview.empty')}</p> : null}</section>
    <section><h3>{t('pm.tabs.docs')}</h3>{docs.slice(0, 5).map(doc =>
      <button className="plan-overview-row" key={doc.path} onClick={onDocs}>
        <FileText size={13} /><span>{doc.title}</span><ArrowRight size={12} /></button>)}
      {!docs.length ? <p>{t('pm.overview.empty')}</p> : null}</section>
  </div>;
}
