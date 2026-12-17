import { useEffect, useRef, useState } from 'react';
import { Eye, Pause, Play, Plus, RefreshCw, Save } from 'lucide-react';
import type { AutomationRule, AutomationRun } from '../../../../../server/src/pm/automation/types';
import { ApiError, request, jsonBody } from '../../../lib/api/core';
import { reviewApi, type ReviewPreview } from '../../../lib/api/pmReviews';
import { useT } from '../../../i18n/store';
import '../../../i18n/automationCatalogs';
import { WORK_ITEM_STATUSES } from '../../../../../server/src/pm/types';

export function ProjectAutomation({ projectId, userId }: { projectId: string; userId: string }) {
  return <AutomationScope key={JSON.stringify([userId, projectId])} projectId={projectId} />;
}

function AutomationScope({ projectId }: { projectId: string }) {
  const { t, locale } = useT();
  const nextOccurrence = (rule: AutomationRule) => {
    if (rule.nextAt === null) return '-';
    const date = new Date(rule.nextAt);
    try {
      return date.toLocaleString(locale, { timeZone: rule.timeZone, dateStyle: 'medium', timeStyle: 'short' });
    } catch {
      return date.toISOString();
    }
  };
  const base = `/projects/${encodeURIComponent(projectId)}/pm/automation`;
  const [rules, setRules] = useState<AutomationRule[]>([]);
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [zone, setZone] = useState('UTC');
  const [kind, setKind] = useState<'weekly' | 'status'>('weekly');
  const [weekday, setWeekday] = useState(1), [hour, setHour] = useState(9);
  const [status, setStatus] = useState('done');
  const [error, setError] = useState(''), [message, setMessage] = useState('');
  const [preview, setPreview] = useState<ReviewPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const locked = useRef(false), live = useRef(true);
  const creation = useRef<{ operationId: string; enabled: boolean; timeZone: string;
    trigger: AutomationRule['trigger'] } | null>(null);
  const load = async () => {
    const value = await request<{ rules: AutomationRule[]; runs: AutomationRun[] }>(base);
    if (live.current) { setRules(value.rules); setRuns(value.runs); }
  };
  useEffect(() => {
    live.current = true; void load().catch(() => { if (live.current) setError(t('pm.auto.error')); });
    return () => { live.current = false; };
  }, [projectId]);
  const perform = async (operation: () => Promise<void>) => {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError(''); setMessage('');
    try { await operation(); }
    catch { if (live.current) setError(t('pm.auto.error')); }
    finally { locked.current = false; if (live.current) setBusy(false); }
  };
  const saveRule = async (rule?: AutomationRule) => {
    setPreview(null);
    if (!rule && !creation.current) creation.current = {
      operationId: crypto.randomUUID(), enabled: true, timeZone: zone,
      trigger: kind === 'weekly' ? { kind, weekday, hour } : { kind, status },
    };
    try {
      await request(`${base}/rules`, jsonBody(rule ? {
        id: rule.id, expectedRevision: rule.revision, enabled: !rule.enabled,
        timeZone: rule.timeZone, trigger: rule.trigger,
      } : creation.current));
    } catch (cause) {
      if (!rule && cause instanceof ApiError && cause.status === 400) creation.current = null;
      throw cause;
    }
    await load();
    if (!rule) creation.current = null;
  };
  return <section className="pm-automation" data-testid="project-automation">
    <header><h3>{t('pm.auto.title')}</h3><button disabled={busy} title={t('pm.auto.refresh')}
      aria-label={t('pm.auto.refresh')} onClick={() => void perform(load)}><RefreshCw size={16} /></button></header>
    <div className="pm-automation__fields">
      <select value={kind} aria-label={t('pm.auto.title')} onChange={event => setKind(event.target.value as typeof kind)}>
        <option value="weekly">{t('pm.auto.weekly')}</option><option value="status">{t('pm.auto.status')}</option>
      </select>
      <label>{t('pm.auto.zone')}<input value={zone} onChange={event => setZone(event.target.value)} /></label>
      {kind === 'weekly' ? <>
        <label>{t('pm.auto.weekday')}<input type="number" min={0} max={6} value={weekday} onChange={event => setWeekday(event.target.valueAsNumber)} /></label>
        <label>{t('pm.auto.hour')}<input type="number" min={0} max={23} value={hour} onChange={event => setHour(event.target.valueAsNumber)} /></label>
      </> : <select value={status} aria-label={t('pm.auto.status')} onChange={event => setStatus(event.target.value)}>
        {WORK_ITEM_STATUSES.map(value =>
          <option key={value} value={value}>{t(`pm.board.col.${value}` as Parameters<typeof t>[0])}</option>)}
      </select>}
      <button disabled={busy} onClick={() => void perform(() => saveRule())}><Plus size={14} />{t('pm.auto.create')}</button>
    </div>
    {error ? <p role="alert">{error}</p> : null}{message ? <p role="status">{message}</p> : null}
    <ul>{rules.map(rule => <li key={rule.id}>
      <span>{t(rule.trigger.kind === 'weekly' ? 'pm.auto.weekly' : 'pm.auto.status')} · {rule.timeZone}
        {rule.trigger.kind === 'status' ? ` · ${t(`pm.board.col.${rule.trigger.status}` as Parameters<typeof t>[0])}` : ` · ${rule.trigger.weekday} / ${rule.trigger.hour}:00`}
        <small>{t('pm.auto.next')}: {nextOccurrence(rule)}</small></span>
      <button disabled={busy} title={t(rule.enabled ? 'pm.auto.pause' : 'pm.auto.resume')}
        aria-label={t(rule.enabled ? 'pm.auto.pause' : 'pm.auto.resume')}
        onClick={() => void perform(() => saveRule(rule))}>{rule.enabled ? <Pause size={14} /> : <Play size={14} />}</button>
    </li>)}</ul>
    <h4>{t('pm.auto.history')}</h4><ul>{runs.map(run => <li key={run.id}>
      <span>{run.period.startDate} / {run.period.endDate} · {t(`pm.auto.${run.status}`)} {run.reason ?? ''}</span>
      {run.status === 'ready' ? <button disabled={busy} onClick={() => void perform(async () => {
        setPreview(null);
        const value = await request<ReviewPreview>(`${base}/runs/${encodeURIComponent(run.id)}/preview`, jsonBody({}));
        if (live.current) setPreview(value);
      })}><Eye size={14} />{t('pm.auto.preview')}</button> : null}
    </li>)}</ul>
    {preview ? <div className="pm-automation__preview"><pre>{preview.content}</pre>
      <button disabled={busy} onClick={() => void perform(async () => {
        const selected = preview; setPreview(null);
        await reviewApi.save(projectId, selected); if (live.current) setMessage(t('pm.auto.saved'));
      })}><Save size={14} />{t('pm.auto.save')}</button>
    </div> : null}
  </section>;
}
