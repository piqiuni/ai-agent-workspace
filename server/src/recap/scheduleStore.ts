import type { DatabaseSync } from "node:sqlite";
import { db as coreDb } from "../db/core.js";
import { redactSensitiveText } from "../sessions/redaction.js";
import {
  ensureRecapSchema,
  getRecapSettings,
  rebuildTableWithUpdatedCheck,
  type RecapPeriodKind,
  type RecapRunStatus,
} from "./store.js";
import { validateTimeZone } from "./timeWindow.js";
import { RecapDomainError } from "./types.js";

export type RecapScheduleCadence = "daily" | "weekdays";
export type RecapScheduleTrigger = "scheduled" | "catch_up" | "manual" | "backfill";

export interface RecapScheduleConfig {
  enabled: boolean;
  cadence: RecapScheduleCadence;
  hour: number;
  minute: number;
  timeZone: string;
  catchUpMissed: boolean;
  weeklyEnabled: boolean;
  weeklyWeekday: number;
  weeklyHour: number;
  weeklyMinute: number;
  monthlyEnabled: boolean;
  monthlyDay: number;
  monthlyEndOfMonth: boolean;
  monthlyHour: number;
  monthlyMinute: number;
  yearlyEnabled: boolean;
  yearlyMonth: number;
  yearlyDay: number;
  yearlyHour: number;
  yearlyMinute: number;
}

export interface RecapScheduleRecord extends RecapScheduleConfig {
  userId: string;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastPeriodKey: string | null;
  lastStatus: RecapRunStatus | null;
  weeklyNextRunAt: number | null;
  weeklyLastRunAt: number | null;
  weeklyLastPeriodKey: string | null;
  weeklyLastStatus: RecapRunStatus | null;
  monthlyNextRunAt: number | null;
  monthlyLastRunAt: number | null;
  monthlyLastPeriodKey: string | null;
  monthlyLastStatus: RecapRunStatus | null;
  yearlyNextRunAt: number | null;
  yearlyLastRunAt: number | null;
  yearlyLastPeriodKey: string | null;
  yearlyLastStatus: RecapRunStatus | null;
  updatedAt: number;
}

export interface RecapScheduleClaimRecord {
  userId: string;
  periodKind: RecapPeriodKind;
  periodKey: string;
  status: RecapRunStatus;
  runId: string | null;
  trigger: RecapScheduleTrigger;
  claimedAt: number;
  finishedAt: number | null;
  error: string | null;
}

export const DEFAULT_RECAP_SCHEDULE: RecapScheduleConfig = {
  enabled: false,
  cadence: "daily",
  hour: 22,
  minute: 0,
  timeZone: "UTC",
  catchUpMissed: true,
  weeklyEnabled: false,
  weeklyWeekday: 1,
  weeklyHour: 9,
  weeklyMinute: 0,
  monthlyEnabled: false,
  monthlyDay: 1,
  monthlyEndOfMonth: false,
  monthlyHour: 9,
  monthlyMinute: 0,
  yearlyEnabled: false,
  yearlyMonth: 1,
  yearlyDay: 1,
  yearlyHour: 9,
  yearlyMinute: 0,
};

