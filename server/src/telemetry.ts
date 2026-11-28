import os from "node:os";
import { statfsSync } from "node:fs";
import type { HostConfig, HostRow } from "./db.js";
import { runRemote } from "./rpc/host-connection.js";

export type TelemetryStatus = "fresh" | "stale" | "unsupported" | "offline" | "error";

export interface HostTelemetry {
  status: TelemetryStatus;
  sampledAt: number | null;
  expiresAt: number | null;
  cpuPercent: number | null;
  load1: number | null;
  cpuCount: number | null;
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
  gpu: null;
  error: string | null;
}

interface CachedTelemetry {
  value: HostTelemetry;
  expiresAt: number;
}

const CACHE_TTL_MS = 15_000;
const cache = new Map<string, CachedTelemetry>();

function empty(status: TelemetryStatus, error: string | null = null): HostTelemetry {
  return {
    status,
    sampledAt: null,
    expiresAt: null,
    cpuPercent: null,
    load1: null,
    cpuCount: null,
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
  const cpuCount = Math.max(1, os.cpus().length);
  const load1 = os.loadavg()[0] ?? 0;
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
    cpuPercent: Math.min(100, Math.round((load1 / cpuCount) * 1000) / 10),
    load1,
    cpuCount,
    memory: {
      usedBytes: usedMemory,
      totalBytes: totalMemory,
      percent: percent(usedMemory, totalMemory),
    },
    disk,
    gpu: null,
    error: null,
  };
}

function parseRemoteTelemetry(stdout: string, now: number): HostTelemetry {
  const values = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1);
    if (value) values.set(key, value);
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
  const expiresAt = now + CACHE_TTL_MS;
  return {
    status: "fresh",
    sampledAt: now,
    expiresAt,
    cpuPercent: Math.min(100, Math.round((load1 / cpuCount) * 1000) / 10),
    load1,
    cpuCount,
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
    gpu: null,
    error: null,
  };
}

function remoteTelemetry(config: HostConfig, now: number): HostTelemetry {
  const result = runRemote(
    config,
    [
      "sh",
      "-lc",
      [
        "set -eu",
        "printf 'load1=%s\\n' \"$(awk '{print $1}' /proc/loadavg)\"",
        "printf 'cpu_count=%s\\n' \"$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc)\"",
        "awk '/^MemTotal:/ {print \"memory_total_kb=\" $2} /^MemAvailable:/ {print \"memory_available_kb=\" $2}' /proc/meminfo",
        "df -Pk \"$HOME\" | awk 'NR==2 {print \"disk_mount=\" $6; print \"disk_total_kb=\" $2; print \"disk_available_kb=\" $4}'",
      ].join("; "),
    ],
    15_000,
  );
  if (!result.ok) {
    throw new Error(result.stderr.trim() || "remote telemetry command failed");
  }
  return parseRemoteTelemetry(result.stdout, now);
}

export function hostTelemetryCacheKey(userId: string, hostId: string): string {
  return `${userId}:${hostId}`;
}

export function clearHostTelemetry(userId: string, hostId: string): void {
  cache.delete(hostTelemetryCacheKey(userId, hostId));
}

export function sampleHostTelemetry(userId: string, host: HostRow, now = Date.now()): HostTelemetry {
  const key = hostTelemetryCacheKey(userId, host.id);
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) return cached.value;

  if (host.config.kind === "ws" || host.config.kind === "agent") {
    const unsupported = empty("unsupported", "resource telemetry is not available for this Host type");
    cache.set(key, { value: unsupported, expiresAt: now + CACHE_TTL_MS });
    return unsupported;
  }

  try {
    const value = host.config.kind === "local"
      ? localTelemetry(now)
      : remoteTelemetry(host.config, now);
    cache.set(key, { value, expiresAt: value.expiresAt ?? now + CACHE_TTL_MS });
    return value;
  } catch (error) {
    const previous = cached?.value;
    const failed: HostTelemetry = previous?.sampledAt
      ? { ...previous, status: "stale", expiresAt: now, error: (error as Error).message }
      : empty("offline", (error as Error).message);
    cache.set(key, { value: failed, expiresAt: now + CACHE_TTL_MS });
    return failed;
  }
}
