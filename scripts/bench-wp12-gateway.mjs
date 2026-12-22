#!/usr/bin/env node
/**
 * WP12.1 Gateway resource & lifecycle benchmark (ADR 0026).
 *
 * Measures four isolated, repeatable metrics against the built Node Gateway
 * (`server/dist/index.js`) without touching the user's real CODEX_HUB_DATA or
 * issuing external model calls:
 *   1. cold_start_ms          - spawn -> GET /api/health 200 { ok: true, product }
 *   2. idle_rss_mib           - warmed-up steady-state process tree RSS / Working Set
 *                               (plus Private Bytes on Windows)
 *   3. steady_child_processes - steady-state process tree count + post-exit orphans
 *   4. crash_recovery_ms      - forced termination -> restart on same port & DB -> healthy
 */

import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DEFAULT_ENTRY = path.join(REPO_ROOT, "server", "dist", "index.js");
const EXPECTED_PRODUCT = "ai-agent-workspace";
const STARTUP_TIMEOUT_MS = 30_000;
const GRACEFUL_STOP_TIMEOUT_MS = 9_000;
const HEALTH_POLL_INTERVAL_MS = 25;
const CRASH_BACKOFF_CAP_MS = 1_000;
const IGNORED_WINDOWS_PROCESSES = new Set(["conhost.exe", "conhost"]);

export const ADR_0026_THRESHOLDS = Object.freeze({
  coldStartP50Ms: 1_500,
  coldStartP95Ms: 2_500,
  idleRssMiB: 80,
  idlePrivateMiB: 50,
  steadyChildProcessesMax: 1,
  orphanProcessesMax: 0,
  crashRecoveryP50Ms: 3_000,
  crashRecoveryP95Ms: 5_000,
});

export const PILOT_CANDIDATE_ORDER = Object.freeze([
  "gateway-lifecycle-supervision",
  "host-registry-health-probe",
  "pty-host-bridge",
]);

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function bytesToMiB(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return null;
  return round(bytes / (1024 * 1024), 2);
}

/** R-7 linear interpolation percentile (matches median at p=50). */
export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) throw new Error("percentile requires a non-empty numeric array");
  if (!Number.isFinite(p) || p < 0 || p > 100) throw new Error(`percentile p must be within [0, 100], received ${p}`);
  const sorted = values.map(Number);
  if (sorted.some((v) => !Number.isFinite(v))) throw new Error("percentile received a non-finite value");
  sorted.sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

export function summarizeLatency(values) {
  if (!Array.isArray(values) || values.length === 0) throw new Error("summarizeLatency requires at least one measurement");
  const clean = values.map(Number);
  if (clean.some((v) => !Number.isFinite(v) || v < 0)) throw new Error("summarizeLatency requires non-negative finite numbers");
  const sum = clean.reduce((acc, v) => acc + v, 0);
  return {
    runs: clean.length,
    min: round(Math.min(...clean), 2),
    p50: round(percentile(clean, 50), 2),
    p95: round(percentile(clean, 95), 2),
    max: round(Math.max(...clean), 2),
    mean: round(sum / clean.length, 2),
    samples: clean.map((v) => round(v, 2)),
  };
}

/** Mode with conservative tie-breaking (higher value wins on tie). */
export function mode(values) {
  if (!Array.isArray(values) || values.length === 0) throw new Error("mode requires a non-empty numeric array");
  const counts = new Map();
  for (const raw of values) {
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new Error("mode received a non-finite value");
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()].sort(([lv, lc], [rv, rc]) => rc - lc || rv - lv)[0][0];
}

function parseIntOption(name, raw, min, max) {
  if (raw === undefined || raw === null || raw === "" || !/^\d+$/.test(String(raw))) {
    throw new Error(`Invalid integer for ${name}: ${raw}`);
  }
  const value = Number.parseInt(String(raw), 10);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, received ${raw}`);
  }
  return value;
}

export function parseBenchArgs(argv = []) {
  const options = {
    runs: 5,
    json: false,
    help: false,
    warmupMs: 5_000,
    samples: 8,
    sampleIntervalMs: 1_000,
    entry: DEFAULT_ENTRY,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--json") { options.json = true; continue; }
    if (token === "--help" || token === "-h") { options.help = true; continue; }
    const eqIdx = token.indexOf("=");
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : null;
    const nextValue = () => {
      if (inlineVal !== null) return inlineVal;
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${flag}`);
      return argv[i];
    };
    if (flag === "--runs") options.runs = parseIntOption("--runs", nextValue(), 1, 50);
    else if (flag === "--warmup-ms") options.warmupMs = parseIntOption("--warmup-ms", nextValue(), 0, 60_000);
    else if (flag === "--samples") options.samples = parseIntOption("--samples", nextValue(), 1, 30);
    else if (flag === "--sample-interval-ms") options.sampleIntervalMs = parseIntOption("--sample-interval-ms", nextValue(), 50, 5_000);
    else if (flag === "--entry") {
      const target = nextValue();
      if (!target) throw new Error("Missing path for --entry");
      options.entry = path.resolve(target);
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  return options;
}

