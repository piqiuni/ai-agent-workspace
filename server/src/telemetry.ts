import os from "node:os";
import { statfsSync } from "node:fs";
import type { HostConfig, HostRow } from "./db.js";
import { runRemoteAsync, type RemoteAsyncResult } from "./rpc/host-connection.js";
import { agentExecForConfig } from "./agents.js";
import {
  parseRemoteGpuLines,
  peekLocalGpuSnapshot,
  readLocalGpuSnapshotWithRefresh,
  sampleLocalCpuPercentInstant,
  type HostGpuTelemetry,
  type HostGpuTelemetrySource,
  type HostGpuTelemetryStatus,
} from "./telemetryGpu.js";

export type { HostGpuTelemetry, HostGpuTelemetrySource, HostGpuTelemetryStatus };

export type TelemetryStatus = "fresh" | "stale" | "unsupported" | "offline" | "error";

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
  error: string | null;
}

/**
 * Test hook: replaces the built-in OS/SSH sampler. Callers that do not pass one
 * keep the product behavior, including the 15s cache and stale/offline mapping.
 */
export type HostTelemetrySampler = (
  config: HostConfig,
  now: number,
) => HostTelemetry | Promise<HostTelemetry>;

interface CachedTelemetry {
  value: HostTelemetry;
  expiresAt: number;
  kind: HostConfig["kind"];
}

const CACHE_TTL_MS = 15_000;
const MIN_TELEMETRY_TTL_MS = 5_000;
const MAX_TELEMETRY_TTL_MS = 120_000;
const cache = new Map<string, CachedTelemetry>();

export interface TelemetrySampleOptions {
  fresh?: boolean;
  ttlMs?: number;
}

export function normalizeTelemetryTtlMs(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return CACHE_TTL_MS;
  return Math.min(MAX_TELEMETRY_TTL_MS, Math.max(MIN_TELEMETRY_TTL_MS, Math.round(raw)));
}

