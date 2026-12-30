import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function parseBaselineCliArgs(argv, env = process.env) {
  const opts = {
    mode: "synthetic",
    phase: "visible",
    pid: null,
    dataDir: null,
    steadyState: false,
    samples: Number(env.BASELINE_SAMPLE_COUNT || 8),
    warmupMs: Number(env.BASELINE_WARMUP_MS || 8_000),
    intervalMs: Number(env.BASELINE_SAMPLE_INTERVAL_MS || 1_000),
    durationMs: null,
    jsonOut: null,
    budgetFile: null,
    checkBudgets: false,
    readOnlyAttach: false,
  };
  for (const arg of argv) {
    if (arg === "--steady-state") opts.steadyState = true;
    else if (arg === "--check-budgets") opts.checkBudgets = true;
    else if (arg === "--read-only-attach") opts.readOnlyAttach = true;
    else if (arg.startsWith("--mode=")) opts.mode = arg.slice(7);
    else if (arg.startsWith("--phase=")) opts.phase = arg.slice(8);
    else if (arg.startsWith("--pid=")) opts.pid = Number(arg.slice(6));
    else if (arg.startsWith("--data-dir=")) opts.dataDir = arg.slice(11);
    else if (arg.startsWith("--samples=")) opts.samples = Number(arg.slice(10));
    else if (arg.startsWith("--warmup-ms=")) opts.warmupMs = Number(arg.slice(12));
    else if (arg.startsWith("--interval-ms=")) opts.intervalMs = Number(arg.slice(14));
    else if (arg.startsWith("--duration-ms=")) opts.durationMs = Number(arg.slice(14));
    else if (arg.startsWith("--json-out=")) opts.jsonOut = arg.slice(11);
    else if (arg.startsWith("--budget=")) opts.budgetFile = arg.slice(9);
    else throw new Error(`Unknown CLI option: ${arg}`);
  }
  if (!["synthetic", "tauri-attach"].includes(opts.mode)) {
    throw new Error(`Invalid --mode=${opts.mode}`);
  }
  if (!["visible", "blurred", "minimized", "hidden"].includes(opts.phase)) {
    throw new Error(`Invalid --phase=${opts.phase}`);
  }
  const maxSamples = opts.steadyState ? 120 : 30;
  const maxWarmupMs = opts.steadyState ? 300_000 : 60_000;
  const maxIntervalMs = opts.steadyState ? 30_000 : 5_000;
  opts.samples = Math.min(maxSamples, Math.max(3, Math.trunc(opts.samples || 8)));
  opts.warmupMs = Math.min(maxWarmupMs, Math.max(0, Math.trunc(opts.warmupMs || 0)));
  opts.intervalMs = Math.min(maxIntervalMs, Math.max(250, Math.trunc(opts.intervalMs || 1_000)));
  if (opts.durationMs !== null && Number.isFinite(opts.durationMs) && opts.durationMs > 0) {
    const target = Math.min(opts.steadyState ? 600_000 : 120_000, Math.trunc(opts.durationMs));
    opts.samples = Math.max(opts.samples, Math.min(maxSamples, Math.ceil(target / opts.intervalMs) + 1));
  }
  return opts;
}

export function assertSafeAttachTarget({ port = null, dataDir = null, readOnlyAttach = false } = {}) {
  if (port === 8060 && !readOnlyAttach) {
    throw new Error("Refusing to attach to production port 8060 without --read-only-attach");
  }
  if (dataDir) {
    const normalized = dataDir.replace(/\\/g, "/").toLowerCase();
    if (normalized.includes("com.piqiuni.aiagentworkspace") && !readOnlyAttach) {
      throw new Error("Refusing to attach to production data directory without --read-only-attach");
    }
  }
}