export function isolatedGatewayEnvironment(baseEnv, { port, dataDir, secret }) {
  const allowKeys = [
    "PATH", "Path", "PATHEXT", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR",
    "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
    "ProgramFiles", "COMSPEC", "LANG", "LC_ALL",
  ];
  const env = {};
  for (const key of allowKeys) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key];
  }
  return {
    ...env,
    HOST: "127.0.0.1",
    PORT: String(port),
    CODEX_HUB_DATA: dataDir,
    CODEX_HUB_SECRET: secret,
    CODEX_HUB_ALLOW_INITIAL_SETUP: "1",
    CODEX_HUB_MANAGED: "1",
    // Keep the persistent Windows image-reader prewarm helper out of the
    // Gateway core lifecycle benchmark; its lifecycle has dedicated coverage.
    SOVREL_DISABLE_WINDOWS_IMAGE_PREWARM: "1",
  };
}

export function evaluateAdr0026Gates(metrics, thresholds = ADR_0026_THRESHOLDS) {
  const { cold_start_ms: cold, idle_rss_mib: idle, steady_child_processes: procs, crash_recovery_ms: crash } = metrics ?? {};
  const coldStartPass =
    Number.isFinite(cold?.p50) && Number.isFinite(cold?.p95) &&
    cold.p50 >= 0 && cold.p95 >= 0 &&
    cold.p50 <= thresholds.coldStartP50Ms && cold.p95 <= thresholds.coldStartP95Ms;
  const rssPass =
    Number.isFinite(idle?.rssMiB) && idle.rssMiB > 0 && idle.rssMiB <= thresholds.idleRssMiB;
  const hasPrivate = idle?.privateMiB !== null && idle?.privateMiB !== undefined;
  const privatePass = hasPrivate
    ? Number.isFinite(idle.privateMiB) && idle.privateMiB > 0 && idle.privateMiB <= thresholds.idlePrivateMiB
    : true;
  const idleRssPass = rssPass && privatePass;
  const steadyCountPass =
    Number.isInteger(procs?.mode) && procs.mode >= 1 && procs.mode <= thresholds.steadyChildProcessesMax;
  const gracefulOrphansPass =
    Number.isInteger(procs?.gracefulShutdownOrphans) && procs.gracefulShutdownOrphans <= thresholds.orphanProcessesMax;
  const crashOrphansPass =
    Number.isInteger(procs?.crashRecoveryOrphans) && procs.crashRecoveryOrphans <= thresholds.orphanProcessesMax;
  const steadyChildPass = steadyCountPass && gracefulOrphansPass && crashOrphansPass;
  const crashRecoveryPass =
    Number.isFinite(crash?.p50) && Number.isFinite(crash?.p95) &&
    crash.p50 >= 0 && crash.p95 >= 0 &&
    crash.p50 <= thresholds.crashRecoveryP50Ms && crash.p95 <= thresholds.crashRecoveryP95Ms &&
    crash?.portLeaks === 0 && crash?.restartStormDetected === false;

  const gates = {
    cold_start_ms: {
      pass: coldStartPass,
      thresholds: { p50Ms: thresholds.coldStartP50Ms, p95Ms: thresholds.coldStartP95Ms },
      observed: { p50Ms: cold?.p50 ?? null, p95Ms: cold?.p95 ?? null },
    },
    idle_rss_mib: {
      pass: idleRssPass,
      thresholds: { rssMiB: thresholds.idleRssMiB, privateMiB: thresholds.idlePrivateMiB },
      observed: { rssMiB: idle?.rssMiB ?? null, privateMiB: hasPrivate ? idle.privateMiB : null },
      checks: { rssPass, privatePass },
    },
    steady_child_processes: {
      pass: steadyChildPass,
      thresholds: { steadyModeMax: thresholds.steadyChildProcessesMax, orphansMax: thresholds.orphanProcessesMax },
      observed: { mode: procs?.mode ?? null, gracefulShutdownOrphans: procs?.gracefulShutdownOrphans ?? null, crashRecoveryOrphans: procs?.crashRecoveryOrphans ?? null },
      checks: { steadyCountPass, gracefulOrphansPass, crashOrphansPass },
    },
    crash_recovery_ms: {
      pass: crashRecoveryPass,
      thresholds: { p50Ms: thresholds.crashRecoveryP50Ms, p95Ms: thresholds.crashRecoveryP95Ms, portLeaksMax: 0 },
      observed: { p50Ms: crash?.p50 ?? null, p95Ms: crash?.p95 ?? null, portLeaks: crash?.portLeaks ?? null, restartStormDetected: crash?.restartStormDetected ?? null },
    },
  };

  const failedMetrics = Object.entries(gates).filter(([, g]) => !g.pass).map(([name]) => name);
  const allPass = failedMetrics.length === 0;
  const pilotRecommendation = allPass
    ? {
        triggerRustPilot: false,
        decision: "stay_on_node_hub",
        failedMetrics: [],
        recommendedFirstModule: null,
        candidateOrder: [...PILOT_CANDIDATE_ORDER],
        rollbackSwitchPattern: "SOVREL_RUST_PILOT_<MODULE>=0|1",
        rationale:
          "All 4 ADR 0026 quantitative metrics are within thresholds; do not initiate Rust core migration on metrics alone.",
      }
    : {
        triggerRustPilot: true,
        decision: "evaluate_single_module_pilot",
        failedMetrics,
        recommendedFirstModule: PILOT_CANDIDATE_ORDER[0],
        candidateOrder: [...PILOT_CANDIDATE_ORDER],
        requireConsecutiveReproduction: true,
        rollbackSwitchPattern: "SOVREL_RUST_PILOT_<MODULE>=0|1",
        rationale:
          `Threshold breach detected on [${failedMetrics.join(", ")}]. Per ADR 0026, reproduce across >=2 consecutive runs, rule out low-cost Node-side fixes first, then evaluate incremental single-module pilot starting with ${PILOT_CANDIDATE_ORDER[0]} (never a full Node Hub rewrite).`,
      };
  return { ok: allPass, gates, pilotRecommendation };
}

