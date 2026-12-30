import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  aggregateScenarioSamples,
  assertSafeAttachTarget,
  classifyDesktopProcess,
  computeCpuAndIoDelta,
  evaluateResourceBudgets,
  median,
  mode,
  parseBaselineCliArgs,
  sampleSqliteDbStats,
  sanitizeBaselineReport,
} from "./measure-resource-baseline-lib.mjs";

test("#679 CLI parser supports synthetic/tauri-attach/steady-state modes and clamps ranges", () => {
  const opts = parseBaselineCliArgs([
    "--mode=tauri-attach",
    "--phase=minimized",
    "--pid=1234",
    "--steady-state",
    "--samples=40",
    "--warmup-ms=150000",
    "--check-budgets",
    "--read-only-attach",
  ]);
  assert.equal(opts.mode, "tauri-attach");
  assert.equal(opts.phase, "minimized");
  assert.equal(opts.pid, 1234);
  assert.equal(opts.samples, 40);
  assert.equal(opts.warmupMs, 150_000);
  assert.equal(opts.checkBudgets, true);
  assert.equal(opts.readOnlyAttach, true);
});

test("#679 assertSafeAttachTarget rejects production port 8060 and prod dataDir without read-only flag", () => {
  assert.throws(() => assertSafeAttachTarget({ port: 8060 }), /8060/);
  assert.doesNotThrow(() => assertSafeAttachTarget({ port: 8060, readOnlyAttach: true }));
  assert.throws(() => assertSafeAttachTarget({ dataDir: "C:\\Users\\demo\\AppData\\Local\\com.piqiuni.aiagentworkspace" }), /production/);
  assert.doesNotThrow(() => assertSafeAttachTarget({ dataDir: "C:\\Users\\demo\\AppData\\Local\\com.piqiuni.aiagentworkspace", readOnlyAttach: true }));
});

test("#679 process classification, median/mode, CPU/IO delta, and aggregation work deterministically", () => {
  assert.equal(classifyDesktopProcess({ name: "msedgewebview2", commandLine: "--type=renderer" }), "webview-renderer");
  assert.equal(classifyDesktopProcess({ name: "msedgewebview2", commandLine: "--type=gpu-process" }), "webview-gpu");
  assert.equal(classifyDesktopProcess({ name: "msedgewebview2", commandLine: "--type=utility" }), "webview-utility");
  assert.equal(classifyDesktopProcess({ name: "ai-agent-workspace", commandLine: "" }), "shell");
  assert.equal(classifyDesktopProcess({ name: "node", commandLine: "server/dist/index.js" }), "hub-gateway");
  assert.equal(classifyDesktopProcess({ name: "codex", commandLine: "app-server" }), "agent");

  assert.equal(median([10, 30, 20, 40]), 25);
  assert.equal(mode([2, 3, 2, 1]), 2);
  assert.deepEqual(
    computeCpuAndIoDelta(
      { cpuSeconds: 1.0, readBytes: 100, writeBytes: 200 },
      { cpuSeconds: 2.5, readBytes: 1100, writeBytes: 700 },
      10_000,
    ),
    { cpuSecondsDelta: 1.5, cpuPercentSingleCore: 15, readBytesDelta: 1000, writeBytesDelta: 500 },
  );

  const agg = aggregateScenarioSamples("s1", [
    { sampledAt: 0, totals: { processCount: 2, workingSetBytes: 100, privateBytes: 200, pagedBytes: 50, cpuSeconds: 0, readBytes: 0, writeBytes: 0 }, groups: [{ name: "hub", processCount: 2, workingSetBytes: 100, privateBytes: 200, pagedBytes: 50, processes: [{ name: "node", role: "hub-gateway" }] }] },
    { sampledAt: 2000, totals: { processCount: 2, workingSetBytes: 120, privateBytes: 240, pagedBytes: 60, cpuSeconds: 0.4, readBytes: 500, writeBytes: 250 }, groups: [{ name: "hub", processCount: 2, workingSetBytes: 120, privateBytes: 240, pagedBytes: 60, processes: [{ name: "node", role: "hub-gateway" }] }] },
  ]);
  assert.equal(agg.totals.workingSetBytes, 110);
  assert.equal(agg.totals.cpuPercentSingleCore, 20);
});

test("#679 sampleSqliteDbStats reads temp and :memory: DBs read-only with zero path leakage", () => {
  const mem = sampleSqliteDbStats(":memory:");
  assert.ok(mem && mem.pageSize > 0);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-bl-db-"));
  const dbPath = path.join(tmp, "hub.db");
  try {
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA auto_vacuum = INCREMENTAL; CREATE TABLE t (id INTEGER PRIMARY KEY, b TEXT);");
    const ins = db.prepare("INSERT INTO t (b) VALUES (?)");
    for (let i = 0; i < 100; i += 1) ins.run("a".repeat(2000));
    db.exec("DELETE FROM t;");
    db.close();

    const snap = sampleSqliteDbStats(dbPath);
    assert.ok(snap);
    assert.equal(snap.autoVacuumMode, 2);
    assert.ok(snap.freelistCount > 0);
    assert.ok(snap.freelistRatio > 0);
    assert.equal(JSON.stringify(snap).includes(tmp), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("#679 evaluateResourceBudgets and sanitizeBaselineReport enforce thresholds and redact user paths", () => {
  const report = {
    path: "C:\\Users\\Alice\\AppData\\Local\\secret\\hub.db",
    scenarios: [{ name: "idle", totals: { privateBytes: 500, workingSetBytes: 300, cpuPercentSingleCore: 12 } }],
    db: { freelistRatio: 0.4, walBytes: 20_000 },
  };
  const sanitized = sanitizeBaselineReport(report, ["C:\\Users\\Alice\\AppData\\Local\\secret"]);
  assert.equal(JSON.stringify(sanitized).includes("Alice"), false);

  const failCheck = evaluateResourceBudgets(report, { maxPrivateBytes: 400, maxSteadyCpuPercent: 5, maxFreelistRatio: 0.25 });
  assert.equal(failCheck.ok, false);
  assert.equal(failCheck.violations.length, 3);
  assert.equal(evaluateResourceBudgets(report, { maxPrivateBytes: 1000, maxSteadyCpuPercent: 20, maxFreelistRatio: 0.5 }).ok, true);
});