export function classifyDesktopProcess(proc) {
  const name = String(proc?.name ?? "").toLowerCase();
  const cmd = String(proc?.commandLine ?? "").toLowerCase();
  if (name.includes("msedgewebview2") || cmd.includes("msedgewebview2")) {
    if (cmd.includes("--type=renderer")) return "webview-renderer";
    if (cmd.includes("--type=gpu-process")) return "webview-gpu";
    if (cmd.includes("--type=utility")) return "webview-utility";
    return "webview-utility";
  }
  if (name.includes("ai-agent-workspace") || name.includes("sovrel")) return "shell";
  if (name.includes("node") && (cmd.includes("gateway") || cmd.includes("server/dist/index") || cmd.includes("codex-hub"))) {
    return "hub-gateway";
  }
  if (name.includes("codex") || name.includes("agy") || name.includes("claude") || cmd.includes("codex-hub-agent")) {
    return "agent";
  }
  return "other";
}

export function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export function mode(values) {
  if (!values.length) return 0;
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
}

export function computeCpuAndIoDelta(firstSample, lastSample, wallMs) {
  const elapsedSec = Math.max(0.001, wallMs / 1000);
  const cpuSecondsDelta = Math.max(0, Number(lastSample.cpuSeconds ?? 0) - Number(firstSample.cpuSeconds ?? 0));
  const readBytesDelta = Math.max(0, Number(lastSample.readBytes ?? 0) - Number(firstSample.readBytes ?? 0));
  const writeBytesDelta = Math.max(0, Number(lastSample.writeBytes ?? 0) - Number(firstSample.writeBytes ?? 0));
  return {
    cpuSecondsDelta: Number(cpuSecondsDelta.toFixed(3)),
    cpuPercentSingleCore: Number(((cpuSecondsDelta / elapsedSec) * 100).toFixed(2)),
    readBytesDelta: Math.trunc(readBytesDelta),
    writeBytesDelta: Math.trunc(writeBytesDelta),
  };
}

function readPragma(db, pragma) {
  const row = db.prepare(`PRAGMA ${pragma}`).get();
  if (!row) return 0;
  const val = Number(Object.values(row)[0]);
  return Number.isFinite(val) && val >= 0 ? Math.trunc(val) : 0;
}

function safeStatSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

/** Read-only SQLite snapshot returning redacted integer metrics (zero paths). */
export function sampleSqliteDbStats(dbOrPath) {
  let db = null;
  let shouldClose = false;
  let dbBytes = 0;
  let walBytes = 0;
  let shmBytes = 0;
  if (typeof dbOrPath === "string") {
    if (dbOrPath === ":memory:") {
      db = new DatabaseSync(":memory:");
      shouldClose = true;
    } else {
      if (!fs.existsSync(dbOrPath)) return null;
      db = new DatabaseSync(dbOrPath, { readOnly: true });
      shouldClose = true;
      dbBytes = safeStatSize(dbOrPath);
      walBytes = safeStatSize(`${dbOrPath}-wal`);
      shmBytes = safeStatSize(`${dbOrPath}-shm`);
    }
  } else {
    db = dbOrPath;
  }
  try {
    const pageSize = readPragma(db, "page_size");
    const pageCount = readPragma(db, "page_count");
    const freelistCount = readPragma(db, "freelist_count");
    const autoVacuumMode = readPragma(db, "auto_vacuum");
    const freelistRatio = pageCount > 0 ? Number((freelistCount / pageCount).toFixed(4)) : 0;
    return {
      autoVacuumMode,
      pageSize,
      pageCount,
      freelistCount,
      freelistRatio,
      dbBytes: dbBytes || pageSize * pageCount,
      walBytes,
      shmBytes,
    };
  } finally {
    if (shouldClose && db) db.close();
  }
}

