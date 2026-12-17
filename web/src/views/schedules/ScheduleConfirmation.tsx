import * as React from 'react';
import { useT } from '../../i18n/store';
import type { CodexAutomationCandidate, ScheduledTaskRecord } from '../../lib/api';
import { useDialogFocus } from '../../lib/dialogFocus';

export type ScheduleReview =
  | { kind: 'delete'; task: ScheduledTaskRecord }
  | { kind: 'import'; host: string; version: string; hostId: string; items: CodexAutomationCandidate[] };

export function ScheduleConfirmation({ review, onCancel, onConfirm }: {
  review: ScheduleReview;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useT();
  const { dialogRef, close, onKeyDown } = useDialogFocus<HTMLDivElement>(onCancel, 'button');
  const items = review.kind === 'import' ? review.items : [];
  const updated = items.filter(c => c.alreadyImported).length;
  const label = review.kind === 'delete' ? t('common.action.delete') : t('schedules.import.accept');
  return (
    <div className="modal-scrim schedules-modal-scrim" onClick={close}>
      <div className="schedules-editor-modal schedules-review" role="alertdialog" aria-modal="true"
        aria-labelledby="schedule-review-label" aria-describedby="schedule-review-message"
        ref={dialogRef} onKeyDown={onKeyDown} onClick={event => event.stopPropagation()}>
        <h3 id="schedule-review-label">{label}</h3>
        <p id="schedule-review-message">{review.kind === 'delete'
          ? t('schedules.confirmDelete', { name: review.task.name })
          : t('schedules.import.confirm', {
            host: review.host, created: items.length - updated, updated,
            enabled: items.filter(c => !c.alreadyImported && c.status === 'ACTIVE').length,
          })}</p>
        {items.length > 0 && <ul>
          {items.map(item => (
            <li key={item.id}>
              <strong>{item.name}</strong>
              <span>{item.alreadyImported ? t('schedules.import.resyncOne') : t('schedules.import.importOne')}</span>
              <span>{(item.importedEnabled ?? (item.status === 'ACTIVE'))
                ? t('schedules.import.active') : t('schedules.meta.paused')}</span>
            </li>
          ))}
        </ul>}
        <div className="schedules-editor__actions">
          <button type="button" className="button button--ghost" onClick={close}>{t('common.action.cancel')}</button>
          <button type="button" className={review.kind === 'delete' ? 'button schedule-card__delete' : 'button button--accent'}
            onClick={() => { close(); onConfirm(); }}>{label}</button>
        </div>
      </div>
    </div>
  );
}
