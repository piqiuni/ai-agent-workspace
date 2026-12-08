import fs from "node:fs";
import os from "node:os";
import { runBoundedCommand, type BoundedCommandRunner } from "./telemetryGpu.js";

export interface HostNetworkTelemetry {
  interfaceName: string | null;
  rxBytesPerSec: number | null;
  txBytesPerSec: number | null;
  linkSpeedMbps: number | null;
  totalRxBytes?: number | null;
  totalTxBytes?: number | null;
}

export interface HostSwapTelemetry {
  usedBytes: number;
  totalBytes: number;
  percent: number;
}

export interface NetCounterSample {
  interfaceName: string;
  rxBytes: number;
  txBytes: number;
  at: number;
}

interface LocalNetworkCacheEntry {
  value: HostNetworkTelemetry | null;
  counter: NetCounterSample | null;
  sampledAt: number;
  expiresAt: number;
}

export const LOCAL_NETWORK_SNAPSHOT_TTL_MS = 10_000;
const WIN_NET_PROBE_TIMEOUT_MS = 2_400;
const WIN_NET_ADAPTER_COMMAND =
  "Get-NetAdapterStatistics | Select-Object Name,ReceivedBytes,SentBytes | ConvertTo-Json -Compress";
const WIN_NET_LINK_COMMAND =
  "Get-NetAdapter | Where-Object { $_.Status -eq 'Up' } | Select-Object Name,ReceiveLinkSpeed,LinkSpeed | ConvertTo-Json -Compress";

let localNetCache: LocalNetworkCacheEntry | null = null;
let localNetInFlight: Promise<HostNetworkTelemetry | null> | null = null;
const netCounterHistory = new Map<string, NetCounterSample>();

export function resetLocalNetworkCacheForTests(): void {
  localNetCache = null;
  localNetInFlight = null;
}

export function clearNetCounterHistory(cacheKey: string): void {
  netCounterHistory.delete(cacheKey);
}

export function peekLocalNetworkSnapshot(): HostNetworkTelemetry | null {
  return localNetCache?.value ?? null;
}

export function parseLinkSpeedMbps(raw: unknown): number | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    // ReceiveLinkSpeed comes in bits/sec (e.g. 1000000000 -> 1000 Mbps)
    return raw >= 1_000_000 ? Math.round(raw / 1_000_000) : Math.round(raw);
  }
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const gbps = /^([\d.]+)\s*Gbps$/i.exec(text);
  if (gbps) {
    const val = Number(gbps[1]);
    return Number.isFinite(val) && val > 0 ? Math.round(val * 1000) : null;
  }
  const mbps = /^([\d.]+)\s*Mbps$/i.exec(text);
  if (mbps) {
    const val = Number(mbps[1]);
    return Number.isFinite(val) && val > 0 ? Math.round(val) : null;
  }
  const numeric = Number(text);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return numeric >= 100_000 ? Math.round(numeric / 1_000_000) : Math.round(numeric);
}

