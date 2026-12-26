import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

export type HostGpuTelemetrySource = "nvidia-smi" | "windows-wmi" | "linux-pci" | "unavailable";

export type HostGpuTelemetryStatus = "available" | "none" | "unavailable";

export interface HostGpuTelemetry {
  status?: HostGpuTelemetryStatus;
  index?: number;
  name: string | null;
  percent: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  temperatureC?: number | null;
  powerWatts?: number | null;
  powerLimitWatts?: number | null;
  source: HostGpuTelemetrySource;
}

export interface CpuTickSnapshot {
  idle: number;
  total: number;
}

export interface BoundedCommandResult {
  ok: boolean;
  stdout: string;
  timedOut: boolean;
}

export type BoundedCommandRunner = (
  command: string,
  args: string[],
  timeoutMs: number,
) => Promise<BoundedCommandResult>;

const MAX_GPU_STDOUT = 256 * 1024;
const GPU_PROBE_TIMEOUT_MS = 6_000;
const WIN_GPU_UTIL_TIMEOUT_MS = 4_500;
const WIN_CPU_BASELINE_DELAY_MS = 120;
const MIB_BYTES = 1024 * 1024;
export const WINDOWS_GPU_HARDWARE_TTL_MS = 10 * 60_000;
export const WINDOWS_GPU_TIMEOUT_RETRY_TTL_MS = 15_000;
export const LOCAL_GPU_SNAPSHOT_TTL_MS = 15_000;

const WINDOWS_NVIDIA_SMI_CANDIDATES = [
  "C:\\Windows\\System32\\nvidia-smi.exe",
  "C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe",
];

const WINDOWS_WMI_GPU_UTIL_COMMAND =
  "try { $sum = (Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction Stop | Where-Object { $_.Name -like '*engtype_3D*' } | Measure-Object -Property UtilizationPercentage -Sum).Sum; if ($null -ne $sum) { Write-Output ([string]$sum) } } catch {}";

const VIRTUAL_DISPLAY_PATTERN =
  /virtual display|idd|oray|parsec|spacedesk|gameviewer|mumuplayer|microsoft basic display|remote display|citrix|vmware|rdpdd|usb mobile monitor|todesk|sunshine|cirrus logic|bochs|qxl|virtio|hyper-v video|aspeed/i;

const NVIDIA_SMI_ARGS = [
  "--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit",
  "--format=csv,noheader,nounits",
];

const WINDOWS_WMI_GPU_COMMAND =
  "Get-CimInstance Win32_VideoController -Property Name,AdapterRAM | Select-Object Name,AdapterRAM | ConvertTo-Json -Compress";

const WINDOWS_TYPEPERF_GPU_COUNTER = "\\GPU Engine(*engtype_3D)\\Utilization Percentage";

interface WindowsGpuHardwareInfo {
  name: string;
  memoryTotalBytes: number | null;
}

interface WindowsHardwareCacheEntry {
  controller: WindowsGpuHardwareInfo | null;
  expiresAt: number;
}

interface NvidiaAvailabilityCacheEntry {
  available: boolean;
  expiresAt: number;
}

interface LocalGpuSnapshotCacheEntry {
  value: HostGpuTelemetry | null;
  list: HostGpuTelemetry[];
  sampledAt: number;
  expiresAt: number;
}

let lastLocalCpuTicks: CpuTickSnapshot | null = readCpuTicks();
let lastLocalCpuPercent: number | null = null;
let windowsHardwareCache: WindowsHardwareCacheEntry | null = null;
let nvidiaAvailabilityCache: NvidiaAvailabilityCacheEntry | null = null;
let localGpuSnapshotCache: LocalGpuSnapshotCacheEntry | null = null;
let localGpuRefreshInFlight: Promise<HostGpuTelemetry | null> | null = null;
let windowsTypeperfUnsupported = false;

export function resolveNvidiaSmiCommand(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    for (const candidate of WINDOWS_NVIDIA_SMI_CANDIDATES) {
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        /* fall through to PATH lookup */
      }
    }
  }
  return "nvidia-smi";
}

function clampPercent(value: number): number {
  const clamped = Math.max(0, Math.min(100, value));
  return Math.round(clamped * 10) / 10;
}

function parseOptionalNonNegativeNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /^\[?n\/a\]?$/i.test(trimmed) || /not supported/i.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function readCpuTicks(
  cpus: readonly os.CpuInfo[] = os.cpus(),
): CpuTickSnapshot | null {
  if (!cpus || cpus.length === 0) return null;
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const times = cpu.times;
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return total > 0 ? { idle, total } : null;
}

export function computeCpuPercentFromTicks(
  previous: CpuTickSnapshot,
  current: CpuTickSnapshot,
): number | null {
  const totalDelta = current.total - previous.total;
  if (!Number.isFinite(totalDelta) || totalDelta <= 0) return null;
  const idleDelta = Math.max(0, current.idle - previous.idle);
  const busyRatio = Math.max(0, Math.min(1, 1 - idleDelta / totalDelta));
  return clampPercent(busyRatio * 100);
}

export function resetLocalCpuTicksForTests(): void {
  lastLocalCpuTicks = null;
  lastLocalCpuPercent = null;
}

export function resetLocalGpuCacheForTests(): void {
  windowsHardwareCache = null;
  nvidiaAvailabilityCache = null;
  localGpuSnapshotCache = null;
  localGpuRefreshInFlight = null;
  windowsTypeperfUnsupported = false;
}

export function peekLocalGpuSnapshot(): HostGpuTelemetry | null {
  return localGpuSnapshotCache?.value ?? null;
}

export function peekLocalGpuListSnapshot(): HostGpuTelemetry[] {
  return localGpuSnapshotCache?.list ?? [];
}

export function localGpuRefreshPromiseForTests(): Promise<HostGpuTelemetry | null> | null {
  return localGpuRefreshInFlight;
}

/**
 * Synchronous, zero-sleep CPU% reader using `os.cpus()` tick deltas against
 * the last observed baseline. Always completes in sub-millisecond time.
 */
export function sampleLocalCpuPercentInstant(
  options: {
    readTicks?: () => CpuTickSnapshot | null;
  } = {},
): number | null {
  const readTicks = options.readTicks ?? (() => readCpuTicks());
  const current = readTicks();
  if (!current) return lastLocalCpuPercent;

  if (lastLocalCpuTicks) {
    const deltaPercent = computeCpuPercentFromTicks(lastLocalCpuTicks, current);
    if (deltaPercent !== null) {
      lastLocalCpuTicks = current;
      lastLocalCpuPercent = deltaPercent;
      return deltaPercent;
    }
    return lastLocalCpuPercent ?? 0;
  }

  lastLocalCpuTicks = current;
  return lastLocalCpuPercent ?? 0;
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Compute real local CPU% via `os.cpus()` tick deltas. On the first call (when
 * no baseline exists yet) performs a short non-blocking 120ms delta; later
 * calls compare directly against the previous snapshot with zero delay and zero
 * child processes.
 */
export async function sampleLocalCpuPercent(
  options: {
    readTicks?: () => CpuTickSnapshot | null;
    sleep?: (ms: number) => Promise<void>;
    baselineDelayMs?: number;
  } = {},
): Promise<number | null> {
  const readTicks = options.readTicks ?? (() => readCpuTicks());
  const sleep = options.sleep ?? delayMs;
  const baselineDelayMs = options.baselineDelayMs ?? WIN_CPU_BASELINE_DELAY_MS;

  const first = readTicks();
  if (!first) return null;

  if (lastLocalCpuTicks) {
    const deltaPercent = computeCpuPercentFromTicks(lastLocalCpuTicks, first);
    if (deltaPercent !== null) {
      lastLocalCpuTicks = first;
      return deltaPercent;
    }
  }

  await sleep(baselineDelayMs);
  const second = readTicks();
  if (!second) {
    lastLocalCpuTicks = first;
    return null;
  }
  lastLocalCpuTicks = second;
  return computeCpuPercentFromTicks(first, second);
}

export function runBoundedCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<BoundedCommandResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let timedOut = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn> | null = null;

    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ ok, stdout, timedOut });
    };

    try {
      child = spawn(command, args, {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      child.unref?.();
      (child.stdout as unknown as { unref?: () => void } | null)?.unref?.();
    } catch {
      finish(false);
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill("SIGTERM");
      } catch {
        /* best-effort timeout cleanup */
      }
      finish(false);
      const killTimer = setTimeout(() => {
        try {
          child?.kill("SIGKILL");
        } catch {
          /* already exited */
        }
      }, 500);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_GPU_STDOUT) {
        stdout += chunk.toString("utf8");
      }
    });
    child.once("error", () => finish(false));
    child.once("close", (code) => finish(!timedOut && code === 0));
  });
}

