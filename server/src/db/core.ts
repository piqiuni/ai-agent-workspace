import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensureDataDir, env } from "../env.js";
import {
  ensureIncrementalAutoVacuum,
  pruneBoundedOperationalTables,
  readDbStorageStats as readDbStorageStatsInternal,
  runIncrementalVacuum as runIncrementalVacuumInternal,
  type DbStorageStats,
} from "./maintenance.js";

ensureDataDir();

export const hubDbPath = path.join(env.dataDir, "hub.db");

/** The single SQLite connection shared by every db module. */
export const db = new DatabaseSync(hubDbPath);
db.exec(
  "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 1000;",
);
ensureIncrementalAutoVacuum(db, hubDbPath, { logDiagnostic: logDbDiagnostic });

/** Bound WAL file / page cache growth. Safe to run on any connection. */
export function applyMemoryPragmas(database: DatabaseSync): void {
  database.exec("PRAGMA journal_size_limit = 4194304; PRAGMA cache_size = -16384;");
}
applyMemoryPragmas(db);

const WAL_TRUNCATE_THRESHOLD_BYTES = 8 * 1024 * 1024;

/**
 * Lightweight WAL checkpoint. PASSIVE never blocks writers; TRUNCATE only when
 * the WAL file is already above 8 MB. Returns the mode used, or null on failure.
 */
export function checkpointDatabaseWal(
  database: DatabaseSync = db,
  walPath: string | null = path.join(env.dataDir, "hub.db-wal"),
): "PASSIVE" | "TRUNCATE" | null {
  try {
    let mode: "PASSIVE" | "TRUNCATE" = "PASSIVE";
    try {
      if (walPath && fs.statSync(walPath).size > WAL_TRUNCATE_THRESHOLD_BYTES) mode = "TRUNCATE";
    } catch {
      /* no WAL file yet */
    }
    database.exec(`PRAGMA wal_checkpoint(${mode})`);
    return mode;
  } catch (error) {
    logDbDiagnostic("wal_checkpoint_light", dbDiagnosticCode(error));
    return null;
  }
}

export { ensureIncrementalAutoVacuum, pruneBoundedOperationalTables, type DbStorageStats } from "./maintenance.js";

export function readDbStorageStats(database: DatabaseSync = db, dbPath: string | null = hubDbPath): DbStorageStats {
  return readDbStorageStatsInternal(database, dbPath);
}

export function runIncrementalVacuum(database: DatabaseSync = db) {
  return runIncrementalVacuumInternal(database, { logDiagnostic: logDbDiagnostic });
}

checkpointDatabaseWal();
runIncrementalVacuum(db);
let walMaintenanceTick = 0;
const walMaintenanceTimer = setInterval(() => {
  walMaintenanceTick += 1;
  checkpointDatabaseWal();
  runIncrementalVacuum(db);
  if (walMaintenanceTick % 4 === 0) pruneBoundedOperationalTables(db);
}, 15 * 60 * 1000);
walMaintenanceTimer.unref();

/** Best-effort WAL checkpoint for clean shutdown; never throws if locked or closed. */
export function checkpointDatabase(): void {
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (error) {
    logDbDiagnostic("wal_checkpoint", dbDiagnosticCode(error));
  }
}

/** Structured stderr only; never echo a data path or row content. */
export function logDbDiagnostic(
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

/** Error identity only: messages can embed data paths. */
export function dbDiagnosticCode(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") return String(code).slice(0, 40);
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && name) return name.slice(0, 40);
  }
  return typeof error === "string" ? error.slice(0, 40) : "unknown";
}

/**
 * A ROLLBACK failure must not replace the operation's original error, and it
 * must not disappear either. The original cause is always rethrown.
 */
export function rollbackAndRethrow(cause: unknown): never {
  try {
    db.exec("ROLLBACK");
  } catch (error) {
    logDbDiagnostic("transaction_rollback", dbDiagnosticCode(error));
  }
  throw cause;
}

export function inImmediateTransaction<T>(operation: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (cause) {
    rollbackAndRethrow(cause);
  }
}

/** JSON stored in a nullable TEXT column; malformed payloads yield null. */
export function parseJsonSafe<T = unknown>(value: unknown): T | null {
  try {
    return JSON.parse(String(value)) as T;
  } catch {
    return null;
  }
}
