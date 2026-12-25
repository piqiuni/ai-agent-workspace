import type { DatabaseSync } from "node:sqlite";
import { db as coreDb } from "../db/core.js";
import { redactSensitiveText } from "../sessions/redaction.js";
import { generateRollupRecap, type GenerateRollupResult } from "./rollup.js";
import type { RollupPeriodKind } from "./rollupPeriods.js";
import {
  computeNextMonthlyRunAt,
  computeNextWeeklyRunAt,
  computeNextYearlyRunAt,
  tickRollupSchedulesForRow,
  type RollupScheduleTimeHelpers,
} from "./rollupSchedule.js";
import {
  claimRecapSchedulePeriod,
  ensureRecapScheduleSchema,
  existingClaimPeriodKeys,
  finishRecapScheduleClaim,
  getRecapSchedule,
  normalizeScheduleInput,
  recoverInterruptedRecapClaims,
  rowToSchedule,
  updateScheduleProgress,
  upsertRecapSchedule,
  type RecapScheduleCadence,
  type RecapScheduleConfig,
  type RecapScheduleRecord,
} from "./scheduleStore.js";
import {
  generateDailyRecap,
  type GenerateDailyRecapResult,
  type RecapServiceDeps,
} from "./service.js";
import { getRecapSettings, type RecapPeriodKind } from "./store.js";
import { formatLocalDateKey, validateTimeZone } from "./timeWindow.js";
import { RecapDomainError } from "./types.js";

export * from "./scheduleStore.js";

export interface RecapScheduleTickResult {
  userId: string;
  periodKind: RecapPeriodKind;
  periodKey: string;
  trigger: "scheduled" | "catch_up";
  outcome: "succeeded" | "partial" | "failed" | "unknown" | "skipped_claimed";
  runId: string | null;
  error: string | null;
}

export interface TickRecapSchedulerOptions {
  nowMs?: number;
  userId?: string;
  database?: DatabaseSync;
  maxDays?: number;
  onStartupRecovery?: boolean;
  serviceDeps?: RecapServiceDeps;
  generateFn?: (userId: string, periodKey: string, trigger: "scheduled" | "catch_up") => Promise<GenerateDailyRecapResult>;
  generateRollupFn?: (
    userId: string,
    periodKind: RollupPeriodKind,
    periodKey: string,
    trigger: "scheduled" | "catch_up",
  ) => Promise<Pick<GenerateRollupResult, "outcome" | "run">>;
}

const MAX_CATCH_UP_DAYS = 7;
const ON_TIME_GRACE_MS = 15 * 60_000;
const SCHEDULER_POLL_INTERVAL_MS = 30_000;
const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};
const TZ_FMT_CACHE = new Map<string, Intl.DateTimeFormat>();

let pollTimer: NodeJS.Timeout | null = null;
let tickBusy = false;

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = TZ_FMT_CACHE.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      calendar: "iso8601",
      numberingSystem: "latn",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    });
    TZ_FMT_CACHE.set(timeZone, fmt);
  }
  return fmt;
}

function localParts(epochMs: number, fmt: Intl.DateTimeFormat): {
  dateKey: string; hour: number; minute: number; dow: number;
} {
  let year = "1970";
  let month = "01";
  let day = "01";
  let hour = 0;
  let minute = 0;
  let dow = 0;
  for (const part of fmt.formatToParts(new Date(epochMs))) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "weekday") dow = WEEKDAY_MAP[part.value] ?? 0;
  }
  return { dateKey: `${year}-${month}-${day}`, hour, minute, dow };
}

function addCalendarDays(dateKey: string, delta: number): string {
  const m = DATE_KEY_RE.exec(dateKey);
  if (!m) throw new RecapDomainError("invalid_date", "Invalid date key", 400);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + delta))
    .toISOString()
    .slice(0, 10);
}

