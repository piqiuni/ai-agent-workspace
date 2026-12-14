import * as React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { Check, FileText, Plus, RefreshCw, Undo2 } from 'lucide-react';
import { artifactsApi, type ArtifactPreview, type ArtifactRow } from '../../lib/api/pmArtifacts';
import { useT } from '../../i18n/store';
import '../../i18n/artifactCatalogs';

type Kind = ArtifactRow['kind'];
const kinds: Kind[] = ['file', 'diff', 'report', 'media', 'external'];
export interface PlanArtifactsTabProps {
  projectId: string;
  initialVersions?: ArtifactRow[];
}
export function PlanArtifactsTab({ projectId, initialVersions }: PlanArtifactsTabProps) {
  const { t } = useT();
  const [rows, setRows] = useState(initialVersions ?? []);
  const [kind, setKind] = useState('');
  const [since, setSince] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [compareId, setCompareId] = useState('');
  const [preview, setPreview] = useState<ArtifactPreview | null>(null);
  const [comparison, setComparison] = useState<ArtifactPreview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [title, setTitle] = useState('');
  const [workspace, setWorkspace] = useState('');
  const [path, setPath] = useState('');
  const [newKind, setNewKind] = useState<Kind>('file');
  const [existingId, setExistingId] = useState('');
  const [taskRef, setTaskRef] = useState('');
  const [runId, setRunId] = useState('');
  const [criterionRef, setCriterionRef] = useState('');
  const [targetTask, setTargetTask] = useState(false);
  const selected = rows.find(row => row.versionId === selectedId);
  const siblings = rows.filter(row => row.artifactId === selected?.artifactId && row.versionId !== selectedId);
  const filtered = useMemo(() => rows.filter(row => (!kind || row.kind === kind) &&
    (!since || row.createdAt >= new Date(`${since}T00:00:00`).getTime())), [rows, kind, since]);
  const refresh = async () => {
    const result = await artifactsApi.list(projectId);
    setRows(result.versions);
  };
  useEffect(() => {
    let active = true;
    setRows(initialVersions ?? []); setSelectedId(''); setCompareId('');
    setPreview(null); setComparison(null); setError('');
    setKind(''); setSince(''); setTitle(''); setWorkspace(''); setPath('');
    setNewKind('file'); setExistingId(''); setTaskRef(''); setRunId('');
    setCriterionRef(''); setTargetTask(false); setNote('');
    if (!initialVersions && projectId) void artifactsApi.list(projectId).then(result => {
      if (active) setRows(result.versions);
    }).catch(cause => { if (active) setError(String(cause.message ?? cause)); });
    return () => { active = false; };
  }, [projectId, initialVersions]);
  useEffect(() => {
    let active = true;
    setPreview(null); setComparison(null);
    if (selectedId) void artifactsApi.preview(projectId, selectedId).then(result => {
      if (active) setPreview(result);
    }).catch(cause => { if (active) setError(String(cause.message ?? cause)); });
    if (compareId) void artifactsApi.preview(projectId, compareId).then(result => {
      if (active) setComparison(result);
    }).catch(cause => { if (active) setError(String(cause.message ?? cause)); });
    return () => { active = false; };
  }, [projectId, selectedId, compareId]);
  const perform = async (action: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try { await action(); await refresh(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  const reviewTarget = targetTask ? selected?.workItemRef : selected?.canonicalRef;
  const accept = selected?.acceptanceEvents.find(event => event.action === 'accept' &&
    event.targetRef === reviewTarget &&
    !selected.acceptanceEvents.some(other => other.action === 'revoke' && other.targetAcceptEventId === event.eventId));
  const review = () => selected && perform(() => artifactsApi.acceptance(projectId, {
    operationId: crypto.randomUUID(), targetRef: reviewTarget ?? selected.canonicalRef,
    artifactRef: selected.canonicalRef, versionRef: selected.versionRef,
    action: accept ? 'revoke' : 'accept', targetAcceptEventId: accept?.eventId,
    evidence: [{ artifactRef: selected.canonicalRef, versionRef: selected.versionRef,
      digest: selected.digest, criterionRef: criterionRef || null }], note,
  }));
  const register = (event: React.FormEvent) => {
    event.preventDefault();
    void perform(() => artifactsApi.register(projectId, {
      operationId: crypto.randomUUID(), title, kind: newKind, artifactId: existingId || undefined,
      workItemRef: taskRef || undefined, runId: runId || undefined,
      source: newKind === 'external' ? { externalUrl: path } : { workspaceId: workspace, relativePath: path },
    }));
  };
  const content = (value: ArtifactPreview | null) => value ? <>
    <p role="status">{t(`pm.artifacts.${value.availability}`)}</p>
    {value.text !== null ? <pre className="plan-artifacts__text">{value.text}</pre> :
      <p>{t('pm.artifacts.metadata')}</p>}
  </> : null;
  return <section className="plan-artifacts" data-testid="plan-artifacts-tab">
    {error ? <div role="alert" className="plan-alert plan-alert--error">{error}</div> : null}
    <div className="plan-artifacts__toolbar">
      <label>{t('pm.artifacts.kind')}<select value={kind} onChange={event => setKind(event.target.value)}>
        <option value="">{t('pm.artifacts.all')}</option>
        {kinds.map(value => <option key={value} value={value}>{t(`pm.artifacts.${value}`)}</option>)}
      </select></label>
      <label>{t('pm.artifacts.since')}<input type="date" value={since} onChange={event => setSince(event.target.value)} /></label>
      <button type="button" className="button button--small" disabled={busy} title={t('pm.artifacts.refresh')}
        aria-label={t('pm.artifacts.refresh')} onClick={() => void perform(async () => {})}><RefreshCw size={15} /></button>
    </div>
    <div className="plan-artifacts__split">
      <aside className="plan-artifacts__list" aria-label={t('pm.artifacts.title')}>
        {!filtered.length ? <p>{t('pm.artifacts.empty')}</p> : filtered.map(row =>
          <button type="button" key={row.versionId} aria-current={selectedId === row.versionId ? 'page' : undefined}
            onClick={() => { setSelectedId(row.versionId); setCompareId(''); setNote(''); setTargetTask(false); setCriterionRef(''); }}>
            <FileText size={15} /><strong>{row.title}</strong>
            <span>{t(`pm.artifacts.${row.kind}`)} · {new Date(row.createdAt).toLocaleString()}</span>
            <span>{t(row.accepted ? 'pm.artifacts.accepted' : 'pm.artifacts.pending')}</span>
          </button>)}
      </aside>
      <div className="plan-artifacts__detail">
        {selected ? <>
          <h3>{selected.title}</h3>
          <dl><dt>{t('pm.artifacts.version')}</dt><dd><code>{selected.versionId}</code></dd>
            <dt>{t('pm.artifacts.bytes')}</dt><dd>{selected.bytes ?? '—'}</dd>
          </dl>
          <code>{'relativePath' in selected.source ? selected.source.relativePath : selected.source.externalUrl}</code>
          {selected.workItemRef ? <label>{t('pm.artifacts.target')}<select value={targetTask ? 'task' : 'artifact'}
            onChange={event => setTargetTask(event.target.value === 'task')}>
            <option value="artifact">{t('pm.artifacts.identity')}</option>
            <option value="task">{t('pm.artifacts.task')}</option>
          </select></label> : null}
          <label>{t('pm.artifacts.compare')}<select value={compareId} onChange={event => setCompareId(event.target.value)}>
            <option value="">—</option>{siblings.map(row => <option key={row.versionId} value={row.versionId}>
              {new Date(row.createdAt).toLocaleString()} · {row.versionId}
            </option>)}
          </select></label>
          <div className={`plan-artifacts__previews${compareId ? ' plan-artifacts__previews--compare' : ''}`}>
            <div>{content(preview)}</div>{compareId ? <div>{content(comparison)}</div> : null}
          </div>
          <label>{t('pm.artifacts.note')}<textarea value={note} onChange={event => setNote(event.target.value)} maxLength={4000} /></label>
          <label>{t('pm.artifacts.criterion')}<input value={criterionRef} onChange={event => setCriterionRef(event.target.value)} /></label>
          <button type="button" className="button button--small" disabled={busy || !preview ||
            (!accept && preview.availability !== 'available' && !('externalUrl' in selected.source))} onClick={() => void review()}>
            {accept ? <Undo2 size={14} /> : <Check size={14} />}
            {t(accept ? 'pm.artifacts.revoke' : 'pm.artifacts.accept')}
          </button>
        </> : null}
      </div>
    </div>
    <form className="plan-artifacts__register" onSubmit={register}>
      <h3>{t('pm.artifacts.register')}</h3>
      <label>{t('pm.artifacts.identity')}<select value={existingId} onChange={event => setExistingId(event.target.value)}>
        <option value="">{t('pm.artifacts.new')}</option>
        {rows.filter((row, index) => rows.findIndex(other => other.artifactId === row.artifactId) === index)
          .map(row => <option key={row.artifactId} value={row.artifactId}>{row.title} · {row.artifactId}</option>)}
      </select></label>
      <label>{t('pm.artifacts.name')}<input required value={title} onChange={event => setTitle(event.target.value)} maxLength={500} /></label>
      <label>{t('pm.artifacts.kind')}<select value={newKind} onChange={event => setNewKind(event.target.value as Kind)}>
        {kinds.map(value => <option key={value} value={value}>{t(`pm.artifacts.${value}`)}</option>)}
      </select></label>
      {newKind !== 'external' ? <label>{t('pm.artifacts.workspace')}<input required value={workspace} onChange={event => setWorkspace(event.target.value)} /></label> : null}
      <label>{t('pm.artifacts.path')}<input required value={path} onChange={event => setPath(event.target.value)} /></label>
      <label>{t('pm.artifacts.task')}<input value={taskRef} onChange={event => setTaskRef(event.target.value)} /></label>
      <label>{t('pm.artifacts.run')}<input value={runId} onChange={event => setRunId(event.target.value)} /></label>
      <button type="submit" className="button button--small" disabled={busy || !projectId}><Plus size={14} />{t('pm.artifacts.register')}</button>
    </form>
  </section>;
}
