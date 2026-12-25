import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { db as coreDb } from "../db/core.js";
import { redactSensitiveText } from "../sessions/redaction.js";
import { DEFAULT_RECAP_SCOPE, RecapDomainError, type RecapScopeConfig } from "./types.js";
import {
  DEFAULT_RECAP_SETTINGS,
  EMPTY_COVERAGE,
  EMPTY_EXECUTOR,
  normalizeRecapSettings,
  type RecapCoverageSnapshot,
  type RecapDocumentRecord,
  type RecapDocumentStatus,
  type RecapExecutorDescriptor,
  type RecapExecutorUsage,
  type RecapMicroSummary,
  type RecapMicroSummaryRecord,
  type RecapPeriodKind,
  type RecapRevisionRecord,
  type RecapRunRecord,
  type RecapRunStatus,
  type RecapSettings,
} from "./storeTypes.js";

export * from "./storeTypes.js";

function tableNeedsYearlyCheckConstraint(database: DatabaseSync, tableName: string): boolean {
  const row = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { sql?: string } | undefined;
  return Boolean(row?.sql && !row.sql.includes("'yearly'"));
}

/** Rebuild a SQLite table safely to widen a CHECK constraint while preserving all rows and indexes. */
export function rebuildTableWithUpdatedCheck(
  database: DatabaseSync,
  tableName: string,
  createNewSql: string,
  copySql: string,
  indexSql: string,
): void {
  const fkRow = database.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined;
  const hadForeignKeys = Number(fkRow?.foreign_keys ?? 0) === 1;
  if (hadForeignKeys) database.exec("PRAGMA foreign_keys = OFF");
  try {
    database.exec("BEGIN IMMEDIATE");
    try {
      database.exec(`DROP TABLE IF EXISTS ${tableName}_new;`);
      database.exec(createNewSql);
      database.exec(copySql);
      database.exec(`DROP TABLE ${tableName};`);
      database.exec(`ALTER TABLE ${tableName}_new RENAME TO ${tableName};`);
      database.exec(indexSql);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  } finally {
    if (hadForeignKeys) database.exec("PRAGMA foreign_keys = ON");
  }
}

export function ensureRecapSchema(database: DatabaseSync = coreDb): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS recap_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  config_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS recap_micro_summaries (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  identity_key TEXT NOT NULL,
  period_key TEXT NOT NULL,
  last_turn_digest TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, identity_key, period_key)
);
CREATE TABLE IF NOT EXISTS recap_documents (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_kind TEXT NOT NULL CHECK (period_kind IN ('daily', 'weekly', 'monthly', 'yearly', 'custom')),
  period_key TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  cutover_hour INTEGER NOT NULL,
  scope_json TEXT NOT NULL,
  coverage_json TEXT NOT NULL,
  executor_json TEXT NOT NULL,
  generated_markdown TEXT NOT NULL,
  notes_markdown TEXT NOT NULL,
  full_markdown TEXT NOT NULL,
  revision INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ready', 'partial', 'empty')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, period_kind, period_key)
);
CREATE INDEX IF NOT EXISTS idx_recap_documents_user_updated
  ON recap_documents(user_id, period_kind, period_key DESC);
CREATE TABLE IF NOT EXISTS recap_revisions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_kind TEXT NOT NULL CHECK (period_kind IN ('daily', 'weekly', 'monthly', 'yearly', 'custom')),
  period_key TEXT NOT NULL,
  revision INTEGER NOT NULL,
  previous_markdown TEXT NOT NULL,
  next_markdown TEXT NOT NULL,
  reason TEXT NOT NULL,
  executor_json TEXT NOT NULL,
  coverage_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, period_kind, period_key, revision)
);
CREATE INDEX IF NOT EXISTS idx_recap_revisions_doc
  ON recap_revisions(user_id, period_kind, period_key, revision DESC);
CREATE TABLE IF NOT EXISTS recap_runs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_kind TEXT NOT NULL CHECK (period_kind IN ('daily', 'weekly', 'monthly', 'yearly', 'custom')),
  period_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed', 'unknown')),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  error TEXT,
  session_id TEXT,
  cache_hits INTEGER NOT NULL DEFAULT 0,
  cache_misses INTEGER NOT NULL DEFAULT 0,
  usage_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_recap_runs_user_started
  ON recap_runs(user_id, started_at DESC, id DESC);
