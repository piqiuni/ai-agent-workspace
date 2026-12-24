import os from "node:os";
import { statfsSync } from "node:fs";
import { performance } from "node:perf_hooks";
import type { HostConfig, HostRow } from "./db.js";
import type { RemoteAsyncResult } from "./rpc/host-connection.js";
import { runRemoteTelemetryProbe } from "./windowsSshTelemetry.js";
import { agentExecForConfig, isAgentCapacityHoldError } from "./agents.js";
import {
  parseRemoteGpuLines,
  parseRemoteGpuList,
  peekLocalGpuListSnapshot,
  peekLocalGpuSnapshot,
  readLocalGpuSnapshotWithRefresh,
  sampleLocalCpuPercentInstant,
  type HostGpuTelemetry,
  type HostGpuTelemetrySource,
  type HostGpuTelemetryStatus,
} from "./telemetryGpu.js";
import {
  clearNetCounterHistory,
  parseRemoteNetworkValues,
  peekLocalNetworkSnapshot,
  readLocalNetworkSnapshotWithRefresh,
  type HostNetworkTelemetry,
  type HostSwapTelemetry,
} from "./telemetryNet.js";
import { HostProbeTimeoutError, runHostProbeTask } from "./hostProbeScheduler.js";
import {
  observeSharedAbortableTask,
  type SharedAbortableTask,
} from "./sharedAbortableTask.js";

export type {
  HostGpuTelemetry,
  HostGpuTelemetrySource,
  HostGpuTelemetryStatus,
  HostNetworkTelemetry,
  HostSwapTelemetry,
};

export type TelemetryStatus = "fresh" | "stale" | "unsupported" | "offline" | "error";
export type TelemetryRefreshState = "fresh" | "refreshing" | "timeout" | "error" | "skipped";

/**
 * Agent telemetry uses the connector's local command path. A non-local SSH
 * alias cannot run that path, so it is a capability boundary rather than a
 * transient outage and must never be reported as offline.
 */
export const AGENT_TELEMETRY_LOCAL_ONLY =
  "resource telemetry is only available for the Agent's local runtime alias";

export const AGENT_TELEMETRY_WINDOWS_UNSUPPORTED =
  "resource telemetry is not implemented for the Agent's Windows runtime";

export const AGENT_TELEMETRY_PLATFORM_UNKNOWN =
  "Agent runtime platform could not be determined";

export function isLocalAgentRuntime(config: HostConfig): boolean {
  return String(config.agentAlias ?? "").trim().toLowerCase() === "local";
}

export interface HostTelemetry {
  status: TelemetryStatus;
  sampledAt: number | null;
  expiresAt: number | null;
  cpuPercent: number | null;
  load1: number | null;
  cpuCount: number | null;
  cpuModel?: string | null;
  memory: {
    usedBytes: number;
    totalBytes: number;
    percent: number;
  } | null;
  disk: {
    mount: string;
    usedBytes: number;
    totalBytes: number;
    percent: number;
  } | null;
  gpu: HostGpuTelemetry | null;
  gpus?: HostGpuTelemetry[];
  network?: HostNetworkTelemetry | null;
  swap?: HostSwapTelemetry | null;
  uptimeSec?: number | null;
  lastAttemptAt?: number | null;
  durationMs?: number | null;
  refreshState?: TelemetryRefreshState;
  error: string | null;
}

/**
 * Test hook: replaces the built-in OS/SSH sampler. Callers that do not pass one
 * keep the product behavior, including the 15s cache and stale/offline mapping.
 */
export type HostTelemetrySampler = (
  config: HostConfig,
  now: number,
  signal?: AbortSignal,
) => HostTelemetry | Promise<HostTelemetry>;

interface CachedTelemetry {
  value: HostTelemetry;
  expiresAt: number;
  kind: HostConfig["kind"];
}

const CACHE_TTL_MS = 15_000;
const MIN_TELEMETRY_TTL_MS = 5_000;
const MAX_TELEMETRY_TTL_MS = 120_000;
const DEFAULT_TELEMETRY_TIMEOUT_MS = 8_000;
const SSH_TELEMETRY_TIMEOUT_MS = 18_000;
const cache = new Map<string, CachedTelemetry>();

