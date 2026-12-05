import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import test from "node:test";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { prepareServerDist } from "./dist-fixture.ts";

const dataDir = path.join(os.tmpdir(), `codex-hub-telemetry-test-${crypto.randomUUID()}`);
fs.mkdirSync(dataDir, { recursive: true });
process.env.CODEX_HUB_DATA = dataDir;

const distDir = prepareServerDist();
const distModule = (name: string) => pathToFileURL(path.join(distDir, name)).href;

test.after(async () => {
  try {
    const { db } = await import(distModule("db.js"));
    db.close();
  } catch {
    /* db may not have been opened */
  }
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* best effort cleanup */
  }
});

test("computeCpuPercentFromTicks computes bounded deltas and rejects zero or negative deltas", async () => {
  const gpu = await import(distModule("telemetryGpu.js"));

  assert.equal(
    gpu.computeCpuPercentFromTicks({ idle: 1000, total: 2000 }, { idle: 1750, total: 3000 }),
    25,
  );
  assert.equal(
    gpu.computeCpuPercentFromTicks({ idle: 1000, total: 2000 }, { idle: 2000, total: 3000 }),
    0,
  );
  assert.equal(
    gpu.computeCpuPercentFromTicks({ idle: 1000, total: 2000 }, { idle: 1000, total: 3000 }),
    100,
  );
  assert.equal(
    gpu.computeCpuPercentFromTicks({ idle: 1000, total: 2000 }, { idle: 1000, total: 2000 }),
    null,
  );
  assert.equal(
    gpu.computeCpuPercentFromTicks({ idle: 1000, total: 2000 }, { idle: 900, total: 1900 }),
    null,
  );
});

test("sampleLocalCpuPercent uses a short async baseline once and reuses snapshots afterward", async () => {
  const gpu = await import(distModule("telemetryGpu.js"));
  gpu.resetLocalCpuTicksForTests();

  const readings = [
    { idle: 1000, total: 2000 },
    { idle: 1600, total: 3000 }, // first call delta: 40% busy
    { idle: 2400, total: 4000 }, // second call delta from previous: 20% busy
  ];
  let index = 0;
  let sleeps = 0;

  const first = await gpu.sampleLocalCpuPercent({
    readTicks: () => readings[index++] ?? null,
    sleep: async () => {
      sleeps += 1;
    },
  });
  assert.equal(first, 40);
  assert.equal(sleeps, 1, "first sample should wait once for baseline delta");

  const second = await gpu.sampleLocalCpuPercent({
    readTicks: () => readings[index++] ?? null,
    sleep: async () => {
      sleeps += 1;
    },
  });
  assert.equal(second, 20);
  assert.equal(sleeps, 1, "subsequent sample reuses previous snapshot without sleeping");

  gpu.resetLocalCpuTicksForTests();
});

test("parseNvidiaSmiOutput parses GPU name, utilization and MiB memory to bytes", async () => {
  const gpu = await import(distModule("telemetryGpu.js"));

  const parsed = gpu.parseNvidiaSmiOutput("NVIDIA GeForce RTX 4090, 34, 6144, 24564\n");
  assert.deepEqual(parsed, {
    name: "NVIDIA GeForce RTX 4090",
    percent: 34,
    memoryUsedBytes: 6144 * 1024 * 1024,
    memoryTotalBytes: 24564 * 1024 * 1024,
    source: "nvidia-smi",
  });

  const partial = gpu.parseNvidiaSmiOutput("Tesla T4, [N/A], 512, 15360\n");
  assert.deepEqual(partial, {
    name: "Tesla T4",
    percent: null,
    memoryUsedBytes: 512 * 1024 * 1024,
    memoryTotalBytes: 15360 * 1024 * 1024,
    source: "nvidia-smi",
  });

  assert.equal(gpu.parseNvidiaSmiOutput(""), null);
  assert.equal(gpu.parseNvidiaSmiOutput("malformed"), null);
});

test("parseWindowsVideoControllers filters virtual adapters and picks primary physical GPU", async () => {
  const gpu = await import(distModule("telemetryGpu.js"));

  const payload = JSON.stringify([
    { Name: "OrayIddDriver Device", AdapterRAM: null },
    { Name: "GameViewer Virtual Display Adapter", AdapterRAM: null },
    { Name: "Intel(R) Arc(TM) 140T GPU (16GB)", AdapterRAM: 4293918720 },
  ]);
  assert.deepEqual(gpu.parseWindowsVideoControllers(payload), {
    name: "Intel(R) Arc(TM) 140T GPU (16GB)",
    memoryTotalBytes: 4293918720,
  });

  const single = JSON.stringify({ Name: "AMD Radeon RX 7800 XT", AdapterRAM: 4293918720 });
  assert.deepEqual(gpu.parseWindowsVideoControllers(single), {
    name: "AMD Radeon RX 7800 XT",
    memoryTotalBytes: 4293918720,
  });

  assert.equal(gpu.parseWindowsVideoControllers("not-json"), null);
});

