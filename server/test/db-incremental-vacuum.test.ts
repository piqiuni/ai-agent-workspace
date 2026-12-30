import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-db-maint-677-"));
const {
  ensureIncrementalAutoVacuum,
  pruneBoundedOperationalTables,
  readDbStorageStats,
  runIncrementalVacuum,
} = await import("../src/db/maintenance.js");

test.after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore Windows handle delay */
  }
});

test("#677 new DB initializes auto_vacuum=INCREMENTAL (2) and reports redacted integer stats", () => {
  const dbPath = path.join(tmpRoot, "fresh.db");
  const database = new DatabaseSync(dbPath);
  try {
    const res = ensureIncrementalAutoVacuum(database, dbPath);
    assert.equal(res.status, "initialized");
    assert.equal(res.afterMode, 2);
    const stats = readDbStorageStats(database, dbPath);
    assert.equal(stats.autoVacuumMode, 2);
    assert.ok(stats.pageSize > 0);
    assert.equal(JSON.stringify(stats).includes(tmpRoot), false, "stats must not leak filesystem paths");
  } finally {
    database.close();
  }
});

test("#677 legacy NONE(0) DB migrates safely, skips on low disk/tx/env, and stays idempotent", () => {
  const dbPath = path.join(tmpRoot, "legacy.db");
  const database = new DatabaseSync(dbPath);
  try {
    database.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT);");
    const ins = database.prepare("INSERT INTO items (body) VALUES (?)");
    const big = "x".repeat(2000);
    for (let i = 0; i < 60; i += 1) ins.run(big);

    const logs: string[] = [];
    const logFn = (ctx: string, code: string) => { logs.push(`${ctx}:${code}`); };

    // Env skip
    const skippedEnv = ensureIncrementalAutoVacuum(database, dbPath, { skipEnv: true, logDiagnostic: logFn });
    assert.equal(skippedEnv.status, "skipped_env");

    // Low disk skip
    const skippedDisk = ensureIncrementalAutoVacuum(database, dbPath, {
      statfsFn: (() => ({ bavail: 1, bsize: 4096 })) as unknown as typeof fs.statfsSync,
      logDiagnostic: logFn,
    });
    assert.equal(skippedDisk.status, "skipped_low_disk");

    // Active transaction skip
    database.exec("BEGIN IMMEDIATE");
    const skippedTx = ensureIncrementalAutoVacuum(database, dbPath, { logDiagnostic: logFn });
    assert.equal(skippedTx.status, "skipped_in_tx");
    database.exec("COMMIT");

    // Full migration succeeds & preserves rows
    const migrated = ensureIncrementalAutoVacuum(database, dbPath, { logDiagnostic: logFn });
    assert.equal(migrated.status, "migrated");
    assert.equal(migrated.afterMode, 2);
    assert.equal((database.prepare("SELECT COUNT(*) AS c FROM items").get() as { c: number }).c, 60);

    // Second startup is idempotent no-op
    const second = ensureIncrementalAutoVacuum(database, dbPath, { logDiagnostic: logFn });
    assert.equal(second.status, "already_incremental");
  } finally {
    database.close();
  }
});

test("#677 bounded incremental_vacuum reclaims freelist pages after bulk delete while honoring cap N", () => {
  const dbPath = path.join(tmpRoot, "vacuum.db");
  const database = new DatabaseSync(dbPath);
  try {
    ensureIncrementalAutoVacuum(database, dbPath);
    database.exec("CREATE TABLE bulk (id INTEGER PRIMARY KEY, body TEXT);");
    const ins = database.prepare("INSERT INTO bulk (body) VALUES (?)");
    const payload = "z".repeat(4000);
    database.exec("BEGIN");
    for (let i = 0; i < 900; i += 1) ins.run(payload);
    database.exec("COMMIT");
    database.exec("DELETE FROM bulk;");

    const before = readDbStorageStats(database, dbPath);
    assert.ok(before.freelistCount >= 600, `expected >=600 freelist pages, got ${before.freelistCount}`);

    const pass1 = runIncrementalVacuum(database, { maxPagesPerPass: 200 });
    assert.equal(pass1.ran, true);
    assert.ok(pass1.reclaimedPages > 0 && pass1.reclaimedPages <= 200, `bounded reclaim expected, got ${pass1.reclaimedPages}`);

    const pass2 = runIncrementalVacuum(database, { maxPagesPerPass: 1000, minFreelistPages: 128 });
    assert.equal(pass2.ran, true);
    const after = readDbStorageStats(database, dbPath);
    assert.ok(after.freelistCount < before.freelistCount);
    assert.ok(after.dbBytes < before.dbBytes, "file size must shrink after incremental vacuum");
  } finally {
    database.close();
  }
});

test("#677 operational pruning never touches append-only mobile_device_audit", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`
      CREATE TABLE mobile_device_audit (id INTEGER PRIMARY KEY, event TEXT, created_at INTEGER);
      CREATE TRIGGER mobile_device_audit_no_delete BEFORE DELETE ON mobile_device_audit
      BEGIN SELECT RAISE(ABORT, 'append_only'); END;
      INSERT INTO mobile_device_audit (event, created_at) VALUES ('paired', 1);
      CREATE TABLE provider_quota_snapshots (id INTEGER PRIMARY KEY, sampled_at INTEGER);
    `);
    const ins = database.prepare("INSERT INTO provider_quota_snapshots (sampled_at) VALUES (?)");
    for (let i = 0; i < 520; i += 1) ins.run(1_000 + i);
    const pruned = pruneBoundedOperationalTables(database, Date.now());
    assert.equal(pruned.quotaSnapshotsDeleted, 20);
    assert.equal(
      (database.prepare("SELECT COUNT(*) AS c FROM mobile_device_audit").get() as { c: number }).c,
      1,
    );
  } finally {
    database.close();
  }
});