function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") { server.close(); reject(new Error("Could not allocate free loopback port")); return; }
      server.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

function isPortAvailable(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

async function waitForPortRelease(port, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortAvailable(port)) return true;
    await delay(50);
  }
  return isPortAvailable(port);
}

let cachedWindowsShell = null;
function resolveWindowsShell() {
  if (cachedWindowsShell) return cachedWindowsShell;
  for (const candidate of ["pwsh", "powershell"]) {
    try {
      execFileSync(candidate, ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"], { stdio: "ignore", windowsHide: true, timeout: 5_000 });
      cachedWindowsShell = candidate;
      return candidate;
    } catch { /* try next shell */ }
  }
  throw new Error("Neither pwsh nor powershell is available on Windows for process sampling");
}

const WINDOWS_SAMPLER_SCRIPT = `
Add-Type -TypeDefinition @"
using System; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class Wp12ProcSnap {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct PE32 {
    public uint dwSize, cntUsage, pid; public IntPtr heapId; public uint modId, threads, ppid;
    public int pri; public uint flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string exe;
  }
  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint f, uint id);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr h, ref PE32 p);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr h, ref PE32 p);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static List<object[]> List() {
    var list = new List<object[]>(); IntPtr h = CreateToolhelp32Snapshot(2, 0);
    if (h == IntPtr.Zero || h == new IntPtr(-1)) return list;
    try {
      var p = new PE32 { dwSize = (uint)Marshal.SizeOf(typeof(PE32)) };
      if (Process32FirstW(h, ref p)) do { list.Add(new object[] { (int)p.pid, (int)p.ppid, p.exe }); } while (Process32NextW(h, ref p));
    } finally { CloseHandle(h); }
    return list;
  }
}
"@
[Console]::Out.WriteLine("READY"); [Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line -eq "QUIT") { break }
  $seeds = @(ConvertFrom-Json -InputObject $line); $all = [Wp12ProcSnap]::List()
  $byId = @{}; foreach ($p in $all) { $byId[[int]$p[0]] = $p }
  $seedStarts = @{}; $liveIds = [System.Collections.Generic.HashSet[int]]::new(); $liveStarts = @{}
  foreach ($s in $seeds) {
    $sid = [int]$s.pid
    if ($null -ne $s.startKey -and [string]$s.startKey -ne "") { $seedStarts[$sid] = [long]$s.startKey }
    try {
      $st = [System.Diagnostics.Process]::GetProcessById($sid).StartTime.ToUniversalTime().Ticks
      if (-not $seedStarts.ContainsKey($sid) -or $st -eq $seedStarts[$sid]) { [void]$liveIds.Add($sid); $liveStarts[$sid] = $st; $seedStarts[$sid] = $st }
    } catch {}
  }
  $changed = $true
  while ($changed) {
    $changed = $false
    foreach ($p in $all) {
      $pidVal = [int]$p[0]; $ppid = [int]$p[1]
      if (($seedStarts.ContainsKey($ppid) -or $liveIds.Contains($ppid)) -and -not $liveIds.Contains($pidVal) -and [string]$p[2] -ne "conhost.exe") {
        $pStart = if ($liveStarts.ContainsKey($ppid)) { $liveStarts[$ppid] } else { $seedStarts[$ppid] }
        try {
          $cStart = [System.Diagnostics.Process]::GetProcessById($pidVal).StartTime.ToUniversalTime().Ticks
          if ($cStart -ge [long]$pStart) { [void]$liveIds.Add($pidVal); $liveStarts[$pidVal] = $cStart; $changed = $true }
        } catch {}
      }
    }
  }
  $rows = @(foreach ($id in $liveIds) {
    try {
      $gp = [System.Diagnostics.Process]::GetProcessById($id); $e = $byId[[int]$id]
      [pscustomobject]@{ pid = [int]$id; parentPid = if ($e) { [int]$e[1] } else { 0 }; name = [string]$gp.ProcessName; startKey = [string]$gp.StartTime.ToUniversalTime().Ticks; rssBytes = [long]$gp.WorkingSet64; privateBytes = [long]$gp.PrivateMemorySize64 }
    } catch {}
  })
  [Console]::Out.WriteLine("RES:" + ([pscustomobject]@{ processes = @($rows) } | ConvertTo-Json -Depth 5 -Compress))
  [Console]::Out.Flush()
}
`;

function createWindowsSampler() {
  const shell = resolveWindowsShell();
  const proc = spawn(shell, ["-NoProfile", "-NoLogo", "-Command", WINDOWS_SAMPLER_SCRIPT], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let buffer = "";
  let pending = null;
  let startupTimer;
  let stderrTail = "";
  proc.stderr?.on("data", (d) => { stderrTail = (stderrTail + d.toString("utf8")).slice(-1_000); });
  proc.on("exit", (code) => {
    if (pending) {
      const reject = pending.reject;
      pending = null;
      reject(new Error(`Windows sampler exited unexpectedly (code ${code}): ${stderrTail}`));
    }
  });
  proc.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (pending && (line === "READY" || line.startsWith("RES:"))) {
        if (line === "READY") clearTimeout(startupTimer);
        const resolve = pending.resolve;
        pending = null;
        resolve(line);
      }
      nl = buffer.indexOf("\n");
    }
  });

  const readyPromise = new Promise((resolve, reject) => {
    pending = { resolve, reject };
    startupTimer = setTimeout(() => {
      if (pending) { pending = null; reject(new Error(`Windows sampler startup timeout: ${stderrTail}`)); }
    }, 15_000).unref();
  });

  async function query(seeds) {
    await readyPromise;
    if (!seeds || seeds.length === 0) return [];
    const line = await new Promise((resolve, reject) => {
      pending = { resolve, reject };
      proc.stdin.write(`${JSON.stringify(seeds)}\n`);
    });
    const parsed = JSON.parse(line.slice(4));
    const rows = Array.isArray(parsed.processes)
      ? parsed.processes
      : parsed.processes ? [parsed.processes] : [];
    return rows.filter((p) => !IGNORED_WINDOWS_PROCESSES.has(String(p.name || "").toLowerCase()));
  }

  async function close() {
    if (proc.exitCode !== null) return;
    try { proc.stdin.write("QUIT\n"); proc.stdin.end(); } catch { /* ignore */ }
    const exited = await waitForChildExit(proc, 2_000);
    if (!exited) { try { proc.kill("SIGKILL"); } catch { /* ignore */ } }
  }

  return { query, close };
}

