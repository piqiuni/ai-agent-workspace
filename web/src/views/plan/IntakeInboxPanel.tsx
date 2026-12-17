import * as React from 'react';
import { useRef, useState } from 'react';
import { ArrowRight, ExternalLink, FileEdit, Inbox } from 'lucide-react';
import { api, type LogicalProject, type WorkItem } from '../../lib/api';
import { useT } from '../../i18n/store';
import { ChatCollectionModal } from './ChatCollectionModal';
import { chatSnapshotFromBody, chatSourceFromBody, loadChatDraft } from './chatIntake';

export function IntakeInboxPanel({ userId, project, items, onChanged, onSelect, onOpenSession }: {
  userId: string;
  project: LogicalProject;
  items: readonly WorkItem[];
  onChanged: () => void;
  onSelect: (item: WorkItem) => void;
  onOpenSession?: (source: { hostId: string; provider: string; sessionId: string; turnId: string; itemId: string }) => void;
}) {
  const { t } = useT();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [resume, setResume] = useState(false);
  const pending = useRef(false);
  const draft = loadChatDraft(userId, project.id);
  const inbox = items.filter(item => item.status === 'inbox');
  const collected = items.filter(item => item.body.includes('<!-- sovrel-chat-reference:'));
  const ready = async (item: WorkItem) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(item.ref);
    setError('');
    try {
      await api.updatePmItem(project.id, item.ref, {
        status: 'ready', expectedDigest: item.contentDigest, expectedUpdatedAt: item.updatedAt,
      });
      onChanged();
    } catch { setError(t('pm.error.save')); }
    finally { pending.current = false; setBusy(''); }
  };
  if (!inbox.length && !collected.length && !draft) return null;
  return <section className="chat-inbox" aria-label={t('pm.collect.inbox')} data-testid="chat-inbox">
    <header className="chat-inbox__head">
      <h3><Inbox size={15} />{t('pm.collect.inbox')} ({inbox.length})</h3>
      {draft ? <button type="button" className="button button--small" data-testid="chat-resume-draft" onClick={() => setResume(true)}>
        <FileEdit size={13} />{t('pm.collect.resumeDraft')}
      </button> : null}
    </header>
    {error ? <p role="alert">{error}</p> : null}
    {items.filter(item => inbox.includes(item) || collected.includes(item)).map(item => {
      const source = chatSourceFromBody(item.body);
      return <details key={item.ref} className="chat-inbox__entry">
        <summary>{item.ref} {item.title}</summary>
        <div className="chat-inbox__row">
          <button type="button" className="button button--small" onClick={() => onSelect(item)}>
            {t('pm.collect.openTask')}
          </button>
          {item.status === 'inbox' ? <button type="button" className="button button--small"
            disabled={!!busy} onClick={() => void ready(item)} data-testid={`inbox-ready-${item.ref}`}>
            <ArrowRight size={13} />{t('pm.collect.ready')}
          </button> : null}
          {source?.hostId && source.sessionId && source.provider && onOpenSession ? <button type="button"
            className="button button--small" onClick={() => onOpenSession(source)}>
            <ExternalLink size={13} />{t('pm.collect.openSource')}
          </button> : <span>{t('pm.collect.sourceUnavailable')}</span>}
        </div>
        {source ? <p className="chat-collect__source">
          {[source.hostId, source.provider, source.sessionId, source.turnId, source.itemId].filter(Boolean).join(' / ')}
        </p> : null}
        <pre className="chat-inbox__snapshot">{chatSnapshotFromBody(item.body)}</pre>
      </details>;
    })}
    {resume && draft ? <ChatCollectionModal userId={userId} projects={[project]} source={draft.source} snapshot={draft.snapshot}
      initialProjectId={project.id} resume onClose={() => setResume(false)}
      onSaved={() => { onChanged(); }}
      onOpenTask={(_projectId, item) => onSelect(item)}
      onViewSource={onOpenSession} /> : null}
  </section>;
}
