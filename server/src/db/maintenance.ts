import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

export interface DbStorageStats {
  autoVacuumMode: number;
  pageSize: number;
  pageCount: number;
  freelistCount: number;
  freelistBytes: number;
  dbBytes: number;
  walBytes: number;
}

export interface AutoVacuumMigrationResult {
  status:
    | "already_incremental"
    | "initialized"
    | "migrated"
    | "skipped_env"
    | "skipped_in_tx"
    | "skipped_low_disk"
    | "failed";
  beforeMode: number;
  afterMode: number;
  code?: string;
}

export interface IncrementalVacuumResult {
  ran: boolean;
  reclaimedPages: number;
  beforeFreelist: number;
  afterFreelist: number;
  durationMs: number;
}

function readPragmaInt(database: DatabaseSync, pragma: string): number {
  const row = database.prepare(`PRAGMA ${pragma}`).get() as Record<string, unknown> | undefined;
  if (!row) return 0;
  const value = Object.values(row)[0];
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : 0;
}

function fileSizeSafe(target: string | null): number {
  if (!target) return 0;
  try {
    return fs.statSync(target).size;
  } catch {
    return 0;
  }
}

/** Read-only integer storage metrics; never exposes absolute paths or row content. */
export function readDbStorageStats(
  database: DatabaseSync,
  dbPath: string | null = null,
): DbStorageStats {
  const autoVacuumMode = readPragmaInt(database, "auto_vacuum");
  const pageSize = readPragmaInt(database, "page_size");
  const pageCount = readPragmaInt(database, "page_count");
  const freelistCount = readPragmaInt(database, "freelist_count");
  const dbBytes = dbPath ? fileSizeSafe(dbPath) : pageSize * pageCount;
  const walBytes = dbPath ? fileSizeSafe(`${dbPath}-wal`) : 0;
  return {
    autoVacuumMode,
    pageSize,
    pageCount,
    freelistCount,
    freelistBytes: freelistCount * pageSize,
    dbBytes,
    walBytes,
  };
}

function errorCode(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") return String(code).slice(0, 40);
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && name) return name.slice(0, 40);
  }
  return "unknown";
}

function defaultLogDiagnostic(
  context: string,
  code: string,
  extra: Record<string, unknown> = {},
): void {
  try {
    process.stderr.write(`[db] ${JSON.stringify({ context, code, ...extra })}\n`);
  } catch {
    /* diagnostics are best-effort */
  }
}

function hasSufficientDiskSpace(
  dbPath: string,
  dbBytes: number,
  statfsFn: typeof fs.statfsSync,
): { ok: boolean; freeBytes: number; requiredBytes: number } {
  const requiredBytes = Math.max(2 * dbBytes, 64 * 1024 * 1024);
  try {
    const stat = statfsFn(path.dirname(dbPath));
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    if (!Number.isFinite(freeBytes)) return { ok: true, freeBytes: -1, requiredBytes };
    return { ok: freeBytes >= requiredBytes, freeBytes: Math.trunc(freeBytes), requiredBytes };
  } catch {
    // Filesystems without statfs support proceed only when caller did not forbid migration.
    return { ok: true, freeBytes: -1, requiredBytes };
  }
}

/**
 * Ensures SQLite `auto_vacuum = INCREMENTAL (2)` safely during exclusive startup.
 * Empty DBs enable it in-place; legacy `NONE (0)` DBs run one disk-checked VACUUM.
 */
