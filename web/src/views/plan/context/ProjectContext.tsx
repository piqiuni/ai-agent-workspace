import * as React from 'react';
import { useEffect, useState } from 'react';
import { Link2, RefreshCw, Search } from 'lucide-react';
import { useT } from '../../../i18n/store';
import '../../../i18n/projectContextCatalogs';
import { projectContextApi, type ProjectContextCandidate, type ProjectContextSelection } from '../../../lib/api/projectContext';
import { IconButton, Spinner } from '../../../components/ui';

export function ProjectContext({ projectId, onAttach }: {
  projectId: string;
  onAttach?: (selection: ProjectContextSelection) => void;
}) {
  const { t } = useT();
  const [query, setQuery] = useState('');
  const [candidates, setCandidates] = useState<ProjectContextCandidate[]>([]);
  const [refs, setRefs] = useState<string[]>([]);
  const [budget, setBudget] = useState(6000);
  const [includeDisabled, setIncludeDisabled] = useState(false);
  const [selection, setSelection] = useState<ProjectContextSelection | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const [limited, setLimited] = useState(false);
  const generation = React.useRef(0);
  useEffect(() => { generation.current += 1; }, [projectId, refs, budget, revision]);
  useEffect(() => { setRefs([]); setSelection(null); }, [projectId]);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    const timer = window.setTimeout(() => {
      void projectContextApi.search(projectId, query, includeDisabled).then(result => {
        if (active) { setCandidates(result.candidates); setLimited(result.total > result.candidates.length ||
          result.diagnostics.limited || result.diagnostics.clippedSources > 0 || Boolean(result.diagnostics.index?.length)); }
      }).catch(cause => {
        if (active) { setCandidates([]); setError(cause instanceof Error ? cause.message : t('projectContext.error')); }
      }).finally(() => { if (active) setLoading(false); });
    }, 150);
    return () => { active = false; window.clearTimeout(timer); };
  }, [projectId, query, includeDisabled, revision]);
  const update = async (candidate: ProjectContextCandidate) => {
    try {
      await projectContextApi.update(projectId, candidate, candidate.revision);
      setSelection(null); setRevision(value => value + 1);
    } catch (cause) { setError(cause instanceof Error ? cause.message : t('projectContext.error')); }
  };
  return <section className="project-context">
    <div className="project-context-toolbar">
      <label><Search size={14} /><input aria-label={t('projectContext.search')} placeholder={t('projectContext.search')}
        value={query} onChange={event => setQuery(event.target.value)} /></label>
      <label>{t('projectContext.budget')}<input type="number" min={256} max={12000} step={256}
        value={budget} onChange={event => { setBudget(Number(event.target.value)); setSelection(null); }} /></label>
      <label><input type="checkbox" checked={includeDisabled}
        onChange={event => setIncludeDisabled(event.target.checked)} />{t('projectContext.disabled')}</label>
      <IconButton icon={RefreshCw} label={t('projectContext.rebuild')} onClick={() => {
        void projectContextApi.rebuild(projectId).then(() => { setSelection(null); setRevision(value => value + 1); })
          .catch(cause => setError(cause instanceof Error ? cause.message : t('projectContext.error')));
      }} />
      {loading ? <Spinner size={14} /> : null}
    </div>
    {error ? <p role="alert">{error}</p> : null}
    {limited ? <p role="status">{t('projectContext.limited')}</p> : null}
    {!loading && !candidates.length ? <p className="muted">{t('projectContext.empty')}</p> : null}
    <div className="project-context-sources">{candidates.map(candidate => <article key={candidate.ref}>
      <label><input type="checkbox" checked={refs.includes(candidate.ref)} disabled={candidate.disabled || (!refs.includes(candidate.ref) && refs.length >= 8)}
        onChange={event => { setRefs(current => event.target.checked ? [...current, candidate.ref] : current.filter(ref => ref !== candidate.ref)); setSelection(null); }} />
        <strong>{candidate.title}</strong><span className="muted">{candidate.kind} · {t(`projectContext.${candidate.scope}`)}</span></label>
      <code>{candidate.href}</code><p>{candidate.excerpt}</p>
      <div className="project-context-source-actions">
        <select aria-label={t('projectContext.scope')} value={candidate.scope}
          onChange={event => void update({ ...candidate, scope: event.target.value as ProjectContextCandidate['scope'] })}>
          {(['personal', 'project', 'task', 'experience'] as const).map(scope =>
            <option key={scope} value={scope}>{t(`projectContext.${scope}`)}</option>)}
        </select>
        <button type="button" onClick={() => void update({ ...candidate, disabled: !candidate.disabled })}>
          {t(candidate.disabled ? 'projectContext.enable' : 'projectContext.disable')}</button>
        <input aria-label={t('projectContext.correction')} placeholder={t('projectContext.correction')}
          value={candidate.correction ?? ''} maxLength={2000}
          onChange={event => setCandidates(current => current.map(entry => entry.ref === candidate.ref
            ? { ...entry, correction: event.target.value || null } : entry))} />
        <button type="button" onClick={() => void update(candidate)}>{t('projectContext.save')}</button>
      </div>
    </article>)}</div>
    <button type="button" disabled={!refs.length || refs.length > 8 || loading} onClick={() => {
      const current = generation.current;
      void projectContextApi.preview(projectId, refs, budget).then(result => {
        if (current === generation.current) setSelection(result.selection);
      })
        .catch(cause => setError(cause instanceof Error ? cause.message : t('projectContext.error')));
    }}><Link2 size={14} />{t('projectContext.preview')}</button>
    {selection ? <div className="project-context-preview">
      {selection.truncated ? <p>{t('projectContext.truncated')}</p> : null}
      <pre>{selection.text}</pre>
      {onAttach ? <button type="button" onClick={() => onAttach(selection)}><Link2 size={14} />{t('projectContext.attach')}</button> : null}
    </div> : null}
  </section>;
}