export interface TelemetrySampleOptions {
  fresh?: boolean;
  ttlMs?: number;
  staleWhileRevalidate?: boolean;
  waitMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Test seam; production always uses agentExecForConfig. */
  agentExec?: typeof agentExecForConfig;
}

export function normalizeTelemetryTtlMs(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return CACHE_TTL_MS;
  return Math.min(MAX_TELEMETRY_TTL_MS, Math.max(MIN_TELEMETRY_TTL_MS, Math.round(raw)));
}

function updateCachedLocalGpu(
  gpu: HostGpuTelemetry | null,
  gpus: HostGpuTelemetry[] = gpu ? [gpu] : [],
): void {
  for (const [key, entry] of cache.entries()) {
    if (entry.kind !== "local") continue;
    cache.set(key, {
      ...entry,
      value: {
        ...entry.value,
        gpu,
        gpus,
      },
    });
  }
}

function updateCachedLocalNetwork(network: HostNetworkTelemetry | null): void {
  for (const [key, entry] of cache.entries()) {
    if (entry.kind !== "local") continue;
    cache.set(key, {
      ...entry,
      value: {
        ...entry.value,
        network,
      },
    });
  }
}

function normalizeCpuModel(raw: string | null | undefined): string | null {
  const cleaned = String(raw ?? "").replace(/\s+/g, " ").trim();
  return cleaned || null;
}

function empty(status: TelemetryStatus, error: string | null = null): HostTelemetry {
  return {
    status,
    sampledAt: null,
    expiresAt: null,
    cpuPercent: null,
    load1: null,
    cpuCount: null,
    cpuModel: null,
    memory: null,
    disk: null,
    gpu: null,
    gpus: [],
    network: null,
    swap: null,
    uptimeSec: null,
    error,
  };
}

function percent(used: number, total: number): number {
  return total > 0 ? Math.round((used / total) * 1000) / 10 : 0;
}

function localTelemetry(now: number): HostTelemetry {
  const totalMemory = os.totalmem();
  const usedMemory = Math.max(0, totalMemory - os.freemem());
  const cpus = os.cpus();
  const cpuCount = Math.max(1, cpus.length);
  const cpuModel = normalizeCpuModel(cpus[0]?.model);
  let load1: number | null = null;
  let cpuPercent: number | null = null;

  if (process.platform === "win32") {
    cpuPercent = sampleLocalCpuPercentInstant();
  } else {
    const load = os.loadavg()[0] ?? 0;
    load1 = load;
    cpuPercent = Math.min(100, Math.round((load / cpuCount) * 1000) / 10);
  }
  const gpu = readLocalGpuSnapshotWithRefresh({
    now,
    onRefreshed: updateCachedLocalGpu,
  });
  const gpus = peekLocalGpuListSnapshot();
  const network = readLocalNetworkSnapshotWithRefresh({
    now,
    onRefreshed: updateCachedLocalNetwork,
  });
  let disk: HostTelemetry["disk"] = null;
  try {
    const stats = statfsSync(process.cwd());
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    const availableBytes = Number(stats.bavail) * Number(stats.bsize);
    disk = {
      mount: process.cwd(),
      usedBytes: Math.max(0, totalBytes - availableBytes),
      totalBytes,
      percent: percent(totalBytes - availableBytes, totalBytes),
    };
  } catch {
    /* Disk sampling is optional on platforms without statfs support. */
  }
  const expiresAt = now + CACHE_TTL_MS;
  return {
    status: "fresh",
    sampledAt: now,
    expiresAt,
    cpuPercent,
    load1,
    cpuCount,
    cpuModel,
    memory: {
      usedBytes: usedMemory,
      totalBytes: totalMemory,
      percent: percent(usedMemory, totalMemory),
    },
    disk,
    gpu,
    gpus: gpus.length > 0 ? gpus : gpu && gpu.status !== "none" ? [gpu] : [],
    network,
    swap: null,
    uptimeSec: Math.max(0, Math.floor(os.uptime())),
    error: null,
  };
}