const ROLLUP_SCHEDULE_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["weekly_enabled", "INTEGER NOT NULL DEFAULT 0 CHECK (weekly_enabled IN (0, 1))"],
  ["weekly_weekday", "INTEGER NOT NULL DEFAULT 1 CHECK (weekly_weekday >= 0 AND weekly_weekday <= 6)"],
  ["weekly_hour", "INTEGER NOT NULL DEFAULT 9 CHECK (weekly_hour >= 0 AND weekly_hour <= 23)"],
  ["weekly_minute", "INTEGER NOT NULL DEFAULT 0 CHECK (weekly_minute >= 0 AND weekly_minute <= 59)"],
  ["weekly_next_run_at", "INTEGER"],
  ["weekly_last_run_at", "INTEGER"],
  ["weekly_last_period_key", "TEXT"],
  ["weekly_last_status", "TEXT"],
  ["monthly_enabled", "INTEGER NOT NULL DEFAULT 0 CHECK (monthly_enabled IN (0, 1))"],
  ["monthly_day", "INTEGER NOT NULL DEFAULT 1 CHECK (monthly_day >= 1 AND monthly_day <= 28)"],
  ["monthly_end_of_month", "INTEGER NOT NULL DEFAULT 0 CHECK (monthly_end_of_month IN (0, 1))"],
  ["monthly_hour", "INTEGER NOT NULL DEFAULT 9 CHECK (monthly_hour >= 0 AND monthly_hour <= 23)"],
  ["monthly_minute", "INTEGER NOT NULL DEFAULT 0 CHECK (monthly_minute >= 0 AND monthly_minute <= 59)"],
  ["monthly_next_run_at", "INTEGER"],
  ["monthly_last_run_at", "INTEGER"],
  ["monthly_last_period_key", "TEXT"],
  ["monthly_last_status", "TEXT"],
  ["yearly_enabled", "INTEGER NOT NULL DEFAULT 0 CHECK (yearly_enabled IN (0, 1))"],
  ["yearly_month", "INTEGER NOT NULL DEFAULT 1 CHECK (yearly_month >= 1 AND yearly_month <= 12)"],
  ["yearly_day", "INTEGER NOT NULL DEFAULT 1 CHECK (yearly_day >= 1 AND yearly_day <= 28)"],
  ["yearly_hour", "INTEGER NOT NULL DEFAULT 9 CHECK (yearly_hour >= 0 AND yearly_hour <= 23)"],
  ["yearly_minute", "INTEGER NOT NULL DEFAULT 0 CHECK (yearly_minute >= 0 AND yearly_minute <= 59)"],
  ["yearly_next_run_at", "INTEGER"],
  ["yearly_last_run_at", "INTEGER"],
  ["yearly_last_period_key", "TEXT"],
  ["yearly_last_status", "TEXT"],
];

export function ensureRecapScheduleSchema(database: DatabaseSync = coreDb): void {
  ensureRecapSchema(database);
  database.exec(`
CREATE TABLE IF NOT EXISTS recap_schedules (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  cadence TEXT NOT NULL DEFAULT 'daily' CHECK (cadence IN ('daily', 'weekdays')),
  hour INTEGER NOT NULL DEFAULT 22 CHECK (hour >= 0 AND hour <= 23),
  minute INTEGER NOT NULL DEFAULT 0 CHECK (minute >= 0 AND minute <= 59),
  time_zone TEXT NOT NULL DEFAULT 'UTC',
  catch_up_missed INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER,
  last_run_at INTEGER,
  last_period_key TEXT,
  last_status TEXT CHECK (last_status IS NULL OR last_status IN ('running', 'succeeded', 'partial', 'failed', 'unknown')),
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS recap_schedule_claims (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_kind TEXT NOT NULL CHECK (period_kind IN ('daily', 'weekly', 'monthly', 'yearly', 'custom')),
  period_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed', 'unknown')),
  run_id TEXT,
  trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'catch_up', 'manual', 'backfill')),
  claimed_at INTEGER NOT NULL,
  finished_at INTEGER,
  error TEXT,
  PRIMARY KEY (user_id, period_kind, period_key)
);
CREATE INDEX IF NOT EXISTS idx_recap_schedule_claims_user_status
  ON recap_schedule_claims(user_id, status, claimed_at DESC);
`);

  const schedCols = new Set(
    (database.prepare("PRAGMA table_info(recap_schedules)").all() as Array<{ name?: string }>)
      .map((col) => String(col.name ?? "")),
  );
  for (const [colName, colDef] of ROLLUP_SCHEDULE_COLUMNS) {
    if (!schedCols.has(colName)) {
      database.exec(`ALTER TABLE recap_schedules ADD COLUMN ${colName} ${colDef}`);
    }
  }

  const claimRow = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'recap_schedule_claims'")
    .get() as { sql?: string } | undefined;
  if (claimRow?.sql && !claimRow.sql.includes("'yearly'")) {
    rebuildTableWithUpdatedCheck(
      database,
      "recap_schedule_claims",
      `CREATE TABLE recap_schedule_claims_new (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        period_kind TEXT NOT NULL CHECK (period_kind IN ('daily', 'weekly', 'monthly', 'yearly', 'custom')),
        period_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed', 'unknown')),
        run_id TEXT,
        trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'catch_up', 'manual', 'backfill')),
        claimed_at INTEGER NOT NULL,
        finished_at INTEGER,
        error TEXT,
        PRIMARY KEY (user_id, period_kind, period_key)
      );`,
      `INSERT INTO recap_schedule_claims_new (
        user_id, period_kind, period_key, status, run_id, trigger, claimed_at, finished_at, error
      ) SELECT
        user_id, period_kind, period_key, status, run_id, trigger, claimed_at, finished_at, error
      FROM recap_schedule_claims;`,
      `CREATE INDEX IF NOT EXISTS idx_recap_schedule_claims_user_status
        ON recap_schedule_claims(user_id, status, claimed_at DESC);`,
    );
  }
}

