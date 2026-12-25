import type { DatabaseSync } from "node:sqlite";
import { redactSensitiveText } from "../sessions/redaction.js";
import {
  addCalendarDays,
  daysInMonth,
  isoWeekOfDate,
  pad2,
  shiftIsoWeekKey,
  shiftMonthKey,
  shiftYearKey,
  type RollupPeriodKind,
} from "./rollupPeriods.js";
import {
  claimRecapSchedulePeriod,
  existingClaimPeriodKeys,
  finishRecapScheduleClaim,
  updateRollupScheduleProgress,
  type RecapScheduleConfig,
  type RecapScheduleRecord,
} from "./scheduleStore.js";
import type { GenerateRollupResult } from "./rollup.js";
import { validateTimeZone } from "./timeWindow.js";

const ON_TIME_GRACE_MS = 15 * 60_000;

export interface RollupScheduleTimeHelpers {
  localParts: (epochMs: number, timeZone: string) => { dateKey: string; hour: number; minute: number; dow: number };
  resolveLocalSlotMs: (dateKey: string, hour: number, minute: number, timeZone: string) => number | null;
}

export interface RollupScheduleTickEntry {
  userId: string;
  periodKind: RollupPeriodKind;
  periodKey: string;
  trigger: "scheduled" | "catch_up";
  outcome: "succeeded" | "partial" | "failed" | "unknown" | "skipped_claimed";
  runId: string | null;
  error: string | null;
}

export function computeNextWeeklyRunAt(
  schedule: Pick<RecapScheduleConfig, "weeklyEnabled" | "weeklyWeekday" | "weeklyHour" | "weeklyMinute" | "timeZone">,
  fromMs: number,
  helpers: RollupScheduleTimeHelpers,
): number | null {
  if (!schedule.weeklyEnabled) return null;
  const tz = validateTimeZone(schedule.timeZone);
  const baseDate = helpers.localParts(fromMs, tz).dateKey;
  for (let offset = 0; offset <= 14; offset += 1) {
    const dateKey = addCalendarDays(baseDate, offset);
    const slotMs = helpers.resolveLocalSlotMs(dateKey, schedule.weeklyHour, schedule.weeklyMinute, tz);
    if (slotMs === null || slotMs <= fromMs) continue;
    if (helpers.localParts(slotMs, tz).dow === schedule.weeklyWeekday) return slotMs;
  }
  return null;
}

export function computeNextMonthlyRunAt(
  schedule: Pick<RecapScheduleConfig, "monthlyEnabled" | "monthlyDay" | "monthlyEndOfMonth" | "monthlyHour" | "monthlyMinute" | "timeZone">,
  fromMs: number,
  helpers: RollupScheduleTimeHelpers,
): number | null {
  if (!schedule.monthlyEnabled) return null;
  const tz = validateTimeZone(schedule.timeZone);
  const baseMonth = helpers.localParts(fromMs, tz).dateKey.slice(0, 7);
  for (let offset = 0; offset <= 3; offset += 1) {
    const monthKey = shiftMonthKey(baseMonth, offset);
    const year = Number(monthKey.slice(0, 4));
    const month = Number(monthKey.slice(5, 7));
    const day = schedule.monthlyEndOfMonth ? daysInMonth(year, month) : Math.min(schedule.monthlyDay, daysInMonth(year, month));
    const dateKey = `${monthKey}-${pad2(day)}`;
    const slotMs = helpers.resolveLocalSlotMs(dateKey, schedule.monthlyHour, schedule.monthlyMinute, tz);
    if (slotMs !== null && slotMs > fromMs) return slotMs;
  }
  return null;
}

export function computeNextYearlyRunAt(
  schedule: Pick<RecapScheduleConfig, "yearlyEnabled" | "yearlyMonth" | "yearlyDay" | "yearlyHour" | "yearlyMinute" | "timeZone">,
  fromMs: number,
  helpers: RollupScheduleTimeHelpers,
): number | null {
  if (!schedule.yearlyEnabled) return null;
  const tz = validateTimeZone(schedule.timeZone);
  const baseYear = Number(helpers.localParts(fromMs, tz).dateKey.slice(0, 4));
  for (let offset = 0; offset <= 2; offset += 1) {
    const year = baseYear + offset;
    const day = Math.min(schedule.yearlyDay, daysInMonth(year, schedule.yearlyMonth));
    const dateKey = `${year}-${pad2(schedule.yearlyMonth)}-${pad2(day)}`;
    const slotMs = helpers.resolveLocalSlotMs(dateKey, schedule.yearlyHour, schedule.yearlyMinute, tz);
    if (slotMs !== null && slotMs > fromMs) return slotMs;
  }
  return null;
}