function isAllowedWeekday(cadence: RecapScheduleCadence, dow: number): boolean {
  return cadence === "daily" || (dow >= 1 && dow <= 5);
}

/**
 * Resolve local calendar dateKey + (hour, minute) in an IANA TZ to the earliest UTC minute >= target.
 * Handles DST spring-forward gaps (first existing minute after gap) and fall-back overlaps (first occurrence).
 */
function resolveLocalSlotMs(dateKey: string, hour: number, minute: number, timeZone: string): number | null {
  const fmt = getFormatter(timeZone);
  const nominalUtc = Date.parse(`${dateKey}T00:00:00Z`);
  let low = Math.floor((nominalUtc - 24 * 3_600_000) / 60_000) * 60_000;
  let high = Math.ceil((nominalUtc + 24 * 3_600_000) / 60_000) * 60_000;
  while (high - low > 60_000) {
    const mid = Math.floor((low + high) / 120_000) * 60_000;
    if (localParts(mid, fmt).dateKey < dateKey) low = mid;
    else high = mid;
  }
  const dayStartMs = high;
  const startParts = localParts(dayStartMs, fmt);
  if (startParts.dateKey !== dateKey) return null;

  const targetMinutes = hour * 60 + minute;
  const startMinutes = startParts.hour * 60 + startParts.minute;
  // Back off 120 minutes to avoid overshooting across any DST shift inside the day.
  let cursor = dayStartMs + Math.max(0, targetMinutes - startMinutes - 120) * 60_000;
  for (let i = 0; i < 30 * 60; i += 1) {
    const p = localParts(cursor, fmt);
    if (p.dateKey > dateKey) return null;
    if (p.dateKey === dateKey && p.hour * 60 + p.minute >= targetMinutes) return cursor;
    cursor += 60_000;
  }
  return null;
}

export function computeNextDailyRunAt(
  schedule: Pick<RecapScheduleConfig, "enabled" | "cadence" | "hour" | "minute" | "timeZone">,
  fromMs = Date.now(),
): number | null {
  if (!schedule.enabled) return null;
  const tz = validateTimeZone(schedule.timeZone);
  const fmt = getFormatter(tz);
  const baseDate = localParts(fromMs, fmt).dateKey;
  for (let offset = 0; offset <= 14; offset += 1) {
    const dateKey = addCalendarDays(baseDate, offset);
    const slotMs = resolveLocalSlotMs(dateKey, schedule.hour, schedule.minute, tz);
    if (slotMs === null || slotMs <= fromMs) continue;
    if (isAllowedWeekday(schedule.cadence, localParts(slotMs, fmt).dow)) return slotMs;
  }
  return null;
}

const TIME_HELPERS: RollupScheduleTimeHelpers = {
  localParts: (epochMs, timeZone) => localParts(epochMs, getFormatter(timeZone)),
  resolveLocalSlotMs,
};

export function saveRecapSchedule(
  userId: string,
  raw: unknown,
  database: DatabaseSync = coreDb,
  nowMs = Date.now(),
): RecapScheduleRecord {
  ensureRecapScheduleSchema(database);
  const current = getRecapSchedule(userId, database);
  const next = normalizeScheduleInput(raw, current);
  const nextRunAt = computeNextDailyRunAt(next, nowMs);
  const rollupNextRuns = {
    weekly: computeNextWeeklyRunAt(next, nowMs, TIME_HELPERS),
    monthly: computeNextMonthlyRunAt(next, nowMs, TIME_HELPERS),
    yearly: computeNextYearlyRunAt(next, nowMs, TIME_HELPERS),
  };
  return upsertRecapSchedule(userId, next, nextRunAt, database, nowMs, rollupNextRuns);
}