function listLinuxProcesses() {
  const rows = [];
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number.parseInt(entry, 10);
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const open = stat.indexOf("("), close = stat.lastIndexOf(")");
      if (open < 0 || close < 0) continue;
      const rest = stat.slice(close + 2).trim().split(/\s+/);
      const rss = fs.readFileSync(`/proc/${pid}/status`, "utf8").match(/^VmRSS:\s+(\d+)\s+kB$/m);
      rows.push({
        pid, parentPid: Number.parseInt(rest[1], 10), name: stat.slice(open + 1, close),
        startKey: rest[19] ?? "0", rssBytes: rss ? Number.parseInt(rss[1], 10) * 1024 : 0, privateBytes: null,
      });
    } catch { /* process exited mid-scan */ }
  }
  return rows;
}

function listPosixPsProcesses() {
  const output = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,comm="], { encoding: "utf8", timeout: 10_000 });
  const rows = [];
  for (const line of output.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const name = path.basename(m[4].trim());
    rows.push({
      pid: Number.parseInt(m[1], 10), parentPid: Number.parseInt(m[2], 10),
      rssBytes: Number.parseInt(m[3], 10) * 1024, privateBytes: null, name, startKey: `${m[1]}:${name}`,
    });
  }
  return rows;
}

function queryPosixProcesses(seeds) {
  const all = process.platform === "linux" ? listLinuxProcesses() : listPosixPsProcesses();
  const byPid = new Map(all.map((p) => [p.pid, p]));
  const seedStarts = new Map();
  const liveIds = new Set();
  for (const seed of seeds) {
    if (seed.startKey) seedStarts.set(seed.pid, seed.startKey);
    const live = byPid.get(seed.pid);
    if (live && (!seed.startKey || live.startKey === seed.startKey)) {
      liveIds.add(seed.pid);
      seedStarts.set(seed.pid, live.startKey);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const proc of all) {
      if ((seedStarts.has(proc.parentPid) || liveIds.has(proc.parentPid)) && !liveIds.has(proc.pid)) {
        const parentStart = byPid.get(proc.parentPid)?.startKey ?? seedStarts.get(proc.parentPid);
        const startOk =
          process.platform !== "linux" || !parentStart || BigInt(proc.startKey || "0") >= BigInt(parentStart || "0");
        if (startOk) { liveIds.add(proc.pid); changed = true; }
      }
    }
  }
  return [...liveIds].map((id) => byPid.get(id)).filter(Boolean);
}