test("parseWindowsGpuUtilization parses PDH-CSV 3D engine rows and clamps to 100%", async () => {
  const gpu = await import(distModule("telemetryGpu.js"));

  const csv = [
    '"(PDH-CSV 4.0)","\\\\HOST\\GPU Engine(a)\\Utilization Percentage","\\\\HOST\\GPU Engine(b)\\Utilization Percentage"',
    '"12/06/2026 00:51:22.864","12.340000","4.120000"',
  ].join("\r\n");
  assert.equal(gpu.parseWindowsGpuUtilization(csv), 16.5);

  const clamped = [
    '"(PDH-CSV 4.0)","a","b"',
    '"12/06/2026 00:51:22.864","80.0","45.0"',
  ].join("\n");
  assert.equal(gpu.parseWindowsGpuUtilization(clamped), 100);
  assert.equal(gpu.parseWindowsGpuUtilization(""), null);
});

test("sampleLocalGpu prefers nvidia-smi and gracefully falls back to Windows WMI", async () => {
  const gpu = await import(distModule("telemetryGpu.js"));

  const nvidiaResult = await gpu.sampleLocalGpu({
    platform: "win32",
    runner: async (command: string) =>
      command === "nvidia-smi"
        ? { ok: true, stdout: "NVIDIA RTX 4080, 22, 4096, 16384\n", timedOut: false }
        : { ok: false, stdout: "", timedOut: false },
  });
  assert.equal(nvidiaResult?.source, "nvidia-smi");
  assert.equal(nvidiaResult?.name, "NVIDIA RTX 4080");
  assert.equal(nvidiaResult?.percent, 22);

  const wmiResult = await gpu.sampleLocalGpu({
    platform: "win32",
    runner: async (command: string) => {
      if (command === "nvidia-smi") return { ok: false, stdout: "", timedOut: false };
      if (command === "powershell.exe") {
        return {
          ok: true,
          stdout: JSON.stringify([{ Name: "Intel(R) Arc(TM) 140T GPU", AdapterRAM: 4293918720 }]),
          timedOut: false,
        };
      }
      if (command === "typeperf") {
        return {
          ok: true,
          stdout: '"(PDH-CSV 4.0)","col1"\n"12/06/2026 01:00:00.000","18.4"\n',
          timedOut: false,
        };
      }
      return { ok: false, stdout: "", timedOut: false };
    },
  });
  assert.deepEqual(wmiResult, {
    name: "Intel(R) Arc(TM) 140T GPU",
    percent: 18.4,
    memoryUsedBytes: null,
    memoryTotalBytes: 4293918720,
    source: "windows-wmi",
  });

  // Failure returns null safely without throwing.
  const failed = await gpu.sampleLocalGpu({
    platform: "win32",
    runner: async () => ({ ok: false, stdout: "", timedOut: true }),
  });
  assert.equal(failed, null);
});

test("parseRemoteTelemetry parses optional gpu_nvidia metric while keeping non-GPU Linux compatible", async () => {
  const telemetry = await import(distModule("telemetry.js"));
  const baseLines = [
    "platform=Linux",
    "load1=1.25",
    "cpu_count=8",
    "memory_total_kb=16777216",
    "memory_available_kb=8388608",
    "disk_mount=/home/dev",
    "disk_total_kb=104857600",
    "disk_available_kb=52428800",
  ];

  const withoutGpu = telemetry.parseRemoteTelemetry(baseLines.join("\n"), 5_000);
  assert.equal(withoutGpu.gpu, null);
  assert.equal(withoutGpu.cpuPercent, 15.6);

  const withGpu = telemetry.parseRemoteTelemetry(
    [...baseLines, "gpu_nvidia=NVIDIA L40S, 67, 12288, 46068"].join("\n"),
    5_000,
  );
  assert.deepEqual(withGpu.gpu, {
    name: "NVIDIA L40S",
    percent: 67,
    memoryUsedBytes: 12288 * 1024 * 1024,
    memoryTotalBytes: 46068 * 1024 * 1024,
    source: "nvidia-smi",
  });
});

test("local sampleHostTelemetry reports finite CPU% and structured GPU or null in milliseconds", async () => {
  const telemetry = await import(distModule("telemetry.js"));
  const gpu = await import(distModule("telemetryGpu.js"));
  gpu.resetLocalGpuCacheForTests();
  const host = {
    id: "local-cpu-gpu-check",
    userId: "telemetry-user",
    config: { name: "Local", kind: "local" },
    createdAt: 0,
    updatedAt: 0,
  };
  telemetry.clearHostTelemetry(host.userId, host.id);

  const started = Date.now();
  const sample = await telemetry.sampleHostTelemetry(host.userId, host, 10_000);
  const elapsedMs = Date.now() - started;

  assert.equal(sample.status, "fresh");
  assert.equal(typeof sample.cpuPercent, "number");
  assert.ok(sample.cpuPercent >= 0 && sample.cpuPercent <= 100);
  assert.ok(
    elapsedMs < 200,
    `local telemetry must not block on GPU subprocesses (took ${elapsedMs}ms)`,
  );
  if (sample.gpu !== null) {
    assert.equal(typeof sample.gpu.name, "string");
    assert.ok(sample.gpu.name.length > 0);
    assert.ok(["nvidia-smi", "windows-wmi", "unavailable"].includes(sample.gpu.source));
  }
  telemetry.clearHostTelemetry(host.userId, host.id);
});

