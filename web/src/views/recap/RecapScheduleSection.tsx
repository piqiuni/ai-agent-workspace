import { useEffect, useState } from 'react';
import { useT } from '../../i18n/store';
import '../../i18n/recapCatalogs';
import {
  useRecapScheduleT,
  type RecapScheduleMessageKey,
} from '../../i18n/recapScheduleCatalogs';
import type {
  RecapScheduleCadence,
  RecapScheduleRecord,
  UpdateRecapScheduleInput,
} from '../../lib/api/recapSchedule';
import type { RecapRunStatus } from '../../lib/api/recap';
import { RecapRollupScheduleControls } from './RecapRollupScheduleControls';

export interface RecapScheduleSectionProps {
  schedule: RecapScheduleRecord;
  saving?: boolean;
  message?: string | null;
  error?: string | null;
  onSave: (input: UpdateRecapScheduleInput) => void | Promise<void>;
}

function formatNextRun(nextRunAt: number | null, timeZone: string, locale: string): string | null {
  if (nextRunAt === null || !Number.isFinite(nextRunAt)) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    }).format(new Date(nextRunAt));
  } catch {
    return new Date(nextRunAt).toISOString();
  }
}

function statusKeyOf(status: RecapRunStatus): RecapScheduleMessageKey {
  if (status === 'running') return 'recap.schedule.runStatusRunning';
  if (status === 'succeeded') return 'recap.schedule.runStatusSucceeded';
  if (status === 'partial') return 'recap.schedule.runStatusPartial';
  if (status === 'failed') return 'recap.schedule.runStatusFailed';
  return 'recap.schedule.runStatusUnknown';
}

function draftFromSchedule(schedule: RecapScheduleRecord): UpdateRecapScheduleInput {
  return {
    enabled: schedule.enabled,
    cadence: schedule.cadence,
    hour: schedule.hour,
    minute: schedule.minute,
    timeZone: schedule.timeZone,
    catchUpMissed: schedule.catchUpMissed,
    weeklyEnabled: schedule.weeklyEnabled ?? false,
    weeklyWeekday: schedule.weeklyWeekday ?? 1,
    weeklyHour: schedule.weeklyHour ?? 9,
    weeklyMinute: schedule.weeklyMinute ?? 0,
    monthlyEnabled: schedule.monthlyEnabled ?? false,
    monthlyDay: schedule.monthlyDay ?? 1,
    monthlyEndOfMonth: schedule.monthlyEndOfMonth ?? false,
    monthlyHour: schedule.monthlyHour ?? 9,
    monthlyMinute: schedule.monthlyMinute ?? 0,
    yearlyEnabled: schedule.yearlyEnabled ?? false,
    yearlyMonth: schedule.yearlyMonth ?? 1,
    yearlyDay: schedule.yearlyDay ?? 1,
    yearlyHour: schedule.yearlyHour ?? 9,
    yearlyMinute: schedule.yearlyMinute ?? 0,
  };
}