export function ensureIncrementalAutoVacuum(
  database: DatabaseSync,
  dbPath: string | null,
  options: {
    skipEnv?: boolean;
    statfsFn?: typeof fs.statfsSync;
    logDiagnostic?: typeof defaultLogDiagnostic;
  } = {},
): AutoVacuumMigrationResult {
  const log = options.logDiagnostic ?? defaultLogDiagnostic;
  const beforeMode = readPragmaInt(database, "auto_vacuum");
  if (beforeMode === 2) {
    return { status: "already_incremental", beforeMode, afterMode: 2 };
  }
  if (options.skipEnv ?? process.env.SOVREL_SKIP_DB_VACUUM_MIGRATION === "1") {
    log("auto_vacuum_migration_skipped_env", "env_disabled", { beforeMode });
    return { status: "skipped_env", beforeMode, afterMode: beforeMode };
  }
  if (database.isTransaction) {
    log("auto_vacuum_migration_in_tx", "active_transaction", { beforeMode });
    return { status: "skipped_in_tx", beforeMode, afterMode: beforeMode };
  }
  const pageCount = readPragmaInt(database, "page_count");
  if (pageCount === 0) {
    try {
      database.exec("PRAGMA auto_vacuum = INCREMENTAL;");
      const afterMode = readPragmaInt(database, "auto_vacuum");
      return { status: "initialized", beforeMode, afterMode };
    } catch (error) {
      const code = errorCode(error);
      log("auto_vacuum_init_failed", code, { beforeMode });
      return { status: "failed", beforeMode, afterMode: beforeMode, code };
    }
  }

  const pageSize = readPragmaInt(database, "page_size");
  const dbBytes = dbPath ? Math.max(fileSizeSafe(dbPath), pageCount * pageSize) : pageCount * pageSize;
  if (dbPath) {
    const space = hasSufficientDiskSpace(dbPath, dbBytes, options.statfsFn ?? fs.statfsSync);
    if (!space.ok) {
      log("auto_vacuum_migration_low_disk", "insufficient_disk", {
        freeBytes: space.freeBytes,
        requiredBytes: space.requiredBytes,
      });
      return { status: "skipped_low_disk", beforeMode, afterMode: beforeMode };
    }
  }

  const startedAt = Date.now();
  try {
    database.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    database.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    database.exec("VACUUM;");
    const afterMode = readPragmaInt(database, "auto_vacuum");
    log("auto_vacuum_migrated", afterMode === 2 ? "ok" : "unchanged", {
      beforeMode,
      afterMode,
      durationMs: Date.now() - startedAt,
    });
    return { status: "migrated", beforeMode, afterMode };
  } catch (error) {
    const code = errorCode(error);
    log("auto_vacuum_migration_failed", code, { beforeMode, durationMs: Date.now() - startedAt });
    return { status: "failed", beforeMode, afterMode: readPragmaInt(database, "auto_vacuum"), code };
  }
}

/**
 * Bounded periodic `PRAGMA incremental_vacuum(N)` reclaiming freelist pages
 * without blocking writers with a full VACUUM.
 */
export function runIncrementalVacuum(
  database: DatabaseSync,
  options: {
    minFreelistPages?: number;
    minFreelistRatio?: number;
    minRatioPages?: number;
    maxPagesPerPass?: number;
    logDiagnostic?: typeof defaultLogDiagnostic;
  } = {},
): IncrementalVacuumResult {
  const minFreelistPages = options.minFreelistPages ?? 512;
  const minFreelistRatio = options.minFreelistRatio ?? 0.25;
  const minRatioPages = options.minRatioPages ?? 128;
  const maxPagesPerPass = Math.max(1, Math.trunc(options.maxPagesPerPass ?? 512));
  const log = options.logDiagnostic ?? defaultLogDiagnostic;

  if (database.isTransaction || readPragmaInt(database, "auto_vacuum") !== 2) {
    return { ran: false, reclaimedPages: 0, beforeFreelist: 0, afterFreelist: 0, durationMs: 0 };
  }
  const pageCount = readPragmaInt(database, "page_count");
  const beforeFreelist = readPragmaInt(database, "freelist_count");
  const ratio = pageCount > 0 ? beforeFreelist / pageCount : 0;
  const shouldRun =
    beforeFreelist >= minFreelistPages ||
    (beforeFreelist >= minRatioPages && ratio >= minFreelistRatio);
  if (!shouldRun) {
    return { ran: false, reclaimedPages: 0, beforeFreelist, afterFreelist: beforeFreelist, durationMs: 0 };
  }

  const startedAt = Date.now();
  try {
    database.exec(`PRAGMA incremental_vacuum(${maxPagesPerPass});`);
    const afterFreelist = readPragmaInt(database, "freelist_count");
    const reclaimedPages = Math.max(0, beforeFreelist - afterFreelist);
    const durationMs = Date.now() - startedAt;
    log("incremental_vacuum", "ok", {
      reclaimedPages,
      beforeFreelist,
      afterFreelist,
      maxPagesPerPass,
      durationMs,
    });
    return { ran: true, reclaimedPages, beforeFreelist, afterFreelist, durationMs };
  } catch (error) {
    log("incremental_vacuum_failed", errorCode(error), {
      beforeFreelist,
      durationMs: Date.now() - startedAt,
    });
    return {
      ran: false,
      reclaimedPages: 0,
      beforeFreelist,
      afterFreelist: beforeFreelist,
      durationMs: Date.now() - startedAt,
    };
  }
}

