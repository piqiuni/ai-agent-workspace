import {
  useRecapRollupT,
  type RecapRollupMessageKey,
} from '../../i18n/recapRollupCatalogs';
import type { RecapRunStatus } from '../../lib/api/recap';
import type {
  RecapScheduleRecord,
  UpdateRecapScheduleInput,
} from '../../lib/api/recapSchedule';

const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const;
const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

function clampInt(raw: string, min: number, max: number, fallback: number): number {
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function formatTs(ms: number | null | undefined, timeZone: string, locale: string): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

function weekdayKey(day: number): RecapRollupMessageKey {
  return `recap.rollup.schedWeekday${day}` as RecapRollupMessageKey;
}

export interface RecapRollupScheduleControlsProps {
  schedule: RecapScheduleRecord;
  draft: UpdateRecapScheduleInput;
  onDraftChange: (next: UpdateRecapScheduleInput) => void;
  formatStatus: (status: RecapRunStatus) => string;
}

export function RecapRollupScheduleControls({
  schedule,
  draft,
  onDraftChange,
  formatStatus,
}: RecapRollupScheduleControlsProps) {
  const { locale, t } = useRecapRollupT();

  const renderMeta = (
    enabled: boolean | undefined,
    nextAt: number | null | undefined,
    lastPeriod: string | null | undefined,
    lastStatus: RecapRunStatus | null | undefined,
    testPrefix: string,
  ) => {
    const formatted = enabled ? formatTs(nextAt, schedule.timeZone, locale) : null;
    return (
      <div className="recap-schedule-meta">
        <span className="recap-scope-muted" data-recap-schedule-next={testPrefix}>
          {formatted ? t('recap.rollup.schedNext', { time: formatted }) : t('recap.rollup.schedPaused')}
        </span>
        {lastPeriod && lastStatus ? (
          <span className="recap-scope-muted">
            {t('recap.rollup.schedLast', { period: lastPeriod, status: formatStatus(lastStatus) })}
          </span>
        ) : null}
      </div>
    );
  };

  return (
    <div className="recap-rollup-schedule-group" data-recap-rollup-schedule="true">
      <div className="recap-scope-section">
        <span className="recap-scope-label">{t('recap.rollup.schedHeading')}</span>
        <span className="recap-scope-muted">{t('recap.rollup.schedHint')}</span>
      </div>

      <div className="recap-rollup-schedule-card">
        <label className="recap-scope-check">
          <input
            type="checkbox"
            data-recap-schedule-weekly-enabled="true"
            checked={Boolean(draft.weeklyEnabled)}
            onChange={(e) => onDraftChange({ ...draft, weeklyEnabled: e.target.checked })}
          />
          <span>{t('recap.rollup.schedWeeklyToggle')}</span>
        </label>
        <div className="recap-scope-grid">
          <label className="recap-scope-field">
            <span className="recap-scope-label">{t('recap.rollup.schedWeekdayLabel')}</span>
            <select
              className="recap-scope-input"
              data-recap-schedule-weekly-weekday="true"
              value={draft.weeklyWeekday ?? 1}
              onChange={(e) =>
                onDraftChange({ ...draft, weeklyWeekday: clampInt(e.target.value, 0, 6, 1) })
              }
            >
              {WEEKDAYS.map((day) => (
                <option key={day} value={day}>
                  {t(weekdayKey(day))}
                </option>
              ))}
            </select>
          </label>
          <label className="recap-scope-field">
            <span className="recap-scope-label">{t('recap.rollup.schedHourLabel')}</span>
            <input
              type="number"
              min={0}
              max={23}
              className="recap-scope-input"
              value={draft.weeklyHour ?? 9}
              onChange={(e) =>
                onDraftChange({ ...draft, weeklyHour: clampInt(e.target.value, 0, 23, 9) })
              }
            />
          </label>
          <label className="recap-scope-field">
            <span className="recap-scope-label">{t('recap.rollup.schedMinuteLabel')}</span>
            <input
              type="number"
              min={0}
              max={59}
              className="recap-scope-input"
              value={draft.weeklyMinute ?? 0}
              onChange={(e) =>
                onDraftChange({ ...draft, weeklyMinute: clampInt(e.target.value, 0, 59, 0) })
              }
            />
          </label>
        </div>
        {renderMeta(schedule.weeklyEnabled, schedule.weeklyNextRunAt, schedule.weeklyLastPeriodKey, schedule.weeklyLastStatus, 'weekly')}
      </div>

      <div className="recap-rollup-schedule-card">
        <label className="recap-scope-check">
          <input
            type="checkbox"
            data-recap-schedule-monthly-enabled="true"
            checked={Boolean(draft.monthlyEnabled)}
            onChange={(e) => onDraftChange({ ...draft, monthlyEnabled: e.target.checked })}
          />
          <span>{t('recap.rollup.schedMonthlyToggle')}</span>
        </label>
        <div className="recap-scope-grid">
          <label className="recap-scope-field">
            <span className="recap-scope-label">{t('recap.rollup.schedDayLabel')}</span>
            <input
              type="number"
              min={1}
              max={28}
              disabled={Boolean(draft.monthlyEndOfMonth)}
              className="recap-scope-input"
              data-recap-schedule-monthly-day="true"
              value={draft.monthlyDay ?? 1}
              onChange={(e) =>
                onDraftChange({ ...draft, monthlyDay: clampInt(e.target.value, 1, 28, 1) })
              }
            />
          </label>
          <label className="recap-scope-field">
            <span className="recap-scope-label">{t('recap.rollup.schedHourLabel')}</span>
            <input
              type="number"
              min={0}
              max={23}
              className="recap-scope-input"
              value={draft.monthlyHour ?? 9}
              onChange={(e) =>
                onDraftChange({ ...draft, monthlyHour: clampInt(e.target.value, 0, 23, 9) })
              }
            />
          </label>
          <label className="recap-scope-field">
            <span className="recap-scope-label">{t('recap.rollup.schedMinuteLabel')}</span>
            <input
              type="number"
              min={0}
              max={59}
              className="recap-scope-input"
              value={draft.monthlyMinute ?? 0}
              onChange={(e) =>
                onDraftChange({ ...draft, monthlyMinute: clampInt(e.target.value, 0, 59, 0) })
              }
            />
          </label>
        </div>
        <label className="recap-scope-check">
          <input
            type="checkbox"
            data-recap-schedule-monthly-eom="true"
            checked={Boolean(draft.monthlyEndOfMonth)}
            onChange={(e) => onDraftChange({ ...draft, monthlyEndOfMonth: e.target.checked })}
          />
          <span>{t('recap.rollup.schedEndOfMonth')}</span>
        </label>
        {renderMeta(schedule.monthlyEnabled, schedule.monthlyNextRunAt, schedule.monthlyLastPeriodKey, schedule.monthlyLastStatus, 'monthly')}
      </div>

      <div className="recap-rollup-schedule-card">
        <label className="recap-scope-check">
          <input
            type="checkbox"
            data-recap-schedule-yearly-enabled="true"
            checked={Boolean(draft.yearlyEnabled)}
            onChange={(e) => onDraftChange({ ...draft, yearlyEnabled: e.target.checked })}
          />
          <span>{t('recap.rollup.schedYearlyToggle')}</span>
        </label>
        <div className="recap-scope-grid">
          <label className="recap-scope-field">
            <span className="recap-scope-label">{t('recap.rollup.schedMonthLabel')}</span>
            <select
              className="recap-scope-input"
              data-recap-schedule-yearly-month="true"
              value={draft.yearlyMonth ?? 1}
              onChange={(e) =>
                onDraftChange({ ...draft, yearlyMonth: clampInt(e.target.value, 1, 12, 1) })
              }
            >
              {MONTHS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
          <label className="recap-scope-field">
            <span className="recap-scope-label">{t('recap.rollup.schedDayLabel')}</span>
            <input
              type="number"
              min={1}
              max={28}
              className="recap-scope-input"
              data-recap-schedule-yearly-day="true"
              value={draft.yearlyDay ?? 1}
              onChange={(e) =>
                onDraftChange({ ...draft, yearlyDay: clampInt(e.target.value, 1, 28, 1) })
              }
            />
          </label>
          <label className="recap-scope-field">
            <span className="recap-scope-label">{t('recap.rollup.schedHourLabel')}</span>
            <input
              type="number"
              min={0}
              max={23}
              className="recap-scope-input"
              value={draft.yearlyHour ?? 9}
              onChange={(e) =>
                onDraftChange({ ...draft, yearlyHour: clampInt(e.target.value, 0, 23, 9) })
              }
            />
          </label>
          <label className="recap-scope-field">
            <span className="recap-scope-label">{t('recap.rollup.schedMinuteLabel')}</span>
            <input
              type="number"
              min={0}
              max={59}
              className="recap-scope-input"
              value={draft.yearlyMinute ?? 0}
              onChange={(e) =>
                onDraftChange({ ...draft, yearlyMinute: clampInt(e.target.value, 0, 59, 0) })
              }
            />
          </label>
        </div>
        {renderMeta(schedule.yearlyEnabled, schedule.yearlyNextRunAt, schedule.yearlyLastPeriodKey, schedule.yearlyLastStatus, 'yearly')}
      </div>
    </div>
  );
}