export function createProcessSampler() {
  if (process.platform === "win32") return createWindowsSampler();
  return {
    query: async (seeds) => queryPosixProcesses(seeds),
    close: async () => {},
  };
}

function summarizeTree(rootPid, processes) {
  const rssBytes = processes.reduce((sum, p) => sum + (Number(p.rssBytes) || 0), 0);
  const hasPrivate = process.platform === "win32" && processes.some((p) => Number.isFinite(p.privateBytes));
  const privateBytes = hasPrivate
    ? processes.reduce((sum, p) => sum + (Number(p.privateBytes) || 0), 0)
    : null;
  return { rootPid, processCount: processes.length, rssBytes, privateBytes, processes };
}

function forceKillPid(pid) {
  try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
}

async function waitForHealthReady(port, child, timeoutMs = STARTUP_TIMEOUT_MS) {
  const url = `http://127.0.0.1:${port}/api/health`;
  const deadline = performance.now() + timeoutMs;
  let lastError = null;
  while (performance.now() < deadline) {
    if (child.startupError) throw child.startupError;
    if (child.exitCode !== null) throw new Error(`Gateway exited prematurely with code ${child.exitCode}`);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      if (response.status === 200) {
        const body = await response.json();
        if (body && body.ok === true && body.product === EXPECTED_PRODUCT) return body;
        lastError = new Error(`Unexpected /api/health body: ${JSON.stringify(body)}`);
      } else {
        lastError = new Error(`/api/health returned HTTP ${response.status}`);
      }
    } catch (err) {
      lastError = err;
    }
    await delay(HEALTH_POLL_INTERVAL_MS);
  }
  throw new Error(
    `Timed out waiting for Gateway /api/health on port ${port}${lastError ? `: ${lastError.message}` : ""}`,
  );
}

function spawnGateway({ entry, port, dataDir, secret, activeChildren }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const child = spawn(process.execPath, [entry], {
    cwd: REPO_ROOT,
    env: isolatedGatewayEnvironment(process.env, { port, dataDir, secret }),
    stdio: ["pipe", "ignore", "pipe"],
    windowsHide: true,
  });
  child.on("error", (err) => { child.startupError = err; });
  activeChildren.add(child);
  child.once("exit", () => activeChildren.delete(child));
  return child;
}