export function parseRemoteTelemetry(
  stdout: string,
  now: number,
  netCacheKey?: string,
): HostTelemetry {
  const values = new Map<string, string>();
  const gpuItems: string[] = [];
  for (const line of stdout.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1);
    if (!value) continue;
    if (key === "gpu_nvidia_item") {
      gpuItems.push(value);
    } else {
      values.set(key, value);
    }
  }
  const platform = values.get("platform");
  const isWindows = platform === "win32";
  if (platform && platform !== "Linux" && !isWindows) {
    return empty("unsupported", `resource telemetry is not implemented for ${platform}`);
  }
  const rawLoad1 = Number(values.get("load1"));
  const rawCpuPct = Number(values.get("cpu_percent"));
  const load1 = isWindows ? null : rawLoad1;
  const cpuCount = Number(values.get("cpu_count"));
  const totalMemory = Number(values.get("memory_total_kb")) * 1024;
  const availableMemory = Number(values.get("memory_available_kb")) * 1024;
  const diskTotal = Number(values.get("disk_total_kb")) * 1024;
  const diskAvailable = Number(values.get("disk_available_kb")) * 1024;
  if ((!isWindows && !Number.isFinite(rawLoad1)) || !Number.isFinite(cpuCount) || cpuCount < 1 || !Number.isFinite(totalMemory) || totalMemory <= 0 || !Number.isFinite(availableMemory) || !Number.isFinite(diskTotal) || diskTotal <= 0 || !Number.isFinite(diskAvailable)) {
    throw new Error("remote telemetry returned incomplete metrics");
  }
  const cpuPercent = isWindows
    ? (Number.isFinite(rawCpuPct) ? Math.min(100, Math.max(0, Math.round(rawCpuPct * 10) / 10)) : null)
    : Math.min(100, Math.round((rawLoad1 / cpuCount) * 1000) / 10);
  const memoryUsed = Math.max(0, totalMemory - availableMemory);
  const diskUsed = Math.max(0, diskTotal - diskAvailable);
  const cpuModel = normalizeCpuModel(values.get("cpu_model"));
  const gpus = parseRemoteGpuList(values, gpuItems);
  const gpu = gpus[0] ?? parseRemoteGpuLines(values);
  const network = parseRemoteNetworkValues(values, now, netCacheKey);

  let swap: HostSwapTelemetry | null = null;
  const swapTotalKb = Number(values.get("swap_total_kb"));
  const swapFreeKb = Number(values.get("swap_free_kb"));
  if (Number.isFinite(swapTotalKb) && swapTotalKb > 0 && Number.isFinite(swapFreeKb) && swapFreeKb >= 0) {
    const totalBytes = Math.round(swapTotalKb * 1024);
    const usedBytes = Math.max(0, Math.round((swapTotalKb - swapFreeKb) * 1024));
    swap = { usedBytes, totalBytes, percent: percent(usedBytes, totalBytes) };
  }

  const rawUptime = Number(values.get("uptime_sec"));
  const uptimeSec = Number.isFinite(rawUptime) && rawUptime >= 0 ? Math.floor(rawUptime) : null;

  const expiresAt = now + CACHE_TTL_MS;
  return {
    status: "fresh",
    sampledAt: now,
    expiresAt,
    cpuPercent,
    load1,
    cpuCount,
    cpuModel,
    memory: {
      usedBytes: memoryUsed,
      totalBytes: totalMemory,
      percent: percent(memoryUsed, totalMemory),
    },
    disk: {
      mount: values.get("disk_mount") || "~",
      usedBytes: diskUsed,
      totalBytes: diskTotal,
      percent: percent(diskUsed, diskTotal),
    },
    gpu,
    gpus,
    network,
    swap,
    uptimeSec,
    error: null,
  };
}

