import * as React from 'react';
import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import {
  type CreateScheduledTaskRequest,
  type Host,
  type ProviderId,
  type ScheduleKind,
  type ScheduledTaskRecord,
} from '../../lib/api';
import { useT } from '../../i18n/store';
import { Spinner } from '../../components/ui';
import { useDialogFocus } from '../../lib/dialogFocus';
import { isImeComposing } from '../../lib/shortcuts';
import { SCHEDULE_STARTER_TEMPLATES } from './scheduleTemplates';

const PRESETS: ReadonlyArray<{
  id: string;
  labelKey:
    | 'schedules.preset.every30m'
    | 'schedules.preset.daily9'
    | 'schedules.preset.weekdays9'
    | 'schedules.preset.weeklyMon9';
  kind: ScheduleKind;
  expr: string;
}> = [
  { id: '30m', labelKey: 'schedules.preset.every30m', kind: 'interval', expr: 'every 30m' },
  { id: 'd9', labelKey: 'schedules.preset.daily9', kind: 'cron', expr: '0 9 * * *' },
  {
    id: 'w9',
    labelKey: 'schedules.preset.weekdays9',
    kind: 'rrule',
    expr: 'RRULE:FREQ=WEEKLY;BYHOUR=9;BYMINUTE=0;BYDAY=MO,TU,WE,TH,FR',
  },
  { id: 'm9', labelKey: 'schedules.preset.weeklyMon9', kind: 'cron', expr: '0 9 * * 1' },
];

export interface ScheduleEditorDialogProps {
  open: boolean;
  hosts: Host[];
  initial: ScheduledTaskRecord | null;
  prefill?: Partial<CreateScheduledTaskRequest> | null;
  saving: boolean;
  error: string;
  onClose: () => void;
  onSave: (payload: CreateScheduledTaskRequest, editId?: string) => Promise<void>;
}

export function ScheduleEditorDialog(props: ScheduleEditorDialogProps) {
  if (!props.open) return null;
  const key = props.initial?.id ?? `create:${props.prefill?.name ?? ''}`;
  return <ScheduleEditor key={key} {...props} />;
}

