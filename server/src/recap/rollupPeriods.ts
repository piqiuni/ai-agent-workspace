import { computeDayWindow, validateCutoverHour, validateDateKey, validateTimeZone } from "./timeWindow.js";
import { RecapDomainError, type RecapTimeWindow } from "./types.js";

export type RollupPeriodKind = "weekly" | "monthly" | "yearly";
export type RollupChildPeriodKind = "daily" | "weekly" | "monthly";

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WEEK_KEY_RE = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/;
const MONTH_KEY_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const YEAR_KEY_RE = /^(\d{4})$/;

export interface IsoWeekParts {
  isoYear: number;
  week: number;
  weekKey: string;
}

export interface RollupPeriodBounds {
  periodKind: RollupPeriodKind;
  periodKey: string;
  childKind: RollupChildPeriodKind;
  startDateKey: string;
  endDateKey: string;
  allChildren: string[];
}

export function pad2(n: number): string {
  return String(Math.trunc(n)).padStart(2, "0");
}

export function addCalendarDays(dateKey: string, deltaDays: number): string {
  const valid = validateDateKey(dateKey);
  const m = DATE_KEY_RE.exec(valid)!;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays))
    .toISOString()
    .slice(0, 10);
}

/** Number of calendar days in a 1-indexed Gregorian month (leap-year aware). */
export function daysInMonth(year: number, month: number): number {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new RecapDomainError("invalid_date", `Invalid year/month: ${year}-${month}`, 400);
  }
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Compute the ISO-8601 week year, week number (1..53), and YYYY-Www key for a YYYY-MM-DD date. */
export function isoWeekOfDate(dateKey: string): IsoWeekParts {
  const valid = validateDateKey(dateKey);
  const m = DATE_KEY_RE.exec(valid)!;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  const isoDow = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - isoDow);
  const isoYear = d.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return { isoYear, week, weekKey: `${isoYear}-W${pad2(week)}` };
}

/** Return 52 or 53: Dec 28 always falls inside the final ISO-8601 week of its calendar year. */
export function isoWeeksInYear(isoYear: number): number {
  if (!Number.isInteger(isoYear) || isoYear < 1900 || isoYear > 9999) {
    throw new RecapDomainError("invalid_date", `Invalid ISO year: ${isoYear}`, 400);
  }
  return isoWeekOfDate(`${isoYear}-12-28`).week;
}

export function validateWeekKey(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new RecapDomainError("invalid_date", "weekly periodKey must use YYYY-Www", 400);
  }
  const trimmed = raw.trim();
  const match = WEEK_KEY_RE.exec(trimmed);
  if (!match) {
    throw new RecapDomainError("invalid_date", "weekly periodKey must use YYYY-Www", 400);
  }
  const isoYear = Number(match[1]);
  const week = Number(match[2]);
  const maxWeeks = isoWeeksInYear(isoYear);
  if (week > maxWeeks) {
    throw new RecapDomainError("invalid_date", `ISO year ${isoYear} only has ${maxWeeks} weeks`, 400);
  }
  return trimmed;
}

export function validateMonthKey(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new RecapDomainError("invalid_date", "monthly periodKey must use YYYY-MM", 400);
  }
  const trimmed = raw.trim();
  const match = MONTH_KEY_RE.exec(trimmed);
  if (!match) {
    throw new RecapDomainError("invalid_date", "monthly periodKey must use YYYY-MM", 400);
  }
  const year = Number(match[1]);
  if (year < 1900 || year > 9999) {
    throw new RecapDomainError("invalid_date", `Month year out of range: ${trimmed}`, 400);
  }
  return trimmed;
}

export function validateYearKey(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new RecapDomainError("invalid_date", "yearly periodKey must use YYYY", 400);
  }
  const trimmed = raw.trim();
  const match = YEAR_KEY_RE.exec(trimmed);
  if (!match) {
    throw new RecapDomainError("invalid_date", "yearly periodKey must use YYYY", 400);
  }
  const year = Number(match[1]);
  if (year < 1900 || year > 9999) {
    throw new RecapDomainError("invalid_date", `Year out of range: ${trimmed}`, 400);
  }
  return trimmed;
}

export function validateRollupPeriodKey(periodKind: RollupPeriodKind, raw: unknown): string {
  if (periodKind === "weekly") return validateWeekKey(raw);
  if (periodKind === "monthly") return validateMonthKey(raw);
  return validateYearKey(raw);
}

/** Return the Monday YYYY-MM-DD date key for an ISO-8601 week (Jan 4 is always in W01). */
export function mondayOfIsoWeek(weekKey: string): string {
  const valid = validateWeekKey(weekKey);
  const match = WEEK_KEY_RE.exec(valid)!;
  const isoYear = Number(match[1]);
  const week = Number(match[2]);
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4IsoDow = jan4.getUTCDay() || 7;
  const monday = new Date(Date.UTC(isoYear, 0, 4 - (jan4IsoDow - 1) + (week - 1) * 7));
  return monday.toISOString().slice(0, 10);
}

/** Return the 7 daily YYYY-MM-DD keys (Mon..Sun) belonging to an ISO week. */
export function datesInIsoWeek(weekKey: string): string[] {
  const monday = mondayOfIsoWeek(weekKey);
  const dates: string[] = [];
  for (let i = 0; i < 7; i += 1) {
    dates.push(addCalendarDays(monday, i));
  }
  return dates;
}