export function noDiscreteGpuTelemetry(): HostGpuTelemetry {
  return {
    status: "none",
    name: null,
    percent: null,
    memoryUsedBytes: null,
    memoryTotalBytes: null,
    source: "unavailable",
  };
}

export function parseRemoteGpuLines(
  values: ReadonlyMap<string, string>,
): HostGpuTelemetry | null {
  const gpuNvidia = values.get("gpu_nvidia");
  if (gpuNvidia) {
    return parseNvidiaSmiOutput(gpuNvidia);
  }
  const gpuPci = values.get("gpu_pci")?.replace(/\s+/g, " ").trim();
  if (gpuPci && !VIRTUAL_DISPLAY_PATTERN.test(gpuPci)) {
    return {
      status: "available",
      name: gpuPci,
      percent: null,
      memoryUsedBytes: null,
      memoryTotalBytes: null,
      source: "linux-pci",
    };
  }
  if (values.get("gpu_status") === "none") {
    return noDiscreteGpuTelemetry();
  }
  return null;
}

export function parseNvidiaSmiAllOutput(stdout: string): HostGpuTelemetry[] {
  const gpus: HostGpuTelemetry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(",");
    if (parts.length >= 6 && /^\d+$/.test(parts[0]!.trim())) {
      const index = Number(parts[0]!.trim());
      const name = parts[1]!.trim();
      if (!name) continue;
      const util = parseOptionalNonNegativeNumber(parts[2]);
      const memUsedMiB = parseOptionalNonNegativeNumber(parts[3]);
      const memTotalMiB = parseOptionalNonNegativeNumber(parts[4]);
      const tempC = parseOptionalNonNegativeNumber(parts[5]);
      const powerW = parts.length >= 7 ? parseOptionalNonNegativeNumber(parts[6]) : null;
      const powerLimitW = parts.length >= 8 ? parseOptionalNonNegativeNumber(parts[7]) : null;
      gpus.push({
        index,
        name,
        percent: util !== null ? clampPercent(util) : null,
        memoryUsedBytes: memUsedMiB !== null ? Math.round(memUsedMiB * MIB_BYTES) : null,
        memoryTotalBytes:
          memTotalMiB !== null && memTotalMiB > 0
            ? Math.round(memTotalMiB * MIB_BYTES)
            : null,
        ...(tempC !== null ? { temperatureC: Math.round(tempC * 10) / 10 } : {}),
        ...(powerW !== null ? { powerWatts: Math.round(powerW * 10) / 10 } : {}),
        ...(powerLimitW !== null ? { powerLimitWatts: Math.round(powerLimitW * 10) / 10 } : {}),
        source: "nvidia-smi",
      });
      continue;
    }
    if (parts.length < 4) continue;
    const name = parts[0]!.trim();
    if (!name) continue;
    const util = parseOptionalNonNegativeNumber(parts[1]);
    const memUsedMiB = parseOptionalNonNegativeNumber(parts[2]);
    const memTotalMiB = parseOptionalNonNegativeNumber(parts[3]);
    gpus.push({
      name,
      percent: util !== null ? clampPercent(util) : null,
      memoryUsedBytes: memUsedMiB !== null ? Math.round(memUsedMiB * MIB_BYTES) : null,
      memoryTotalBytes:
        memTotalMiB !== null && memTotalMiB > 0
          ? Math.round(memTotalMiB * MIB_BYTES)
          : null,
      source: "nvidia-smi",
    });
  }
  return gpus;
}

export function parseNvidiaSmiOutput(stdout: string): HostGpuTelemetry | null {
  return parseNvidiaSmiAllOutput(stdout)[0] ?? null;
}

export function parseRemoteGpuList(
  values: ReadonlyMap<string, string>,
  gpuItems: readonly string[] = [],
): HostGpuTelemetry[] {
  if (gpuItems.length > 0) {
    const parsed = parseNvidiaSmiAllOutput(gpuItems.join("\n"));
    if (parsed.length > 0) return parsed;
  }
  const gpuNvidia = values.get("gpu_nvidia");
  if (gpuNvidia) {
    const parsed = parseNvidiaSmiAllOutput(gpuNvidia);
    if (parsed.length > 0) return parsed;
  }
  const single = parseRemoteGpuLines(values);
  return single && single.status !== "none" ? [single] : [];
}