test("Windows GPU static hardware info is cached for 10 minutes while utilization refreshes", async () => {
  const gpu = await import(distModule("telemetryGpu.js"));
  gpu.resetLocalGpuCacheForTests();

  let nvidiaCalls = 0;
  let powershellCalls = 0;
  let typeperfCalls = 0;
  let utilValue = "14.2";

  const runner = async (command: string) => {
    if (command === "nvidia-smi") {
      nvidiaCalls += 1;
      return { ok: false, stdout: "", timedOut: false };
    }
    if (command === "powershell.exe") {
      powershellCalls += 1;
      return {
        ok: true,
        stdout: JSON.stringify([{ Name: "Intel(R) Arc(TM) 140T GPU", AdapterRAM: 4293918720 }]),
        timedOut: false,
      };
    }
    if (command === "typeperf") {
      typeperfCalls += 1;
      return {
        ok: true,
        stdout: `"(PDH-CSV 4.0)","col1"\n"12/06/2026 01:00:00.000","${utilValue}"\n`,
        timedOut: false,
      };
    }
    return { ok: false, stdout: "", timedOut: false };
  };

  const t0 = 100_000;
  const first = await gpu.sampleLocalGpu({ platform: "win32", runner, now: t0, useCache: true });
  assert.equal(first?.name, "Intel(R) Arc(TM) 140T GPU");
  assert.equal(first?.percent, 14.2);
  assert.equal(nvidiaCalls, 1);
  assert.equal(powershellCalls, 1);
  assert.equal(typeperfCalls, 1);

  // Within 10 minutes: neither nvidia-smi nor powershell.exe is re-run; only typeperf refreshes util%.
  utilValue = "37.8";
  const second = await gpu.sampleLocalGpu({
    platform: "win32",
    runner,
    now: t0 + 30_000,
    useCache: true,
  });
  assert.equal(second?.name, "Intel(R) Arc(TM) 140T GPU");
  assert.equal(second?.percent, 37.8);
  assert.equal(nvidiaCalls, 1, "negative nvidia-smi probe should stay cached for 10m");
  assert.equal(powershellCalls, 1, "Win32_VideoController should stay cached for 10m");
  assert.equal(typeperfCalls, 2);

  // Past 10 minutes: hardware cache expires and re-probes once.
  const third = await gpu.sampleLocalGpu({
    platform: "win32",
    runner,
    now: t0 + gpu.WINDOWS_GPU_HARDWARE_TTL_MS + 1,
    useCache: true,
  });
  assert.equal(third?.name, "Intel(R) Arc(TM) 140T GPU");
  assert.equal(powershellCalls, 2);
  gpu.resetLocalGpuCacheForTests();
});

test("readLocalGpuSnapshotWithRefresh is non-blocking, stale-while-revalidate, and single-flight", async () => {
  const gpu = await import(distModule("telemetryGpu.js"));
  gpu.resetLocalGpuCacheForTests();

  let runnerCalls = 0;
  let releaseFirst!: () => void;
  const firstBarrier = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const slowRunner = async (command: string) => {
    if (command !== "nvidia-smi") return { ok: false, stdout: "", timedOut: false };
    runnerCalls += 1;
    await firstBarrier;
    return {
      ok: true,
      stdout: "NVIDIA RTX 4090, 42, 8192, 24564\n",
      timedOut: false,
    };
  };

  // Two concurrent reads before cache is warm return null immediately and share one in-flight probe.
  const snapA = gpu.readLocalGpuSnapshotWithRefresh({
    platform: "win32",
    runner: slowRunner,
    now: 500_000,
  });
  const snapB = gpu.readLocalGpuSnapshotWithRefresh({
    platform: "win32",
    runner: slowRunner,
    now: 500_000,
  });
  assert.equal(snapA, null);
  assert.equal(snapB, null);
  assert.equal(runnerCalls, 1, "concurrent stale reads must share one background refresh");

  const inFlight = gpu.localGpuRefreshPromiseForTests();
  assert.ok(inFlight);
  releaseFirst();
  await inFlight;

  const warm = gpu.readLocalGpuSnapshotWithRefresh({
    platform: "win32",
    runner: slowRunner,
    now: 500_500,
  });
  assert.equal(warm?.name, "NVIDIA RTX 4090");
  assert.equal(warm?.percent, 42);
  gpu.resetLocalGpuCacheForTests();
});
