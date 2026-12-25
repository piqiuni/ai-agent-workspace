import type { DatabaseSync } from "node:sqlite";
import { db as coreDb } from "../db/core.js";
import { redactSensitiveText } from "../sessions/redaction.js";
import {
  ensureRecapSchema,
  getRecapSettings,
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
}

export interface RecapScheduleRecord extends RecapScheduleConfig {
  userId: string;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastPeriodKey: string | null;
  lastStatus: RecapRunStatus | null;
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
};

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
  period_kind TEXT NOT NULL CHECK (period_kind IN ('daily', 'weekly', 'monthly', 'custom')),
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
}

export function normalizeScheduleInput(raw: unknown, fallback: RecapScheduleConfig): RecapScheduleConfig {
  if (raw === undefined || raw === null) return { ...fallback };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new RecapDomainError("validation_failed", "schedule must be an object", 400);
  }
  const obj = raw as Record<string, unknown>;
  const enabled = obj.enabled === undefined ? fallback.enabled : obj.enabled;
  if (typeof enabled !== "boolean") {
    throw new RecapDomainError("validation_failed", "enabled must be a boolean", 400);
  }
  const cadence = obj.cadence === undefined ? fallback.cadence : obj.cadence;
  if (cadence !== "daily" && cadence !== "weekdays") {
    throw new RecapDomainError("validation_failed", "cadence must be 'daily' or 'weekdays'", 400);
  }
  const hourRaw = obj.hour === undefined ? fallback.hour : Number(obj.hour);
  if (!Number.isInteger(hourRaw) || hourRaw < 0 || hourRaw > 23) {
    throw new RecapDomainError("validation_failed", "hour must be an integer between 0 and 23", 400);
  }
  const minuteRaw = obj.minute === undefined ? fallback.minute : Number(obj.minute);
  if (!Number.isInteger(minuteRaw) || minuteRaw < 0 || minuteRaw > 59) {
    throw new RecapDomainError("validation_failed", "minute must be an integer between 0 and 59", 400);
  }
  const timeZone = obj.timeZone === undefined ? fallback.timeZone : validateTimeZone(obj.timeZone);
  const catchUpMissed = obj.catchUpMissed === undefined ? fallback.catchUpMissed : obj.catchUpMissed;
  if (typeof catchUpMissed !== "boolean") {
    throw new RecapDomainError("validation_failed", "catchUpMissed must be a boolean", 400);
  }
  return { enabled, cadence, hour: hourRaw, minute: minuteRaw, timeZone, catchUpMissed };
}

export function rowToSchedule(row: Record<string, unknown>): RecapScheduleRecord {
  return {
    userId: String(row.user_id),
    enabled: Number(row.enabled ?? 0) === 1,
    cadence: String(row.cadence ?? "daily") as RecapScheduleCadence,
    hour: Number(row.hour ?? 22),
    minute: Number(row.minute ?? 0),
    timeZone: String(row.time_zone ?? "UTC"),
    catchUpMissed: Number(row.catch_up_missed ?? 1) === 1,
    nextRunAt: row.next_run_at == null ? null : Number(row.next_run_at),
    lastRunAt: row.last_run_at == null ? null : Number(row.last_run_at),
    lastPeriodKey: row.last_period_key == null ? null : String(row.last_period_key),
    lastStatus: row.last_status == null ? null : (String(row.last_status) as RecapRunStatus),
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
    updatedAt: 0,
  };
}

export function upsertRecapSchedule(
  userId: string,
  next: RecapScheduleConfig,
  nextRunAt: number | null,
  database: DatabaseSync,
  nowMs: number,
): RecapScheduleRecord {
  database
    .prepare(
      `INSERT INTO recap_schedules (
         user_id, enabled, cadence, hour, minute, time_zone, catch_up_missed, next_run_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         enabled = excluded.enabled,
         cadence = excluded.cadence,
         hour = excluded.hour,
         minute = excluded.minute,
         time_zone = excluded.time_zone,
         catch_up_missed = excluded.catch_up_missed,
         next_run_at = excluded.next_run_at,
         updated_at = excluded.updated_at`,
    )
    .run(
      userId, next.enabled ? 1 : 0, next.cadence, next.hour, next.minute,
      next.timeZone, next.catchUpMissed ? 1 : 0, nextRunAt, nowMs,
    );
  return getRecapSchedule(userId, database);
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
  return Number(claimRes.changes ?? 0);
}