interface RawVideoController {
  Name?: unknown;
  AdapterRAM?: unknown;
}

export function parseWindowsVideoControllers(
  stdout: string,
): { name: string; memoryTotalBytes: number | null } | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const list: RawVideoController[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? [parsed as RawVideoController]
      : [];

  const normalized = list
    .map((entry) => {
      const name = typeof entry?.Name === "string" ? entry.Name.replace(/\s+/g, " ").trim() : "";
      const rawRam = typeof entry?.AdapterRAM === "number" ? entry.AdapterRAM : Number(entry?.AdapterRAM);
      const memoryTotalBytes =
        Number.isFinite(rawRam) && rawRam > 0 ? Math.round(rawRam) : null;
      return {
        name,
        memoryTotalBytes,
        virtual: VIRTUAL_DISPLAY_PATTERN.test(name),
      };
    })
    .filter((entry) => entry.name.length > 0);

  if (normalized.length === 0) return null;
  const physical = normalized.filter((entry) => !entry.virtual);
  const pool = physical.length > 0 ? physical : normalized;
  pool.sort((left, right) => (right.memoryTotalBytes ?? -1) - (left.memoryTotalBytes ?? -1));
  const best = pool[0]!;
  return {
    name: best.name,
    memoryTotalBytes: best.memoryTotalBytes,
  };
}

export function parseWindowsGpuUtilization(stdout: string): number | null {
  let latestDataLine: string | null = null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('"') || line.startsWith('"(PDH-CSV')) continue;
    latestDataLine = line;
  }
  if (!latestDataLine) return null;
  const fields = latestDataLine
    .split(",")
    .slice(1)
    .map((cell) => cell.trim().replace(/^"|"$/g, ""));
  let sum = 0;
  let count = 0;
  for (const field of fields) {
    const value = Number(field);
    if (Number.isFinite(value) && value >= 0) {
      sum += value;
      count += 1;
    }
  }
  if (count === 0) return null;
  return clampPercent(sum);
}

async function probeWindowsGpuUtilization(
  runner: BoundedCommandRunner,
  useCache: boolean,
): Promise<number | null> {
  if (!useCache || !windowsTypeperfUnsupported) {
    const utilResult = await runner(
      "typeperf",
      [WINDOWS_TYPEPERF_GPU_COUNTER, "-sc", "1"],
      WIN_GPU_UTIL_TIMEOUT_MS,
    );
    const parsed = utilResult.ok ? parseWindowsGpuUtilization(utilResult.stdout) : null;
    if (parsed !== null) return parsed;
    if (useCache && !utilResult.timedOut) {
      windowsTypeperfUnsupported = true;
    }
  }
  const wmiUtil = await runner(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_WMI_GPU_UTIL_COMMAND],
    WIN_GPU_UTIL_TIMEOUT_MS,
  );
  if (!wmiUtil.ok) return null;
  const raw = Number(wmiUtil.stdout.trim());
  return Number.isFinite(raw) && raw >= 0 ? clampPercent(raw) : null;
}

