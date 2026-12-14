import * as React from 'react';
import { ArrowRight, ClipboardList, FileText, Play, Plus } from 'lucide-react';
import { artifactsApi, type ArtifactRow } from '../../../lib/api/pmArtifacts';
import type { WorkItem } from '../../../lib/api';
import type { PmRunView } from '../../../lib/api/types/pmRuns';
import { useT } from '../../../i18n/store';
import { workbenchEntries, type WorkbenchGroup } from './model';

export function PlanWorkbench({ projectId, tracker, items, runs, onSelect, onCreate, onDocs }: {
  projectId: string;
  tracker: string;
  items: readonly WorkItem[];
  runs: readonly PmRunView[];
  onSelect: (item: WorkItem) => void;
  onCreate: () => void;
  onDocs: () => void;
}) {
  const { t } = useT();
  const entries = React.useMemo(() => workbenchEntries(projectId, tracker, items, runs),
    [projectId, tracker, items, runs]);
  const labels = {
    attention: 'pm.board.col.review',
    blocked: 'pm.overview.blocked',
    running: 'pm.run.running',
    continue: 'pm.overview.next',
  } as const;
  return <div className="plan-workbench" data-testid="plan-workbench">
    {(['attention', 'blocked', 'running', 'continue'] as WorkbenchGroup[]).map(group => {
      const visible = entries.filter(entry => entry.group === group);
      return <section key={group} aria-label={t(labels[group])}>
        <h3>{group === 'running' ? <Play size={14} /> : <ClipboardList size={14} />}
          {t(labels[group])}<small>{visible.length}</small></h3>
        {visible.slice(0, 20).map(entry => <button type="button" key={entry.key}
          className="plan-overview-row" onClick={() => onSelect(entry.item)}>
          <code>{entry.item.ref}</code><span>{entry.item.title}</span>
          <small>{t(`pm.board.col.${entry.item.status}`)}</small>
          <ArrowRight size={14} aria-hidden="true" />
        </button>)}
        {!visible.length ? <p className="plan-muted-note">{t('pm.overview.empty')}</p> : null}
      </section>;
    })}
    <div className="plan-workbench__actions">
      <button type="button" className="button button--small" onClick={onCreate}>
        <Plus size={14} />{t('pm.actions.newIssue')}
      </button>
      <button type="button" className="button button--small button--ghost" onClick={onDocs}>
        <FileText size={14} />{t('pm.tabs.docs')}
      </button>
    </div>
  </div>;
}

export function RecentArtifacts({ projectId, userId, onOpen }: {
  projectId: string; userId: string; onOpen: () => void;
}) {
  const { t } = useT();
  const [rows, setRows] = React.useState<ArtifactRow[]>([]);
  const [state, setState] = React.useState<'loading' | 'ready' | 'failed'>('loading');
  const [attempt, setAttempt] = React.useState(0);
  React.useEffect(() => {
    let active = true;
    setRows([]); setState('loading');
    if (!projectId) { setState('ready'); return; }
    void artifactsApi.list(projectId).then(result => {
      if (!active) return;
      setRows(result.versions.filter(row => row.projectId === projectId)
        .sort((a, b) => b.createdAt - a.createdAt || a.versionId.localeCompare(b.versionId)).slice(0, 5));
      setState('ready');
    }).catch(() => { if (active) setState('failed'); });
    return () => { active = false; };
  }, [projectId, userId, attempt]);
  return <section className="plan-workbench__artifacts" aria-label={t('pm.workbench.recent')}>
    <h3>{t('pm.workbench.recent')}</h3>
    {state === 'loading' ? <p role="status">{t('pm.workbench.loading')}</p> :
      state === 'failed' ? <div role="alert">{t('pm.error.load')}
        <button type="button" onClick={() => setAttempt(value => value + 1)}>{t('pm.actions.refresh')}</button>
      </div> : rows.length ? rows.map(row => <button type="button" className="plan-overview-row"
        key={row.versionId} onClick={onOpen}><span>{row.title}</span>
        <small>{row.accepted ? t('pm.workbench.accepted') : t('pm.workbench.unaccepted')}</small>
        <ArrowRight size={14} aria-hidden="true" /></button>) :
        <p className="plan-muted-note">{t('pm.overview.empty')}</p>}
  </section>;
}
