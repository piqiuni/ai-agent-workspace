import { McpSkillsError } from "../../mcpSkills/fsFence.js";

export interface ReviewPeriodInput {
  startDate: string;
  /** Exclusive local calendar date. */
  endDate: string;
  timeZone: string;
}

export interface ReviewPeriod extends ReviewPeriodInput {
  startAt: number;
  endAt: number;
  startInstant: string;
  endInstant: string;
}

function invalid(detail: string): never {
  throw new McpSkillsError(detail, 400, "invalid_review_period");
}

function dateValue(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return invalid("Review dates must use YYYY-MM-DD");
  }
  const at = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== value) {
    return invalid("Review dates must be valid calendar dates");
  }
  return at;
}

function localDay(formatter: Intl.DateTimeFormat, at: number): string {
  const parts = formatter.formatToParts(new Date(at));
  return ["year", "month", "day"].map(key => parts.find(part => part.type === key)!.value).join("-");
}

function boundary(day: string, nominal: number, formatter: Intl.DateTimeFormat): number {
  // Search the local date boundary rather than assuming midnight or a 24-hour day.
  let low = nominal - 48 * 3_600_000;
  let high = nominal + 48 * 3_600_000;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (localDay(formatter, middle) < day) low = middle;
    else high = middle;
  }
  if (localDay(formatter, high) !== day) {
    return invalid("The selected calendar date does not exist in this time zone");
  }
  return high;
}

export function resolveReviewPeriod(input: ReviewPeriodInput): ReviewPeriod {
  const start = dateValue(input?.startDate);
  const end = dateValue(input?.endDate);
  if (start >= end || end - start > 366 * 86_400_000) {
    return invalid("Review periods must span between one and 366 calendar days");
  }
  if (typeof input.timeZone !== "string" || !input.timeZone || input.timeZone.length > 128
    || /^[+-]/.test(input.timeZone)) return invalid("An IANA time zone is required");
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", { timeZone: input.timeZone,
      calendar: "iso8601", numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit" });
  } catch {
    return invalid("An IANA time zone is required");
  }
  const startAt = boundary(input.startDate, start, formatter);
  const endAt = boundary(input.endDate, end, formatter);
  if (startAt >= endAt) return invalid("Review period has no elapsed time");
  return { ...input, timeZone: formatter.resolvedOptions().timeZone, startAt, endAt,
    startInstant: new Date(startAt).toISOString(), endInstant: new Date(endAt).toISOString() };
}

export function inReviewPeriod(period: ReviewPeriod, at: number): boolean {
  return Number.isFinite(at) && at >= period.startAt && at < period.endAt;
}