function ScheduleEditor({
  hosts,
  initial,
  prefill = null,
  saving,
  error,
  onClose,
  onSave,
}: ScheduleEditorDialogProps) {
  const { t } = useT();
  const [original] = useState(() => ({
    name: initial?.name ?? prefill?.name ?? '',
    hostId: initial?.hostId ?? prefill?.hostId ?? hosts.find(host => host.enabled !== false)?.id ?? '',
    provider: initial?.provider ?? prefill?.provider ?? 'codex',
    cwd: initial?.cwd ?? prefill?.cwd ?? '',
    prompt: initial?.prompt ?? prefill?.prompt ?? '',
    scheduleKind: initial?.scheduleKind ?? prefill?.scheduleKind ?? 'cron',
    scheduleExpr: initial?.scheduleExpr ?? prefill?.scheduleExpr ?? '0 9 * * *',
    timezone: initial?.timezone || prefill?.timezone || 'local',
    model: initial?.model ?? prefill?.model ?? '',
    effort: initial?.effort ?? prefill?.effort ?? '',
    enabled: initial?.enabled ?? prefill?.enabled ?? true,
  }));
  const [draft, setDraft] = useState(original);
  const { name, hostId, provider, cwd, prompt, scheduleKind, scheduleExpr, timezone, model, effort, enabled } = draft;
  const dirty = (Object.keys(original) as (keyof typeof original)[])
    .some(key => original[key] !== draft[key]);
  const host = hosts.find(item => item.id === hostId);
  const unavailable = !host || host.enabled === false;
  const [confirming, setConfirming] = useState(false);
  const { dialogRef, close, onKeyDown } = useDialogFocus<HTMLDivElement>(onClose, 'input');
  const keepButton = useRef<HTMLButtonElement>(null);
  const discardButton = useRef<HTMLButtonElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (saving) dialogRef.current?.focus({ preventScroll: true });
    else if (confirming) keepButton.current?.focus();
    else if (previousFocus.current) previousFocus.current.focus();
    else if (document.activeElement === dialogRef.current) dialogRef.current?.querySelector('textarea')?.focus();
  }, [confirming, saving, dialogRef]);

  const requestClose = () => {
    if (saving) return;
    if (confirming) return setConfirming(false);
    if (!dirty) return close();
    previousFocus.current = document.activeElement instanceof HTMLElement && dialogRef.current?.contains(document.activeElement)
      ? document.activeElement : dialogRef.current?.querySelector('input') ?? null;
    setConfirming(true);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving || confirming || unavailable) return;
    await onSave(
      {
        name,
        hostId,
        provider,
        cwd,
        prompt,
        scheduleKind,
        scheduleExpr,
        timezone,
        model: model.trim() || null,
        effort: effort.trim() || null,
        enabled,
      },
      initial?.id,
    );
  };

  return (
    <div className="modal-scrim schedules-modal-scrim" role="presentation" onClick={requestClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="modal-card schedules-editor-modal"
        role={confirming ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-busy={saving}
        aria-label={confirming ? t('schedules.editor.discardTitle')
          : initial ? t('schedules.editor.editTitle') : t('schedules.editor.createTitle')}
        onKeyDown={(event) => {
          if (isImeComposing(event)) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            requestClose();
          } else if (event.key === 'Tab') {
            if (saving) event.preventDefault();
            else if (confirming) {
              event.preventDefault();
              (event.target === keepButton.current ? discardButton : keepButton).current?.focus();
            } else onKeyDown(event);
          }
        }}
        onClick={(event) => event.stopPropagation()}
      >
        {confirming && (
          <div className="schedules-editor__form">
            <h3>{t('schedules.editor.discardTitle')}</h3>
            <div className="schedules-editor__actions">
              <button type="button" ref={keepButton} className="button button--accent" onClick={requestClose}>
                {t('schedules.editor.keepEditing')}
              </button>
              <button type="button" ref={discardButton} className="button button--ghost" disabled={saving} onClick={close}>
                {t('schedules.editor.discard')}
              </button>
            </div>
          </div>
        )}
        <div hidden={confirming} inert={confirming || saving}>
        <div className="schedules-editor__head">
          <h3>{initial ? t('schedules.editor.editTitle') : t('schedules.editor.createTitle')}</h3>
          <button
            type="button"
            className="button button--ghost button--small"
            aria-label={t('common.action.close')}
            onClick={requestClose}
            disabled={saving}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <form className="schedules-editor__form" onSubmit={(event) => void submit(event)}>
          <div className="schedules-editor__grid">
            <label className="schedules-editor__field">
              <span>{t('schedules.field.name')}</span>
              <input
                type="text"
                required
                value={name}
                placeholder={t('schedules.field.namePlaceholder')}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>

            <label className="schedules-editor__field">
              <span>{t('schedules.field.host')}</span>
              <select value={hostId} required aria-invalid={unavailable}
                onChange={(e) => setDraft({ ...draft, hostId: e.target.value })}>
                {!host && <option value={hostId} disabled>{hostId || t('schedules.field.host')}</option>}
                {hosts.map((item) => (
                  <option key={item.id} value={item.id} disabled={item.enabled === false}>
                    {item.name} ({item.kind})
                  </option>
                ))}
              </select>
            </label>

            <label className="schedules-editor__field">
              <span>{t('schedules.field.provider')}</span>
              <select value={provider} onChange={(e) => setDraft({ ...draft, provider: e.target.value as ProviderId })}>
                <option value="codex">Codex</option>
                <option value="agy">AGY</option>
                <option value="claude-code">Claude Code</option>
              </select>
            </label>

            <label className="schedules-editor__field">
              <span>{t('schedules.field.timezone')}</span>
              <input
                type="text"
                value={timezone}
                placeholder={t('schedules.field.timezonePlaceholder')}
                onChange={(e) => setDraft({ ...draft, timezone: e.target.value })}
              />
            </label>
          </div>
          {unavailable && <div className="schedules-error" role="alert">{t('schedules.editor.hostUnavailable')}</div>}

          <label className="schedules-editor__field">
            <span>{t('schedules.field.cwd')}</span>
            <input
              type="text"
              value={cwd}
              placeholder={t('schedules.field.cwdPlaceholder')}
              onChange={(e) => setDraft({ ...draft, cwd: e.target.value })}
            />
          </label>

          {!initial ? (
            <div className="schedules-editor__presets" data-testid="schedule-editor-templates">
              <span className="schedules-editor__presets-label">{t('schedules.tpl.heading')}</span>
              {SCHEDULE_STARTER_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  className="button button--ghost button--small"
                  onClick={() =>
                    setDraft({
                      ...draft,
                      name: t(tpl.nameKey),
                      provider: tpl.provider,
                      scheduleKind: tpl.kind,
                      scheduleExpr: tpl.expr,
                      prompt: t(tpl.promptKey),
                    })
                  }
                >
                  {t(tpl.nameKey)}
                </button>
              ))}
            </div>
          ) : null}

          <div className="schedules-editor__presets">
            <span className="schedules-editor__presets-label">{t('schedules.field.presets')}</span>
            {PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="button button--ghost button--small"
                onClick={() => {
                  setDraft({ ...draft, scheduleKind: preset.kind, scheduleExpr: preset.expr });
                }}
              >
                {t(preset.labelKey)}
              </button>
            ))}
          </div>

          <div className="schedules-editor__grid">
            <label className="schedules-editor__field">
              <span>{t('schedules.field.kind')}</span>
              <select
                value={scheduleKind}
                onChange={(e) => setDraft({ ...draft, scheduleKind: e.target.value as ScheduleKind })}
              >
                <option value="cron">{t('schedules.kind.cron')}</option>
                <option value="rrule">{t('schedules.kind.rrule')}</option>
                <option value="interval">{t('schedules.kind.interval')}</option>
              </select>
            </label>

            <label className="schedules-editor__field schedules-editor__field--wide">
              <span>{t('schedules.field.expr')}</span>
              <input
                type="text"
                required
                value={scheduleExpr}
                placeholder={t('schedules.field.exprPlaceholder')}
                onChange={(e) => setDraft({ ...draft, scheduleExpr: e.target.value })}
              />
            </label>
          </div>

          <div className="schedules-editor__grid">
            <label className="schedules-editor__field">
              <span>{t('schedules.field.model')}</span>
              <input
                type="text"
                value={model}
                placeholder={t('schedules.field.optional')}
                onChange={(e) => setDraft({ ...draft, model: e.target.value })}
              />
            </label>

            <label className="schedules-editor__field">
              <span>{t('schedules.field.effort')}</span>
              <input
                type="text"
                value={effort}
                placeholder={t('schedules.field.effortPlaceholder')}
                onChange={(e) => setDraft({ ...draft, effort: e.target.value })}
              />
            </label>
          </div>

          <label className="schedules-editor__field">
            <span>{t('schedules.field.prompt')}</span>
            <textarea
              required
              rows={4}
              value={prompt}
              placeholder={t('schedules.field.promptPlaceholder')}
              onChange={(e) => setDraft({ ...draft, prompt: e.target.value })}
            />
          </label>

          <label className="schedules-editor__check">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
            />
            <span>{t('schedules.field.enabled')}</span>
          </label>

          {error ? (
            <div className="schedules-error" role="alert">
              {error}
            </div>
          ) : null}

          <div className="schedules-editor__actions">
            <button type="button" className="button button--ghost" disabled={saving} onClick={requestClose}>
              {t('common.action.cancel')}
            </button>
            <button type="submit" className="button button--accent" disabled={saving || unavailable}>
              {saving ? <Spinner size={12} /> : null}
              <span>{t('schedules.editor.save')}</span>
            </button>
          </div>
        </form>
        </div>
      </div>
    </div>
  );
}