const REMOTE_TELEMETRY_SCRIPT = [
  "set -eu",
  "LC_ALL=C",
  "export LC_ALL",
  "PATH=/usr/local/nvidia/bin:/usr/local/cuda/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
  "export PATH",
  "platform=$(uname -s)",
  "printf 'platform=%s\\n' \"$platform\"",
  'if [ "$platform" != "Linux" ]; then exit 0; fi',
  'net_iface=$(awk \'$2 == "00000000" && $1 != "lo" {print $1; exit}\' /proc/net/route 2>/dev/null || true)',
  'if [ -z "$net_iface" ] && [ -r /proc/net/dev ]; then net_iface=$(awk -F: \'NR>2 {iface=$1; gsub(/ /,"",iface); if (iface != "lo") {split($2, a, " "); tot=a[1]+a[9]; if (tot >= best) {best=tot; pick=iface}}} END {print pick}\' /proc/net/dev 2>/dev/null || true); fi',
  'up1=$(awk \'{print $1}\' /proc/uptime 2>/dev/null || echo 0)',
  'net1=""',
  'if [ -n "$net_iface" ] && [ -r /proc/net/dev ]; then net1=$(awk -F: -v target="$net_iface" \'NR>2 {iface=$1; gsub(/ /,"",iface); if (iface==target) {split($2,a," "); print a[1], a[9]; exit}}\' /proc/net/dev 2>/dev/null || true); fi',
  "printf 'load1=%s\\n' \"$(awk '{print $1}' /proc/loadavg)\"",
  "printf 'cpu_count=%s\\n' \"$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc)\"",
  "printf 'uptime_sec=%s\\n' \"$(awk '{print int($1)}' /proc/uptime 2>/dev/null || echo 0)\"",
  "cpu_model=$(grep -m1 'model name' /proc/cpuinfo 2>/dev/null | cut -d: -f2- || true)",
  'if [ -z "$cpu_model" ] && command -v lscpu >/dev/null 2>&1; then cpu_model=$(lscpu 2>/dev/null | awk -F: \'/Model name:/ {print $2; exit}\' || true); fi',
  'if [ -n "$cpu_model" ]; then printf \'cpu_model=%s\\n\' "$cpu_model"; fi',
  "awk '/^MemTotal:/ {print \"memory_total_kb=\" $2} /^MemAvailable:/ {print \"memory_available_kb=\" $2} /^SwapTotal:/ {st=$2} /^SwapFree:/ {sf=$2} END {if (st > 0) {print \"swap_total_kb=\" st; print \"swap_free_kb=\" (sf+0)}}' /proc/meminfo",
  "df -Pk \"$HOME\" | awk 'NR==2 {print \"disk_mount=\" $6; print \"disk_total_kb=\" $2; print \"disk_available_kb=\" $4}'",
  "gpu_reported=0",
  "if command -v nvidia-smi >/dev/null 2>&1; then",
  "  if command -v timeout >/dev/null 2>&1; then",
  "    gpu_lines=$(timeout 3 nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits 2>/dev/null || true)",
  "  else",
  "    gpu_lines=$(nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits 2>/dev/null || true)",
  "  fi",
  '  if [ -n "$gpu_lines" ]; then',
  '    first_gpu=""',
  '    printf \'%s\\n\' "$gpu_lines" | while IFS= read -r gline; do',
  '      [ -n "$gline" ] && printf \'gpu_nvidia_item=%s\\n\' "$gline"',
  "    done",
  '    first_gpu=$(printf \'%s\\n\' "$gpu_lines" | head -n 1)',
  '    if [ -n "$first_gpu" ]; then printf \'gpu_nvidia=%s\\n\' "$first_gpu"; gpu_reported=1; fi',
  "  fi",
  "fi",
  'if [ "$gpu_reported" -eq 0 ]; then',
  "  has_drm_gpu=0",
  "  for vf in /sys/class/drm/card*/device/vendor; do",
  '    if [ -r "$vf" ]; then',
  '      vid=$(tr \'[:upper:]\' \'[:lower:]\' < "$vf" 2>/dev/null | tr -d \' \\t\\r\\n\' || true)',
  '      case "$vid" in 0x10de|0x1002) has_drm_gpu=1 ;; esac',
  "    fi",
  "  done",
  '  pci_gpu=""',
  "  if command -v lspci >/dev/null 2>&1; then",
  "    pci_gpu=$( (lspci 2>/dev/null || true) | grep -iE 'vga|3d|display' | grep -ivE 'cirrus|bochs|qxl|virtio|vmware|hyper-v|microsoft|aspeed|matrox|red hat' | head -n 1 | sed 's/^[^:]*: //' || true )",
  "  fi",
  '  if [ -n "$pci_gpu" ] && { [ "$has_drm_gpu" -eq 1 ] || printf \'%s\' "$pci_gpu" | grep -iqE \'nvidia|geforce|quadro|tesla|radeon|amdgpu|intel.*(arc|iris|uhd|hd graphics)\'; }; then',
  '    printf \'gpu_pci=%s\\n\' "$pci_gpu"',
  "  else",
  "    printf 'gpu_status=none\\n'",
  "  fi",
  "fi",
  'if [ -n "$net_iface" ]; then',
  '  printf \'net_iface=%s\\n\' "$net_iface"',
  '  if [ -r "/sys/class/net/$net_iface/speed" ]; then',
  '    nspeed=$(cat "/sys/class/net/$net_iface/speed" 2>/dev/null || true)',
  '    case "$nspeed" in \'\'|*[!0-9]*) ;; *) printf \'net_speed_mbps=%s\\n\' "$nspeed" ;; esac',
  "  fi",
  '  if [ -n "$net1" ]; then',
  "    up2=$(awk '{print $1}' /proc/uptime 2>/dev/null || echo 0)",
  '    need_sleep=$(awk -v a="$up1" -v b="$up2" \'BEGIN {print ((b-a) < 0.18) ? 1 : 0}\')',
  '    if [ "$need_sleep" -eq 1 ]; then sleep 0.2 2>/dev/null || true; up2=$(awk \'{print $1}\' /proc/uptime 2>/dev/null || echo "$up2"); fi',
  '    net2=$(awk -F: -v target="$net_iface" \'NR>2 {iface=$1; gsub(/ /,"",iface); if (iface==target) {split($2,a," "); print a[1], a[9]; exit}}\' /proc/net/dev 2>/dev/null || true)',
  '    if [ -n "$net2" ]; then',
  '      awk -v rx1="${net1%% *}" -v tx1="${net1#* }" -v rx2="${net2%% *}" -v tx2="${net2#* }" -v t1="$up1" -v t2="$up2" \'BEGIN {printf "net_rx_bytes=%.0f\\nnet_tx_bytes=%.0f\\n", rx2, tx2; dt=t2-t1; if (dt>=0.05 && rx2>=rx1 && tx2>=tx1) {printf "net_rx_bps=%.0f\\nnet_tx_bps=%.0f\\n", (rx2-rx1)/dt, (tx2-tx1)/dt}}\'',
  "    fi",
  "  fi",
  "fi",
].join("\n");