function parseBool(raw: unknown, fallback: boolean, field: string): boolean {
  const val = raw === undefined ? fallback : raw;
  if (typeof val !== "boolean") {
    throw new RecapDomainError("validation_failed", `${field} must be a boolean`, 400);
  }
  return val;
}

function parseIntRange(raw: unknown, fallback: number, min: number, max: number, field: string): number {
  const val = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(val) || val < min || val > max) {
    throw new RecapDomainError("validation_failed", `${field} must be an integer between ${min} and ${max}`, 400);
  }
  return val;
}

export function normalizeScheduleInput(raw: unknown, fallback: RecapScheduleConfig): RecapScheduleConfig {
  if (raw === undefined || raw === null) return { ...fallback };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new RecapDomainError("validation_failed", "schedule must be an object", 400);
  }
  const obj = raw as Record<string, unknown>;
  const cadence = obj.cadence === undefined ? fallback.cadence : obj.cadence;
  if (cadence !== "daily" && cadence !== "weekdays") {
    throw new RecapDomainError("validation_failed", "cadence must be 'daily' or 'weekdays'", 400);
  }
  return {
    enabled: parseBool(obj.enabled, fallback.enabled, "enabled"),
    cadence,
    hour: parseIntRange(obj.hour, fallback.hour, 0, 23, "hour"),
    minute: parseIntRange(obj.minute, fallback.minute, 0, 59, "minute"),
    timeZone: obj.timeZone === undefined ? fallback.timeZone : validateTimeZone(obj.timeZone),
    catchUpMissed: parseBool(obj.catchUpMissed, fallback.catchUpMissed, "catchUpMissed"),
    weeklyEnabled: parseBool(obj.weeklyEnabled, fallback.weeklyEnabled, "weeklyEnabled"),
    weeklyWeekday: parseIntRange(obj.weeklyWeekday, fallback.weeklyWeekday, 0, 6, "weeklyWeekday"),
    weeklyHour: parseIntRange(obj.weeklyHour, fallback.weeklyHour, 0, 23, "weeklyHour"),
    weeklyMinute: parseIntRange(obj.weeklyMinute, fallback.weeklyMinute, 0, 59, "weeklyMinute"),
    monthlyEnabled: parseBool(obj.monthlyEnabled, fallback.monthlyEnabled, "monthlyEnabled"),
    monthlyDay: parseIntRange(obj.monthlyDay, fallback.monthlyDay, 1, 28, "monthlyDay"),
    monthlyEndOfMonth: parseBool(obj.monthlyEndOfMonth, fallback.monthlyEndOfMonth, "monthlyEndOfMonth"),
    monthlyHour: parseIntRange(obj.monthlyHour, fallback.monthlyHour, 0, 23, "monthlyHour"),
    monthlyMinute: parseIntRange(obj.monthlyMinute, fallback.monthlyMinute, 0, 59, "monthlyMinute"),
    yearlyEnabled: parseBool(obj.yearlyEnabled, fallback.yearlyEnabled, "yearlyEnabled"),
    yearlyMonth: parseIntRange(obj.yearlyMonth, fallback.yearlyMonth, 1, 12, "yearlyMonth"),
    yearlyDay: parseIntRange(obj.yearlyDay, fallback.yearlyDay, 1, 28, "yearlyDay"),
    yearlyHour: parseIntRange(obj.yearlyHour, fallback.yearlyHour, 0, 23, "yearlyHour"),
    yearlyMinute: parseIntRange(obj.yearlyMinute, fallback.yearlyMinute, 0, 59, "yearlyMinute"),
  };
}