async function waitForChildExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise((resolve) => {
    const timer = setTimeout(() => { child.off("exit", onExit); resolve(false); }, timeoutMs);
    const onExit = () => { clearTimeout(timer); resolve(true); };
    child.once("exit", onExit);
  });
}

async function stopGatewayGracefully(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { child.stdin?.write("shutdown\n"); child.stdin?.end(); } catch { /* ignore */ }
  let exited = await waitForChildExit(child, GRACEFUL_STOP_TIMEOUT_MS);
  if (!exited) {
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
    exited = await waitForChildExit(child, 2_000);
  }
  if (!exited) {
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
    await waitForChildExit(child, 2_000);
  }
}

async function removeDirWithRetry(targetDir, expectedPrefix) {
  const resolvedTarget = path.resolve(targetDir);
  const resolvedPrefix = path.resolve(expectedPrefix);
  if (!resolvedTarget.startsWith(resolvedPrefix)) {
    throw new Error(`Refusing to delete unexpected path outside temp prefix: ${resolvedTarget}`);
  }
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try { fs.rmSync(resolvedTarget, { recursive: true, force: true }); return; }
    catch (err) { if (attempt === 5) throw err; await delay(150); }
  }
}

function getGitSha() {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 5_000 }).trim();
  } catch { return "unknown"; }
}

async function reapAndAuditOrphans(sampler, observedTree, settleMs = 150) {
  if (!observedTree || observedTree.length === 0) return 0;
  if (settleMs > 0) await delay(settleMs);
  const seeds = observedTree.map((p) => ({ pid: p.pid, startKey: p.startKey }));
  const orphans = await sampler.query(seeds);
  for (const orphan of orphans) forceKillPid(orphan.pid);
  return orphans.length;
}