const AGENT_PLATFORM_PROBE = 'node -e "process.stdout.write(process.platform)"';
const AGENT_PLATFORM_PROBE_TIMEOUT_MS = 5_000;
const AGENT_TELEMETRY_COMMAND_TIMEOUT_MS = 5_000;
const AGENT_RUNTIME_PLATFORMS = new Set([
  "aix",
  "android",
  "darwin",
  "freebsd",
  "linux",
  "netbsd",
  "openbsd",
  "sunos",
  "win32",
]);

async function probeAgentPlatform(
  config: HostConfig,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const result = (await agentExecForConfig(
      config,
      AGENT_PLATFORM_PROBE,
      "",
      AGENT_PLATFORM_PROBE_TIMEOUT_MS,
      signal,
    )) as {
      exitCode?: number;
      stdout?: string;
    };
    if ((result.exitCode ?? 0) !== 0) return null;
    const platform = String(result.stdout ?? "").trim().toLowerCase();
    return AGENT_RUNTIME_PLATFORMS.has(platform) ? platform : null;
  } catch (error) {
    if (
      isAgentCapacityHoldError(error) ||
      (error instanceof Error && error.name === "AbortError")
    ) {
      throw error;
    }
    return null;
  }
}

/**
 * Map ssh/remote failures onto stable, non-sensitive strings. Raw stderr can
 * contain server-side key paths or usernames, which must not reach clients.
 */
function classifyRemoteFailure(result: RemoteAsyncResult): string {
  if (result.timedOut) return "ssh probe timed out";
  if (result.code === null) return "ssh probe failed to start";
  const text = result.stderr.toLowerCase();
  if (
    text.includes("permission denied")
    || text.includes("publickey")
    || text.includes("identity file")
    || text.includes("host key verification failed")
  ) {
    return "ssh authentication failed";
  }
  if (
    text.includes("could not resolve hostname")
    || text.includes("name or service not known")
    || text.includes("connection refused")
    || text.includes("connection timed out")
    || text.includes("no route to host")
    || text.includes("network is unreachable")
  ) {
    return "ssh host unreachable";
  }
  if (text.includes("/proc") && text.includes("no such file or directory")) {
    return "remote telemetry unsupported on this host";
  }
  return "remote telemetry command failed";
}

