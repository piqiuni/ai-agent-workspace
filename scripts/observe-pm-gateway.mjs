// Windows acceptance observation; no provider homes, credentials or user data.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createProcessSampler, isolatedGatewayEnvironment, percentile } from "./bench-wp12-gateway.mjs";
import { hashTree, treeDigest } from "./bench-pm-dataset.mjs";

assert.equal(process.platform, "win32", "CPU observation currently requires Windows pwsh");
const repository = path.resolve(import.meta.dirname, "..");
const durationMs = Number(process.env.OBSERVE_DURATION_MS || 600_000);
const intervalMs = 5_000;
assert.ok(Number.isInteger(durationMs) && durationMs >= 300_000 && durationMs <= 600_000);
const output = path.resolve(process.env.OBSERVE_REPORT || ".artifacts/273-gateway-observation.json");
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "pm-observation-"));
const home = path.join(temporary, "home"), emptyBin = path.join(temporary, "empty-bin");
fs.mkdirSync(home); fs.mkdirSync(emptyBin);
const listener = net.createServer().listen(0, "127.0.0.1");
await once(listener, "listening");
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const environment = { ...isolatedGatewayEnvironment(process.env, {
  port, dataDir: path.join(temporary, "data"), secret: crypto.randomBytes(32).toString("hex"),
}), PATH: emptyBin, Path: emptyBin, HOME: home, USERPROFILE: home,
APPDATA: path.join(home, "AppData/Roaming"), LOCALAPPDATA: path.join(home, "AppData/Local"),
CODEX_HOME: path.join(home, ".codex"), CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
GH_CONFIG_DIR: path.join(home, ".config/gh") };
const report = {
  recordedAt: new Date().toISOString(),
  sourceCommit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repository, encoding: "utf8" }).trim(),
  harnessSha256: crypto.createHash("sha256").update(fs.readFileSync(import.meta.filename)).digest("hex"),
  serverDistSha256: treeDigest(hashTree(path.join(repository, "server/dist"))),
  environment: { node: process.version, os: os.release(), cpu: os.cpus()[0]?.model,
    logicalCpus: os.cpus().length, totalMemoryBytes: os.totalmem() },
  durationRequestedMs: durationMs, intervalMs, samples: [], failures: [],
  limitations: ["Finite idle observation with read-only health polling; no active project/model workload",
    "CPU deltas omit processes that exit between samples; first CPU sample has no delta",
    "Sampled memory is not a continuous peak; observer CPU is excluded",
    "No historical binary downgrade, native UI, remote hosts or real providers tested",
    "No long-term stability or new CPU budget inferred"],
};
const child = spawn(process.execPath, ["server/dist/index.js"], {
  cwd: repository, env: environment, stdio: ["pipe", "ignore", "pipe"], windowsHide: true,
});
child.on("error", error => report.failures.push({ kind: "spawn", message: error.message }));
child.stdin.on("error", error => report.failures.push({ kind: "gateway-stdin", message: error.message }));
child.stderr.resume();
let sampler;
let previous = new Map(), previousAt = null;
let started;
async function bounded(promise, label, timeout = 15_000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeout);
    })]);
  } finally { clearTimeout(timer); }
}
try {
  sampler = createProcessSampler();
  const deadline = performance.now() + 30_000;
  while (true) {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`,
      { signal: AbortSignal.timeout(1_000) }).catch(() => null);
    if (response?.ok) break;
    assert.ok(child.exitCode === null && performance.now() < deadline, "Gateway startup failed");
    await delay(100);
  }
  await delay(5_000);
  started = performance.now();
  while (performance.now() - started < durationMs) {
    const at = performance.now();
    try {
      const rows = await bounded(sampler.query([{ pid: child.pid }]), "Process sampling");
      assert.ok(rows.some(row => row.pid === child.pid), "Gateway process disappeared");
      const ids = rows.map(row => Number(row.pid));
      const command = `$ErrorActionPreference='Stop'; @(${ids.join(",")}) | ForEach-Object { ` +
        `try { $p=Get-Process -Id $_ -ErrorAction Stop; [pscustomobject]@{id=$p.Id; ` +
        `start=$p.StartTime.ToUniversalTime().Ticks.ToString(); cpuMs=$p.TotalProcessorTime.TotalMilliseconds} } catch {} } | ConvertTo-Json -Compress`;
      const result = JSON.parse(execFileSync("pwsh", ["-NoProfile", "-Command", command],
        { encoding: "utf8", windowsHide: true, timeout: 10_000 }));
      const cpuRows = Array.isArray(result) ? result : [result];
      const current = new Map(cpuRows.map(row => [`${row.id}:${row.start}`, row.cpuMs]));
      let delta = 0;
      for (const [key, value] of current) {
        if (previous.has(key)) delta += Math.max(0, value - previous.get(key));
      }
      const cpuAt = performance.now();
      const cpuOneCorePercent = previousAt === null ? null : 100 * delta / (cpuAt - previousAt);
      previous = current; previousAt = cpuAt;
      const health = await fetch(`http://127.0.0.1:${port}/api/health`,
        { signal: AbortSignal.timeout(2_000) });
      assert.equal(health.status, 200);
      report.samples.push({ elapsedMs: Math.round(cpuAt - started),
        samplingCostMs: Math.round(cpuAt - at),
        intervalSincePreviousMs: report.samples.length
          ? Math.round(cpuAt - started) - report.samples.at(-1).elapsedMs : null,
        rssBytes: rows.reduce((sum, row) => sum + row.rssBytes, 0),
        privateBytes: rows.every(row => Number.isFinite(row.privateBytes))
          ? rows.reduce((sum, row) => sum + row.privateBytes, 0) : null,
        processes: rows.length, cpuOneCorePercent,
        cpuMachinePercent: cpuOneCorePercent === null ? null : cpuOneCorePercent / os.cpus().length });
    } catch (error) {
      report.failures.push({ elapsedMs: Math.round(performance.now() - started), message: error.message });
    }
    await delay(Math.min(Math.max(0, intervalMs - (performance.now() - at)),
      Math.max(0, durationMs - (performance.now() - started))));
  }
  report.observedDurationMs = Math.round(performance.now() - started);
} finally {
  try { await bounded(sampler?.close(), "Sampler cleanup"); }
  catch (error) { report.failures.push({ kind: "sampler-cleanup", message: error.message }); }
  try {
    child.stdin?.write("shutdown\n"); child.stdin?.end();
  } catch (error) {
    report.failures.push({ kind: "gateway-shutdown", message: error.message });
  }
  for (let attempt = 0; child.exitCode === null && child.signalCode === null && attempt < 50; attempt++) await delay(100);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    try { await bounded(once(child, "exit"), "Gateway cleanup"); }
    catch (error) { report.failures.push({ kind: "gateway-cleanup", message: error.message }); }
  }
  report.gatewayExit = { code: child.exitCode, signal: child.signalCode };
  const summarize = values => values.length ? {
    count: values.length, min: Math.min(...values), median: percentile(values, 50),
    max: Math.max(...values), first: values[0], last: values.at(-1),
  } : null;
  report.summary = Object.fromEntries(["rssBytes", "privateBytes", "cpuOneCorePercent", "cpuMachinePercent"]
    .map(key => [key, summarize(report.samples.map(sample => sample[key]).filter(Number.isFinite))]));
  const resolved = path.resolve(temporary);
  assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) &&
    path.basename(resolved).startsWith("pm-observation-"));
  try { fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
  catch (error) {
    report.failures.push({ kind: "fixture-cleanup", message: error.message, retainedDirectory: resolved });
    console.error(`Retained isolated fixture: ${resolved}`);
  }
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
}
assert.equal(report.failures.length, 0, "Observation failures recorded; inspect report");
console.log(JSON.stringify({ output, durationMs: report.observedDurationMs,
  samples: report.samples.length, summary: report.summary }, null, 2));