function tableExists(database: DatabaseSync, tableName: string): boolean {
  const row = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) as { 1?: number } | undefined;
  return Boolean(row);
}

/**
 * Bounded retention pruning for non-security operational log tables.
 * NEVER touches `mobile_device_audit` (append-only trigger), `operations`,
 * `task_operations`, or `session_usage_ledger`.
 */
export function pruneBoundedOperationalTables(
  database: DatabaseSync,
  now = Date.now(),
): { scheduledRunsDeleted: number; pmRunEventsDeleted: number; quotaSnapshotsDeleted: number } {
  let scheduledRunsDeleted = 0;
  let pmRunEventsDeleted = 0;
  let quotaSnapshotsDeleted = 0;

  try {
    if (tableExists(database, "scheduled_task_runs")) {
      const cutoff = now - 90 * 24 * 60 * 60 * 1000;
      const res = database
        .prepare(
          `DELETE FROM scheduled_task_runs
           WHERE status != 'running' AND started_at < ?
             AND id NOT IN (
               SELECT id FROM (
                 SELECT id, ROW_NUMBER() OVER (PARTITION BY schedule_id ORDER BY started_at DESC) AS rn
                 FROM scheduled_task_runs
               ) WHERE rn <= 500
             )`,
        )
        .run(cutoff);
      scheduledRunsDeleted = Number(res.changes ?? 0);
    }
  } catch {
    /* schema version or lock; skip safely */
  }

  try {
    if (tableExists(database, "pm_run_events")) {
      const cutoff = now - 90 * 24 * 60 * 60 * 1000;
      const res = database
        .prepare(
          `DELETE FROM pm_run_events
           WHERE created_at < ?
             AND id NOT IN (
               SELECT id FROM pm_run_events ORDER BY created_at DESC LIMIT 2000
             )`,
        )
        .run(cutoff);
      pmRunEventsDeleted = Number(res.changes ?? 0);
    }
  } catch {
    /* schema version or lock; skip safely */
  }

  try {
    if (tableExists(database, "provider_quota_snapshots")) {
      const cutoff = now - 30 * 24 * 60 * 60 * 1000;
      const res = database
        .prepare(
          `DELETE FROM provider_quota_snapshots
           WHERE sampled_at < ?
             AND id NOT IN (
               SELECT id FROM provider_quota_snapshots ORDER BY sampled_at DESC LIMIT 500
             )`,
        )
        .run(cutoff);
      quotaSnapshotsDeleted = Number(res.changes ?? 0);
    }
  } catch {
    /* schema version or lock; skip safely */
  }

  return { scheduledRunsDeleted, pmRunEventsDeleted, quotaSnapshotsDeleted };
}