export function rowToSchedule(row: Record<string, unknown>): RecapScheduleRecord {
  const numOrNull = (val: unknown) => (val == null ? null : Number(val));
  const strOrNull = (val: unknown) => (val == null ? null : String(val));
  const statusOrNull = (val: unknown) => (val == null ? null : (String(val) as RecapRunStatus));
  return {
    userId: String(row.user_id),
    enabled: Number(row.enabled ?? 0) === 1,
    cadence: String(row.cadence ?? "daily") as RecapScheduleCadence,
    hour: Number(row.hour ?? 22),
    minute: Number(row.minute ?? 0),
    timeZone: String(row.time_zone ?? "UTC"),
    catchUpMissed: Number(row.catch_up_missed ?? 1) === 1,
    nextRunAt: numOrNull(row.next_run_at),
    lastRunAt: numOrNull(row.last_run_at),
    lastPeriodKey: strOrNull(row.last_period_key),
    lastStatus: statusOrNull(row.last_status),
    weeklyEnabled: Number(row.weekly_enabled ?? 0) === 1,
    weeklyWeekday: Number(row.weekly_weekday ?? 1),
    weeklyHour: Number(row.weekly_hour ?? 9),
    weeklyMinute: Number(row.weekly_minute ?? 0),
    weeklyNextRunAt: numOrNull(row.weekly_next_run_at),
    weeklyLastRunAt: numOrNull(row.weekly_last_run_at),
    weeklyLastPeriodKey: strOrNull(row.weekly_last_period_key),
    weeklyLastStatus: statusOrNull(row.weekly_last_status),
    monthlyEnabled: Number(row.monthly_enabled ?? 0) === 1,
    monthlyDay: Number(row.monthly_day ?? 1),
    monthlyEndOfMonth: Number(row.monthly_end_of_month ?? 0) === 1,
    monthlyHour: Number(row.monthly_hour ?? 9),
    monthlyMinute: Number(row.monthly_minute ?? 0),
    monthlyNextRunAt: numOrNull(row.monthly_next_run_at),
    monthlyLastRunAt: numOrNull(row.monthly_last_run_at),
    monthlyLastPeriodKey: strOrNull(row.monthly_last_period_key),
    monthlyLastStatus: statusOrNull(row.monthly_last_status),
    yearlyEnabled: Number(row.yearly_enabled ?? 0) === 1,
    yearlyMonth: Number(row.yearly_month ?? 1),
    yearlyDay: Number(row.yearly_day ?? 1),
    yearlyHour: Number(row.yearly_hour ?? 9),
    yearlyMinute: Number(row.yearly_minute ?? 0),
    yearlyNextRunAt: numOrNull(row.yearly_next_run_at),
    yearlyLastRunAt: numOrNull(row.yearly_last_run_at),
    yearlyLastPeriodKey: strOrNull(row.yearly_last_period_key),
    yearlyLastStatus: statusOrNull(row.yearly_last_status),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

function rowToClaim(row: Record<string, unknown>): RecapScheduleClaimRecord {
  return {
    userId: String(row.user_id),
    periodKind: String(row.period_kind) as RecapPeriodKind,
    periodKey: String(row.period_key),
    status: String(row.status) as RecapRunStatus,
    runId: row.run_id == null ? null : String(row.run_id),
    trigger: String(row.trigger) as RecapScheduleTrigger,
    claimedAt: Number(row.claimed_at ?? 0),
    finishedAt: row.finished_at == null ? null : Number(row.finished_at),
    error: row.error == null ? null : String(row.error),
  };
}

export function getRecapSchedule(userId: string, database: DatabaseSync = coreDb): RecapScheduleRecord {
  ensureRecapScheduleSchema(database);
  const row = database
    .prepare("SELECT * FROM recap_schedules WHERE user_id = ?")
    .get(userId) as Record<string, unknown> | undefined;
  if (row) return rowToSchedule(row);
  const settings = getRecapSettings(userId, database);
  return {
    userId,
    ...DEFAULT_RECAP_SCHEDULE,
    timeZone: settings.timeZone || "UTC",
    nextRunAt: null,
    lastRunAt: null,
    lastPeriodKey: null,
    lastStatus: null,
    weeklyNextRunAt: null,
    weeklyLastRunAt: null,
    weeklyLastPeriodKey: null,
    weeklyLastStatus: null,
    monthlyNextRunAt: null,
    monthlyLastRunAt: null,
    monthlyLastPeriodKey: null,
    monthlyLastStatus: null,
    yearlyNextRunAt: null,
    yearlyLastRunAt: null,
    yearlyLastPeriodKey: null,
    yearlyLastStatus: null,
    updatedAt: 0,
  };
}

export function upsertRecapSchedule(
  userId: string,
  next: RecapScheduleConfig,
  nextRunAt: number | null,
  database: DatabaseSync,
  nowMs: number,
  rollupNextRuns: { weekly?: number | null; monthly?: number | null; yearly?: number | null } = {},
): RecapScheduleRecord {
  database
    .prepare(
      `INSERT INTO recap_schedules (
         user_id, enabled, cadence, hour, minute, time_zone, catch_up_missed, next_run_at,
         weekly_enabled, weekly_weekday, weekly_hour, weekly_minute, weekly_next_run_at,
         monthly_enabled, monthly_day, monthly_end_of_month, monthly_hour, monthly_minute, monthly_next_run_at,
         yearly_enabled, yearly_month, yearly_day, yearly_hour, yearly_minute, yearly_next_run_at,
         updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         enabled = excluded.enabled,
         cadence = excluded.cadence,
         hour = excluded.hour,
         minute = excluded.minute,
         time_zone = excluded.time_zone,
         catch_up_missed = excluded.catch_up_missed,
         next_run_at = excluded.next_run_at,
         weekly_enabled = excluded.weekly_enabled,
         weekly_weekday = excluded.weekly_weekday,
         weekly_hour = excluded.weekly_hour,
         weekly_minute = excluded.weekly_minute,
         weekly_next_run_at = excluded.weekly_next_run_at,
         monthly_enabled = excluded.monthly_enabled,
         monthly_day = excluded.monthly_day,
         monthly_end_of_month = excluded.monthly_end_of_month,
         monthly_hour = excluded.monthly_hour,
         monthly_minute = excluded.monthly_minute,
         monthly_next_run_at = excluded.monthly_next_run_at,
         yearly_enabled = excluded.yearly_enabled,
         yearly_month = excluded.yearly_month,
         yearly_day = excluded.yearly_day,
         yearly_hour = excluded.yearly_hour,
         yearly_minute = excluded.yearly_minute,
         yearly_next_run_at = excluded.yearly_next_run_at,
         updated_at = excluded.updated_at`,
    )
    .run(
      userId, next.enabled ? 1 : 0, next.cadence, next.hour, next.minute,
      next.timeZone, next.catchUpMissed ? 1 : 0, nextRunAt,
      next.weeklyEnabled ? 1 : 0, next.weeklyWeekday, next.weeklyHour, next.weeklyMinute, rollupNextRuns.weekly ?? null,
      next.monthlyEnabled ? 1 : 0, next.monthlyDay, next.monthlyEndOfMonth ? 1 : 0, next.monthlyHour, next.monthlyMinute, rollupNextRuns.monthly ?? null,
      next.yearlyEnabled ? 1 : 0, next.yearlyMonth, next.yearlyDay, next.yearlyHour, next.yearlyMinute, rollupNextRuns.yearly ?? null,
      nowMs,
    );
  return getRecapSchedule(userId, database);
}

export function updateRollupScheduleProgress(
  userId: string,
  kind: "weekly" | "monthly" | "yearly",
  patch: { nextRunAt: number | null; lastRunAt?: number; lastPeriodKey?: string; lastStatus?: RecapRunStatus; nowMs: number },
  database: DatabaseSync,
): void {
  database
    .prepare(
      `UPDATE recap_schedules
       SET ${kind}_next_run_at = ?,
           ${kind}_last_run_at = COALESCE(?, ${kind}_last_run_at),
           ${kind}_last_period_key = COALESCE(?, ${kind}_last_period_key),
           ${kind}_last_status = COALESCE(?, ${kind}_last_status),
           updated_at = ?
       WHERE user_id = ?`,
    )
    .run(
      patch.nextRunAt, patch.lastRunAt ?? null, patch.lastPeriodKey ?? null,
      patch.lastStatus ?? null, patch.nowMs, userId,
    );
}

export function updateScheduleProgress(
  userId: string,
  patch: { nextRunAt: number | null; lastRunAt?: number; lastPeriodKey?: string; lastStatus?: RecapRunStatus; nowMs: number },
  database: DatabaseSync,
): void {
  database
    .prepare(
      `UPDATE recap_schedules
       SET next_run_at = ?,
           last_run_at = COALESCE(?, last_run_at),
           last_period_key = COALESCE(?, last_period_key),
           last_status = COALESCE(?, last_status),
           updated_at = ?
       WHERE user_id = ?`,
    )
    .run(
      patch.nextRunAt, patch.lastRunAt ?? null, patch.lastPeriodKey ?? null,
      patch.lastStatus ?? null, patch.nowMs, userId,
    );
}

export function listRecapScheduleClaims(
  userId: string,
  options: { limit?: number } = {},
  database: DatabaseSync = coreDb,
): RecapScheduleClaimRecord[] {
  ensureRecapScheduleSchema(database);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 30), 1), 100);
  const rows = database
    .prepare("SELECT * FROM recap_schedule_claims WHERE user_id = ? ORDER BY claimed_at DESC LIMIT ?")
    .all(userId, limit) as Array<Record<string, unknown>>;
  return rows.map(rowToClaim);
}