export async function runBenchmark(options = {}) {
  const config = {
    runs: options.runs ?? 5,
    warmupMs: options.warmupMs ?? 5_000,
    samples: options.samples ?? 8,
    sampleIntervalMs: options.sampleIntervalMs ?? 1_000,
    entry: options.entry ?? DEFAULT_ENTRY,
  };
  if (!fs.existsSync(config.entry)) {
    throw new Error(`Gateway entrypoint not found at ${config.entry}. Run "npm run build:server" first.`);
  }

  const tempPrefix = path.join(os.tmpdir(), "sovrel-wp12-bench-");
  const tempRoot = fs.mkdtempSync(tempPrefix);
  const activeChildren = new Set();
  const sampler = createProcessSampler();

  const coldStartSamples = [];
  const idleRssSamplesBytes = [];
  const idlePrivateSamplesBytes = [];
  const steadyProcessCounts = [];
  const crashRecoverySamples = [];
  let gracefulShutdownOrphans = 0;
  let crashRecoveryOrphans = 0;
  let portLeaks = 0;
  let restartStormDetected = false;
  let gatewayVersion = null;

  try {
    // Phase 1 & 2: Cold start runs + steady-state idle RSS/process sampling on the final run
    for (let run = 0; run < config.runs; run += 1) {
      const port = await allocateFreePort();
      const dataDir = path.join(tempRoot, `cold-start-${run + 1}`);
      const secret = crypto.randomBytes(32).toString("hex");
      const startAt = performance.now();
      const child = spawnGateway({ entry: config.entry, port, dataDir, secret, activeChildren });

      const health = await waitForHealthReady(port, child);
      coldStartSamples.push(performance.now() - startAt);
      if (health.version && !gatewayVersion) gatewayVersion = String(health.version);

      let observedTree = [];
      if (run === config.runs - 1) {
        if (config.warmupMs > 0) await delay(config.warmupMs);
        for (let sampleIdx = 0; sampleIdx < config.samples; sampleIdx += 1) {
          const snap = summarizeTree(child.pid, await sampler.query([{ pid: child.pid }]));
          steadyProcessCounts.push(snap.processCount);
          idleRssSamplesBytes.push(snap.rssBytes);
          if (snap.privateBytes !== null) idlePrivateSamplesBytes.push(snap.privateBytes);
          if (snap.processes.length > observedTree.length) observedTree = snap.processes;
          if (sampleIdx + 1 < config.samples) await delay(config.sampleIntervalMs);
        }
      } else {
        observedTree = await sampler.query([{ pid: child.pid }]);
      }

      await stopGatewayGracefully(child);
      gracefulShutdownOrphans += await reapAndAuditOrphans(sampler, observedTree, 150);
      if (!(await waitForPortRelease(port))) portLeaks += 1;
    }

    // Phase 3: Crash injection (SIGKILL / TerminateProcess) and bounded recovery on same port & DB
    for (let run = 0; run < config.runs; run += 1) {
      const port = await allocateFreePort();
      const dataDir = path.join(tempRoot, `crash-recovery-${run + 1}`);
      const secret = crypto.randomBytes(32).toString("hex");

      const first = spawnGateway({ entry: config.entry, port, dataDir, secret, activeChildren });
      await waitForHealthReady(port, first);
      const observedBeforeCrash = await sampler.query([{ pid: first.pid }]);

      const exitDetected = new Promise((resolve) => first.once("exit", () => resolve(performance.now())));
      first.kill("SIGKILL");
      const detectedAt = await exitDetected;

      // Measure pure exit-detection -> respawn -> /api/health 200 without sampler overhead in-band
      let recovered = null;
      let attempts = 0;
      const maxAttempts = 3;
      while (!recovered && attempts < maxAttempts) {
        attempts += 1;
        const candidate = spawnGateway({ entry: config.entry, port, dataDir, secret, activeChildren });
        try {
          await waitForHealthReady(port, candidate);
          recovered = candidate;
        } catch (err) {
          await stopGatewayGracefully(candidate);
          if (attempts >= maxAttempts) throw err;
          await delay(Math.min(CRASH_BACKOFF_CAP_MS, 100 * 2 ** (attempts - 1)));
        }
      }

      crashRecoverySamples.push(performance.now() - detectedAt);
      if (attempts >= maxAttempts) restartStormDetected = true;

      // Audit both crashed-tree orphans and recovered-tree orphans outside the latency window
      crashRecoveryOrphans += await reapAndAuditOrphans(sampler, observedBeforeCrash, 0);
      const observedAfterRecovery = await sampler.query([{ pid: recovered.pid }]);
      await stopGatewayGracefully(recovered);
      crashRecoveryOrphans += await reapAndAuditOrphans(sampler, observedAfterRecovery, 150);
      if (!(await waitForPortRelease(port))) portLeaks += 1;
    }

    const medianRssBytes = percentile(idleRssSamplesBytes, 50);
    const hasPrivate = idlePrivateSamplesBytes.length > 0;
    const metrics = {
      cold_start_ms: summarizeLatency(coldStartSamples),
      idle_rss_mib: {
        samples: idleRssSamplesBytes.length,
        warmupMs: config.warmupMs,
        sampleIntervalMs: config.sampleIntervalMs,
        rssMiB: bytesToMiB(medianRssBytes),
        rssMinMiB: bytesToMiB(Math.min(...idleRssSamplesBytes)),
        rssMaxMiB: bytesToMiB(Math.max(...idleRssSamplesBytes)),
        privateMiB: hasPrivate ? bytesToMiB(percentile(idlePrivateSamplesBytes, 50)) : null,
        privateMinMiB: hasPrivate ? bytesToMiB(Math.min(...idlePrivateSamplesBytes)) : null,
        privateMaxMiB: hasPrivate ? bytesToMiB(Math.max(...idlePrivateSamplesBytes)) : null,
      },
      steady_child_processes: {
        samples: steadyProcessCounts.length,
        mode: mode(steadyProcessCounts),
        min: Math.min(...steadyProcessCounts),
        max: Math.max(...steadyProcessCounts),
        gracefulShutdownOrphans,
        crashRecoveryOrphans,
      },
      crash_recovery_ms: { ...summarizeLatency(crashRecoverySamples), portLeaks, restartStormDetected },
    };

    const evaluation = evaluateAdr0026Gates(metrics);
    return {
      schemaVersion: "wp12-bench-v1",
      adr: "ADR 0026",
      environment: {
        timestamp: new Date().toISOString(), platform: process.platform, osType: os.type(), osRelease: os.release(),
        arch: os.arch(), cpuModel: os.cpus()[0]?.model ?? "unknown", cpuCores: os.cpus().length,
        totalMemoryGiB: round(os.totalmem() / 1024 ** 3, 2), nodeVersion: process.version, gitSha: getGitSha(),
        runMode: "dist", entry: path.relative(REPO_ROOT, config.entry).split(path.sep).join("/"), gatewayVersion,
      },
      config: { runs: config.runs, warmupMs: config.warmupMs, samples: config.samples, sampleIntervalMs: config.sampleIntervalMs },
      metrics,
      thresholds: ADR_0026_THRESHOLDS,
      gates: evaluation.gates,
      ok: evaluation.ok,
      pilotRecommendation: evaluation.pilotRecommendation,
    };
  } finally {
    for (const child of [...activeChildren]) await stopGatewayGracefully(child);
    await sampler.close();
    await removeDirWithRetry(tempRoot, tempPrefix);
  }
}