function targetWeeklyPeriodKey(triggerDateKey: string, weekday: number): string {
  const wk = isoWeekOfDate(triggerDateKey).weekKey;
  return weekday === 0 ? wk : shiftIsoWeekKey(wk, -1);
}

function targetMonthlyPeriodKey(triggerDateKey: string, endOfMonth: boolean): string {
  const monthKey = triggerDateKey.slice(0, 7);
  return endOfMonth ? monthKey : shiftMonthKey(monthKey, -1);
}

function targetYearlyPeriodKey(triggerDateKey: string, yearlyMonth: number): string {
  const yearKey = triggerDateKey.slice(0, 4);
  return yearlyMonth === 12 ? yearKey : shiftYearKey(yearKey, -1);
}

export function findMissedRollupPeriodKeys(
  kind: RollupPeriodKind,
  schedule: RecapScheduleRecord,
  nowMs: number,
  database: DatabaseSync,
  helpers: RollupScheduleTimeHelpers,
): string[] {
  const tz = validateTimeZone(schedule.timeZone);
  const claimed = existingClaimPeriodKeys(schedule.userId, kind, database);
  const seen = new Set<string>();
  const out: string[] = [];

  if (kind === "weekly") {
    if (!schedule.weeklyEnabled) return [];
    const floorMs = nowMs - 28 * 86_400_000;
    const earliestMs = Math.max(schedule.weeklyNextRunAt ?? floorMs, floorMs);
    if (earliestMs > nowMs) return [];
    const startDate = helpers.localParts(earliestMs, tz).dateKey;
    const endDate = helpers.localParts(nowMs, tz).dateKey;
    for (let d = startDate; d <= endDate; d = addCalendarDays(d, 1)) {
      const slotMs = helpers.resolveLocalSlotMs(d, schedule.weeklyHour, schedule.weeklyMinute, tz);
      if (slotMs === null || slotMs < earliestMs || slotMs > nowMs) continue;
      if (helpers.localParts(slotMs, tz).dow !== schedule.weeklyWeekday) continue;
      const key = targetWeeklyPeriodKey(d, schedule.weeklyWeekday);
      if (seen.has(key) || claimed.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
    return out;
  }

  if (kind === "monthly") {
    if (!schedule.monthlyEnabled) return [];
    const floorMs = nowMs - 95 * 86_400_000;
    const earliestMs = Math.max(schedule.monthlyNextRunAt ?? floorMs, floorMs);
    if (earliestMs > nowMs) return [];
    const startMonth = helpers.localParts(earliestMs, tz).dateKey.slice(0, 7);
    const endMonth = helpers.localParts(nowMs, tz).dateKey.slice(0, 7);
    for (let m = startMonth; m <= endMonth; m = shiftMonthKey(m, 1)) {
      const year = Number(m.slice(0, 4));
      const month = Number(m.slice(5, 7));
      const day = schedule.monthlyEndOfMonth ? daysInMonth(year, month) : Math.min(schedule.monthlyDay, daysInMonth(year, month));
      const d = `${m}-${pad2(day)}`;
      const slotMs = helpers.resolveLocalSlotMs(d, schedule.monthlyHour, schedule.monthlyMinute, tz);
      if (slotMs === null || slotMs < earliestMs || slotMs > nowMs) continue;
      const key = targetMonthlyPeriodKey(d, schedule.monthlyEndOfMonth);
      if (seen.has(key) || claimed.has(key)) continue;
      seen.add(key);
      out.push(key);
    }
    return out;
  }

  if (!schedule.yearlyEnabled) return [];
  const floorMs = nowMs - 735 * 86_400_000;
  const earliestMs = Math.max(schedule.yearlyNextRunAt ?? floorMs, floorMs);
  if (earliestMs > nowMs) return [];
  const startYear = Number(helpers.localParts(earliestMs, tz).dateKey.slice(0, 4));
  const endYear = Number(helpers.localParts(nowMs, tz).dateKey.slice(0, 4));
  for (let year = startYear; year <= endYear; year += 1) {
    const day = Math.min(schedule.yearlyDay, daysInMonth(year, schedule.yearlyMonth));
    const d = `${year}-${pad2(schedule.yearlyMonth)}-${pad2(day)}`;
    const slotMs = helpers.resolveLocalSlotMs(d, schedule.yearlyHour, schedule.yearlyMinute, tz);
    if (slotMs === null || slotMs < earliestMs || slotMs > nowMs) continue;
    const key = targetYearlyPeriodKey(d, schedule.yearlyMonth);
    if (seen.has(key) || claimed.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

export async function tickRollupSchedulesForRow(
  schedule: RecapScheduleRecord,
  nowMs: number,
  database: DatabaseSync,
  helpers: RollupScheduleTimeHelpers,
  generateRollup: (
    userId: string,
    periodKind: RollupPeriodKind,
    periodKey: string,
    trigger: "scheduled" | "catch_up",
  ) => Promise<Pick<GenerateRollupResult, "outcome" | "run">>,
): Promise<RollupScheduleTickEntry[]> {
  const specs: Array<{
    kind: RollupPeriodKind;
    enabled: boolean;
    dueAt: number | null;
    nextRunAt: number | null;
  }> = [
    {
      kind: "weekly",
      enabled: schedule.weeklyEnabled,
      dueAt: schedule.weeklyNextRunAt,
      nextRunAt: computeNextWeeklyRunAt(schedule, nowMs, helpers),
    },
    {
      kind: "monthly",
      enabled: schedule.monthlyEnabled,
      dueAt: schedule.monthlyNextRunAt,
      nextRunAt: computeNextMonthlyRunAt(schedule, nowMs, helpers),
    },
    {
      kind: "yearly",
      enabled: schedule.yearlyEnabled,
      dueAt: schedule.yearlyNextRunAt,
      nextRunAt: computeNextYearlyRunAt(schedule, nowMs, helpers),
    },
  ];

  const results: RollupScheduleTickEntry[] = [];
  for (const spec of specs) {
    if (!spec.enabled || spec.dueAt === null || spec.dueAt > nowMs) continue;
    const missedKeys = findMissedRollupPeriodKeys(spec.kind, schedule, nowMs, database, helpers);
    if (missedKeys.length === 0) {
      updateRollupScheduleProgress(schedule.userId, spec.kind, { nextRunAt: spec.nextRunAt, nowMs }, database);
      continue;
    }
    const isOnTime = missedKeys.length === 1 && nowMs - spec.dueAt <= ON_TIME_GRACE_MS;
    if (!schedule.catchUpMissed && !isOnTime) {
      updateRollupScheduleProgress(schedule.userId, spec.kind, { nextRunAt: spec.nextRunAt, nowMs }, database);
      continue;
    }
    updateRollupScheduleProgress(schedule.userId, spec.kind, { nextRunAt: spec.nextRunAt, nowMs }, database);

    for (let i = 0; i < missedKeys.length; i += 1) {
      const periodKey = missedKeys[i]!;
      const trigger: "scheduled" | "catch_up" =
        i === missedKeys.length - 1 && isOnTime ? "scheduled" : "catch_up";

      if (!claimRecapSchedulePeriod(schedule.userId, spec.kind, periodKey, trigger, database, nowMs)) {
        results.push({
          userId: schedule.userId, periodKind: spec.kind, periodKey,
          trigger, outcome: "skipped_claimed", runId: null, error: null,
        });
        continue;
      }

      updateRollupScheduleProgress(
        schedule.userId, spec.kind,
        { nextRunAt: spec.nextRunAt, lastRunAt: nowMs, lastPeriodKey: periodKey, lastStatus: "running", nowMs },
        database,
      );

      try {
        const res = await generateRollup(schedule.userId, spec.kind, periodKey, trigger);
        finishRecapScheduleClaim(
          schedule.userId, spec.kind, periodKey,
          { status: res.outcome, runId: res.run.id, error: res.run.error, finishedAt: nowMs },
          database,
        );
        updateRollupScheduleProgress(
          schedule.userId, spec.kind,
          { nextRunAt: spec.nextRunAt, lastRunAt: nowMs, lastPeriodKey: periodKey, lastStatus: res.outcome, nowMs },
          database,
        );
        results.push({
          userId: schedule.userId, periodKind: spec.kind, periodKey,
          trigger, outcome: res.outcome, runId: res.run.id, error: res.run.error,
        });
      } catch (error) {
        const message = redactSensitiveText(error instanceof Error ? error.message : "Scheduled rollup failed", 400);
        const status: "failed" | "unknown" = /timed?\s*out|disconnect|offline|unknown|interrupted/i.test(message)
          ? "unknown"
          : "failed";
        finishRecapScheduleClaim(
          schedule.userId, spec.kind, periodKey,
          { status, error: message, finishedAt: nowMs },
          database,
        );
        updateRollupScheduleProgress(
          schedule.userId, spec.kind,
          { nextRunAt: spec.nextRunAt, lastRunAt: nowMs, lastPeriodKey: periodKey, lastStatus: status, nowMs },
          database,
        );
        results.push({
          userId: schedule.userId, periodKind: spec.kind, periodKey,
          trigger, outcome: status, runId: null, error: message,
        });
      }
    }
  }
  return results;
}
