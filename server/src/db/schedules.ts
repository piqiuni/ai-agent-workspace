import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ProviderId } from "../contracts.js";
import type { ScheduleKind } from "../schedules/cron.js";
import { db } from "./core.js";

export type ScheduledTaskSource = "sovrel" | "codex-import";
export type ScheduledTaskRunTrigger = "cron" | "manual";
export type ScheduledTaskRunStatus = "running" | "succeeded" | "failed";

export interface ScheduledTaskRow {
  id: string;
  userId: string;
  name: string;
  hostId: string;
  provider: ProviderId;
  cwd: string;
  prompt: string;
  model: string | null;
  effort: string | null;
  permission: string | null;
  scheduleKind: ScheduleKind;
  scheduleExpr: string;
  timezone: string;
  enabled: boolean;
  source: ScheduledTaskSource;
  sourceRef: string | null;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: ScheduledTaskRunStatus | null;
  lastSessionId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ScheduledTaskRunRow {
  id: string;
  scheduleId: string;
  userId: string;
  hostId: string;
  provider: ProviderId;
  trigger: ScheduledTaskRunTrigger;
  status: ScheduledTaskRunStatus;
  sessionId: string | null;
  turnId: string | null;
  summary: string | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface CreateScheduledTaskInput {
  id?: string;
  userId: string;
  name: string;
  hostId: string;
  provider: ProviderId;
  cwd?: string;
  prompt: string;
  model?: string | null;
  effort?: string | null;
  permission?: string | null;
  scheduleKind: ScheduleKind;
  scheduleExpr: string;
  timezone?: string;
  enabled?: boolean;
  source?: ScheduledTaskSource;
  sourceRef?: string | null;
  nextRunAt?: number | null;
  createdAt?: number;
  updatedAt?: number;
}

export interface UpdateScheduledTaskInput {
  name?: string;
  hostId?: string;
  provider?: ProviderId;
  cwd?: string;
  prompt?: string;
  model?: string | null;
  effort?: string | null;
  permission?: string | null;
  scheduleKind?: ScheduleKind;
  scheduleExpr?: string;
  timezone?: string;
  enabled?: boolean;
  nextRunAt?: number | null;
  lastRunAt?: number | null;
  lastStatus?: ScheduledTaskRunStatus | null;
  lastSessionId?: string | null;
}

interface RawScheduledTaskRow {
  id: string;
  user_id: string;
  name: string;
  host_id: string;
  provider: string;
  cwd: string;
  prompt: string;
  model: string | null;
  effort: string | null;
  permission: string | null;
  schedule_kind: string;
  schedule_expr: string;
  timezone: string;
  enabled: number;
  source: string;
  source_ref: string | null;
  next_run_at: number | null;
  last_run_at: number | null;
  last_status: string | null;
  last_session_id: string | null;
  created_at: number;
  updated_at: number;
}

interface RawScheduledTaskRunRow {
  id: string;
  schedule_id: string;
  user_id: string;
  host_id: string;
  provider: string;
  trigger: string;
  status: string;
  session_id: string | null;
  turn_id: string | null;
  summary: string | null;
  error: string | null;
  started_at: number;
  finished_at: number | null;
}

const TASK_COLS = [
  "id", "user_id", "name", "host_id", "provider", "cwd", "prompt", "model",
  "effort", "permission", "schedule_kind", "schedule_expr", "timezone",
  "enabled", "source", "source_ref", "next_run_at", "last_run_at",
  "last_status", "last_session_id", "created_at", "updated_at",
].join(", ");

const RUN_COLS = [
  "id", "schedule_id", "user_id", "host_id", "provider", "trigger", "status",
  "session_id", "turn_id", "summary", "error", "started_at", "finished_at",
].join(", ");

function mapTask(raw: RawScheduledTaskRow): ScheduledTaskRow {
  return {
    id: raw.id,
    userId: raw.user_id,
    name: raw.name,
    hostId: raw.host_id,
    provider: raw.provider as ProviderId,
    cwd: raw.cwd,
    prompt: raw.prompt,
    model: raw.model,
    effort: raw.effort,
    permission: raw.permission,
    scheduleKind: raw.schedule_kind as ScheduleKind,
    scheduleExpr: raw.schedule_expr,
    timezone: raw.timezone,
    enabled: raw.enabled === 1,
    source: raw.source as ScheduledTaskSource,
    sourceRef: raw.source_ref,
    nextRunAt: raw.next_run_at,
    lastRunAt: raw.last_run_at,
    lastStatus: raw.last_status as ScheduledTaskRunStatus | null,
    lastSessionId: raw.last_session_id,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

function mapRun(raw: RawScheduledTaskRunRow): ScheduledTaskRunRow {
  return {
    id: raw.id,
    scheduleId: raw.schedule_id,
    userId: raw.user_id,
    hostId: raw.host_id,
    provider: raw.provider as ProviderId,
    trigger: raw.trigger as ScheduledTaskRunTrigger,
    status: raw.status as ScheduledTaskRunStatus,
    sessionId: raw.session_id,
    turnId: raw.turn_id,
    summary: raw.summary,
    error: raw.error,
    startedAt: raw.started_at,
    finishedAt: raw.finished_at,
  };
}

export function ensureSchedulesSchema(database: DatabaseSync = db): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS scheduled_tasks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('codex', 'agy', 'claude-code')),
  cwd TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  permission TEXT,
  schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('cron', 'rrule', 'interval')),
  schedule_expr TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'local',
  enabled INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'sovrel' CHECK (source IN ('sovrel', 'codex-import')),
  source_ref TEXT,
  next_run_at INTEGER,
  last_run_at INTEGER,
  last_status TEXT CHECK (last_status IN ('running', 'succeeded', 'failed') OR last_status IS NULL),
  last_session_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_user_updated
  ON scheduled_tasks(user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due
  ON scheduled_tasks(enabled, next_run_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_scheduled_tasks_import_ref
  ON scheduled_tasks(user_id, source, source_ref)
  WHERE source_ref IS NOT NULL;
CREATE TABLE IF NOT EXISTS scheduled_task_runs (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('codex', 'agy', 'claude-code')),
  trigger TEXT NOT NULL CHECK (trigger IN ('cron', 'manual')),
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  session_id TEXT,
  turn_id TEXT,
  summary TEXT,
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_scheduled_runs_schedule_started
  ON scheduled_task_runs(schedule_id, started_at DESC);
`);
}

export function listScheduledTasks(userId: string): ScheduledTaskRow[] {
  const rows = db
    .prepare(`SELECT ${TASK_COLS} FROM scheduled_tasks WHERE user_id = ? ORDER BY updated_at DESC, created_at DESC`)
    .all(userId) as unknown as RawScheduledTaskRow[];
  return rows.map(mapTask);
}

export function getScheduledTask(userId: string, id: string): ScheduledTaskRow | null {
  const row = db
    .prepare(`SELECT ${TASK_COLS} FROM scheduled_tasks WHERE user_id = ? AND id = ?`)
    .get(userId, id) as RawScheduledTaskRow | undefined;
  return row ? mapTask(row) : null;
}

export function findScheduledTaskBySourceRef(
  userId: string,
  source: ScheduledTaskSource,
  sourceRef: string,
): ScheduledTaskRow | null {
  const row = db
    .prepare(
      `SELECT ${TASK_COLS} FROM scheduled_tasks WHERE user_id = ? AND source = ? AND source_ref = ?`,
    )
    .get(userId, source, sourceRef) as RawScheduledTaskRow | undefined;
  return row ? mapTask(row) : null;
}

export function listDueScheduledTasks(nowMs: number, limit = 16): ScheduledTaskRow[] {
  const rows = db
    .prepare(
      `SELECT ${TASK_COLS} FROM scheduled_tasks
       WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
       ORDER BY next_run_at ASC
       LIMIT ?`,
    )
    .all(nowMs, limit) as unknown as RawScheduledTaskRow[];
  return rows.map(mapTask);
}

export function createScheduledTask(input: CreateScheduledTaskInput): ScheduledTaskRow {
  const now = Date.now();
  const id = input.id?.trim() || `sch_${crypto.randomBytes(6).toString("hex")}`;
  const createdAt = input.createdAt ?? now;
  const updatedAt = input.updatedAt ?? now;
  db.prepare(
    `INSERT INTO scheduled_tasks (
      id, user_id, name, host_id, provider, cwd, prompt, model, effort, permission,
      schedule_kind, schedule_expr, timezone, enabled, source, source_ref,
      next_run_at, last_run_at, last_status, last_session_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.name.trim(),
    input.hostId,
    input.provider,
    (input.cwd ?? "").trim(),
    input.prompt,
    input.model ?? null,
    input.effort ?? null,
    input.permission ?? null,
    input.scheduleKind,
    input.scheduleExpr.trim(),
    (input.timezone ?? "local").trim() || "local",
    input.enabled === false ? 0 : 1,
    input.source ?? "sovrel",
    input.sourceRef ?? null,
    input.nextRunAt ?? null,
    createdAt,
    updatedAt,
  );
  return getScheduledTask(input.userId, id)!;
}

export function updateScheduledTask(
  userId: string,
  id: string,
  patch: UpdateScheduledTaskInput,
): ScheduledTaskRow | null {
  const existing = getScheduledTask(userId, id);
  if (!existing) return null;
  const updatedAt = Date.now();
  db.prepare(
    `UPDATE scheduled_tasks SET
      name = ?, host_id = ?, provider = ?, cwd = ?, prompt = ?,
      model = ?, effort = ?, permission = ?,
      schedule_kind = ?, schedule_expr = ?, timezone = ?,
      enabled = ?, next_run_at = ?, last_run_at = ?,
      last_status = ?, last_session_id = ?, updated_at = ?
     WHERE user_id = ? AND id = ?`,
  ).run(
    patch.name !== undefined ? patch.name.trim() : existing.name,
    patch.hostId ?? existing.hostId,
    patch.provider ?? existing.provider,
    patch.cwd !== undefined ? patch.cwd.trim() : existing.cwd,
    patch.prompt !== undefined ? patch.prompt : existing.prompt,
    patch.model !== undefined ? patch.model : existing.model,
    patch.effort !== undefined ? patch.effort : existing.effort,
    patch.permission !== undefined ? patch.permission : existing.permission,
    patch.scheduleKind ?? existing.scheduleKind,
    patch.scheduleExpr !== undefined ? patch.scheduleExpr.trim() : existing.scheduleExpr,
    patch.timezone !== undefined ? patch.timezone.trim() || "local" : existing.timezone,
    patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
    patch.nextRunAt !== undefined ? patch.nextRunAt : existing.nextRunAt,
    patch.lastRunAt !== undefined ? patch.lastRunAt : existing.lastRunAt,
    patch.lastStatus !== undefined ? patch.lastStatus : existing.lastStatus,
    patch.lastSessionId !== undefined ? patch.lastSessionId : existing.lastSessionId,
    updatedAt,
    userId,
    id,
  );
  return getScheduledTask(userId, id);
}

export function deleteScheduledTask(userId: string, id: string): boolean {
  const result = db.prepare("DELETE FROM scheduled_tasks WHERE user_id = ? AND id = ?").run(userId, id);
  return Number(result.changes) > 0;
}

export function insertScheduledTaskRun(input: {
  id?: string;
  scheduleId: string;
  userId: string;
  hostId: string;
  provider: ProviderId;
  trigger: ScheduledTaskRunTrigger;
  startedAt?: number;
}): ScheduledTaskRunRow {
  const id = input.id?.trim() || `srun_${crypto.randomBytes(6).toString("hex")}`;
  const startedAt = input.startedAt ?? Date.now();
  db.prepare(
    `INSERT INTO scheduled_task_runs (
      id, schedule_id, user_id, host_id, provider, trigger, status,
      session_id, turn_id, summary, error, started_at, finished_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'running', NULL, NULL, NULL, NULL, ?, NULL)`,
  ).run(id, input.scheduleId, input.userId, input.hostId, input.provider, input.trigger, startedAt);
  const row = db
    .prepare(`SELECT ${RUN_COLS} FROM scheduled_task_runs WHERE id = ?`)
    .get(id) as unknown as RawScheduledTaskRunRow;
  return mapRun(row);
}

export function finishScheduledTaskRun(
  runId: string,
  result: {
    status: "succeeded" | "failed";
    sessionId?: string | null;
    turnId?: string | null;
    summary?: string | null;
    error?: string | null;
    finishedAt?: number;
  },
): ScheduledTaskRunRow | null {
  const finishedAt = result.finishedAt ?? Date.now();
  db.prepare(
    `UPDATE scheduled_task_runs
     SET status = ?, session_id = ?, turn_id = ?, summary = ?, error = ?, finished_at = ?
     WHERE id = ?`,
  ).run(
    result.status,
    result.sessionId ?? null,
    result.turnId ?? null,
    result.summary ?? null,
    result.error ?? null,
    finishedAt,
    runId,
  );
  const row = db
    .prepare(`SELECT ${RUN_COLS} FROM scheduled_task_runs WHERE id = ?`)
    .get(runId) as unknown as RawScheduledTaskRunRow | undefined;
  return row ? mapRun(row) : null;
}

export function listRunningScheduledTaskRuns(limit = 32): ScheduledTaskRunRow[] {
  const rows = db
    .prepare(
      `SELECT ${RUN_COLS} FROM scheduled_task_runs
       WHERE status = 'running' AND session_id IS NOT NULL
       ORDER BY started_at ASC
       LIMIT ?`,
    )
    .all(Math.max(1, Math.min(200, limit))) as unknown as RawScheduledTaskRunRow[];
  return rows.map(mapRun);
}

export function attachScheduledTaskRunSession(
  runId: string,
  meta: { sessionId: string; turnId?: string | null; summary?: string | null },
): ScheduledTaskRunRow | null {
  db.prepare(
    `UPDATE scheduled_task_runs
     SET session_id = ?, turn_id = ?, summary = ?
     WHERE id = ? AND status = 'running'`,
  ).run(meta.sessionId, meta.turnId ?? null, meta.summary ?? null, runId);
  const row = db
    .prepare(`SELECT ${RUN_COLS} FROM scheduled_task_runs WHERE id = ?`)
    .get(runId) as unknown as RawScheduledTaskRunRow | undefined;
  return row ? mapRun(row) : null;
}

export function listScheduledTaskRuns(
  userId: string,
  scheduleId: string,
  limit = 50,
): ScheduledTaskRunRow[] {
  const rows = db
    .prepare(
      `SELECT ${RUN_COLS} FROM scheduled_task_runs
       WHERE user_id = ? AND schedule_id = ?
       ORDER BY started_at DESC
       LIMIT ?`,
    )
    .all(userId, scheduleId, Math.max(1, Math.min(200, limit))) as unknown as RawScheduledTaskRunRow[];
  return rows.map(mapRun);
}
