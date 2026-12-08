import * as React from 'react';
import { useEffect, useState } from 'react';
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
  saving: boolean;
  error: string;
  onClose: () => void;
  onSave: (payload: CreateScheduledTaskRequest, editId?: string) => Promise<void>;
}

export function ScheduleEditorDialog({
  open,
  hosts,
  initial,
  saving,
  error,
  onClose,
  onSave,
}: ScheduleEditorDialogProps) {
  const { t } = useT();
  const [name, setName] = useState('');
  const [hostId, setHostId] = useState('');
  const [provider, setProvider] = useState<ProviderId>('codex');
  const [cwd, setCwd] = useState('');
  const [prompt, setPrompt] = useState('');
  const [scheduleKind, setScheduleKind] = useState<ScheduleKind>('cron');
  const [scheduleExpr, setScheduleExpr] = useState('0 9 * * *');
  const [timezone, setTimezone] = useState('local');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [enabled, setEnabled] = useState(true);

  useEffect(() => {
    if (!open) return;
    if (initial) {
      setName(initial.name);
      setHostId(initial.hostId);
      setProvider(initial.provider);
      setCwd(initial.cwd);
      setPrompt(initial.prompt);
      setScheduleKind(initial.scheduleKind);
      setScheduleExpr(initial.scheduleExpr);
      setTimezone(initial.timezone || 'local');
      setModel(initial.model ?? '');
      setEffort(initial.effort ?? '');
      setEnabled(initial.enabled);
    } else {
      const defaultHost = hosts.find((h) => h.enabled !== false) ?? hosts[0];
      setName('');
      setHostId(defaultHost?.id ?? '');
      setProvider('codex');
      setCwd('');
      setPrompt('');
      setScheduleKind('cron');
      setScheduleExpr('0 9 * * *');
      setTimezone('local');
      setModel('');
      setEffort('');
      setEnabled(true);
    }
  }, [open, initial, hosts]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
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
    <div className="modal-scrim schedules-modal-scrim" role="presentation" onClick={onClose}>
      <div
        className="modal-card schedules-editor-modal"
        role="dialog"
        aria-modal="true"
        aria-label={initial ? t('schedules.editor.editTitle') : t('schedules.editor.createTitle')}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="schedules-editor__head">
          <h3>{initial ? t('schedules.editor.editTitle') : t('schedules.editor.createTitle')}</h3>
          <button
            type="button"
            className="button button--ghost button--small"
            aria-label={t('common.action.close')}
            onClick={onClose}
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
                onChange={(e) => setName(e.target.value)}
              />
            </label>

            <label className="schedules-editor__field">
              <span>{t('schedules.field.host')}</span>
              <select value={hostId} required onChange={(e) => setHostId(e.target.value)}>
                {hosts.map((host) => (
                  <option key={host.id} value={host.id}>
                    {host.name} ({host.kind})
                  </option>
                ))}
              </select>
            </label>

            <label className="schedules-editor__field">
              <span>{t('schedules.field.provider')}</span>
              <select value={provider} onChange={(e) => setProvider(e.target.value as ProviderId)}>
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
                onChange={(e) => setTimezone(e.target.value)}
              />
            </label>
          </div>

          <label className="schedules-editor__field">
            <span>{t('schedules.field.cwd')}</span>
            <input
              type="text"
              value={cwd}
              placeholder={t('schedules.field.cwdPlaceholder')}
              onChange={(e) => setCwd(e.target.value)}
            />
          </label>

          <div className="schedules-editor__presets">
            <span className="schedules-editor__presets-label">{t('schedules.field.presets')}</span>
            {PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="button button--ghost button--small"
                onClick={() => {
                  setScheduleKind(preset.kind);
                  setScheduleExpr(preset.expr);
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
                onChange={(e) => setScheduleKind(e.target.value as ScheduleKind)}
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
                onChange={(e) => setScheduleExpr(e.target.value)}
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
                onChange={(e) => setModel(e.target.value)}
              />
            </label>

            <label className="schedules-editor__field">
              <span>{t('schedules.field.effort')}</span>
              <input
                type="text"
                value={effort}
                placeholder={t('schedules.field.effortPlaceholder')}
                onChange={(e) => setEffort(e.target.value)}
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
              onChange={(e) => setPrompt(e.target.value)}
            />
          </label>

          <label className="schedules-editor__check">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            <span>{t('schedules.field.enabled')}</span>
          </label>

          {error ? (
            <div className="schedules-error" role="alert">
              {error}
            </div>
          ) : null}

          <div className="schedules-editor__actions">
            <button type="button" className="button button--ghost" onClick={onClose}>
              {t('common.action.cancel')}
            </button>
            <button type="submit" className="button button--accent" disabled={saving}>
              {saving ? <Spinner size={12} /> : null}
              <span>{t('schedules.editor.save')}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