export function RecapScheduleSection({
  schedule,
  saving = false,
  message = null,
  error = null,
  onSave,
}: RecapScheduleSectionProps) {
  const { locale, t } = useRecapScheduleT();
  const { t: tRecap } = useT();
  const [draft, setDraft] = useState<UpdateRecapScheduleInput>(() => draftFromSchedule(schedule));

  useEffect(() => {
    setDraft(draftFromSchedule(schedule));
  }, [schedule]);

  const formattedNext = schedule.enabled
    ? formatNextRun(schedule.nextRunAt, schedule.timeZone, locale)
    : null;

  return (
    <section
      className="recap-schedule-section"
      data-recap-schedule-section="true"
      aria-label={t('recap.schedule.title')}
    >
      <div className="recap-card-header">
        <div className="recap-meta-row">
          <h4 className="recap-card-title">{t('recap.schedule.title')}</h4>
          <span
            className={`recap-scope-badge ${
              schedule.enabled ? 'recap-scope-badge--collected' : 'recap-scope-badge--excluded'
            }`}
            data-recap-schedule-status={schedule.enabled ? 'enabled' : 'paused'}
          >
            {schedule.enabled
              ? t('recap.schedule.statusEnabled')
              : t('recap.schedule.statusPaused')}
          </span>
        </div>
        <label className="recap-scope-check">
          <input
            type="checkbox"
            data-recap-schedule-enabled="true"
            checked={draft.enabled}
            onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
          />
          <span>{t('recap.schedule.enableToggle')}</span>
        </label>
      </div>

      <div className="recap-scope-grid">
        <label className="recap-scope-field">
          <span className="recap-scope-label">{t('recap.schedule.cadenceLabel')}</span>
          <select
            className="recap-scope-input"
            data-recap-schedule-cadence="true"
            value={draft.cadence}
            onChange={(e) =>
              setDraft({ ...draft, cadence: e.target.value as RecapScheduleCadence })
            }
          >
            <option value="daily">{t('recap.schedule.cadenceDaily')}</option>
            <option value="weekdays">{t('recap.schedule.cadenceWeekdays')}</option>
          </select>
        </label>

        <label className="recap-scope-field">
          <span className="recap-scope-label">{t('recap.schedule.hourLabel')}</span>
          <input
            type="number"
            min={0}
            max={23}
            className="recap-scope-input"
            data-recap-schedule-hour="true"
            value={draft.hour}
            onChange={(e) => {
              const hour = Math.max(0, Math.min(23, Math.trunc(Number(e.target.value) || 0)));
              setDraft({ ...draft, hour });
            }}
          />
        </label>

        <label className="recap-scope-field">
          <span className="recap-scope-label">{t('recap.schedule.minuteLabel')}</span>
          <input
            type="number"
            min={0}
            max={59}
            className="recap-scope-input"
            data-recap-schedule-minute="true"
            value={draft.minute}
            onChange={(e) => {
              const minute = Math.max(0, Math.min(59, Math.trunc(Number(e.target.value) || 0)));
              setDraft({ ...draft, minute });
            }}
          />
        </label>

      </div>

      <div className="recap-schedule-meta">
        <span className="recap-scope-label">{t('recap.schedule.nextRunLabel')}</span>
        <span className="recap-scope-muted" data-recap-schedule-next-run="true">
          {formattedNext ? `${formattedNext} (${schedule.timeZone})` : t('recap.schedule.nextRunPaused')}
        </span>
        {schedule.lastPeriodKey && schedule.lastStatus ? (
          <span className="recap-scope-muted" data-recap-schedule-last-run="true">
            {t('recap.schedule.lastRunMeta', {
              period: schedule.lastPeriodKey,
              status: t(statusKeyOf(schedule.lastStatus)),
            })}
          </span>
        ) : null}
      </div>

      <details className="recap-advanced-details" data-recap-advanced-schedule="true">
        <summary className="recap-advanced-summary">{tRecap('recap.settings.advancedSchedule')}</summary>
        <label className="recap-scope-field">
          <span className="recap-scope-label">{t('recap.schedule.timeZoneLabel')}</span>
          <input
            type="text"
            className="recap-scope-input"
            data-recap-schedule-timezone="true"
            placeholder={t('recap.schedule.timeZonePlaceholder')}
            value={draft.timeZone}
            onChange={(e) => setDraft({ ...draft, timeZone: e.target.value })}
          />
          <span className="recap-scope-muted">{tRecap('recap.settings.scheduleTzInherit')}</span>
        </label>

        <label className="recap-scope-check">
          <input
            type="checkbox"
            data-recap-schedule-catchup="true"
            checked={draft.catchUpMissed}
            onChange={(e) => setDraft({ ...draft, catchUpMissed: e.target.checked })}
          />
          <span>{t('recap.schedule.catchUpToggle')}</span>
        </label>
        <span className="recap-scope-muted">{t('recap.schedule.catchUpHint')}</span>

        <RecapRollupScheduleControls
          schedule={schedule}
          draft={draft}
          onDraftChange={setDraft}
          formatStatus={(status) => t(statusKeyOf(status))}
        />
      </details>

      <div className="recap-meta-row">
        <button
          type="button"
          className="recap-btn"
          data-recap-schedule-save="true"
          disabled={saving}
          onClick={() => void onSave(draft)}
        >
          {saving ? t('recap.schedule.saving') : t('recap.schedule.save')}
        </button>
        {message ? <span className="recap-scope-muted">{message}</span> : null}
        {error ? <span className="recap-scope-error" role="alert">{error}</span> : null}
      </div>
    </section>
  );
}