/** Return missed completed logical daily periodKeys (ascending, bounded to maxDays, deduplicated, excluding existing claims). */
export function findMissedDailyPeriodKeys(
  schedule: RecapScheduleRecord,
  nowMs: number,
  options: { maxDays?: number; cutoverHour?: number; database?: DatabaseSync } = {},
): string[] {
  if (!schedule.enabled) return [];
  const database = options.database ?? coreDb;
  ensureRecapScheduleSchema(database);
  const maxDays = Math.min(Math.max(Math.trunc(options.maxDays ?? MAX_CATCH_UP_DAYS), 1), 30);
  const tz = validateTimeZone(schedule.timeZone);
  const cutoverHour = options.cutoverHour ?? getRecapSettings(schedule.userId, database).cutoverHour;
  const fmt = getFormatter(tz);
  const floorMs = nowMs - maxDays * 86_400_000;
  const earliestMs = Math.max(schedule.nextRunAt ?? floorMs, floorMs);
  if (earliestMs > nowMs) return [];

  const claimed = existingClaimPeriodKeys(schedule.userId, "daily", database);
  const seen = new Set<string>();
  const startDate = localParts(earliestMs, fmt).dateKey;
  const endDate = localParts(nowMs, fmt).dateKey;
  const results: string[] = [];

  for (let dateKey = startDate; dateKey <= endDate; dateKey = addCalendarDays(dateKey, 1)) {
    const slotMs = resolveLocalSlotMs(dateKey, schedule.hour, schedule.minute, tz);
    if (slotMs === null || slotMs < earliestMs || slotMs > nowMs) continue;
    if (!isAllowedWeekday(schedule.cadence, localParts(slotMs, fmt).dow)) continue;
    const periodKey = formatLocalDateKey(slotMs, tz, cutoverHour);
    if (seen.has(periodKey) || claimed.has(periodKey)) continue;
    seen.add(periodKey);
    results.push(periodKey);
  }
  return results;
}