function updateCachedLocalGpu(gpu: HostGpuTelemetry | null): void {
  for (const [key, entry] of cache.entries()) {
    if (entry.kind !== "local") continue;
    cache.set(key, {
      ...entry,
      value: {
        ...entry.value,
        gpu,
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
    error: null,
  };
}

export function parseRemoteTelemetry(stdout: string, now: number): HostTelemetry {
  const values = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1);
    if (value) values.set(key, value);
  }
  const platform = values.get("platform");
  if (platform && platform !== "Linux") {
    return empty("unsupported", `resource telemetry is not implemented for ${platform}`);
  }
  const load1 = Number(values.get("load1"));
  const cpuCount = Number(values.get("cpu_count"));
  const totalMemory = Number(values.get("memory_total_kb")) * 1024;
  const availableMemory = Number(values.get("memory_available_kb")) * 1024;
  const diskTotal = Number(values.get("disk_total_kb")) * 1024;
  const diskAvailable = Number(values.get("disk_available_kb")) * 1024;
  if (
    !Number.isFinite(load1)
    || !Number.isFinite(cpuCount)
    || cpuCount < 1
    || !Number.isFinite(totalMemory)
    || totalMemory <= 0
    || !Number.isFinite(availableMemory)
    || !Number.isFinite(diskTotal)
    || diskTotal <= 0
    || !Number.isFinite(diskAvailable)
  ) {
    throw new Error("remote telemetry returned incomplete metrics");
  }
  const memoryUsed = Math.max(0, totalMemory - availableMemory);
  const diskUsed = Math.max(0, diskTotal - diskAvailable);
  const cpuModel = normalizeCpuModel(values.get("cpu_model"));
  const gpu = parseRemoteGpuLines(values);
  const expiresAt = now + CACHE_TTL_MS;
  return {
    status: "fresh",
    sampledAt: now,
    expiresAt,
    cpuPercent: Math.min(100, Math.round((load1 / cpuCount) * 1000) / 10),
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
    error: null,
  };
}

const REMOTE_TELEMETRY_SCRIPT = [
  "set -eu",
  "LC_ALL=C",
  "export LC_ALL",
  "PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
  "export PATH",
  "platform=$(uname -s)",
  "printf 'platform=%s\\n' \"$platform\"",
  'if [ "$platform" != "Linux" ]; then exit 0; fi',
  "printf 'load1=%s\\n' \"$(awk '{print $1}' /proc/loadavg)\"",
  "printf 'cpu_count=%s\\n' \"$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc)\"",
  "cpu_model=$(grep -m1 'model name' /proc/cpuinfo 2>/dev/null | cut -d: -f2- || true)",
  'if [ -z "$cpu_model" ] && command -v lscpu >/dev/null 2>&1; then cpu_model=$(lscpu 2>/dev/null | awk -F: \'/Model name:/ {print $2; exit}\' || true); fi',
  'if [ -n "$cpu_model" ]; then printf \'cpu_model=%s\\n\' "$cpu_model"; fi',
  "awk '/^MemTotal:/ {print \"memory_total_kb=\" $2} /^MemAvailable:/ {print \"memory_available_kb=\" $2}' /proc/meminfo",
  "df -Pk \"$HOME\" | awk 'NR==2 {print \"disk_mount=\" $6; print \"disk_total_kb=\" $2; print \"disk_available_kb=\" $4}'",
  "gpu_reported=0",
  "if command -v nvidia-smi >/dev/null 2>&1; then",
  "  if command -v timeout >/dev/null 2>&1; then",
  "    gpu_line=$( (timeout 2 nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>/dev/null || true) | head -n 1 )",
  "  else",
  "    gpu_line=$( (nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>/dev/null || true) | head -n 1 )",
  "  fi",
  '  if [ -n "$gpu_line" ]; then printf \'gpu_nvidia=%s\\n\' "$gpu_line"; gpu_reported=1; fi',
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
].join("\n");

const AGENT_PLATFORM_PROBE = 'node -e "process.stdout.write(process.platform)"';
const AGENT_PLATFORM_PROBE_TIMEOUT_MS = 5_000;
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

async function probeAgentPlatform(config: HostConfig): Promise<string | null> {
  try {
    const result = (await agentExecForConfig(
      config,
      AGENT_PLATFORM_PROBE,
      "",
      AGENT_PLATFORM_PROBE_TIMEOUT_MS,
    )) as {
      exitCode?: number;
      stdout?: string;
    };
    if ((result.exitCode ?? 0) !== 0) return null;
    const platform = String(result.stdout ?? "").trim().toLowerCase();
    return AGENT_RUNTIME_PLATFORMS.has(platform) ? platform : null;
  } catch {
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

async function remoteTelemetry(config: HostConfig, now: number): Promise<HostTelemetry> {
  const result = await runRemoteAsync(
    config,
    ["sh", "-c", REMOTE_TELEMETRY_SCRIPT],
    20_000,
    5,
  );
  if (!result.ok) throw new Error(classifyRemoteFailure(result));
  return parseRemoteTelemetry(result.stdout, now);
}

async function agentTelemetry(config: HostConfig, now: number): Promise<HostTelemetry> {
  if (!isLocalAgentRuntime(config)) {
    return empty("unsupported", AGENT_TELEMETRY_LOCAL_ONLY);
  }
  let platform: string | null =
    config.platform === "win32"
      ? "win32"
      : config.platform === "posix"
        ? "posix"
        : null;
  if (!platform) platform = await probeAgentPlatform(config);
  if (!platform) return empty("unsupported", AGENT_TELEMETRY_PLATFORM_UNKNOWN);
  if (platform === "win32") return empty("unsupported", AGENT_TELEMETRY_WINDOWS_UNSUPPORTED);
  if (platform !== "posix" && platform !== "linux") {
    return empty("unsupported", `resource telemetry is not implemented for ${platform}`);
  }
  const result = (await agentExecForConfig(config, REMOTE_TELEMETRY_SCRIPT, "")) as {
    exitCode?: number;
    stdout?: string;
    stderr?: string;
  };
  if ((result.exitCode ?? 0) !== 0) {
    throw new Error("agent telemetry command failed");
  }
  return parseRemoteTelemetry(result.stdout ?? "", now);
}

export function hostTelemetryCacheKey(userId: string, hostId: string): string {
  return `${userId}:${hostId}`;
}

export function clearHostTelemetry(userId: string, hostId: string): void {
  cache.delete(hostTelemetryCacheKey(userId, hostId));
}

/**
 * Passive read of the last sampled telemetry in memory. Never spawns SSH or
 * OS probes; used by host status projection to distinguish SSH reachability
 * from Codex CLI availability.
 */
export function peekHostTelemetry(userId: string, hostId: string): HostTelemetry | null {
  return cache.get(hostTelemetryCacheKey(userId, hostId))?.value ?? null;
}

const inFlight = new Map<string, Promise<HostTelemetry>>();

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

  try {
    const rawValue = sampler
      ? await sampler(host.config, now)
      : host.config.kind === "local"
        ? localTelemetry(now)
        : host.config.kind === "ssh"
          ? await remoteTelemetry(host.config, now)
          : await agentTelemetry(host.config, now);
    const value =
      options?.ttlMs !== undefined && rawValue.status === "fresh"
        ? { ...rawValue, expiresAt: (rawValue.sampledAt ?? now) + ttlMs }
        : rawValue;
    cache.set(key, {
      value,
      expiresAt: value.expiresAt ?? now + ttlMs,
      kind: host.config.kind,
    });
    return value;
  } catch (error) {
    const failed: HostTelemetry = previous?.sampledAt
      ? { ...previous, status: "stale", expiresAt: now, error: (error as Error).message }
      : empty("offline", (error as Error).message);
    cache.set(key, { value: failed, expiresAt: now + ttlMs, kind: host.config.kind });
    return failed;
  }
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
  if (!options?.fresh && cached && cached.expiresAt > now) {
    if (host.config.kind === "local" && !sampler) {
      const latestGpu = peekLocalGpuSnapshot();
      if (latestGpu !== cached.value.gpu) {
        const updated = { ...cached.value, gpu: latestGpu };
        cache.set(key, { ...cached, value: updated });
        return updated;
      }
    }
    return cached.value;
  }

  // Concurrent readers of the same Host share one probe instead of each
  // launching its own SSH session.
  const pending = inFlight.get(key);
  if (pending) return pending;

  const task = sampleUncached(key, host, now, cached?.value ?? null, sampler, options).finally(() => {
    if (inFlight.get(key) === task) inFlight.delete(key);
  });
  inFlight.set(key, task);
  return task;
}