function parseOptionalNonNeg(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

export function computeNetRate(
  previous: NetCounterSample | null | undefined,
  current: NetCounterSample,
): { rxBytesPerSec: number | null; txBytesPerSec: number | null } {
  if (!previous || previous.interfaceName !== current.interfaceName) {
    return { rxBytesPerSec: null, txBytesPerSec: null };
  }
  const dtSec = (current.at - previous.at) / 1000;
  if (!Number.isFinite(dtSec) || dtSec < 0.25) {
    return { rxBytesPerSec: null, txBytesPerSec: null };
  }
  const rxDelta = current.rxBytes - previous.rxBytes;
  const txDelta = current.txBytes - previous.txBytes;
  return {
    rxBytesPerSec: rxDelta >= 0 ? Math.round(rxDelta / dtSec) : null,
    txBytesPerSec: txDelta >= 0 ? Math.round(txDelta / dtSec) : null,
  };
}

export function parseRemoteNetworkValues(
  values: ReadonlyMap<string, string>,
  now: number,
  cacheKey?: string,
): HostNetworkTelemetry | null {
  const iface = values.get("net_iface")?.trim() || null;
  const totalRxBytes = parseOptionalNonNeg(values.get("net_rx_bytes"));
  const totalTxBytes = parseOptionalNonNeg(values.get("net_tx_bytes"));
  const linkSpeedMbps = parseLinkSpeedMbps(values.get("net_speed_mbps"));
  const inlineRxBps = parseOptionalNonNeg(values.get("net_rx_bps"));
  const inlineTxBps = parseOptionalNonNeg(values.get("net_tx_bps"));

  if (!iface && totalRxBytes === null && totalTxBytes === null && linkSpeedMbps === null) {
    return null;
  }

  let rxBytesPerSec = inlineRxBps;
  let txBytesPerSec = inlineTxBps;
  if (iface && totalRxBytes !== null && totalTxBytes !== null) {
    const sample: NetCounterSample = {
      interfaceName: iface,
      rxBytes: totalRxBytes,
      txBytes: totalTxBytes,
      at: now,
    };
    const prev = cacheKey ? netCounterHistory.get(cacheKey) : undefined;
    const rate = computeNetRate(prev, sample);
    if (rate.rxBytesPerSec !== null) rxBytesPerSec = rate.rxBytesPerSec;
    if (rate.txBytesPerSec !== null) txBytesPerSec = rate.txBytesPerSec;
    if (cacheKey) netCounterHistory.set(cacheKey, sample);
  }

  return {
    interfaceName: iface,
    rxBytesPerSec,
    txBytesPerSec,
    linkSpeedMbps,
    totalRxBytes,
    totalTxBytes,
  };
}

export function parseLinuxProcNetSnapshot(
  procNetDev: string,
  procNetRoute: string,
  readSpeed: (iface: string) => number | null,
  previous: NetCounterSample | null,
  now: number,
): { telemetry: HostNetworkTelemetry | null; counter: NetCounterSample | null } {
  let defaultIface: string | null = null;
  for (const line of procNetRoute.split(/\r?\n/).slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length >= 2 && cols[1] === "00000000" && cols[0] && cols[0] !== "lo") {
      defaultIface = cols[0];
      break;
    }
  }

  const candidates: Array<{ iface: string; rx: number; tx: number }> = [];
  for (const line of procNetDev.split(/\r?\n/).slice(2)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const iface = line.slice(0, colon).trim();
    if (!iface || iface === "lo") continue;
    const cols = line.slice(colon + 1).trim().split(/\s+/);
    if (cols.length < 10) continue;
    const rx = Number(cols[0]);
    const tx = Number(cols[8]);
    if (!Number.isFinite(rx) || !Number.isFinite(tx)) continue;
    candidates.push({ iface, rx, tx });
  }
  if (candidates.length === 0) return { telemetry: null, counter: null };

  const picked =
    (defaultIface ? candidates.find((c) => c.iface === defaultIface) : null) ??
    candidates.sort((a, b) => (b.rx + b.tx) - (a.rx + a.tx))[0]!;
  const counter: NetCounterSample = {
    interfaceName: picked.iface,
    rxBytes: picked.rx,
    txBytes: picked.tx,
    at: now,
  };
  const rate = computeNetRate(previous, counter);
  return {
    counter,
    telemetry: {
      interfaceName: picked.iface,
      rxBytesPerSec: rate.rxBytesPerSec,
      txBytesPerSec: rate.txBytesPerSec,
      linkSpeedMbps: readSpeed(picked.iface),
      totalRxBytes: picked.rx,
      totalTxBytes: picked.tx,
    },
  };
}

interface RawWinNetAdapter {
  Name?: unknown;
  ReceivedBytes?: unknown;
  SentBytes?: unknown;
  ReceiveLinkSpeed?: unknown;
  LinkSpeed?: unknown;
}

function parseJsonArray<T>(raw: string): T[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : parsed && typeof parsed === "object" ? [parsed as T] : [];
  } catch {
    return [];
  }
}