export async function sampleLocalGpuList(
  options: {
    platform?: NodeJS.Platform;
    runner?: BoundedCommandRunner;
    now?: number;
    useCache?: boolean;
  } = {},
): Promise<HostGpuTelemetry[]> {
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? runBoundedCommand;
  const now = options.now ?? Date.now();
  const useCache = options.useCache ?? !options.runner;
  const nvidiaCommand = options.runner ? "nvidia-smi" : resolveNvidiaSmiCommand(platform);

  const skipNvidia =
    useCache
    && nvidiaAvailabilityCache !== null
    && nvidiaAvailabilityCache.expiresAt > now
    && !nvidiaAvailabilityCache.available;

  if (!skipNvidia) {
    const nvidia = await runner(nvidiaCommand, NVIDIA_SMI_ARGS, GPU_PROBE_TIMEOUT_MS);
    if (nvidia.ok) {
      const parsed = parseNvidiaSmiAllOutput(nvidia.stdout);
      if (parsed.length > 0) {
        if (useCache) {
          nvidiaAvailabilityCache = {
            available: true,
            expiresAt: now + WINDOWS_GPU_HARDWARE_TTL_MS,
          };
        }
        return parsed;
      }
    }
    if (useCache) {
      nvidiaAvailabilityCache = {
        available: false,
        expiresAt:
          now + (nvidia.timedOut ? WINDOWS_GPU_TIMEOUT_RETRY_TTL_MS : WINDOWS_GPU_HARDWARE_TTL_MS),
      };
    }
  }

  if (platform !== "win32") return [];

  const hasFreshHardware =
    useCache
    && windowsHardwareCache !== null
    && windowsHardwareCache.expiresAt > now;

  if (hasFreshHardware) {
    const controller = windowsHardwareCache!.controller;
    if (!controller) return [];
    const percent = await probeWindowsGpuUtilization(runner, useCache);
    return [{
      name: controller.name,
      percent,
      memoryUsedBytes: null,
      memoryTotalBytes: controller.memoryTotalBytes,
      source: "windows-wmi",
    }];
  }

  const [wmiResult, percent] = await Promise.all([
    runner(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_WMI_GPU_COMMAND],
      GPU_PROBE_TIMEOUT_MS,
    ),
    probeWindowsGpuUtilization(runner, useCache),
  ]);

  const controller = wmiResult.ok ? parseWindowsVideoControllers(wmiResult.stdout) : null;
  if (useCache) {
    windowsHardwareCache = {
      controller,
      expiresAt:
        now +
        (!controller && wmiResult.timedOut
          ? WINDOWS_GPU_TIMEOUT_RETRY_TTL_MS
          : WINDOWS_GPU_HARDWARE_TTL_MS),
    };
  }
  if (!controller) return [];
  return [{
    name: controller.name,
    percent,
    memoryUsedBytes: null,
    memoryTotalBytes: controller.memoryTotalBytes,
    source: "windows-wmi",
  }];
}

export async function sampleLocalGpu(
  options: {
    platform?: NodeJS.Platform;
    runner?: BoundedCommandRunner;
    now?: number;
    useCache?: boolean;
  } = {},
): Promise<HostGpuTelemetry | null> {
  const list = await sampleLocalGpuList(options);
  return list[0] ?? null;
}

/**
 * Stale-while-revalidate local GPU snapshot reader. Returns the last cached
 * snapshot synchronously (<1ms) and triggers at most one background refresh
 * whenever the snapshot is missing, expired, or explicitly forced.
 */
export function readLocalGpuSnapshotWithRefresh(
  options: {
    now?: number;
    platform?: NodeJS.Platform;
    runner?: BoundedCommandRunner;
    forceRefresh?: boolean;
    onRefreshed?: (gpu: HostGpuTelemetry | null, gpus: HostGpuTelemetry[]) => void;
  } = {},
): HostGpuTelemetry | null {
  const now = options.now ?? Date.now();
  const cached = localGpuSnapshotCache;
  const isStale = !cached || cached.expiresAt <= now;

  if ((options.forceRefresh || isStale) && !localGpuRefreshInFlight) {
    if (options.forceRefresh) {
      if (nvidiaAvailabilityCache && !nvidiaAvailabilityCache.available) {
        nvidiaAvailabilityCache = null;
      }
      if (windowsHardwareCache && !windowsHardwareCache.controller) {
        windowsHardwareCache = null;
      }
      windowsTypeperfUnsupported = false;
    }
    const launchProbe = () =>
      sampleLocalGpuList({
        platform: options.platform,
        runner: options.runner,
        now,
        useCache: true,
      });
    // Defer the default subprocess probe by one microtask so cold localTelemetry()
    // never pays synchronous spawn / existsSync latency on the caller's turn.
    const task = (options.runner ? launchProbe() : Promise.resolve().then(launchProbe))
      .then((list) => {
        const value = list[0] ?? null;
        const finishedAt = Math.max(now, Date.now());
        localGpuSnapshotCache = {
          value,
          list,
          sampledAt: finishedAt,
          expiresAt: finishedAt + LOCAL_GPU_SNAPSHOT_TTL_MS,
        };
        options.onRefreshed?.(value, list);
        return value;
      })
      .catch(() => cached?.value ?? null)
      .finally(() => {
        if (localGpuRefreshInFlight === task) {
          localGpuRefreshInFlight = null;
        }
      });
    localGpuRefreshInFlight = task;
  }

  return cached?.value ?? null;
}