`);
  const runCols = database.prepare("PRAGMA table_info(recap_runs)").all() as Array<{ name?: string }>;
  if (!runCols.some((col) => col.name === "usage_json")) {
    database.exec("ALTER TABLE recap_runs ADD COLUMN usage_json TEXT");
  }

  if (tableNeedsYearlyCheckConstraint(database, "recap_documents")) {
    rebuildTableWithUpdatedCheck(
      database,
      "recap_documents",
      `CREATE TABLE recap_documents_new (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        period_kind TEXT NOT NULL CHECK (period_kind IN ('daily', 'weekly', 'monthly', 'yearly', 'custom')),
        period_key TEXT NOT NULL,
        time_zone TEXT NOT NULL,
        cutover_hour INTEGER NOT NULL,
        scope_json TEXT NOT NULL,
        coverage_json TEXT NOT NULL,
        executor_json TEXT NOT NULL,
        generated_markdown TEXT NOT NULL,
        notes_markdown TEXT NOT NULL,
        full_markdown TEXT NOT NULL,
        revision INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ready', 'partial', 'empty')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, period_kind, period_key)
      );`,
      `INSERT INTO recap_documents_new (
        user_id, period_kind, period_key, time_zone, cutover_hour,
        scope_json, coverage_json, executor_json,
        generated_markdown, notes_markdown, full_markdown,
        revision, status, created_at, updated_at
      ) SELECT
        user_id, period_kind, period_key, time_zone, cutover_hour,
        scope_json, coverage_json, executor_json,
        generated_markdown, notes_markdown, full_markdown,
        revision, status, created_at, updated_at
      FROM recap_documents;`,
      `CREATE INDEX IF NOT EXISTS idx_recap_documents_user_updated
        ON recap_documents(user_id, period_kind, period_key DESC);`,
    );
  }

  if (tableNeedsYearlyCheckConstraint(database, "recap_revisions")) {
    rebuildTableWithUpdatedCheck(
      database,
      "recap_revisions",
      `CREATE TABLE recap_revisions_new (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        period_kind TEXT NOT NULL CHECK (period_kind IN ('daily', 'weekly', 'monthly', 'yearly', 'custom')),
        period_key TEXT NOT NULL,
        revision INTEGER NOT NULL,
        previous_markdown TEXT NOT NULL,
        next_markdown TEXT NOT NULL,
        reason TEXT NOT NULL,
        executor_json TEXT NOT NULL,
        coverage_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (user_id, period_kind, period_key, revision)
      );`,
      `INSERT INTO recap_revisions_new (
        id, user_id, period_kind, period_key, revision,
        previous_markdown, next_markdown, reason, executor_json, coverage_json, created_at
      ) SELECT
        id, user_id, period_kind, period_key, revision,
        previous_markdown, next_markdown, reason, executor_json, coverage_json, created_at
      FROM recap_revisions;`,
      `CREATE INDEX IF NOT EXISTS idx_recap_revisions_doc
        ON recap_revisions(user_id, period_kind, period_key, revision DESC);`,
    );
  }

  if (tableNeedsYearlyCheckConstraint(database, "recap_runs")) {
    rebuildTableWithUpdatedCheck(
      database,
      "recap_runs",
      `CREATE TABLE recap_runs_new (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        period_kind TEXT NOT NULL CHECK (period_kind IN ('daily', 'weekly', 'monthly', 'yearly', 'custom')),
        period_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed', 'unknown')),
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        error TEXT,
        session_id TEXT,
        cache_hits INTEGER NOT NULL DEFAULT 0,
        cache_misses INTEGER NOT NULL DEFAULT 0,
        usage_json TEXT
      );`,
      `INSERT INTO recap_runs_new (
        id, user_id, period_kind, period_key, status, started_at,
        finished_at, error, session_id, cache_hits, cache_misses, usage_json
      ) SELECT
        id, user_id, period_kind, period_key, status, started_at,
        finished_at, error, session_id, cache_hits, cache_misses, usage_json
      FROM recap_runs;`,
      `CREATE INDEX IF NOT EXISTS idx_recap_runs_user_started
        ON recap_runs(user_id, started_at DESC, id DESC);`,
    );
  }
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function getRecapSettings(userId: string, database: DatabaseSync = coreDb): RecapSettings {
  ensureRecapSchema(database);
  const row = database
    .prepare("SELECT config_json FROM recap_settings WHERE user_id = ?")
    .get(userId) as { config_json?: string } | undefined;
  if (!row?.config_json) return { ...DEFAULT_RECAP_SETTINGS, scope: { ...DEFAULT_RECAP_SCOPE } };
  try {
    return normalizeRecapSettings(JSON.parse(row.config_json));
  } catch {
    return { ...DEFAULT_RECAP_SETTINGS, scope: { ...DEFAULT_RECAP_SCOPE } };
  }
}

export function saveRecapSettings(
  userId: string,
  raw: unknown,
  database: DatabaseSync = coreDb,
  now = Date.now(),
): RecapSettings {
  ensureRecapSchema(database);
  const next = normalizeRecapSettings(raw, getRecapSettings(userId, database));
  database
    .prepare(
      `INSERT INTO recap_settings (user_id, config_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
    )
    .run(userId, JSON.stringify(next), now);
  return next;
}