/** Return every calendar YYYY-MM-DD key inside a month (29 days for leap Feb, 28 otherwise). */
export function datesInMonth(monthKey: string): string[] {
  const valid = validateMonthKey(monthKey);
  const match = MONTH_KEY_RE.exec(valid)!;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const count = daysInMonth(year, month);
  const dates: string[] = [];
  for (let day = 1; day <= count; day += 1) {
    dates.push(`${year}-${pad2(month)}-${pad2(day)}`);
  }
  return dates;
}

/**
 * Deterministic overlapping-ISO-weeks rule for monthly rollups:
 * Walk every calendar day of YYYY-MM in ascending order, map each day to its ISO-8601 week,
 * and deduplicate while preserving chronological order. Guarantees zero calendar day gaps
 * across month/year boundaries (e.g., Dec 28-31 / Jan 1-3 and leap-year Feb 29).
 */
export function overlappingIsoWeeksForMonth(monthKey: string): string[] {
  const dates = datesInMonth(monthKey);
  const seen = new Set<string>();
  const weeks: string[] = [];
  for (const dateKey of dates) {
    const wk = isoWeekOfDate(dateKey).weekKey;
    if (!seen.has(wk)) {
      seen.add(wk);
      weeks.push(wk);
    }
  }
  return weeks;
}

export function monthsInYear(yearKey: string): string[] {
  const valid = validateYearKey(yearKey);
  const months: string[] = [];
  for (let m = 1; m <= 12; m += 1) {
    months.push(`${valid}-${pad2(m)}`);
  }
  return months;
}

export function childKindForRollup(periodKind: RollupPeriodKind): RollupChildPeriodKind {
  if (periodKind === "weekly") return "daily";
  if (periodKind === "monthly") return "weekly";
  return "monthly";
}

export function getRollupPeriodBounds(periodKind: RollupPeriodKind, rawKey: unknown): RollupPeriodBounds {
  const periodKey = validateRollupPeriodKey(periodKind, rawKey);
  if (periodKind === "weekly") {
    const allChildren = datesInIsoWeek(periodKey);
    return {
      periodKind,
      periodKey,
      childKind: "daily",
      startDateKey: allChildren[0]!,
      endDateKey: allChildren[6]!,
      allChildren,
    };
  }
  if (periodKind === "monthly") {
    const dates = datesInMonth(periodKey);
    return {
      periodKind,
      periodKey,
      childKind: "weekly",
      startDateKey: dates[0]!,
      endDateKey: dates[dates.length - 1]!,
      allChildren: overlappingIsoWeeksForMonth(periodKey),
    };
  }
  return {
    periodKind,
    periodKey,
    childKind: "monthly",
    startDateKey: `${periodKey}-01-01`,
    endDateKey: `${periodKey}-12-31`,
    allChildren: monthsInYear(periodKey),
  };
}

/** Return the first calendar YYYY-MM-DD key belonging to any daily/weekly/monthly period key. */
export function startDateOfChildPeriod(childKind: RollupChildPeriodKind, childKey: string): string {
  if (childKind === "daily") return validateDateKey(childKey);
  if (childKind === "weekly") return mondayOfIsoWeek(childKey);
  return `${validateMonthKey(childKey)}-01`;
}

/** Return true iff the child period has not yet begun relative to todayDateKey (local logical date). */
export function isChildPeriodFuture(
  childKind: RollupChildPeriodKind,
  childKey: string,
  todayDateKey: string,
): boolean {
  return startDateOfChildPeriod(childKind, childKey) > validateDateKey(todayDateKey);
}

/** Compute the DST-safe UTC [windowStartMs, windowEndMs) bounds spanning a rollup period. */
export function computeRollupWindow(
  periodKind: RollupPeriodKind,
  rawKey: unknown,
  timeZone: string,
  cutoverHour = 0,
): RecapTimeWindow {
  const bounds = getRollupPeriodBounds(periodKind, rawKey);
  const canonicalTz = validateTimeZone(timeZone);
  const validCutover = validateCutoverHour(cutoverHour);
  const startWin = computeDayWindow(bounds.startDateKey, canonicalTz, validCutover);
  const endWin = computeDayWindow(bounds.endDateKey, canonicalTz, validCutover);
  return {
    dateKey: bounds.periodKey,
    timeZone: canonicalTz,
    cutoverHour: validCutover,
    windowStartMs: startWin.windowStartMs,
    windowEndMs: endWin.windowEndMs,
    windowStartIso: startWin.windowStartIso,
    windowEndIso: endWin.windowEndIso,
    durationHours: Math.round(((endWin.windowEndMs - startWin.windowStartMs) / 3_600_000) * 100) / 100,
  };
}

export function shiftIsoWeekKey(weekKey: string, deltaWeeks: number): string {
  const monday = mondayOfIsoWeek(weekKey);
  return isoWeekOfDate(addCalendarDays(monday, deltaWeeks * 7)).weekKey;
}

export function shiftMonthKey(monthKey: string, deltaMonths: number): string {
  const valid = validateMonthKey(monthKey);
  const match = MONTH_KEY_RE.exec(valid)!;
  const total = Number(match[1]) * 12 + (Number(match[2]) - 1) + deltaMonths;
  const year = Math.floor(total / 12);
  const month = (total % 12 + 12) % 12 + 1;
  return `${year}-${pad2(month)}`;
}

export function shiftYearKey(yearKey: string, deltaYears: number): string {
  const valid = validateYearKey(yearKey);
  const next = Number(valid) + deltaYears;
  return String(Math.max(1900, Math.min(9999, next)));
}
