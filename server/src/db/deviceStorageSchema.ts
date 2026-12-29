import type { DatabaseSync } from "node:sqlite";
import { db as defaultDb } from "./core.js";

export interface StorageDirLedgerEntry {
  dirPath: string;
  mtimeMs: number;
  entryCount: number;
  bytes: number;
  files: number;
}

export interface PersistedStorageReportRecord {
  userId: string;
  hostId: string;
  reportJson: string;
  scannedAt: number;
  scanMethod: string;
  updatedAt: number;
}

const initializedDatabases = new WeakSet<DatabaseSync>();

/**
 * Idempotent SQLite schema for persisted Device Storage reports and the
 * incremental directory ledger. Initialized lazily so callers and isolated
 * test databases never depend on global bootstrap order.
 */
export function ensureDeviceStorageSchema(database: DatabaseSync = defaultDb): void {
  if (initializedDatabases.has(database)) return;
  database.exec(`
CREATE TABLE IF NOT EXISTS device_storage_reports (
  user_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  report_json TEXT NOT NULL,
  scanned_at INTEGER NOT NULL,
  scan_method TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, host_id)
);

CREATE TABLE IF NOT EXISTS device_storage_dir_ledger (
  user_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  dir_path TEXT NOT NULL,
  mtime_ms REAL NOT NULL,
  entry_count INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  files INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, host_id, dir_path)
);

CREATE INDEX IF NOT EXISTS idx_device_storage_dir_ledger_host
  ON device_storage_dir_ledger(user_id, host_id);
`);
  initializedDatabases.add(database);
}

export function getPersistedStorageReport(
  userId: string,
  hostId: string,
  database: DatabaseSync = defaultDb,
): PersistedStorageReportRecord | null {
  ensureDeviceStorageSchema(database);
  const row = database
    .prepare(
      `SELECT user_id, host_id, report_json, scanned_at, scan_method, updated_at
       FROM device_storage_reports
       WHERE user_id = ? AND host_id = ?`,
    )
    .get(userId, hostId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    userId: String(row.user_id),
    hostId: String(row.host_id),
    reportJson: String(row.report_json),
    scannedAt: Number(row.scanned_at),
    scanMethod: String(row.scan_method),
    updatedAt: Number(row.updated_at),
  };
}

export function upsertPersistedStorageReport(
  userId: string,
  hostId: string,
  report: { scannedAt: number; scanMethod: string; [key: string]: unknown },
  database: DatabaseSync = defaultDb,
): void {
  ensureDeviceStorageSchema(database);
  const now = Date.now();
  database
    .prepare(
      `INSERT INTO device_storage_reports (
         user_id, host_id, report_json, scanned_at, scan_method, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, host_id) DO UPDATE SET
         report_json = excluded.report_json,
         scanned_at = excluded.scanned_at,
         scan_method = excluded.scan_method,
         updated_at = excluded.updated_at`,
    )
    .run(userId, hostId, JSON.stringify(report), report.scannedAt, report.scanMethod, now);
}

export function deletePersistedStorageReport(
  userId: string,
  hostId: string,
  database: DatabaseSync = defaultDb,
): void {
  ensureDeviceStorageSchema(database);
  database
    .prepare("DELETE FROM device_storage_reports WHERE user_id = ? AND host_id = ?")
    .run(userId, hostId);
}

export function loadStorageDirLedger(
  userId: string,
  hostId: string,
  database: DatabaseSync = defaultDb,
): Map<string, StorageDirLedgerEntry> {
  ensureDeviceStorageSchema(database);
  const rows = database
    .prepare(
      `SELECT dir_path, mtime_ms, entry_count, bytes, files
       FROM device_storage_dir_ledger
       WHERE user_id = ? AND host_id = ?`,
    )
    .all(userId, hostId) as Array<Record<string, unknown>>;
  const map = new Map<string, StorageDirLedgerEntry>();
  for (const row of rows) {
    const dirPath = String(row.dir_path);
    map.set(dirPath, {
      dirPath,
      mtimeMs: Number(row.mtime_ms),
      entryCount: Number(row.entry_count),
      bytes: Number(row.bytes),
      files: Number(row.files),
    });
  }
  return map;
}

