import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ADR_0026_THRESHOLDS,
  PILOT_CANDIDATE_ORDER,
  bytesToMiB,
  evaluateAdr0026Gates,
  formatHumanReport,
  isolatedGatewayEnvironment,
  mode,
  parseBenchArgs,
  percentile,
  runBenchmark,
  summarizeLatency,
} from "./bench-wp12-gateway.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const BUILT_SERVER_ENTRY = path.join(REPO_ROOT, "server", "dist", "index.js");

function makePassingMetrics(overrides = {}) {
  return {
    cold_start_ms: { runs: 5, min: 320, p50: 410, p95: 590, max: 610, mean: 430, samples: [320, 390, 410, 440, 610] },
    idle_rss_mib: {
      samples: 8,
      warmupMs: 5000,
      sampleIntervalMs: 1000,
      rssMiB: 56.4,
      rssMinMiB: 55.2,
      rssMaxMiB: 57.1,
      privateMiB: 31.2,
      privateMinMiB: 30.8,
      privateMaxMiB: 31.9,
    },
    steady_child_processes: {
      samples: 8,
      mode: 1,
      min: 1,
      max: 1,
      gracefulShutdownOrphans: 0,
      crashRecoveryOrphans: 0,
    },
    crash_recovery_ms: {
      runs: 5,
      min: 400,
      p50: 510,
      p95: 720,
      max: 760,
      mean: 530,
      samples: [400, 480, 510, 560, 760],
      portLeaks: 0,
      restartStormDetected: false,
    },
    ...overrides,
  };
}

test("percentile computes R-7 linear interpolation accurately and rejects invalid input", () => {
  assert.equal(percentile([42], 50), 42);
  assert.equal(percentile([42], 95), 42);
  assert.equal(percentile([50, 10, 40, 20, 30], 50), 30);
  assert.equal(percentile([10, 20, 30, 40], 50), 25);
  assert.equal(Number(percentile([10, 20, 30, 40, 50], 95).toFixed(2)), 48);
  assert.equal(percentile([10, 20, 30, 40, 50], 0), 10);
  assert.equal(percentile([10, 20, 30, 40, 50], 100), 50);

  assert.throws(() => percentile([], 50), /non-empty/);
  assert.throws(() => percentile([1, NaN], 50), /non-finite/);
  assert.throws(() => percentile([1, 2], -1), /within \[0, 100\]/);
  assert.throws(() => percentile([1, 2], 101), /within \[0, 100\]/);
});

test("summarizeLatency, mode, and bytesToMiB handle edge cases deterministically", () => {
  const summary = summarizeLatency([100, 200, 300, 400, 500]);
  assert.equal(summary.runs, 5);
  assert.equal(summary.min, 100);
  assert.equal(summary.p50, 300);
  assert.equal(summary.p95, 480);
  assert.equal(summary.max, 500);
  assert.equal(summary.mean, 300);

  assert.throws(() => summarizeLatency([]), /at least one/);
  assert.throws(() => summarizeLatency([-5]), /non-negative/);

  assert.equal(mode([1, 1, 2, 1]), 1);
  // Conservative tie-breaker picks higher process count on equal frequency
  assert.equal(mode([1, 2, 1, 2]), 2);
  assert.throws(() => mode([]), /non-empty/);

  assert.equal(bytesToMiB(50 * 1024 * 1024), 50);
  assert.equal(bytesToMiB(0), 0);
  assert.equal(bytesToMiB(-1), null);
});

test("parseBenchArgs supports defaults, flags, and rejects malformed arguments", () => {
  const defaults = parseBenchArgs([]);
  assert.equal(defaults.runs, 5);
  assert.equal(defaults.json, false);
  assert.equal(defaults.warmupMs, 5000);
  assert.equal(defaults.samples, 8);
  assert.equal(defaults.sampleIntervalMs, 1000);

  const custom = parseBenchArgs([
    "--runs=3",
    "--json",
    "--warmup-ms",
    "0",
    "--samples=2",
    "--sample-interval-ms=100",
    "--entry=custom.mjs",
  ]);
  assert.equal(custom.runs, 3);
  assert.equal(custom.json, true);
  assert.equal(custom.warmupMs, 0);
  assert.equal(custom.samples, 2);
  assert.equal(custom.sampleIntervalMs, 100);
  assert.equal(custom.entry, path.resolve("custom.mjs"));

  assert.equal(parseBenchArgs(["--help"]).help, true);
  assert.throws(() => parseBenchArgs(["--runs=0"]), /between 1 and 50/);
  assert.throws(() => parseBenchArgs(["--runs=abc"]), /Invalid integer/);
  assert.throws(() => parseBenchArgs(["--bogus"]), /Unknown argument/);
  assert.throws(() => parseBenchArgs(["--runs"]), /Missing value/);
});