export function existingClaimPeriodKeys(
  userId: string,
  periodKind: RecapPeriodKind,
  database: DatabaseSync,
): Set<string> {
  const rows = database
    .prepare("SELECT period_key FROM recap_schedule_claims WHERE user_id = ? AND period_kind = ?")
    .all(userId, periodKind) as Array<{ period_key?: string }>;
  return new Set(rows.map((r) => String(r.period_key ?? "")));
}

export function claimRecapSchedulePeriod(
  userId: string,
  periodKind: RecapPeriodKind,
  periodKey: string,
  trigger: RecapScheduleTrigger,
  database: DatabaseSync = coreDb,
  nowMs = Date.now(),
): boolean {
  ensureRecapScheduleSchema(database);
  const result = database
    .prepare(
      `INSERT OR IGNORE INTO recap_schedule_claims (
         user_id, period_kind, period_key, status, trigger, claimed_at
       ) VALUES (?, ?, ?, 'running', ?, ?)`,
    )
    .run(userId, periodKind, periodKey, trigger, nowMs);
  return Number(result.changes ?? 0) === 1;
}

export function finishRecapScheduleClaim(
  userId: string,
  periodKind: RecapPeriodKind,
  periodKey: string,
  patch: { status: Exclude<RecapRunStatus, "running">; runId?: string | null; error?: string | null; finishedAt?: number },
  database: DatabaseSync = coreDb,
): void {
  ensureRecapScheduleSchema(database);
  const safeError = patch.error ? redactSensitiveText(patch.error, 400) : null;
  database
    .prepare(
      `UPDATE recap_schedule_claims
       SET status = ?, run_id = COALESCE(?, run_id), finished_at = ?, error = ?
       WHERE user_id = ? AND period_kind = ? AND period_key = ?`,
    )
    .run(patch.status, patch.runId ?? null, patch.finishedAt ?? Date.now(), safeError, userId, periodKind, periodKey);
}