export async function tickRecapScheduler(
  options: TickRecapSchedulerOptions = {},
): Promise<RecapScheduleTickResult[]> {
  const database = options.database ?? coreDb;
  const nowMs = options.nowMs ?? Date.now();
  ensureRecapScheduleSchema(database);
  if (options.onStartupRecovery) {
    recoverInterruptedRecapClaims(database, nowMs);
  }

  const dueClause = `(
    (enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?) OR
    (weekly_enabled = 1 AND weekly_next_run_at IS NOT NULL AND weekly_next_run_at <= ?) OR
    (monthly_enabled = 1 AND monthly_next_run_at IS NOT NULL AND monthly_next_run_at <= ?) OR
    (yearly_enabled = 1 AND yearly_next_run_at IS NOT NULL AND yearly_next_run_at <= ?)
  )`;
  const rows = options.userId
    ? (database
        .prepare(`SELECT * FROM recap_schedules WHERE user_id = ? AND ${dueClause}`)
        .all(options.userId, nowMs, nowMs, nowMs, nowMs) as Array<Record<string, unknown>>)
    : (database
        .prepare(`SELECT * FROM recap_schedules WHERE ${dueClause}`)
        .all(nowMs, nowMs, nowMs, nowMs) as Array<Record<string, unknown>>);

  const generate = options.generateFn ?? ((uid: string, periodKey: string) =>
    generateDailyRecap(uid, periodKey, {}, { ...options.serviceDeps, database, now: () => nowMs }));
  const generateRollup = options.generateRollupFn ?? ((uid: string, kind: RollupPeriodKind, periodKey: string) =>
    generateRollupRecap(uid, kind, periodKey, { missingStrategy: "disclose_gaps" }, { ...options.serviceDeps, database, now: () => nowMs }));

  const results: RecapScheduleTickResult[] = [];
  for (const row of rows) {
    const schedule = rowToSchedule(row);
    const rollupResults = await tickRollupSchedulesForRow(schedule, nowMs, database, TIME_HELPERS, generateRollup);
    results.push(...rollupResults);
    if (!schedule.enabled || schedule.nextRunAt === null || schedule.nextRunAt > nowMs) continue;

    const nextRunAt = computeNextDailyRunAt(schedule, nowMs);
    const missedKeys = findMissedDailyPeriodKeys(schedule, nowMs, {
      maxDays: options.maxDays,
      database,
    });

    if (missedKeys.length === 0) {
      updateScheduleProgress(schedule.userId, { nextRunAt, nowMs }, database);
      continue;
    }

    const isOnTime =
      schedule.nextRunAt !== null &&
      missedKeys.length === 1 &&
      nowMs - schedule.nextRunAt <= ON_TIME_GRACE_MS;

    if (!schedule.catchUpMissed && !isOnTime) {
      updateScheduleProgress(schedule.userId, { nextRunAt, nowMs }, database);
      continue;
    }

    // Advance nextRunAt up front so overlapping ticks cannot re-enter the same missed window.
    updateScheduleProgress(schedule.userId, { nextRunAt, nowMs }, database);

    for (let i = 0; i < missedKeys.length; i += 1) {
      const periodKey = missedKeys[i]!;
      const trigger: "scheduled" | "catch_up" =
        i === missedKeys.length - 1 && isOnTime ? "scheduled" : "catch_up";

      if (!claimRecapSchedulePeriod(schedule.userId, "daily", periodKey, trigger, database, nowMs)) {
        results.push({
          userId: schedule.userId, periodKind: "daily", periodKey,
          trigger, outcome: "skipped_claimed", runId: null, error: null,
        });
        continue;
      }

      updateScheduleProgress(
        schedule.userId,
        { nextRunAt, lastRunAt: nowMs, lastPeriodKey: periodKey, lastStatus: "running", nowMs },
        database,
      );

      try {
        const res = await generate(schedule.userId, periodKey, trigger);
        finishRecapScheduleClaim(
          schedule.userId, "daily", periodKey,
          { status: res.outcome, runId: res.run.id, error: res.run.error, finishedAt: nowMs },
          database,
        );
        updateScheduleProgress(
          schedule.userId,
          { nextRunAt, lastRunAt: nowMs, lastPeriodKey: periodKey, lastStatus: res.outcome, nowMs },
          database,
        );
        results.push({
          userId: schedule.userId, periodKind: "daily", periodKey,
          trigger, outcome: res.outcome, runId: res.run.id, error: res.run.error,
        });
      } catch (error) {
        const message = redactSensitiveText(error instanceof Error ? error.message : "Scheduled recap failed", 400);
        const status: "failed" | "unknown" = /timed?\s*out|disconnect|offline|unknown|interrupted/i.test(message)
          ? "unknown"
          : "failed";
        finishRecapScheduleClaim(
          schedule.userId, "daily", periodKey,
          { status, error: message, finishedAt: nowMs },
          database,
        );
        updateScheduleProgress(
          schedule.userId,
          { nextRunAt, lastRunAt: nowMs, lastPeriodKey: periodKey, lastStatus: status, nowMs },
          database,
        );
        results.push({
          userId: schedule.userId, periodKind: "daily", periodKey,
          trigger, outcome: status, runId: null, error: message,
        });
      }
    }
  }
  return results;
}

export function isRecapSchedulerActive(): boolean {
  return pollTimer !== null;
}

export function startRecapScheduler(options: TickRecapSchedulerOptions = {}): void {
  if (pollTimer) return;
  if (process.env.NODE_ENV === "test" || process.env.SOVREL_DISABLE_SCHEDULER === "1") {
    return;
  }
  pollTimer = setInterval(() => {
    if (tickBusy) return;
    tickBusy = true;
    void tickRecapScheduler(options).finally(() => {
      tickBusy = false;
    });
  }, SCHEDULER_POLL_INTERVAL_MS);
  pollTimer.unref?.();
}

export function stopRecapScheduler(): void {
  if (!pollTimer) return;
  clearInterval(pollTimer);
  pollTimer = null;
}