test("isolatedGatewayEnvironment strips inherited Hub secrets, blocks Windows helper prewarm, and injects isolated config", () => {
  const env = isolatedGatewayEnvironment(
    {
      PATH: "/usr/bin",
      CODEX_HUB_DATA: "/real/user/data",
      CODEX_HUB_ADMIN_USER: "real-admin",
      CODEX_HUB_ADMIN_PASSWORD: "real-password",
      CODEX_HUB_SECRET: "real-secret",
      NODE_OPTIONS: "--require=malicious",
      AI_AGENT_WORKSPACE_PORT: "8060",
      SOVREL_DISABLE_WINDOWS_IMAGE_PREWARM: "0",
    },
    { port: 41234, dataDir: "/tmp/isolated-data", secret: "ephemeral-secret" },
  );

  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOST, "127.0.0.1");
  assert.equal(env.PORT, "41234");
  assert.equal(env.CODEX_HUB_DATA, "/tmp/isolated-data");
  assert.equal(env.CODEX_HUB_SECRET, "ephemeral-secret");
  assert.equal(env.CODEX_HUB_MANAGED, "1");
  assert.equal(env.CODEX_HUB_ALLOW_INITIAL_SETUP, "1");
  assert.equal(env.CODEX_HUB_ADMIN_USER, undefined);
  assert.equal(env.CODEX_HUB_ADMIN_PASSWORD, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.AI_AGENT_WORKSPACE_PORT, undefined);
  assert.equal(env.SOVREL_DISABLE_WINDOWS_IMAGE_PREWARM, "1");
});

test("evaluateAdr0026Gates passes on healthy Windows and POSIX baselines", () => {
  const winEval = evaluateAdr0026Gates(makePassingMetrics());
  assert.equal(winEval.ok, true);
  assert.equal(winEval.pilotRecommendation.triggerRustPilot, false);
  assert.equal(winEval.pilotRecommendation.decision, "stay_on_node_hub");
  assert.deepEqual(winEval.pilotRecommendation.failedMetrics, []);
  assert.deepEqual(winEval.pilotRecommendation.candidateOrder, [...PILOT_CANDIDATE_ORDER]);

  const posixMetrics = makePassingMetrics({
    idle_rss_mib: {
      samples: 8,
      warmupMs: 5000,
      sampleIntervalMs: 1000,
      rssMiB: 62.5,
      rssMinMiB: 60.0,
      rssMaxMiB: 64.0,
      privateMiB: null,
      privateMinMiB: null,
      privateMaxMiB: null,
    },
  });
  const posixEval = evaluateAdr0026Gates(posixMetrics);
  assert.equal(posixEval.ok, true);
  assert.equal(posixEval.gates.idle_rss_mib.checks.privatePass, true);
});

test("evaluateAdr0026Gates detects every ADR 0026 degradation and fails closed", () => {
  // Missing/empty metrics fail closed
  const emptyEval = evaluateAdr0026Gates({});
  assert.equal(emptyEval.ok, false);
  assert.equal(emptyEval.pilotRecommendation.failedMetrics.length, 4);

  // Cold start p95 breach
  const slowCold = evaluateAdr0026Gates(
    makePassingMetrics({
      cold_start_ms: { runs: 5, min: 900, p50: 1200, p95: 2650, max: 2700, mean: 1400, samples: [] },
    }),
  );
  assert.equal(slowCold.ok, false);
  assert.deepEqual(slowCold.pilotRecommendation.failedMetrics, ["cold_start_ms"]);
  assert.equal(slowCold.pilotRecommendation.triggerRustPilot, true);
  assert.equal(slowCold.pilotRecommendation.recommendedFirstModule, "gateway-lifecycle-supervision");

  // Windows Private Bytes breach even when Working Set <= 80 MiB
  const highPrivate = evaluateAdr0026Gates(
    makePassingMetrics({
      idle_rss_mib: {
        samples: 8,
        rssMiB: 72.0,
        privateMiB: 54.5,
      },
    }),
  );
  assert.equal(highPrivate.ok, false);
  assert.equal(highPrivate.gates.idle_rss_mib.checks.rssPass, true);
  assert.equal(highPrivate.gates.idle_rss_mib.checks.privatePass, false);

  // Orphan process after crash recovery
  const orphanLeak = evaluateAdr0026Gates(
    makePassingMetrics({
      steady_child_processes: {
        samples: 8,
        mode: 1,
        min: 1,
        max: 1,
        gracefulShutdownOrphans: 0,
        crashRecoveryOrphans: 1,
      },
    }),
  );
  assert.equal(orphanLeak.ok, false);
  assert.equal(orphanLeak.gates.steady_child_processes.checks.crashOrphansPass, false);

  // Crash recovery port leak / restart storm
  const storm = evaluateAdr0026Gates(
    makePassingMetrics({
      crash_recovery_ms: {
        runs: 5,
        p50: 600,
        p95: 900,
        portLeaks: 1,
        restartStormDetected: true,
      },
    }),
  );
  assert.equal(storm.ok, false);
  assert.deepEqual(storm.pilotRecommendation.failedMetrics, ["crash_recovery_ms"]);
});