export function formatHumanReport(report) {
  const { environment: env, metrics, gates, pilotRecommendation: rec } = report;
  const privateSuffix =
    metrics.idle_rss_mib.privateMiB !== null
      ? `, Private=${metrics.idle_rss_mib.privateMiB} MiB (<= ${ADR_0026_THRESHOLDS.idlePrivateMiB} MiB)`
      : "";
  return [
    "=== WP12.1 Gateway Benchmark (ADR 0026) ===",
    `Host: ${env.osType} ${env.osRelease} (${env.platform}/${env.arch}) | ${env.cpuModel} (${env.cpuCores} cores, ${env.totalMemoryGiB} GiB RAM)`,
    `Runtime: Node ${env.nodeVersion} | git ${env.gitSha} | mode=${env.runMode} | gateway=${env.gatewayVersion ?? "unknown"}`,
    `Config: runs=${report.config.runs}, warmup=${report.config.warmupMs}ms, idleSamples=${report.config.samples}x${report.config.sampleIntervalMs}ms`,
    "",
    `1. cold_start_ms          [${gates.cold_start_ms.pass ? "PASS" : "FAIL"}] p50=${metrics.cold_start_ms.p50}ms (<= ${ADR_0026_THRESHOLDS.coldStartP50Ms}ms), p95=${metrics.cold_start_ms.p95}ms (<= ${ADR_0026_THRESHOLDS.coldStartP95Ms}ms), max=${metrics.cold_start_ms.max}ms`,
    `2. idle_rss_mib           [${gates.idle_rss_mib.pass ? "PASS" : "FAIL"}] RSS/WS=${metrics.idle_rss_mib.rssMiB} MiB (<= ${ADR_0026_THRESHOLDS.idleRssMiB} MiB)${privateSuffix}`,
    `3. steady_child_processes [${gates.steady_child_processes.pass ? "PASS" : "FAIL"}] mode=${metrics.steady_child_processes.mode} (<= ${ADR_0026_THRESHOLDS.steadyChildProcessesMax}), gracefulOrphans=${metrics.steady_child_processes.gracefulShutdownOrphans}, crashOrphans=${metrics.steady_child_processes.crashRecoveryOrphans}`,
    `4. crash_recovery_ms      [${gates.crash_recovery_ms.pass ? "PASS" : "FAIL"}] p50=${metrics.crash_recovery_ms.p50}ms (<= ${ADR_0026_THRESHOLDS.crashRecoveryP50Ms}ms), p95=${metrics.crash_recovery_ms.p95}ms (<= ${ADR_0026_THRESHOLDS.crashRecoveryP95Ms}ms), portLeaks=${metrics.crash_recovery_ms.portLeaks}`,
    "",
    `Recommendation: ${rec.decision} (triggerRustPilot=${rec.triggerRustPilot})`,
    `Rationale: ${rec.rationale}`,
  ].join("\n");
}

function printHelp() {
  console.log([
    "Usage: node scripts/bench-wp12-gateway.mjs [options]",
    "  --runs=N                Cold-start & crash-recovery iterations (1-50, default: 5)",
    "  --warmup-ms=N           Warm-up before idle RSS sampling (0-60000, default: 5000)",
    "  --samples=N             Idle RSS/process sample count (1-30, default: 8)",
    "  --sample-interval-ms=N  Interval between idle samples (50-5000, default: 1000)",
    "  --entry=PATH            Gateway entrypoint (default: server/dist/index.js)",
    "  --json                  Output machine-readable JSON only",
    "  -h, --help              Show this help text",
  ].join("\n"));
}

const isMainModule =
  process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isMainModule) {
  try {
    const options = parseBenchArgs(process.argv.slice(2));
    if (options.help) { printHelp(); process.exit(0); }
    const report = await runBenchmark(options);
    if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else console.log(formatHumanReport(report));
  } catch (err) {
    console.error(`[bench:wp12] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
