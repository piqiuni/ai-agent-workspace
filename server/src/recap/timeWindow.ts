import { RecapDomainError, type RecapTimeWindow } from "./types.js";

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getDateTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = FORMATTER_CACHE.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      calendar: "iso8601",
      numberingSystem: "latn",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    FORMATTER_CACHE.set(timeZone, formatter);
  }
  return formatter;
}

export function validateTimeZone(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new RecapDomainError("invalid_timezone", "An IANA time zone string is required", 400);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /^[+-]/.test(trimmed)) {
    throw new RecapDomainError("invalid_timezone", "An IANA time zone identifier is required", 400);
  }
  try {
    const formatter = getDateTimeFormatter(trimmed);
    return formatter.resolvedOptions().timeZone;
  } catch {
    throw new RecapDomainError("invalid_timezone", `Invalid IANA time zone: ${trimmed}`, 400);
  }
}

export function validateCutoverHour(raw: unknown): number {
  const value = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 12) {
    throw new RecapDomainError("invalid_cutover_hour", "cutoverHour must be an integer between 0 and 12", 400);
  }
  return value;
}

export function validateDateKey(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new RecapDomainError("invalid_date", "dateKey must use YYYY-MM-DD", 400);
  }
  const trimmed = raw.trim();
  const match = DATE_KEY_RE.exec(trimmed);
  if (!match) {
    throw new RecapDomainError("invalid_date", "dateKey must use YYYY-MM-DD", 400);
  }
  const utcMs = Date.parse(`${trimmed}T00:00:00Z`);
  if (!Number.isFinite(utcMs) || new Date(utcMs).toISOString().slice(0, 10) !== trimmed) {
    throw new RecapDomainError("invalid_date", `Invalid calendar date: ${trimmed}`, 400);
  }
  return trimmed;
}

function addCalendarDays(dateKey: string, deltaDays: number): string {
  const match = DATE_KEY_RE.exec(dateKey);
  if (!match) {
    throw new RecapDomainError("invalid_date", "dateKey must use YYYY-MM-DD", 400);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return shifted.toISOString().slice(0, 10);
}

function localDateTimeParts(
  epochMs: number,
  formatter: Intl.DateTimeFormat,
): { dateKey: string; hour: number } {
  const parts = formatter.formatToParts(new Date(epochMs));
  let year = "1970";
  let month = "01";
  let day = "01";
  let hour = 0;
  for (const part of parts) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
    else if (part.type === "hour") hour = Number(part.value) % 24;
  }
  return { dateKey: `${year}-${month}-${day}`, hour };
}

function logicalDateKeyWithFormatter(
  epochMs: number,
  formatter: Intl.DateTimeFormat,
  cutoverHour: number,
): string {
  const local = localDateTimeParts(epochMs, formatter);
  return local.hour < cutoverHour ? addCalendarDays(local.dateKey, -1) : local.dateKey;
}

/** Format an epoch ms timestamp into the logical YYYY-MM-DD date key for an IANA TZ and cutover hour. */
export function formatLocalDateKey(epochMs: number, timeZone: string, cutoverHour = 0): string {
  if (!Number.isFinite(epochMs)) {
    throw new RecapDomainError("invalid_timestamp", "epochMs must be a finite number", 400);
  }
  const canonicalTz = validateTimeZone(timeZone);
  const validCutover = validateCutoverHour(cutoverHour);
  return logicalDateKeyWithFormatter(epochMs, getDateTimeFormatter(canonicalTz), validCutover);
}

function findCutoverBoundaryMs(
  dateKey: string,
  formatter: Intl.DateTimeFormat,
  cutoverHour: number,
): number {
  const nominalUtc = Date.parse(`${dateKey}T00:00:00Z`);
  let low = nominalUtc - 48 * 3_600_000;
  let high = nominalUtc + 48 * 3_600_000;
  // Binary search finds the exact first UTC millisecond that belongs to `dateKey`
  // regardless of DST spring-forward gaps or fall-back repeated hours.
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (logicalDateKeyWithFormatter(middle, formatter, cutoverHour) < dateKey) {
      low = middle;
    } else {
      high = middle;
    }
  }
  if (logicalDateKeyWithFormatter(high, formatter, cutoverHour) !== dateKey) {
    throw new RecapDomainError(
      "invalid_date",
      `Date ${dateKey} could not be resolved in time zone ${formatter.resolvedOptions().timeZone}`,
      400,
    );
  }
  return high;
}

/** Compute the exact DST-safe `[windowStartMs, windowEndMs)` UTC range for one logical day. */
export function computeDayWindow(
  dateKey: string,
  timeZone: string,
  cutoverHour = 0,
): RecapTimeWindow {
  const validDate = validateDateKey(dateKey);
  const canonicalTz = validateTimeZone(timeZone);
  const validCutover = validateCutoverHour(cutoverHour);
  const formatter = getDateTimeFormatter(canonicalTz);
  const nextDateKey = addCalendarDays(validDate, 1);

  const windowStartMs = findCutoverBoundaryMs(validDate, formatter, validCutover);
  const windowEndMs = findCutoverBoundaryMs(nextDateKey, formatter, validCutover);
  if (windowEndMs <= windowStartMs) {
    throw new RecapDomainError("invalid_date", "Computed day window has no elapsed duration", 400);
  }

  return {
    dateKey: validDate,
    timeZone: canonicalTz,
    cutoverHour: validCutover,
    windowStartMs,
    windowEndMs,
    windowStartIso: new Date(windowStartMs).toISOString(),
    windowEndIso: new Date(windowEndMs).toISOString(),
    durationHours: Math.round(((windowEndMs - windowStartMs) / 3_600_000) * 100) / 100,
  };
}
