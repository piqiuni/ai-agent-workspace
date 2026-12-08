export type ScheduleKind = "cron" | "rrule" | "interval";

interface CronMatcher {
  minutes: Set<number>;
  hours: Set<number>;
  dom: Set<number> | null;
  months: Set<number>;
  dow: Set<number> | null;
}

interface RruleMatcher {
  freq: "HOURLY" | "DAILY" | "WEEKLY";
  interval: number;
  byHours: Set<number> | null;
  byMinutes: Set<number>;
  byDays: Set<number> | null;
}

const WEEKDAY_TOKENS: Record<string, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

const INTL_WEEKDAY: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const tzFormatCache = new Map<string, Intl.DateTimeFormat>();

export class ScheduleExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleExpressionError";
  }
}

export function normalizeScheduleTimezone(raw?: string | null): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || trimmed.toLowerCase() === "local") return "local";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return trimmed;
  } catch {
    throw new ScheduleExpressionError(`Invalid timezone: ${trimmed}`);
  }
}

function getTzFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = tzFormatCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
      hourCycle: "h23",
    });
    tzFormatCache.set(timezone, fmt);
  }
  return fmt;
}

function datePartsInTimezone(
  ms: number,
  timezone: string,
): { month: number; day: number; hour: number; minute: number; dow: number } {
  if (!timezone || timezone === "local") {
    const d = new Date(ms);
    return {
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
      dow: d.getDay(),
    };
  }
  const parts = getTzFormatter(timezone).formatToParts(new Date(ms));
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let dow = 0;
  for (const part of parts) {
    if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
    else if (part.type === "weekday") dow = INTL_WEEKDAY[part.value] ?? 0;
  }
  return { month, day, hour, minute, dow };
}

function parseCronField(
  token: string,
  min: number,
  max: number,
  mapValue: (value: number) => number = (value) => value,
): Set<number> {
  const result = new Set<number>();
  const rawParts = token.split(",");
  if (rawParts.length === 0) {
    throw new ScheduleExpressionError(`Invalid cron field: ${token}`);
  }
  for (const part of rawParts) {
    const trimmed = part.trim();
    if (!trimmed) {
      throw new ScheduleExpressionError(`Empty cron field segment in ${token}`);
    }
    const [rangeRaw = "", stepRaw, extra] = trimmed.split("/");
    if (extra !== undefined || !rangeRaw) {
      throw new ScheduleExpressionError(`Invalid cron step syntax: ${trimmed}`);
    }
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) {
      throw new ScheduleExpressionError(`Invalid cron step value: ${trimmed}`);
    }
    let start = min;
    let end = max;
    if (rangeRaw !== "*") {
      if (rangeRaw.includes("-")) {
        const [a, b, more] = rangeRaw.split("-");
        if (more !== undefined) {
          throw new ScheduleExpressionError(`Invalid cron range: ${trimmed}`);
        }
        start = Number(a);
        end = Number(b);
      } else {
        start = Number(rangeRaw);
        end = stepRaw === undefined ? start : max;
      }
    }
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < min ||
      end > max ||
      start > end
    ) {
      throw new ScheduleExpressionError(`Cron value out of range [${min}..${max}]: ${trimmed}`);
    }
    for (let v = start; v <= end; v += step) {
      result.add(mapValue(v));
    }
  }
  return result;
}

export function parseCronExpression(expr: string): CronMatcher {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new ScheduleExpressionError(
      `Cron expression must have 5 fields (min hour dom mon dow): ${expr}`,
    );
  }
  const [minTok, hourTok, domTok, monTok, dowTok] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const minutes = parseCronField(minTok, 0, 59);
  const hours = parseCronField(hourTok, 0, 23);
  const dom = domTok === "*" ? null : parseCronField(domTok, 1, 31);
  const months = parseCronField(monTok, 1, 12);
  const dow =
    dowTok === "*" ? null : parseCronField(dowTok, 0, 7, (value) => (value === 7 ? 0 : value));
  return { minutes, hours, dom, months, dow };
}

export function parseIntervalMs(expr: string): number {
  const normalized = expr.trim().toLowerCase().replace(/^every\s+/, "");
  const match = /^(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/.exec(
    normalized,
  );
  if (!match) {
    throw new ScheduleExpressionError(
      `Interval must look like "every 30m", "every 2h", or "every 1d": ${expr}`,
    );
  }
  const count = Number(match[1]);
  if (!Number.isInteger(count) || count < 1 || count > 365 * 24 * 60) {
    throw new ScheduleExpressionError(`Interval magnitude out of bounds: ${expr}`);
  }
  const unit = match[2]!;
  if (unit.startsWith("m")) return count * 60_000;
  if (unit.startsWith("h")) return count * 3_600_000;
  return count * 86_400_000;
}

export function parseRruleExpression(expr: string): RruleMatcher {
  const body = expr.trim().replace(/^RRULE:/i, "");
  if (!body) {
    throw new ScheduleExpressionError("RRULE expression cannot be empty");
  }
  const kv = new Map<string, string>();
  for (const pair of body.split(";")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      throw new ScheduleExpressionError(`Malformed RRULE clause: ${trimmed}`);
    }
    kv.set(trimmed.slice(0, eq).toUpperCase(), trimmed.slice(eq + 1).toUpperCase());
  }
  const freqRaw = kv.get("FREQ");
  if (freqRaw !== "HOURLY" && freqRaw !== "DAILY" && freqRaw !== "WEEKLY") {
    throw new ScheduleExpressionError(
      `RRULE FREQ must be HOURLY, DAILY, or WEEKLY (got ${freqRaw ?? "missing"})`,
    );
  }
  const intervalRaw = kv.get("INTERVAL");
  const interval = intervalRaw ? Number(intervalRaw) : 1;
  if (!Number.isInteger(interval) || interval < 1 || interval > 365) {
    throw new ScheduleExpressionError(`Invalid RRULE INTERVAL: ${intervalRaw}`);
  }
  const byHours = kv.has("BYHOUR")
    ? parseCronField(kv.get("BYHOUR")!, 0, 23)
    : freqRaw === "HOURLY"
      ? null
      : new Set<number>([0]);
  const byMinutes = kv.has("BYMINUTE")
    ? parseCronField(kv.get("BYMINUTE")!, 0, 59)
    : new Set<number>([0]);

  let byDays: Set<number> | null = null;
  if (kv.has("BYDAY")) {
    byDays = new Set<number>();
    for (const token of kv.get("BYDAY")!.split(",")) {
      const code = token.trim().slice(-2);
      const mapped = WEEKDAY_TOKENS[code];
      if (mapped === undefined) {
        throw new ScheduleExpressionError(`Invalid RRULE BYDAY value: ${token}`);
      }
      byDays.add(mapped);
    }
  }
  return { freq: freqRaw, interval, byHours, byMinutes, byDays };
}

