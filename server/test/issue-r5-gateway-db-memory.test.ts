import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "r5-db-"));
process.env.CODEX_HUB_DATA = dataDir;

test("journal_size_limit and cache_size are applied", async () => {
  const { applyMemoryPragmas } = await import("../src/db/core.ts");
  const dbPath = path.join(dataDir, "t.db");
  const database = new DatabaseSync(dbPath);
  database.exec("PRAGMA journal_mode = WAL");
  applyMemoryPragmas(database);
  const jsl = database.prepare("PRAGMA journal_size_limit").get() as Record<string, number>;
  const cs = database.prepare("PRAGMA cache_size").get() as Record<string, number>;
  assert.equal(Object.values(jsl)[0], 4194304);
  assert.equal(Object.values(cs)[0], -16384);
  database.close();
});

test("pruneStorageDirLedger caps 10,000 rows to 3,000 keeping largest dirs", async () => {
  const { pruneStorageDirLedger, upsertStorageDirLedgerBatch, ensureDeviceStorageSchema } =
    await import("../src/db/deviceStorageSchema.ts");
  const database = new DatabaseSync(":memory:");
  ensureDeviceStorageSchema(database);
  const entries = Array.from({ length: 10_000 }, (_, i) => ({
    dirPath: `/d/${i}`,
    mtimeMs: 1,
    entryCount: 1,
    bytes: i,
    files: 1,
  }));
  upsertStorageDirLedgerBatch("u", "h", entries, database);
  upsertStorageDirLedgerBatch("u", "other", entries.slice(0, 5), database);
  const deleted = pruneStorageDirLedger("u", "h", 3000, database);
  assert.equal(deleted, 7000);
  const row = database
    .prepare("SELECT COUNT(*) n, MIN(bytes) m FROM device_storage_dir_ledger WHERE host_id = 'h'")
    .get() as { n: number; m: number };
  assert.equal(row.n, 3000);
  assert.equal(row.m, 7000);
  const other = database
    .prepare("SELECT COUNT(*) n FROM device_storage_dir_ledger WHERE host_id = 'other'")
    .get() as { n: number };
  assert.equal(other.n, 5);
  assert.equal(pruneStorageDirLedger("u", "h", 3000, database), 0);
  database.close();
});

test("checkpointDatabaseWal is safe", async () => {
  const { checkpointDatabaseWal } = await import("../src/db/core.ts");
  const dbPath = path.join(dataDir, "c.db");
  const database = new DatabaseSync(dbPath);
  database.exec("PRAGMA journal_mode = WAL; CREATE TABLE a(x); INSERT INTO a VALUES (1);");
  assert.equal(checkpointDatabaseWal(database, dbPath + "-wal"), "PASSIVE");
  assert.equal(checkpointDatabaseWal(), "PASSIVE");
  database.close();
  assert.equal(checkpointDatabaseWal(database, null), null);
});