export async function sampleLocalNetwork(
  options: {
    platform?: NodeJS.Platform;
    runner?: BoundedCommandRunner;
    now?: number;
    previous?: NetCounterSample | null;
  } = {},
): Promise<{ telemetry: HostNetworkTelemetry | null; counter: NetCounterSample | null }> {
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? runBoundedCommand;
  const now = options.now ?? Date.now();
  const previous = options.previous ?? null;

  if (platform === "linux") {
    try {
      const dev = fs.readFileSync("/proc/net/dev", "utf8");
      const route = fs.existsSync("/proc/net/route") ? fs.readFileSync("/proc/net/route", "utf8") : "";
      return parseLinuxProcNetSnapshot(
        dev,
        route,
        (iface) => {
          try {
            return parseLinkSpeedMbps(fs.readFileSync(`/sys/class/net/${iface}/speed`, "utf8"));
          } catch {
            return null;
          }
        },
        previous,
        now,
      );
    } catch {
      return { telemetry: null, counter: null };
    }
  }

  if (platform === "win32") {
    const [linkRes, statRes] = await Promise.all([
      runner("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WIN_NET_LINK_COMMAND], WIN_NET_PROBE_TIMEOUT_MS),
      runner("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WIN_NET_ADAPTER_COMMAND], WIN_NET_PROBE_TIMEOUT_MS),
    ]);
    const links = linkRes.ok ? parseJsonArray<RawWinNetAdapter>(linkRes.stdout) : [];
    const stats = statRes.ok ? parseJsonArray<RawWinNetAdapter>(statRes.stdout) : [];
    const statMap = new Map(stats.map((row) => [String(row.Name ?? ""), row]));
    const activeLinks = links
      .map((row) => {
        const name = String(row.Name ?? "").trim();
        const st = statMap.get(name);
        const rx = Number(st?.ReceivedBytes ?? 0);
        const tx = Number(st?.SentBytes ?? 0);
        return {
          name,
          rx: Number.isFinite(rx) ? rx : 0,
          tx: Number.isFinite(tx) ? tx : 0,
          speedMbps: parseLinkSpeedMbps(row.ReceiveLinkSpeed ?? row.LinkSpeed),
        };
      })
      .filter((entry) => entry.name.length > 0 && !/loopback/i.test(entry.name))
      .sort((a, b) => (b.rx + b.tx) - (a.rx + a.tx));

    const picked = activeLinks[0];
    if (!picked) return { telemetry: null, counter: null };
    const counter: NetCounterSample = {
      interfaceName: picked.name,
      rxBytes: picked.rx,
      txBytes: picked.tx,
      at: now,
    };
    const rate = computeNetRate(previous, counter);
    return {
      counter,
      telemetry: {
        interfaceName: picked.name,
        rxBytesPerSec: rate.rxBytesPerSec,
        txBytesPerSec: rate.txBytesPerSec,
        linkSpeedMbps: picked.speedMbps,
        totalRxBytes: picked.rx,
        totalTxBytes: picked.tx,
      },
    };
  }

  // Fallback for macOS / BSD: pick active non-internal interface name cleanly.
  const ifaces = os.networkInterfaces();
  const name = Object.keys(ifaces).find((key) => {
    const addrs = ifaces[key] ?? [];
    return addrs.some((addr) => !addr.internal);
  }) ?? null;
  return {
    counter: null,
    telemetry: name
      ? { interfaceName: name, rxBytesPerSec: null, txBytesPerSec: null, linkSpeedMbps: null }
      : null,
  };
}

export function readLocalNetworkSnapshotWithRefresh(
  options: {
    now?: number;
    platform?: NodeJS.Platform;
    runner?: BoundedCommandRunner;
    forceRefresh?: boolean;
    onRefreshed?: (network: HostNetworkTelemetry | null) => void;
  } = {},
): HostNetworkTelemetry | null {
  const now = options.now ?? Date.now();
  const cached = localNetCache;
  const isStale = !cached || cached.expiresAt <= now;

  if ((options.forceRefresh || isStale) && !localNetInFlight) {
    const task = sampleLocalNetwork({
      platform: options.platform,
      runner: options.runner,
      now,
      previous: cached?.counter ?? null,
    })
      .then((res) => {
        const finishedAt = Math.max(now, Date.now());
        localNetCache = {
          value: res.telemetry,
          counter: res.counter ?? cached?.counter ?? null,
          sampledAt: finishedAt,
          expiresAt: finishedAt + LOCAL_NETWORK_SNAPSHOT_TTL_MS,
        };
        options.onRefreshed?.(res.telemetry);
        return res.telemetry;
      })
      .catch(() => cached?.value ?? null)
      .finally(() => {
        if (localNetInFlight === task) localNetInFlight = null;
      });
    localNetInFlight = task;
  }

  return cached?.value ?? null;
}
