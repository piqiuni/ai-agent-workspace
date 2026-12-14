import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api';
import type { PmRunEvent, PmRunView } from '../../lib/api/types/pmRuns';
import { useT } from '../../i18n/store';

export function RunHistory({ projectId, workItemRef }: { projectId: string; workItemRef: string }) {
  const { t } = useT();
  const [runs, setRuns] = useState<PmRunView[]>([]);
  const [error, setError] = useState('');
  const [events, setEvents] = useState<Record<string, PmRunEvent[]>>({});
  const generation = useRef(0);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    generation.current++;
    setLoading(true);
    setRuns([]); setError('');
    setEvents({});
    void api.pmRuns(projectId, workItemRef).then(result => { if (active) setRuns(result.runs); })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : t('pm.error.load')); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; generation.current++; };
  }, [projectId, workItemRef, t]);
  return <section className="plan-detail-section" data-testid="detail-run-history">
    <h3>{t('pm.overview.runs')}</h3><p className="plan-muted-note">{t('pm.run.separate')}</p>
    {error ? <p role="alert">{error}</p> : null}
    {runs.map(run => <div className="plan-run-row" key={run.id}>
      <strong>{t(`pm.run.${run.state}`)}</strong><code>{run.id}</code>
      <span>{run.hostId ?? '—'} / {run.provider ?? '—'}</span>
      <code>{run.branch ?? run.worktreePath ?? '—'}</code>
      <span>{t(`pm.run.${run.availability}`)} · {t(`pm.run.${run.workspaceValidity}`)}</span>
      <span>{run.worktreeValidity === 'not_applicable' ? '—' : t(`pm.run.${run.worktreeValidity}`)}</span>
      <time>{new Date(run.createdAt).toLocaleString()}</time>
      <details onToggle={event => {
        if (!event.currentTarget.open || events[run.id]) return;
        const request = generation.current;
        void api.pmRun(projectId, run.id).then(result => {
          if (request === generation.current) setEvents(previous => ({ ...previous, [run.id]: result.events }));
        }).catch(cause => { if (request === generation.current) setError(cause instanceof Error ? cause.message : t('pm.error.load')); });
      }}><summary>{t('pm.run.events')}</summary>
        {events[run.id]?.map(event => <div key={event.id}>
          <time>{new Date(event.at).toLocaleString()}</time> · {t(`pm.run.${event.state}`)} · <code>{event.source}</code>
        </div>)}
      </details>
    </div>)}
    {loading ? <p>{t('pm.detail.loading')}</p> : null}
    {!loading && !runs.length && !error ? <p>{t('pm.overview.empty')}</p> : null}
  </section>;
}