export function upsertStorageDirLedgerBatch(
  userId: string,
  hostId: string,
  entries: readonly StorageDirLedgerEntry[],
  database: DatabaseSync = defaultDb,
): void {
  if (entries.length === 0) return;
  ensureDeviceStorageSchema(database);
  const now = Date.now();
  const stmt = database.prepare(
    `INSERT INTO device_storage_dir_ledger (
       user_id, host_id, dir_path, mtime_ms, entry_count, bytes, files, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, host_id, dir_path) DO UPDATE SET
       mtime_ms = excluded.mtime_ms,
       entry_count = excluded.entry_count,
       bytes = excluded.bytes,
       files = excluded.files,
       updated_at = excluded.updated_at`,
  );
  const ownsTx = !database.isTransaction;
  if (ownsTx) database.exec("BEGIN IMMEDIATE");
  try {
    for (const entry of entries) {
      stmt.run(
        userId,
        hostId,
        entry.dirPath,
        entry.mtimeMs,
        entry.entryCount,
        entry.bytes,
        entry.files,
        now,
      );
    }
    if (ownsTx) database.exec("COMMIT");
  } catch (error) {
    if (ownsTx) {
      try {
        database.exec("ROLLBACK");
      } catch {
        /* preserve original error */
      }
    }
    throw error;
  }
}

/**
 * Keep only the `maxEntries` heaviest directories (bytes DESC, updated_at DESC)
 * for a host. Returns the number of rows deleted; never throws.
 */
export function pruneStorageDirLedger(
  userId: string,
  hostId: string,
  maxEntries = 3000,
  database: DatabaseSync = defaultDb,
): number {
  try {
    ensureDeviceStorageSchema(database);
    const cap = Math.max(0, Math.floor(maxEntries));
    const count = Number(
      (
        database
          .prepare("SELECT COUNT(*) AS n FROM device_storage_dir_ledger WHERE user_id = ? AND host_id = ?")
          .get(userId, hostId) as { n: number }
      ).n,
    );
    if (count <= cap) return 0;
    const result = database
      .prepare(
        `DELETE FROM device_storage_dir_ledger
         WHERE user_id = ? AND host_id = ? AND dir_path NOT IN (
           SELECT dir_path FROM device_storage_dir_ledger
           WHERE user_id = ? AND host_id = ?
           ORDER BY bytes DESC, updated_at DESC, dir_path ASC
           LIMIT ?
         )`,
      )
      .run(userId, hostId, userId, hostId, cap);
    return Number(result.changes);
  } catch {
    return 0;
  }
}

export function pruneAllStorageDirLedgers(
  maxEntriesPerHost = 3000,
  database: DatabaseSync = defaultDb,
): number {
  ensureDeviceStorageSchema(database);
  const hosts = database
    .prepare(
      `SELECT user_id AS userId, host_id AS hostId
       FROM device_storage_dir_ledger
       GROUP BY user_id, host_id
       HAVING COUNT(*) > ?`,
    )
    .all(maxEntriesPerHost) as Array<{ userId: string; hostId: string }>;
  let totalDeleted = 0;
  for (const { userId, hostId } of hosts) {
    totalDeleted += pruneStorageDirLedger(userId, hostId, maxEntriesPerHost, database);
  }
  if (totalDeleted >= 1000) {
    try {
      database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      /* checkpoint is best-effort */
    }
  }
  return totalDeleted;
}

export function clearStorageDirLedger(
  userId: string,
  hostId: string,
  database: DatabaseSync = defaultDb,
): void {
  ensureDeviceStorageSchema(database);
  database
    .prepare("DELETE FROM device_storage_dir_ledger WHERE user_id = ? AND host_id = ?")
    .run(userId, hostId);
}