export function aggregateScenarioSamples(name, samples) {
  const totals = {
    processCount: mode(samples.map((s) => s.totals.processCount)),
    workingSetBytes: median(samples.map((s) => s.totals.workingSetBytes)),
    privateBytes: median(samples.map((s) => s.totals.privateBytes)),
    pagedBytes: median(samples.map((s) => s.totals.pagedBytes ?? 0)),
  };
  const first = samples[0];
  const last = samples.at(-1);
  const wallMs = first && last ? Math.max(1, (last.sampledAt ?? 0) - (first.sampledAt ?? 0)) : 0;
  const delta = first && last && samples.length > 1
    ? computeCpuAndIoDelta(first.totals, last.totals, wallMs)
    : { cpuSecondsDelta: 0, cpuPercentSingleCore: 0, readBytesDelta: 0, writeBytesDelta: 0 };

  const groupNames = [...new Set(samples.flatMap((s) => s.groups.map((g) => g.name)))];
  const breakdown = groupNames.map((groupName) => {
    const rows = samples.flatMap((s) => s.groups.filter((g) => g.name === groupName));
    const roleMap = new Map();
    for (const row of rows) {
      for (const proc of row.processes ?? []) {
        const role = proc.role ?? classifyDesktopProcess(proc);
        roleMap.set(role, (roleMap.get(role) ?? 0) + 1);
      }
    }
    return {
      name: groupName,
      processCount: mode(rows.map((g) => g.processCount)),
      workingSetBytes: median(rows.map((g) => g.workingSetBytes)),
      privateBytes: median(rows.map((g) => g.privateBytes)),
      pagedBytes: median(rows.map((g) => g.pagedBytes ?? 0)),
      roles: [...roleMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([role, hits]) => ({
        role,
        avgCount: Number((hits / samples.length).toFixed(2)),
      })),
      processNames: [...new Set(rows.flatMap((g) => (g.processes ?? []).map((p) => p.name)))]
        .sort()
        .map((processName) => ({
          name: processName,
          count: median(rows.map((g) => (g.processes ?? []).filter((p) => p.name === processName).length)),
        })),
    };
  });

  return { name, samples: samples.length, totals: { ...totals, ...delta }, breakdown };
}

export function evaluateResourceBudgets(report, budgets = {}) {
  const violations = [];
  for (const scenario of report.scenarios ?? []) {
    const t = scenario.totals ?? {};
    if (typeof budgets.maxPrivateBytes === "number" && t.privateBytes > budgets.maxPrivateBytes) {
      violations.push(`${scenario.name}: privateBytes ${t.privateBytes} > ${budgets.maxPrivateBytes}`);
    }
    if (typeof budgets.maxWorkingSetBytes === "number" && t.workingSetBytes > budgets.maxWorkingSetBytes) {
      violations.push(`${scenario.name}: workingSetBytes ${t.workingSetBytes} > ${budgets.maxWorkingSetBytes}`);
    }
    if (typeof budgets.maxSteadyCpuPercent === "number" && t.cpuPercentSingleCore > budgets.maxSteadyCpuPercent) {
      violations.push(`${scenario.name}: cpuPercentSingleCore ${t.cpuPercentSingleCore} > ${budgets.maxSteadyCpuPercent}`);
    }
  }
  if (report.db) {
    if (typeof budgets.maxFreelistRatio === "number" && report.db.freelistRatio > budgets.maxFreelistRatio) {
      violations.push(`db: freelistRatio ${report.db.freelistRatio} > ${budgets.maxFreelistRatio}`);
    }
    if (typeof budgets.maxWalBytes === "number" && report.db.walBytes > budgets.maxWalBytes) {
      violations.push(`db: walBytes ${report.db.walBytes} > ${budgets.maxWalBytes}`);
    }
  }
  return { ok: violations.length === 0, violations };
}

export function sanitizeBaselineReport(value, sensitiveRoots = []) {
  const roots = sensitiveRoots.filter(Boolean).map((r) => path.resolve(r)).sort((a, b) => b.length - a.length);
  const scrub = (item) => {
    if (typeof item === "string") {
      let out = item;
      for (const root of roots) {
        out = out.split(root).join("<REDACTED_PATH>");
        out = out.split(root.replace(/\\/g, "/")).join("<REDACTED_PATH>");
      }
      return out.replace(/[A-Za-z]:\\Users\\[^\\/"'\s]+/gi, "<REDACTED_USER_DIR>");
    }
    if (Array.isArray(item)) return item.map(scrub);
    if (item && typeof item === "object") {
      const next = {};
      for (const [k, v] of Object.entries(item)) next[k] = scrub(v);
      return next;
    }
    return item;
  };
  return scrub(value);
}
