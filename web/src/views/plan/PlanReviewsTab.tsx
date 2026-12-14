import * as React from 'react';
import { useRef, useState } from 'react';
import { Eye, Save } from 'lucide-react';
import { ApiError } from '../../lib/api/core';
import { reviewApi, type ReviewPreview } from '../../lib/api/pmReviews';
import { useT } from '../../i18n/store';
import '../../i18n/reviewCatalogs';

function sourceLink(reference: string): string | null {
  try {
    const tuple = JSON.parse(reference.slice('sovrel-ref:v1:'.length));
    if (tuple[1] === 'work-item') return `?activity=plan&pmItem=${encodeURIComponent(reference)}`;
  } catch { /* Invalid references remain visible without navigation authority. */ }
  return null;
}

export function PlanReviewsTab({ projectId }: { projectId: string }) {
  const { t } = useT();
  const [startDate, setStart] = useState(() => new Date().toISOString().slice(0, 8) + '01');
  const [endDate, setEnd] = useState(() => {
    const date = new Date(); return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
  });
  const [timeZone, setZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [notes, setNotes] = useState<string | undefined>();
  const [preview, setPreview] = useState<ReviewPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const invalidate = () => { setPreview(null); setMessage(''); setError(''); };
  const generate = async () => {
    if (inFlight.current || !projectId) return;
    inFlight.current = true; setBusy(true); setError(''); setMessage('');
    try {
      const result = await reviewApi.preview(projectId, { startDate, endDate, timeZone, ...(notes === undefined ? {} : { notes }) });
      setPreview(result); setNotes(result.notes);
    } catch (cause) { setError(cause instanceof Error ? cause.message : t('pm.reviews.error')); }
    finally { inFlight.current = false; setBusy(false); }
  };
  const save = async () => {
    if (inFlight.current || !preview) return;
    inFlight.current = true; setBusy(true); setError('');
    const selected = preview;
    setPreview(null);
    try {
      await reviewApi.save(projectId, selected);
      setMessage(t('pm.reviews.saved'));
    } catch (cause) {
      const rejected = cause instanceof ApiError && Math.floor(cause.status / 100) === 4;
      setError(rejected
        ? cause.message : t('pm.reviews.unknown'));
    } finally { inFlight.current = false; setBusy(false); }
  };
  return <section className="plan-reviews" data-testid="plan-reviews">
    <div className="plan-reviews__fields">
      <label>{t('pm.reviews.start')}<input type="date" value={startDate} disabled={busy}
        onChange={event => { setStart(event.target.value); setNotes(undefined); invalidate(); }} /></label>
      <label>{t('pm.reviews.end')}<input type="date" value={endDate} disabled={busy}
        onChange={event => { setEnd(event.target.value); setNotes(undefined); invalidate(); }} /></label>
      <label>{t('pm.reviews.zone')}<input value={timeZone} disabled={busy}
        onChange={event => { setZone(event.target.value); setNotes(undefined); invalidate(); }} /></label>
    </div>
    <label className="plan-reviews__notes">{t('pm.reviews.notes')}
      <textarea data-testid="review-notes" rows={4} value={notes ?? ''} disabled={busy}
        onChange={event => { setNotes(event.target.value); invalidate(); }} />
    </label>
    <div className="plan-reviews__actions">
      <button className="button button--small" disabled={busy || !projectId} onClick={() => void generate()}
        data-testid="review-preview"><Eye size={14} />{t('pm.reviews.preview')}</button>
      <button className="button button--small" disabled={busy || !preview} onClick={() => void save()}
        data-testid="review-save"><Save size={14} />{t('pm.reviews.save')}</button>
    </div>
    {error ? <p role="alert">{error}</p> : null}
    {message ? <p role="status">{message}</p> : null}
    {preview ? <>
      <p className="plan-reviews__path">{preview.path}</p>
      {!preview.changed ? <p>{t('pm.reviews.same')}</p> : null}
      {!preview.summary.acceptedTasks.length && !preview.summary.metricChanges.length
        ? <p>{t('pm.reviews.empty')}</p> : null}
      <dl className="plan-reviews__totals">
        <div><dt>{t('pm.reviews.accepted')}</dt><dd>{preview.summary.acceptedTasks.length}</dd></div>
        <div><dt>{t('pm.reviews.metrics')}</dt><dd>{preview.summary.metricChanges.length}</dd></div>
        <div><dt>{t('pm.reviews.blockers')}</dt><dd>{preview.summary.blockers.length}</dd></div>
      </dl>
      <details><summary>{t('pm.reviews.sources')}</summary><ul>
        {[...preview.summary.acceptedTasks.map(task => ({ reference: task.reference, available: task.available })),
          ...preview.summary.metricChanges, ...preview.summary.artifacts].map(source => {
          const href = 'path' in source && typeof source.path === 'string'
            ? `/api/projects/${encodeURIComponent(projectId)}/pm/documents/content?path=${encodeURIComponent(source.path)}`
            : sourceLink(source.reference);
          return <li key={source.reference}>{href
            ? <a href={href}><code>{source.reference}</code></a>
            : <code>{source.reference}</code>}
            {!source.available ? <span> {t('pm.reviews.unavailable')}</span> : null}</li>;
          })}
      </ul></details>
      {preview.summary.diagnostics.length ? <details><summary>{t('pm.reviews.diagnostics')}</summary>
        <ul>{preview.summary.diagnostics.map(detail => <li key={detail}><code>{detail}</code></li>)}</ul>
      </details> : null}
      <div className="plan-reviews__comparison" data-testid="review-comparison">
        <section><h3>{t('pm.reviews.before')}</h3><pre>{preview.comparison.before ?? t('pm.reviews.new')}</pre></section>
        <section><h3>{t('pm.reviews.after')}</h3><pre>{preview.comparison.after}</pre></section>
      </div>
    </> : null}
  </section>;
}