test("isolated loopback smoke with deterministic gateway fixture cleans up cleanly", async () => {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "wp12-fixture-"));
  const fixtureEntry = path.join(fixtureDir, "mock-gateway.mjs");
  fs.writeFileSync(
    fixtureEntry,
    [
      'import http from "node:http";',
      'import readline from "node:readline";',
      'const port = Number(process.env.PORT);',
      'const host = process.env.HOST || "127.0.0.1";',
      'const server = http.createServer((req, res) => {',
      '  if (req.url === "/api/health") {',
      '    res.writeHead(200, { "content-type": "application/json" });',
      '    res.end(JSON.stringify({ ok: true, product: "ai-agent-workspace", version: "0.0.0-fixture" }));',
      '    return;',
      '  }',
      '  res.writeHead(404); res.end();',
      '});',
      'server.listen(port, host);',
      'const rl = readline.createInterface({ input: process.stdin, terminal: false });',
      'rl.on("line", (line) => { if (line.trim() === "shutdown") server.close(() => process.exit(0)); });',
      'process.once("SIGTERM", () => server.close(() => process.exit(0)));',
    ].join("\n"),
    "utf8",
  );

  try {
    const report = await runBenchmark({
      runs: 1,
      warmupMs: 0,
      samples: 1,
      sampleIntervalMs: 50,
      entry: fixtureEntry,
    });
    assert.equal(report.schemaVersion, "wp12-bench-v1");
    assert.equal(report.adr, "ADR 0026");
    assert.equal(report.environment.gatewayVersion, "0.0.0-fixture");
    assert.equal(report.metrics.cold_start_ms.runs, 1);
    assert.ok(report.metrics.cold_start_ms.p50 > 0);
    assert.ok(report.metrics.idle_rss_mib.rssMiB > 0);
    assert.equal(report.metrics.steady_child_processes.mode, 1);
    assert.equal(report.metrics.steady_child_processes.gracefulShutdownOrphans, 0);
    assert.equal(report.metrics.steady_child_processes.crashRecoveryOrphans, 0);
    assert.equal(report.metrics.crash_recovery_ms.runs, 1);
    assert.equal(report.metrics.crash_recovery_ms.portLeaks, 0);
    assert.deepEqual(report.thresholds, ADR_0026_THRESHOLDS);

    const rendered = formatHumanReport(report);
    assert.match(rendered, /WP12\.1 Gateway Benchmark/);
    assert.match(rendered, /cold_start_ms/);
    assert.match(rendered, /crash_recovery_ms/);
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test("real built Gateway single-run isolated loopback smoke passes cleanly", {
  skip: !fs.existsSync(BUILT_SERVER_ENTRY) && "server/dist/index.js not built yet",
}, async () => {
  const report = await runBenchmark({
    runs: 1,
    warmupMs: 0,
    samples: 1,
    sampleIntervalMs: 50,
    entry: BUILT_SERVER_ENTRY,
  });

  assert.equal(report.schemaVersion, "wp12-bench-v1");
  assert.equal(report.metrics.cold_start_ms.runs, 1);
  assert.ok(report.metrics.cold_start_ms.p50 > 0);
  assert.ok(report.metrics.idle_rss_mib.rssMiB > 0);
  assert.equal(report.metrics.steady_child_processes.mode, 1);
  assert.equal(report.metrics.steady_child_processes.gracefulShutdownOrphans, 0);
  assert.equal(report.metrics.steady_child_processes.crashRecoveryOrphans, 0);
  assert.equal(report.metrics.crash_recovery_ms.portLeaks, 0);
  assert.equal(report.metrics.crash_recovery_ms.restartStormDetected, false);
});