function cronDayMatches(matcher: CronMatcher, month: number, day: number, dow: number): boolean {
  if (!matcher.months.has(month)) return false;
  if (matcher.dom !== null && matcher.dow !== null) {
    return matcher.dom.has(day) || matcher.dow.has(dow);
  }
  if (matcher.dom !== null) return matcher.dom.has(day);
  if (matcher.dow !== null) return matcher.dow.has(dow);
  return true;
}

export function validateScheduleSpec(
  kind: ScheduleKind,
  expr: string,
  timezone = "local",
): { timezone: string; expr: string } {
  const tz = normalizeScheduleTimezone(timezone);
  const trimmed = expr.trim();
  if (!trimmed) {
    throw new ScheduleExpressionError("Schedule expression is required");
  }
  if (kind === "cron") parseCronExpression(trimmed);
  else if (kind === "rrule") parseRruleExpression(trimmed);
  else if (kind === "interval") parseIntervalMs(trimmed);
  else throw new ScheduleExpressionError(`Unsupported schedule kind: ${String(kind)}`);
  return { timezone: tz, expr: trimmed };
}

export function computeNextRunAt(
  kind: ScheduleKind,
  expr: string,
  fromMs = Date.now(),
  timezone = "local",
): number {
  const { timezone: tz, expr: cleanExpr } = validateScheduleSpec(kind, expr, timezone);
  if (kind === "interval") {
    return fromMs + parseIntervalMs(cleanExpr);
  }

  const startMinuteMs = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  const maxSteps = 366 * 24 * 60;

  if (kind === "cron") {
    const matcher = parseCronExpression(cleanExpr);
    let cursor = startMinuteMs;
    for (let i = 0; i < maxSteps; ) {
      const p = datePartsInTimezone(cursor, tz);
      if (!cronDayMatches(matcher, p.month, p.day, p.dow)) {
        const minsLeftToday = (23 - p.hour) * 60 + (60 - p.minute);
        const skip = Math.max(1, minsLeftToday);
        cursor += skip * 60_000;
        i += skip;
        continue;
      }
      if (!matcher.hours.has(p.hour)) {
        const skip = Math.max(1, 60 - p.minute);
        cursor += skip * 60_000;
        i += skip;
        continue;
      }
      if (matcher.minutes.has(p.minute)) return cursor;
      cursor += 60_000;
      i += 1;
    }
    throw new ScheduleExpressionError(`No occurrence within 366 days for cron: ${cleanExpr}`);
  }

  const rrule = parseRruleExpression(cleanExpr);
  const baseDayIndex = Math.floor(startMinuteMs / 86_400_000);
  const baseHourIndex = Math.floor(startMinuteMs / 3_600_000);
  let cursor = startMinuteMs;
  for (let i = 0; i < maxSteps; ) {
    const p = datePartsInTimezone(cursor, tz);
    const dayOffset = Math.floor(cursor / 86_400_000) - baseDayIndex;
    const hourOffset = Math.floor(cursor / 3_600_000) - baseHourIndex;

    const dayAllowed =
      (rrule.byDays === null || rrule.byDays.has(p.dow)) &&
      (rrule.freq !== "DAILY" || dayOffset % rrule.interval === 0) &&
      (rrule.freq !== "WEEKLY" || Math.floor(dayOffset / 7) % rrule.interval === 0);

    if (!dayAllowed) {
      const minsLeftToday = (23 - p.hour) * 60 + (60 - p.minute);
      const skip = Math.max(1, minsLeftToday);
      cursor += skip * 60_000;
      i += skip;
      continue;
    }

    const hourAllowed =
      (rrule.byHours === null || rrule.byHours.has(p.hour)) &&
      (rrule.freq !== "HOURLY" || hourOffset % rrule.interval === 0);

    if (!hourAllowed) {
      const skip = Math.max(1, 60 - p.minute);
      cursor += skip * 60_000;
      i += skip;
      continue;
    }

    if (rrule.byMinutes.has(p.minute)) return cursor;
    cursor += 60_000;
    i += 1;
  }
  throw new ScheduleExpressionError(`No occurrence within 366 days for RRULE: ${cleanExpr}`);
}
