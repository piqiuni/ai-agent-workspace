import * as React from 'react';
import { Save } from 'lucide-react';
import type { WorkItem } from '../../lib/api';
import { useT } from '../../i18n/store';
import type { WorkItemDraft } from './workItemEdit';
import { itemDraft } from './workItemEdit';

export function WorkItemEditor({ draft, current, busy, onChange, onSave, onRebase }: {
  draft: WorkItemDraft; current: WorkItem | null; busy: boolean;
  onChange: (draft: WorkItemDraft) => void; onSave: () => void; onRebase: () => void;
}) {
  const { t } = useT();
  return <form className="plan-item-editor" onSubmit={event => { event.preventDefault(); onSave(); }}>
    {(['title', 'body', 'dod', 'dependsOn', 'startDate', 'dueDate'] as const).map(field =>
      <label className="plan-field" key={field}><span>{t(`pm.edit.${field}`)}</span>
        {['body', 'dod', 'dependsOn'].includes(field)
          ? <textarea data-testid={`edit-${field}`} rows={field === 'body' ? 8 : 3} value={draft[field]}
              disabled={busy} onChange={event => onChange({ ...draft, [field]: event.target.value })} />
          : <input data-testid={`edit-${field}`} type={field.endsWith('Date') ? 'date' : 'text'}
              value={draft[field]} disabled={busy}
              onChange={event => onChange({ ...draft, [field]: event.target.value })} />}
      </label>)}
    {current ? <section role="alert" data-testid="edit-conflict">
      <h3>{t('pm.edit.conflict')}</h3>
      {(Object.keys(draft) as Array<keyof WorkItemDraft>).filter(field =>
        draft[field] !== itemDraft(current)[field]).map(field => <div key={field}>
          <strong>{t(`pm.edit.${field}`)}</strong><pre>{itemDraft(current)[field]}</pre>
        </div>)}
      <button type="button" disabled={busy} onClick={onRebase}>{t('pm.edit.rebase')}</button>
    </section> : null}
    <button type="submit" className="button button--small button--accent" disabled={busy || Boolean(current)}>
      <Save size={12} /><span>{t('pm.edit.save')}</span></button>
  </form>;
}
