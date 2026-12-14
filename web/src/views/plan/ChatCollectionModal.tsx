import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import { Inbox, X } from 'lucide-react';
import { api, ApiError, type LogicalProject, type WorkItem } from '../../lib/api';
import { useT } from '../../i18n/store';
import '../../i18n/pmCatalogs';
import {
  freshChatDraft, loadChatDraft, saveChatDraft, submitChatDraft, type ChatIntakeDraft, type ChatSource,
} from './chatIntake';

export interface ChatCollectionProps {
  userId?: string;
  projects: readonly LogicalProject[];
  source: ChatSource;
  snapshot: string;
  initialProjectId?: string;
  resume?: boolean;
  onClose: () => void;
  onSaved: (projectId: string, item: WorkItem) => void;
}
export function ChatCollectionModal({ userId = '', projects, source, snapshot, initialProjectId, resume, onClose, onSaved }: ChatCollectionProps) {
  const { t } = useT();
  const [projectId, setProjectId] = useState(initialProjectId ?? projects[0]?.id ?? '');
  const [draft, setDraft] = useState<ChatIntakeDraft>(() =>
    (resume ? loadChatDraft(userId, projectId) : null) ?? freshChatDraft(source, snapshot));
  const [items, setItems] = useState<WorkItem[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const guard = useRef(false);
  const firstInput = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    firstInput.current?.focus();
    if (firstInput.current?.disabled) dialog.current?.focus();
    return () => { if (previous instanceof HTMLElement) previous.focus(); };
  }, []);
  useEffect(() => {
    let active = true;
    setItems([]);
    if (projectId) api.pmBoard(projectId).then(result => { if (active) setItems(result.items); }).catch(() => {});
    return () => { active = false; };
  }, [projectId]);
  const update = (patch: Partial<ChatIntakeDraft>) => {
    const next = { ...draft, ...patch };
    setDraft(next);
    saveChatDraft(userId, projectId, next);
  };
  const switchProject = (nextId: string) => {
    saveChatDraft(userId, projectId, draft);
    setProjectId(nextId);
    setDraft(loadChatDraft(userId, nextId) ?? freshChatDraft(source, snapshot));
    setError('');
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (guard.current || draft.submitted || !projectId) return;
    guard.current = true;
    setBusy(true);
    setError('');
    // Persist before transmission. Unknown responses never restore the submit action.
    update({ submitted: true });
    try {
      const result = await submitChatDraft(projectId, draft);
      saveChatDraft(userId, projectId, null);
      onSaved(projectId, result.item);
    } catch (cause) {
      if (cause instanceof ApiError && [400, 401, 403, 404].includes(cause.status)
        && cause.code !== 'operation_outcome_unknown') {
        update({ submitted: false });
        setError(cause.message);
      } else setError(t('pm.collect.unknown'));
    } finally {
      setBusy(false);
      guard.current = false;
    }
  };
  const duplicate = items.find(item => item.title.trim().toLowerCase() === draft.title.trim().toLowerCase());
  const sourceLabel = [draft.source.hostId, draft.source.provider, draft.source.sessionId,
    draft.source.turnId, draft.source.itemId].filter(Boolean).join(' / ');
  return <div className="plan-modal-backdrop" onKeyDown={event => {
    if (event.key === 'Escape' && !busy) onClose();
    if (event.key === 'Tab') {
      const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>(
        'button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),a[href]',
      ) ?? []);
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) {
        event.preventDefault(); last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first?.focus();
      }
    }
  }}>
    <section ref={dialog} tabIndex={-1} className="plan-modal chat-collect" role="dialog" aria-modal="true"
      aria-labelledby="chat-collect-title" data-testid="chat-collect">
      <header className="plan-modal__head">
        <h2 id="chat-collect-title"><Inbox size={16} />{t('pm.collect.title')}</h2>
        <button type="button" className="button button--ghost" aria-label={t('pm.detail.close')}
          disabled={busy} onClick={onClose}><X size={16} /></button>
      </header>
      <form className="plan-modal__body" onSubmit={event => void submit(event)}>
        <label className="plan-field"><span>{t('pm.collect.project')}</span>
          <select value={projectId} disabled={busy} onChange={event => switchProject(event.target.value)}>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label className="plan-field"><span>{t('pm.collect.destination')}</span>
          <select value={draft.mode} disabled={draft.submitted} onChange={event => update({
            mode: event.target.value as ChatIntakeDraft['mode'], targetRef: '',
          })}>
            <option value="inbox">{t('pm.collect.inbox')}</option>
            <option value="new">{t('pm.collect.new')}</option>
            <option value="append">{t('pm.collect.append')}</option>
          </select>
        </label>
        {draft.mode === 'append' ? <label className="plan-field"><span>{t('pm.collect.target')}</span>
          <select required value={draft.targetRef} disabled={draft.submitted}
            onChange={event => update({ targetRef: event.target.value })}>
            <option value="">{t('pm.collect.choose')}</option>
            {items.map(item => <option key={item.ref} value={item.ref}>{item.ref} {item.title}</option>)}
          </select>
        </label> : null}
        <label className="plan-field"><span>{t('pm.board.createTitle')}</span>
          <input ref={firstInput} required maxLength={300} value={draft.title} disabled={draft.submitted}
            onChange={event => update({ title: event.target.value })} data-testid="chat-collect-title" />
        </label>
        <label className="plan-field"><span>{t('pm.collect.snapshot')}</span>
          <textarea required rows={6} maxLength={32000} value={draft.snapshot} disabled={draft.submitted}
            onChange={event => update({ snapshot: event.target.value })} data-testid="chat-collect-snapshot" />
        </label>
        {sourceLabel ? <p className="chat-collect__source">{t('pm.collect.source')}: {sourceLabel}</p> : null}
        {duplicate ? <p role="status">{t('pm.collect.duplicate', { ref: duplicate.ref })}</p> : null}
        {busy ? <p role="status">{t('pm.collect.pending')}</p>
          : error || draft.submitted ? <p role="alert">{error || t('pm.collect.unknown')}</p> : null}
        <footer className="plan-modal__footer">
          <button type="button" className="button" disabled={busy} onClick={onClose}>{t('pm.intake.cancel')}</button>
          <button type="button" className="button" disabled={busy}
            onClick={() => { saveChatDraft(userId, projectId, draft); onClose(); }}>
            {t('pm.collect.keepDraft')}
          </button>
          <button type="submit" className="button button--accent"
            disabled={busy || draft.submitted || !projectId || !draft.title.trim() || !draft.snapshot.trim()
              || (draft.mode === 'append' && !draft.targetRef)} data-testid="chat-collect-submit">
            {t('pm.collect.confirm')}
          </button>
        </footer>
      </form>
    </section>
  </div>;
}