async function remoteTelemetry(
  config: HostConfig,
  now: number,
  netCacheKey?: string,
  signal?: AbortSignal,
): Promise<HostTelemetry> {
  const result = await runRemoteTelemetryProbe(config, REMOTE_TELEMETRY_SCRIPT, signal);
  if (!result.ok) throw new Error(classifyRemoteFailure(result));
  return parseRemoteTelemetry(result.stdout, now, netCacheKey);
}

async function agentTelemetry(
  config: HostConfig,
  now: number,
  netCacheKey?: string,
  signal?: AbortSignal,
  exec: typeof agentExecForConfig = agentExecForConfig,
): Promise<HostTelemetry> {
  if (!isLocalAgentRuntime(config)) {
    return empty("unsupported", AGENT_TELEMETRY_LOCAL_ONLY);
  }
  let platform: string | null =
    config.platform === "win32"
      ? "win32"
      : config.platform === "posix"
        ? "posix"
        : null;
  if (!platform) platform = await probeAgentPlatform(config, signal);
  if (!platform) return empty("unsupported", AGENT_TELEMETRY_PLATFORM_UNKNOWN);
  if (platform === "win32") return empty("unsupported", AGENT_TELEMETRY_WINDOWS_UNSUPPORTED);
  if (platform !== "posix" && platform !== "linux") {
    return empty("unsupported", `resource telemetry is not implemented for ${platform}`);
  }
  const result = (await exec(
    config,
    REMOTE_TELEMETRY_SCRIPT,
    "",
    AGENT_TELEMETRY_COMMAND_TIMEOUT_MS,
    signal,
  )) as {
    exitCode?: number;
    stdout?: string;
    stderr?: string;
  };
  if ((result.exitCode ?? 0) !== 0) {
    throw new Error("agent telemetry command failed");
  }
  return parseRemoteTelemetry(result.stdout ?? "", now, netCacheKey);
}

export function hostTelemetryCacheKey(userId: string, hostId: string): string {
  return `${userId}:${hostId}`;
}

export function clearHostTelemetry(userId: string, hostId: string): void {
  const key = hostTelemetryCacheKey(userId, hostId);
  cache.delete(key);
  clearNetCounterHistory(key);
}

/**
 * Passive read of the last sampled telemetry in memory. Never spawns SSH or
 * OS probes; used by host status projection to distinguish SSH reachability
 * from Codex CLI availability.
 */
export function peekHostTelemetry(userId: string, hostId: string): HostTelemetry | null {
  return cache.get(hostTelemetryCacheKey(userId, hostId))?.value ?? null;
}

const inFlight = new Map<string, SharedAbortableTask<HostTelemetry>>();