export function recordClaimStatusIfPresent(
  userId: string,
  periodKind: RecapPeriodKind,
  periodKey: string,
  status: Exclude<RecapRunStatus, "running">,
  runId: string | null,
  database: DatabaseSync = coreDb,
  finishedAt = Date.now(),
): void {
  ensureRecapScheduleSchema(database);
  database
    .prepare(
      `UPDATE recap_schedule_claims
       SET status = ?, run_id = COALESCE(?, run_id), finished_at = ?, error = NULL
       WHERE user_id = ? AND period_kind = ? AND period_key = ? AND status != 'running'`,
    )
    .run(status, runId, finishedAt, userId, periodKind, periodKey);
}

/** Startup recovery: flip interrupted 'running' claims and schedule statuses to 'unknown' without replaying. */
export function recoverInterruptedRecapClaims(database: DatabaseSync = coreDb, nowMs = Date.now()): number {
  ensureRecapScheduleSchema(database);
  const claimRes = database
    .prepare(
      `UPDATE recap_schedule_claims
       SET status = 'unknown', finished_at = COALESCE(finished_at, ?), error = COALESCE(error, 'interrupted_by_restart')
       WHERE status = 'running'`,
    )
    .run(nowMs);
  database
    .prepare(`UPDATE recap_schedules SET last_status = 'unknown', updated_at = ? WHERE last_status = 'running'`)
    .run(nowMs);
  for (const kind of ["weekly", "monthly", "yearly"] as const) {
    database
      .prepare(`UPDATE recap_schedules SET ${kind}_last_status = 'unknown', updated_at = ? WHERE ${kind}_last_status = 'running'`)
      .run(nowMs);
  }
  return Number(claimRes.changes ?? 0);
}
