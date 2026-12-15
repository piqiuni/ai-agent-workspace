import { useEffect, useState } from 'react';
import { FileText } from 'lucide-react';
import { useT } from '../../../i18n/store';
import { projectContextApi, type ProjectContextCandidate } from '../../../lib/api/projectContext';
import type { PluginProjectPage } from '../../../../../server/src/plugins/types';

/** Mounted only by the authorized extension registry; never resolves plugin paths or URLs. */
export function ProjectContextPage({ page, projectId }: {
  page: PluginProjectPage; projectId: string;
}) {
  const { t } = useT();
  const [rows, setRows] = useState<ProjectContextCandidate[] | null>(null);
  const [failed, setFailed] = useState(false);
  const query = page.view?.query;
  useEffect(() => {
    let active = true;
    setRows(null); setFailed(false);
    if (!query) return;
    void projectContextApi.search(projectId, query).then(response => {
      if (!Array.isArray(response.candidates) || response.candidates.some(candidate =>
        candidate.projectId !== projectId || typeof candidate.title !== 'string' ||
        typeof candidate.excerpt !== 'string' || typeof candidate.ref !== 'string' ||
        typeof candidate.href !== 'string')) throw new Error('Invalid projection');
      if (active) setRows(response.candidates.filter(candidate => !candidate.disabled));
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [projectId, query]);
  return <article className="project-context-page">
    <h3><FileText size={16} />{page.title}</h3><p>{page.description}</p>
    {failed ? <p role="alert">{t('pm.extensions.error')}</p> : null}
    {query && rows === null && !failed ? <p role="status">{t('pm.extensions.loading')}</p> : null}
    {rows?.length === 0 ? <p>{t('pm.extensions.empty')}</p> : null}
    {rows?.map(row => <section key={row.ref}>
      <h4>{row.title}</h4>
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', font: 'inherit' }}>{row.excerpt}</pre>
      <code style={{ overflowWrap: 'anywhere' }}>{row.href}</code>
    </section>)}
  </article>;
}