function waitWithin(
  task: Promise<HostTelemetry>,
  waitMs: number,
  signal?: AbortSignal,
): Promise<HostTelemetry | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (value: HostTelemetry | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(signal?.reason ?? Object.assign(new Error("telemetry request cancelled"), { name: "AbortError" }));
    };
    const timer = setTimeout(() => finish(null), Math.max(0, waitMs));
    timer.unref?.();
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    task.then(
      (value) => finish(value),
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function pendingTelemetry(now: number): HostTelemetry {
  return {
    ...empty("stale", "telemetry refresh is still running"),
    lastAttemptAt: now,
    durationMs: null,
    refreshState: "refreshing",
  };
}

async function sampleUncached(
  key: string,
  host: HostRow,
  now: number,
  previous: HostTelemetry | null,
  sampler?: HostTelemetrySampler,
  options?: TelemetrySampleOptions,
): Promise<HostTelemetry> {
  const ttlMs = normalizeTelemetryTtlMs(options?.ttlMs);
  if (host.config.kind === "ws") {
    const unsupported = empty("unsupported", "resource telemetry is not available for this Host type");
    cache.set(key, { value: unsupported, expiresAt: now + ttlMs, kind: host.config.kind });
    return unsupported;
  }

  const startedAt = performance.now();
  try {
    const rawValue = await runHostProbeTask(
      "telemetry",
      (signal) =>
        sampler
          ? sampler(host.config, now, signal)
          : host.config.kind === "local"
            ? localTelemetry(now)
            : host.config.kind === "ssh"
              ? remoteTelemetry(host.config, now, key, signal)
              : agentTelemetry(host.config, now, key, signal, options?.agentExec),
      {
        timeoutMs: options?.timeoutMs ?? (host.config.kind === "ssh" ? SSH_TELEMETRY_TIMEOUT_MS : DEFAULT_TELEMETRY_TIMEOUT_MS),
        signal: options?.signal,
      },
    );
    const value =
      options?.ttlMs !== undefined && rawValue.status === "fresh"
        ? { ...rawValue, expiresAt: (rawValue.sampledAt ?? now) + ttlMs }
        : rawValue;
    cache.set(key, {
      value: {
        ...value,
        lastAttemptAt: now,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        refreshState: value.status === "unsupported" ? "skipped" : "fresh",
      },
      expiresAt: value.expiresAt ?? now + ttlMs,
      kind: host.config.kind,
    });
    return cache.get(key)!.value;
  } catch (error) {
    if (isAgentCapacityHoldError(error)) {
      throw error;
    }
    if (
      options?.signal?.aborted ||
      (error instanceof Error && error.name === "AbortError")
    ) {
      throw error;
    }
    const timedOut =
      error instanceof HostProbeTimeoutError ||
      /timed out/i.test(error instanceof Error ? error.message : "");
    const failed: HostTelemetry = previous?.sampledAt
      ? {
          ...previous,
          status: "stale",
          expiresAt: now,
          lastAttemptAt: now,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          refreshState: timedOut ? "timeout" : "error",
          error: timedOut ? "telemetry probe timed out" : (error as Error).message,
        }
      : {
          ...empty("offline", timedOut ? "telemetry probe timed out" : (error as Error).message),
          lastAttemptAt: now,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          refreshState: timedOut ? "timeout" : "error",
        };
    cache.set(key, { value: failed, expiresAt: now + ttlMs, kind: host.config.kind });
    return failed;
  }
}

function startTelemetryTask(
  key: string,
  host: HostRow,
  now: number,
  previous: HostTelemetry | null,
  sampler?: HostTelemetrySampler,
  options?: TelemetrySampleOptions,
): SharedAbortableTask<HostTelemetry> {
  const pending = inFlight.get(key);
  if (pending) return pending;
  const controller = new AbortController();
  const task = sampleUncached(
    key,
    host,
    now,
    previous,
    sampler,
    { ...options, signal: controller.signal },
  ).finally(() => {
    shared.settled = true;
    if (inFlight.get(key) === shared) inFlight.delete(key);
  });
  const shared: SharedAbortableTask<HostTelemetry> = {
    promise: task,
    controller,
    consumers: 0,
    settled: false,
  };
  inFlight.set(key, shared);
  return shared;
}

export async function sampleHostTelemetry(
  userId: string,
  host: HostRow,
  now = Date.now(),
  sampler?: HostTelemetrySampler,
  options?: TelemetrySampleOptions,
): Promise<HostTelemetry> {
  const key = hostTelemetryCacheKey(userId, host.id);
  const cached = cache.get(key);
  if (options?.signal?.aborted) {
    const error = new Error("telemetry request cancelled");
    error.name = "AbortError";
    throw error;
  }
  if (!options?.fresh && cached && cached.expiresAt > now) {
    if (host.config.kind === "local" && !sampler) {
      const latestGpu = peekLocalGpuSnapshot();
      const latestGpus = peekLocalGpuListSnapshot();
      const latestNet = peekLocalNetworkSnapshot();
      if (latestGpu !== cached.value.gpu || latestNet !== cached.value.network) {
        const updated = {
          ...cached.value,
          gpu: latestGpu,
          gpus: latestGpus.length > 0 ? latestGpus : cached.value.gpus,
          network: latestNet,
        };
        cache.set(key, { ...cached, value: updated });
        return updated;
      }
    }
    return cached.value;
  }

  if (!options?.fresh && cached && options?.staleWhileRevalidate) {
    const refresh = startTelemetryTask(
      key,
      host,
      now,
      cached.value,
      sampler,
      options,
    );
    void observeSharedAbortableTask(refresh, "telemetry").catch(() => undefined);
    return cached.value;
  }

  const shared = startTelemetryTask(
    key,
    host,
    now,
    cached?.value ?? null,
    sampler,
    options,
  );
  const observed = observeSharedAbortableTask(shared, "telemetry", options?.signal);
  if (options?.waitMs !== undefined) {
    return (await waitWithin(observed, options.waitMs, options.signal)) ??
      cached?.value ??
      pendingTelemetry(now);
  }
  return observed;
}
