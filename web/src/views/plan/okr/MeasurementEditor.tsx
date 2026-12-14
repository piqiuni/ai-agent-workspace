import * as React from 'react';
import { useEffect, useId, useState } from 'react';
import { Check, Eye, Pencil, X } from 'lucide-react';
import { ApiError } from '../../../lib/api/core';
import { pmOkrApi, type OkrDocument, type OkrKeyResult } from '../../../lib/api/pmOkr';
import { useT } from '../../../i18n/store';
import { parseMetricValue, pendingKey, prepareMeasurement } from './model';

export function MeasurementEditor({ userId, document, kr, onSaved, scanBlocked = false }: {
  userId: string; document: OkrDocument; kr: OkrKeyResult; onSaved: () => void;
  scanBlocked?: boolean;
}) {
  const { t } = useT();
  const fieldId = useId();
  const key = pendingKey(userId, document, kr);
  const draftKey = `${key}:draft`;
  const [draft] = useState(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem(draftKey) ?? 'null') as Record<string, unknown> | null;
      return parsed && ['value', 'source', 'note'].every(field => typeof parsed[field] === 'string') ? parsed : null;
    } catch { return null; }
  });
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(draft ? String(draft.value) : kr.current === null ? 'null' : String(kr.current));
  const [source, setSource] = useState(draft ? String(draft.source) : '');
  const [note, setNote] = useState(draft ? String(draft.note) : '');
  const [preview, setPreview] = useState<ReturnType<typeof prepareMeasurement> | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<'unknown' | 'conflict' | 'failed' | 'invalidValue' | null>(null);
  const [pending, setPending] = useState(() => {
    try { return Boolean(localStorage.getItem(key)); } catch { return true; }
  });
  useEffect(() => {
    if (!editing) return;
    try { localStorage.setItem(draftKey, JSON.stringify({ value, source, note })); }
    catch { /* Confirm still requires a durable event fence. */ }
  }, [draftKey, editing, value, source, note]);
  useEffect(() => {
    setPreview(null);
    try {
      const eventId = localStorage.getItem(key);
      if (eventId && kr.evidence.some(event => event.eventId === eventId)) {
        localStorage.removeItem(key);
        setPending(false); setMessage(null);
      } else {
        setPending(Boolean(eventId));
        if (eventId) setMessage('unknown');
      }
    } catch { setPending(true); setMessage('failed'); }
  }, [key, document.digest, kr.evidence]);
  const showPreview = () => {
    if (scanBlocked) return;
    const parsed = parseMetricValue(value);
    if (parsed === undefined || !source.trim()) { setMessage('invalidValue'); return; }
    setPreview(prepareMeasurement(document, kr, {
      value: parsed, source: source.trim(), note: note.trim(),
      eventId: crypto.randomUUID(), timestamp: new Date().toISOString(),
    }));
    setMessage(null);
  };
  const confirm = async () => {
    if (!preview || busy || pending || scanBlocked || preview.expectedDigest !== document.digest) return;
    // Fence before sending; a lost response stays fenced across reloads.
    try { localStorage.setItem(key, preview.event.eventId); }
    catch { setMessage('failed'); return; }
    setPending(true); setBusy(true);
    try {
      await pmOkrApi.append(document.projectId, preview);
      localStorage.removeItem(key);
      localStorage.removeItem(draftKey);
      setPending(false); setPreview(null); setEditing(false); setMessage(null);
      onSaved();
    } catch (error) {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
        localStorage.removeItem(key); setPending(false); setPreview(null);
        setMessage(error.status === 409 ? 'conflict' : 'failed');
      } else setMessage('unknown');
    } finally { setBusy(false); }
  };
  return <div className="pm-okr__editor">
    {!editing ? <button className="button button--small" disabled={pending || scanBlocked || Boolean(document.diagnostics.length)}
      onClick={() => setEditing(true)}><Pencil size={14} />{t(kr.evidence.length ? 'pm.okr.correct' : 'pm.okr.record')}</button> :
      <div className="pm-okr__draft">
        <div className="pm-okr__field"><label htmlFor={`${fieldId}-value`}>{t('pm.okr.value')}</label>
          <input id={`${fieldId}-value`} value={value} onChange={event => { setValue(event.target.value); setPreview(null); }} disabled={busy || pending} /></div>
        <div className="pm-okr__field"><label htmlFor={`${fieldId}-source`}>{t('pm.okr.source')}</label>
          <input id={`${fieldId}-source`} value={source} maxLength={512} onChange={event => { setSource(event.target.value); setPreview(null); }} disabled={busy || pending} /></div>
        <div className="pm-okr__field"><label htmlFor={`${fieldId}-note`}>{t('pm.okr.note')}</label>
          <textarea id={`${fieldId}-note`} value={note} maxLength={4000} onChange={event => { setNote(event.target.value); setPreview(null); }} disabled={busy || pending} /></div>
        <div className="pm-okr__actions">
          <button className="button button--small" disabled={busy || pending || scanBlocked || !source.trim()} onClick={showPreview}><Eye size={14} />{t('pm.okr.preview')}</button>
          <button className="button button--small button--ghost" disabled={busy} onClick={() => { setEditing(false); setPreview(null); }}><X size={14} />{t('pm.okr.cancel')}</button>
        </div>
        {preview ? <div className="pm-okr__preview">
          <dl><dt>{t('pm.okr.document')}</dt><dd>{document.projectId} / {preview.path}</dd>
            <dt>{t('pm.okr.revision')}</dt><dd>{preview.expectedDigest}</dd>
            <dt>{t('pm.okr.current')}</dt><dd>{kr.current === null ? t('pm.okr.unmeasured') : String(kr.current)} → {String(preview.event.value)}</dd>
            <dt>{t('pm.okr.source')}</dt><dd>{preview.event.source}</dd>
            <dt>{t('pm.okr.note')}</dt><dd>{preview.event.note}</dd></dl>
          <button className="button button--small" disabled={busy || pending || scanBlocked || preview.expectedDigest !== document.digest}
            onClick={() => void confirm()}><Check size={14} />{t('pm.okr.confirm')}</button>
        </div> : null}
      </div>}
    {message ? <p role="status">{t(`pm.okr.${message}`)}</p> : null}
  </div>;
}