export function getMicroSummary(
  userId: string,
  identityKey: string,
  periodKey: string,
  database: DatabaseSync = coreDb,
): RecapMicroSummaryRecord | null {
  ensureRecapSchema(database);
  const row = database
    .prepare("SELECT * FROM recap_micro_summaries WHERE user_id = ? AND identity_key = ? AND period_key = ?")
    .get(userId, identityKey, periodKey) as Record<string, unknown> | undefined;
  if (!row) return null;
  const summary = parseJsonSafe<RecapMicroSummary | null>(row.summary_json, null);
  if (!summary) return null;
  return {
    userId: String(row.user_id),
    identityKey: String(row.identity_key),
    periodKey: String(row.period_key),
    lastTurnDigest: String(row.last_turn_digest),
    summary,
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export function upsertMicroSummary(
  userId: string,
  periodKey: string,
  lastTurnDigest: string,
  summary: RecapMicroSummary,
  database: DatabaseSync = coreDb,
  now = Date.now(),
): void {
  ensureRecapSchema(database);
  database
    .prepare(
      `INSERT INTO recap_micro_summaries (user_id, identity_key, period_key, last_turn_digest, summary_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, identity_key, period_key) DO UPDATE SET
         last_turn_digest = excluded.last_turn_digest,
         summary_json = excluded.summary_json,
         updated_at = excluded.updated_at`,
    )
    .run(userId, summary.identityKey, periodKey, lastTurnDigest, JSON.stringify(summary), now);
}

function rowToDocument(row: Record<string, unknown>): RecapDocumentRecord {
  return {
    userId: String(row.user_id),
    periodKind: String(row.period_kind) as RecapPeriodKind,
    periodKey: String(row.period_key),
    timeZone: String(row.time_zone),
    cutoverHour: Number(row.cutover_hour ?? 0),
    scope: parseJsonSafe<RecapScopeConfig>(row.scope_json, { ...DEFAULT_RECAP_SCOPE }),
    coverage: parseJsonSafe<RecapCoverageSnapshot>(row.coverage_json, EMPTY_COVERAGE),
    executor: parseJsonSafe<RecapExecutorDescriptor>(row.executor_json, EMPTY_EXECUTOR),
    generatedMarkdown: String(row.generated_markdown ?? ""),
    notesMarkdown: String(row.notes_markdown ?? ""),
    fullMarkdown: String(row.full_markdown ?? ""),
    revision: Number(row.revision ?? 1),
    status: String(row.status ?? "ready") as RecapDocumentStatus,
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export function getRecapDocument(
  userId: string,
  periodKind: RecapPeriodKind,
  periodKey: string,
  database: DatabaseSync = coreDb,
): RecapDocumentRecord | null {
  ensureRecapSchema(database);
  const row = database
    .prepare("SELECT * FROM recap_documents WHERE user_id = ? AND period_kind = ? AND period_key = ?")
    .get(userId, periodKind, periodKey) as Record<string, unknown> | undefined;
  return row ? rowToDocument(row) : null;
}

export function listRecapDocuments(
  userId: string,
  options: { periodKind?: RecapPeriodKind; limit?: number } = {},
  database: DatabaseSync = coreDb,
): RecapDocumentRecord[] {
  ensureRecapSchema(database);
  const clauses = ["user_id = ?"];
  const params: Array<string | number> = [userId];
  if (options.periodKind) {
    clauses.push("period_kind = ?");
    params.push(options.periodKind);
  }
  params.push(Math.min(Math.max(Math.trunc(options.limit ?? 90), 1), 365));
  const rows = database
    .prepare(`SELECT * FROM recap_documents WHERE ${clauses.join(" AND ")} ORDER BY period_key DESC, updated_at DESC LIMIT ?`)
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map(rowToDocument);
}

export function saveRecapDocumentWithRevision(
  input: {
    userId: string;
    periodKind: RecapPeriodKind;
    periodKey: string;
    timeZone: string;
    cutoverHour: number;
    scope: RecapScopeConfig;
    coverage: RecapCoverageSnapshot;
    executor: RecapExecutorDescriptor;
    generatedMarkdown: string;
    notesMarkdown: string;
    fullMarkdown: string;
    status: RecapDocumentStatus;
    reason: string;
    now?: number;
  },
  database: DatabaseSync = coreDb,
): RecapDocumentRecord {
  ensureRecapSchema(database);
  const now = input.now ?? Date.now();
  database.exec("BEGIN IMMEDIATE");
  try {
    const existing = getRecapDocument(input.userId, input.periodKind, input.periodKey, database);
    const revision = (existing?.revision ?? 0) + 1;
    const createdAt = existing?.createdAt ?? now;
    const previousMarkdown = existing?.fullMarkdown ?? "";
    database
      .prepare(
        `INSERT INTO recap_documents (
           user_id, period_kind, period_key, time_zone, cutover_hour,
           scope_json, coverage_json, executor_json,
           generated_markdown, notes_markdown, full_markdown,
           revision, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, period_kind, period_key) DO UPDATE SET
           time_zone = excluded.time_zone, cutover_hour = excluded.cutover_hour,
           scope_json = excluded.scope_json, coverage_json = excluded.coverage_json,
           executor_json = excluded.executor_json, generated_markdown = excluded.generated_markdown,
           notes_markdown = excluded.notes_markdown, full_markdown = excluded.full_markdown,
           revision = excluded.revision, status = excluded.status, updated_at = excluded.updated_at`,
      )
      .run(
        input.userId, input.periodKind, input.periodKey, input.timeZone, input.cutoverHour,
        JSON.stringify(input.scope), JSON.stringify(input.coverage), JSON.stringify(input.executor),
        input.generatedMarkdown, input.notesMarkdown, input.fullMarkdown,
        revision, input.status, createdAt, now,
      );
    database
      .prepare(
        `INSERT INTO recap_revisions (
           id, user_id, period_kind, period_key, revision,
           previous_markdown, next_markdown, reason, executor_json, coverage_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        crypto.randomUUID(), input.userId, input.periodKind, input.periodKey, revision,
        previousMarkdown, input.fullMarkdown, input.reason,
        JSON.stringify(input.executor), JSON.stringify(input.coverage), now,
      );
    database.exec("COMMIT");
    return {
      userId: input.userId, periodKind: input.periodKind, periodKey: input.periodKey,
      timeZone: input.timeZone, cutoverHour: input.cutoverHour, scope: input.scope,
      coverage: input.coverage, executor: input.executor,
      generatedMarkdown: input.generatedMarkdown, notesMarkdown: input.notesMarkdown,
      fullMarkdown: input.fullMarkdown, revision, status: input.status, createdAt, updatedAt: now,
    };
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function listRecapRevisions(
  userId: string,
  periodKind: RecapPeriodKind,
  periodKey: string,
  limit = 30,
  database: DatabaseSync = coreDb,
): RecapRevisionRecord[] {
  ensureRecapSchema(database);
  const rows = database
    .prepare(
      `SELECT * FROM recap_revisions WHERE user_id = ? AND period_kind = ? AND period_key = ?
       ORDER BY revision DESC LIMIT ?`,
    )
    .all(userId, periodKind, periodKey, Math.min(Math.max(Math.trunc(limit), 1), 100)) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: String(row.id), userId: String(row.user_id),
    periodKind: String(row.period_kind) as RecapPeriodKind, periodKey: String(row.period_key),
    revision: Number(row.revision ?? 1), previousMarkdown: String(row.previous_markdown ?? ""),
    nextMarkdown: String(row.next_markdown ?? ""), reason: String(row.reason ?? "generate"),
    executor: parseJsonSafe<RecapExecutorDescriptor>(row.executor_json, EMPTY_EXECUTOR),
    coverage: parseJsonSafe<RecapCoverageSnapshot>(row.coverage_json, EMPTY_COVERAGE),
    createdAt: Number(row.created_at ?? 0),
  }));
}

function rowToRun(row: Record<string, unknown>): RecapRunRecord {
  return {
    id: String(row.id), userId: String(row.user_id),
    periodKind: String(row.period_kind) as RecapPeriodKind, periodKey: String(row.period_key),
    status: String(row.status) as RecapRunStatus, startedAt: Number(row.started_at ?? 0),
    finishedAt: row.finished_at == null ? null : Number(row.finished_at),
    error: row.error == null ? null : String(row.error),
    sessionId: row.session_id == null ? null : String(row.session_id),
    cacheHits: Number(row.cache_hits ?? 0), cacheMisses: Number(row.cache_misses ?? 0),
    usage: parseJsonSafe<RecapExecutorUsage | null>(row.usage_json, null),
  };
}

export function createRecapRun(
  userId: string,
  periodKind: RecapPeriodKind,
  periodKey: string,
  database: DatabaseSync = coreDb,
  now = Date.now(),
): RecapRunRecord {
  ensureRecapSchema(database);
  const id = crypto.randomUUID();
  database
    .prepare(
      `INSERT INTO recap_runs (id, user_id, period_kind, period_key, status, started_at, cache_hits, cache_misses)
       VALUES (?, ?, ?, ?, 'running', ?, 0, 0)`,
    )
    .run(id, userId, periodKind, periodKey, now);
  return {
    id, userId, periodKind, periodKey, status: "running",
    startedAt: now, finishedAt: null, error: null, sessionId: null, cacheHits: 0, cacheMisses: 0,
  };
}

export function finishRecapRun(
  userId: string,
  runId: string,
  patch: {
    status: Exclude<RecapRunStatus, "running">;
    error?: string | null;
    sessionId?: string | null;
    cacheHits?: number;
    cacheMisses?: number;
    usage?: RecapExecutorUsage | null;
    finishedAt?: number;
  },
  database: DatabaseSync = coreDb,
): RecapRunRecord {
  ensureRecapSchema(database);
  const finishedAt = patch.finishedAt ?? Date.now();
  const safeError = patch.error ? redactSensitiveText(patch.error, 400) : null;
  const usageJson = patch.usage ? JSON.stringify(patch.usage) : null;
  database
    .prepare(
      `UPDATE recap_runs
       SET status = ?, finished_at = ?, error = ?, session_id = ?, cache_hits = ?, cache_misses = ?, usage_json = ?
       WHERE user_id = ? AND id = ?`,
    )
    .run(
      patch.status, finishedAt, safeError, patch.sessionId ?? null,
      Math.max(0, Math.trunc(patch.cacheHits ?? 0)),
      Math.max(0, Math.trunc(patch.cacheMisses ?? 0)), usageJson, userId, runId,
    );
  const row = database
    .prepare("SELECT * FROM recap_runs WHERE user_id = ? AND id = ?")
    .get(userId, runId) as Record<string, unknown> | undefined;
  if (!row) throw new RecapDomainError("not_found", "Recap run not found", 404);
  return rowToRun(row);
}

export function listRecapRuns(
  userId: string,
  options: { periodKey?: string; limit?: number } = {},
  database: DatabaseSync = coreDb,
): RecapRunRecord[] {
  ensureRecapSchema(database);
  const clauses = ["user_id = ?"];
  const params: Array<string | number> = [userId];
  if (options.periodKey) {
    clauses.push("period_key = ?");
    params.push(options.periodKey);
  }
  params.push(Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200));
  const rows = database
    .prepare(`SELECT * FROM recap_runs WHERE ${clauses.join(" AND ")} ORDER BY started_at DESC, id DESC LIMIT ?`)
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map(rowToRun);
}

/** Transition leftover running rows to unknown on startup without auto-replaying. */
export function recoverInterruptedRecapRuns(database: DatabaseSync = coreDb, now = Date.now()): number {
  ensureRecapSchema(database);
  const result = database
    .prepare(
      `UPDATE recap_runs
       SET status = 'unknown', finished_at = COALESCE(finished_at, ?), error = COALESCE(error, 'interrupted_by_restart')
       WHERE status = 'running'`,
    )
    .run(now);
  return Number(result.changes ?? 0);
}
