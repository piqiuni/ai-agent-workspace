import type { Host, HostTelemetry, ProbeResult } from './api';
import { formatBytes } from './format';
import { localizeHostError } from './hostErrorLocale';
import type { Translator } from '../i18n/store';

export type EnvironmentTone = 'ok' | 'warn' | 'bad' | 'idle';

export type EffectiveHostStatus =
  | 'online'
  | 'degraded'
  | 'offline'
  | 'auth-required'
  | 'unknown'
  | 'disabled';

export interface EnvironmentCounts {
  total: number;
  online: number;
  /** Enabled hosts that are not currently online. */
  attention: number;
  disabled: number;
}

export interface EnvironmentDetailedCounts extends EnvironmentCounts {
  /** Hosts that are reachable at OS/SSH level but missing Codex CLI. */
  degraded: number;
}

function hasReachableTelemetry(telemetry: HostTelemetry | null | undefined): boolean {
  if (!telemetry) return false;
  return (
    telemetry.status === 'fresh' ||
    (telemetry.status === 'stale' && telemetry.sampledAt !== null)
  );
}

/**
 * Project a Host's user-facing status by separating Host/SSH reachability from
 * Agent CLI availability:
 * - An enabled `local` Host is online whenever the Gateway is running on it.
 * - An enabled `ssh` Host whose SSH telemetry succeeded or whose server
 *   projection reports `hostReachable` / `cli-missing` is `degraded` (online at
 *   SSH level, missing Codex CLI) rather than `offline`.
 */
export function effectiveHostStatus(
  host: Host,
  telemetry?: HostTelemetry | null,
): EffectiveHostStatus {
  if (host.enabled === false || host.status === 'disabled') return 'disabled';
  if (host.status === 'online') return 'online';
  if (host.kind === 'local') {
    if (host.status === 'auth-required') return 'auth-required';
    if (
      host.cliStatus === 'missing' ||
      (!host.cliStatus && host.errorKind === 'cli-missing')
    ) {
      return 'degraded';
    }
    return 'online';
  }
  if (host.kind === 'ssh') {
    const sshUp =
      host.hostReachable === true ||
      host.errorKind === 'cli-missing' ||
      hasReachableTelemetry(telemetry);
    if (sshUp) {
      const cliProblem =
        host.cliStatus === 'missing' ||
        host.cliStatus === 'error' ||
        host.cliStatus === 'unauthenticated' ||
        (!host.cliStatus &&
          (host.errorKind === 'cli-missing' ||
            host.errorKind === 'cli-not-executable'));
      return cliProblem ? 'degraded' : 'online';
    }
  }
  return host.status;
}

export function environmentDetailedCounts(
  hosts: Host[],
  telemetryByHost?: Readonly<Record<string, HostTelemetry | null>>,
): EnvironmentDetailedCounts {
  let online = 0;
  let degraded = 0;
  let attention = 0;
  let disabled = 0;
  for (const host of hosts) {
    const status = effectiveHostStatus(host, telemetryByHost?.[host.id]);
    if (status === 'disabled') {
      disabled += 1;
    } else if (status === 'online') {
      online += 1;
    } else if (status === 'degraded') {
      online += 1;
      degraded += 1;
    } else {
      attention += 1;
    }
  }
  return { total: hosts.length, online, degraded, attention, disabled };
}

export function environmentCounts(
  hosts: Host[],
  telemetryByHost?: Readonly<Record<string, HostTelemetry | null>>,
): EnvironmentCounts {
  const { total, online, attention, disabled } = environmentDetailedCounts(
    hosts,
    telemetryByHost,
  );
  return { total, online, attention, disabled };
}

/**
 * One-line overview for the Hosts header. Disabled hosts are hidden from the
 * rail, so they are reported separately instead of diluting the online ratio.
 */
export function environmentSummaryLabel(
  counts: EnvironmentCounts & { degraded?: number },
  t?: Translator['t'],
): string {
  if (counts.total === 0) return t ? t('settings.hosts.summaryZero') : '0';
  const enabled = counts.total - counts.disabled;
  if (enabled === 0) {
    return t
      ? t('settings.hosts.summaryDisabled', { count: counts.disabled })
      : `${counts.disabled} disabled`;
  }
  const parts = [
    t
      ? t('settings.hosts.summaryOnline', { online: counts.online, enabled })
      : `${counts.online}/${enabled} online`,
  ];
  if (counts.degraded && counts.degraded > 0) {
    parts.push(
      t
        ? t('settings.hosts.summaryDegraded', { count: counts.degraded })
        : `${counts.degraded} missing CLI`,
    );
  }
  if (counts.attention > 0) {
    parts.push(
      t
        ? t('settings.hosts.summaryAttention', { count: counts.attention })
        : `${counts.attention} need attention`,
    );
  }
  if (counts.disabled > 0) {
    parts.push(
      t
        ? t('settings.hosts.summaryDisabledPart', { count: counts.disabled })
        : `${counts.disabled} disabled`,
    );
  }
  return parts.join(' · ');
}

export function hostStatusLabel(
  status: EffectiveHostStatus,
  t: Translator['t'],
): string {
  switch (status) {
    case 'online':
      return t('settings.hosts.statusOnline');
    case 'degraded':
      return t('settings.hosts.statusDegraded');
    case 'offline':
      return t('settings.hosts.statusOffline');
    case 'auth-required':
      return t('settings.hosts.statusAuthRequired');
    case 'disabled':
      return t('settings.hosts.disabled');
    default:
      return t('settings.hosts.statusUnknown');
  }
}

export function telemetryStatusLabel(
  status: string,
  t: Translator['t'],
): string {
  switch (status) {
    case 'fresh':
      return t('settings.hosts.telemetryFresh');
    case 'stale':
      return t('settings.hosts.telemetryStale');
    case 'offline':
      return t('settings.hosts.telemetryOffline');
    case 'error':
      return t('settings.hosts.telemetryError');
    default:
      return t('settings.hosts.telemetryUnknown');
  }
}

export interface EnvironmentMetric {
  key: 'cpu' | 'memory' | 'disk';
  label: string;
  percent: number;
  detail: string;
}

function percentOf(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/**
 * Resource metrics the UI may show for a telemetry snapshot. Null samples stay
 * absent instead of rendering a fake 0% reading.
 */
export function resourceMetrics(
  telemetry: HostTelemetry | null,
  t?: Translator['t'],
): EnvironmentMetric[] {
  if (!telemetry) return [];
  const metrics: EnvironmentMetric[] = [];
  if (telemetry.cpuPercent !== null) {
    const cores = telemetry.cpuCount ? `${telemetry.cpuCount} cores` : '';
    const model = telemetry.cpuModel?.trim() || '';
    metrics.push({
      key: 'cpu',
      label: 'CPU',
      percent: percentOf(telemetry.cpuPercent),
      detail: [cores, model].filter(Boolean).join(' · '),
    });
  }
  if (telemetry.memory) {
    metrics.push({
      key: 'memory',
      label: t ? t('settings.hosts.metricMemory') : 'Memory',
      percent: percentOf(telemetry.memory.percent),
      detail: `${formatBytes(telemetry.memory.usedBytes)} / ${formatBytes(telemetry.memory.totalBytes)}`,
    });
  }
  if (telemetry.disk) {
    metrics.push({
      key: 'disk',
      label: t ? t('settings.hosts.metricDisk') : 'Disk',
      percent: percentOf(telemetry.disk.percent),
      detail: `${formatBytes(telemetry.disk.usedBytes)} / ${formatBytes(telemetry.disk.totalBytes)}`,
    });
  }
  return metrics;
}

export interface TelemetryCpuSummary {
  percent: number;
  coresLabel: string;
  modelLabel: string;
  detail: string;
}

export function formatTelemetryCpuSummary(
  telemetry: HostTelemetry | null | undefined,
  t: Translator['t'],
): TelemetryCpuSummary | null {
  if (!telemetry || telemetry.cpuPercent == null) return null;
  const coresLabel = telemetry.cpuCount
    ? t('shell.nodes.hosts.cores', { count: telemetry.cpuCount })
    : telemetry.load1 != null
      ? t('shell.nodes.hosts.load', { value: telemetry.load1.toFixed(2) })
      : '';
  const modelLabel = telemetry.cpuModel?.trim() || '';
  const detail = [coresLabel, modelLabel].filter(Boolean).join(' · ') || t('shell.nodes.hosts.noMetric');
  return {
    percent: percentOf(telemetry.cpuPercent),
    coresLabel,
    modelLabel,
    detail,
  };
}

export interface TelemetryGpuSummary {
  state: 'available' | 'none' | 'unavailable';
  valueLabel: string;
  detailLabel: string;
  barPercent: number | null;
  fullName: string | null;
}

export function formatTelemetryGpuSummary(
  telemetry: HostTelemetry | null | undefined,
  t: Translator['t'],
): TelemetryGpuSummary {
  const validList = (telemetry?.gpus ?? []).filter(
    (entry) => entry && entry.status !== 'none' && entry.source !== 'unavailable' && entry.name,
  );
  if (validList.length > 1) {
    const percents = validList
      .map((entry) => (entry.percent != null ? percentOf(entry.percent) : null))
      .filter((value): value is number => value !== null);
    const peakPct = percents.length > 0 ? Math.max(...percents) : null;
    const totalUsed = validList.reduce((acc, entry) => acc + (entry.memoryUsedBytes ?? 0), 0);
    const totalCap = validList.reduce((acc, entry) => acc + (entry.memoryTotalBytes ?? 0), 0);
    const memLabel = totalCap > 0 ? `${formatBytes(totalUsed)} / ${formatBytes(totalCap)}` : null;
    const primaryName = validList[0]!.name!;
    const modelSummary = `${validList.length}× ${primaryName}`;
    return {
      state: 'available',
      valueLabel:
        peakPct !== null
          ? `${peakPct}%`
          : t('shell.nodes.hosts.gpuMultiCount', { count: validList.length }),
      detailLabel: memLabel ? `${modelSummary} · ${memLabel}` : modelSummary,
      barPercent: peakPct ?? (totalCap > 0 ? percentOf((totalUsed / totalCap) * 100) : null),
      fullName: modelSummary,
    };
  }
  const raw = telemetry?.gpu ?? null;
  if (raw?.status === 'none') {
    return {
      state: 'none',
      valueLabel: t('shell.nodes.hosts.gpuNone'),
      detailLabel: t('shell.nodes.hosts.gpuNoneDetail'),
      barPercent: null,
      fullName: null,
    };
  }
  if (!raw || raw.source === 'unavailable' || !raw.name) {
    return {
      state: 'unavailable',
      valueLabel: t('shell.nodes.hosts.gpuUnavailable'),
      detailLabel: t('shell.nodes.hosts.noMetric'),
      barPercent: null,
      fullName: null,
    };
  }
  const gpuPercent = raw.percent != null ? percentOf(raw.percent) : null;
  const memPct =
    raw.memoryUsedBytes != null && raw.memoryTotalBytes != null && raw.memoryTotalBytes > 0
      ? percentOf((raw.memoryUsedBytes / raw.memoryTotalBytes) * 100)
      : null;
  const memLabel =
    raw.memoryUsedBytes != null && raw.memoryTotalBytes != null
      ? `${formatBytes(raw.memoryUsedBytes)} / ${formatBytes(raw.memoryTotalBytes)}`
      : raw.memoryTotalBytes != null
        ? formatBytes(raw.memoryTotalBytes)
        : null;
  return {
    state: 'available',
    valueLabel: gpuPercent !== null ? `${gpuPercent}%` : memLabel ?? t('shell.nodes.hosts.gpuDetected'),
    detailLabel: gpuPercent !== null && memLabel ? `${raw.name} · ${memLabel}` : raw.name,
    barPercent: gpuPercent ?? memPct,
    fullName: raw.name,
  };
}

export interface TelemetryGpuCardItem {
  key: string;
  index: number;
  title: string;
  modelName: string;
  vramLabel: string | null;
  temperatureLabel: string | null;
  percent: number | null;
  barPercent: number | null;
  valueLabel: string;
  detailLabel: string;
  thermalsLabel: string | null;
}

export function formatTelemetryGpuCards(
  telemetry: HostTelemetry | null | undefined,
  t: Translator['t'],
  options: { includeThermals?: boolean } = {},
): TelemetryGpuCardItem[] {
  const list = telemetry?.gpus?.length
    ? telemetry.gpus
    : telemetry?.gpu && telemetry.gpu.status !== 'none' && telemetry.gpu.name
      ? [telemetry.gpu]
      : [];
  const includeThermals = options.includeThermals !== false;
  return list
    .filter((entry) => entry && entry.name && entry.source !== 'unavailable')
    .map((entry, idx) => {
      const gpuPercent = entry.percent != null ? percentOf(entry.percent) : null;
      const memPct =
        entry.memoryUsedBytes != null &&
        entry.memoryTotalBytes != null &&
        entry.memoryTotalBytes > 0
          ? percentOf((entry.memoryUsedBytes / entry.memoryTotalBytes) * 100)
          : null;
      const memLabel =
        entry.memoryUsedBytes != null && entry.memoryTotalBytes != null
          ? `${formatBytes(entry.memoryUsedBytes)} / ${formatBytes(entry.memoryTotalBytes)}`
          : entry.memoryTotalBytes != null
            ? formatBytes(entry.memoryTotalBytes)
            : null;
      const cardIndex = entry.index ?? idx;
      const temperatureLabel =
        includeThermals && entry.temperatureC != null && Number.isFinite(entry.temperatureC)
          ? `${Math.round(entry.temperatureC)}°C`
          : null;
      const thermalParts: string[] = [];
      if (includeThermals) {
        if (temperatureLabel) {
          thermalParts.push(temperatureLabel);
        }
        if (entry.powerWatts != null && Number.isFinite(entry.powerWatts)) {
          thermalParts.push(
            entry.powerLimitWatts != null && Number.isFinite(entry.powerLimitWatts)
              ? `${Math.round(entry.powerWatts)}/${Math.round(entry.powerLimitWatts)}W`
              : `${Math.round(entry.powerWatts)}W`,
          );
        }
      }
      const thermalsLabel = thermalParts.length > 0 ? thermalParts.join(' · ') : null;
      return {
        key: `gpu-${cardIndex}-${entry.name}`,
        index: cardIndex,
        title: t('shell.nodes.hosts.gpuCardTitle', { index: cardIndex }),
        modelName: entry.name!,
        vramLabel: memLabel,
        temperatureLabel,
        percent: gpuPercent,
        barPercent: gpuPercent ?? memPct,
        valueLabel:
          gpuPercent !== null
            ? `${gpuPercent}%`
            : memLabel ?? t('shell.nodes.hosts.gpuDetected'),
        detailLabel: [entry.name, memLabel].filter(Boolean).join(' · '),
        thermalsLabel,
      };
    });
}

export function formatNetworkRate(bytesPerSec: number | null | undefined): string {
  if (bytesPerSec === null || bytesPerSec === undefined || !Number.isFinite(bytesPerSec) || bytesPerSec < 0) {
    return '—';
  }
  return `${formatBytes(Math.round(bytesPerSec))}/s`;
}

export function formatLinkBandwidth(linkSpeedMbps: number | null | undefined): string | null {
  if (linkSpeedMbps === null || linkSpeedMbps === undefined || !Number.isFinite(linkSpeedMbps) || linkSpeedMbps <= 0) {
    return null;
  }
  if (linkSpeedMbps >= 1000) {
    const gbps = linkSpeedMbps / 1000;
    return `${Number.isInteger(gbps) ? gbps : gbps.toFixed(1)} Gbps`;
  }
  return `${Math.round(linkSpeedMbps)} Mbps`;
}

export function formatUptimeDuration(
  uptimeSec: number | null | undefined,
  t: Translator['t'],
): string {
  if (uptimeSec === null || uptimeSec === undefined || !Number.isFinite(uptimeSec) || uptimeSec < 0) {
    return t('shell.nodes.hosts.noMetric');
  }
  const total = Math.floor(uptimeSec);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const mins = Math.floor((total % 3600) / 60);
  if (days > 0) return t('shell.nodes.hosts.uptimeDaysHours', { days, hours });
  if (hours > 0) return t('shell.nodes.hosts.uptimeHoursMins', { hours, mins });
  return t('shell.nodes.hosts.uptimeMins', { mins });
}

export const PROBE_KIND_LABELS: Record<string, string> = {
  disabled: 'Disabled',
  'auth-required': 'Login required',
  'host-key': 'Host key verification failed',
  unreachable: 'Unreachable',
  timeout: 'Timed out',
  'cli-missing': 'CLI missing',
  'protocol-error': 'Protocol error',
  internal: 'Probe failed',
};

export interface ProbeSummary {
  tone: EnvironmentTone;
  label: string;
  detail: string;
}

export function probeSummary(
  probe: ProbeResult | null,
  t?: Translator['t'],
): ProbeSummary | null {
  if (!probe) return null;
  const rawDetail = probe.detail ?? '';
  const detail = t ? localizeHostError(rawDetail, t) : rawDetail;
  if (probe.disabled) {
    return {
      tone: 'warn',
      label: t ? t('settings.hosts.probeDisabled') : 'Disabled',
      detail,
    };
  }
  if (probe.ok) {
    return { tone: 'ok', label: t ? t('settings.hosts.probeReachable') : 'Reachable', detail };
  }
  if (probe.sshReachable && probe.kind === 'cli-missing') {
    return {
      tone: 'warn',
      label: t ? t('settings.hosts.probeSshCliMissing') : 'SSH reachable · Codex CLI missing',
      detail: t ? t('settings.hosts.degradedHint') : detail,
    };
  }
  const fallback = probe.kind ? PROBE_KIND_LABELS[probe.kind] ?? 'Unreachable' : 'Unreachable';
  const label = t ? probeLabel(probe.kind, t) : fallback;
  return { tone: 'bad', label, detail };
}

function probeLabel(
  kind: string | undefined,
  t: Translator['t'],
): string {
  switch (kind) {
    case 'disabled':
      return t('settings.hosts.probeDisabled');
    case 'auth-required':
      return t('settings.hosts.probeLoginRequired');
    case 'host-key':
      return t('settings.hosts.probeHostKey');
    case 'timeout':
      return t('settings.hosts.probeTimeout');
    case 'cli-missing':
      return t('settings.hosts.probeCliMissing');
    case 'protocol-error':
      return t('settings.hosts.probeProtocolError');
    case 'internal':
      return t('settings.hosts.probeFailed');
    default:
      return t('settings.hosts.probeUnreachable');
  }
}

/**
 * A sample stops being fresh once its reported cache window has elapsed, even
 * if the last response said `fresh`. Null expiry keeps the reported status.
 */
export function effectiveTelemetryStatus(
  telemetry: Pick<HostTelemetry, 'status' | 'expiresAt' | 'sampledAt'> | null | undefined,
  now = Date.now(),
  graceMs = 0,
): string | null {
  if (!telemetry) return null;
  if (telemetry.status === 'fresh') {
    if (telemetry.expiresAt !== null && telemetry.expiresAt + graceMs <= now) {
      return 'stale';
    }
    if (telemetry.sampledAt !== null && now - telemetry.sampledAt > Math.max(30_000, graceMs)) {
      return 'stale';
    }
  }
  return telemetry.status;
}

export interface HostTrouble {
  label: string;
  detail: string;
}

export function hostTrouble(
  host: Host,
  t?: Translator['t'],
  telemetry?: HostTelemetry | null,
): HostTrouble | null {
  if (host.enabled === false) return null;
  const effective = effectiveHostStatus(host, telemetry);
  if (effective === 'degraded' && host.kind === 'ssh') {
    return {
      label: t ? t('settings.hosts.probeCliMissing') : 'CLI missing',
      detail: t
        ? t('settings.hosts.degradedHint')
        : 'SSH is connected, but an enabled Provider CLI is unavailable on this host.',
    };
  }
  const rawDetail = (host.error ?? '').trim();
  if (!rawDetail && !host.errorKind) return null;
  const detail = t ? localizeHostError(rawDetail, t) : rawDetail;
  const label = t
    ? host.errorKind
      ? probeLabel(host.errorKind, t)
      : t('settings.hosts.telemetryError')
    : host.errorKind === 'host-key'
      ? 'Host key verification failed'
      : host.errorKind || 'error';
  return {
    label,
    detail: detail.length > 160 ? `${detail.slice(0, 157)}...` : detail,
  };
}

/**
 * Enabled hosts whose resources may be sampled. Disabled and known-unreachable
 * hosts stay untouched so the overview never opens a connection just to fail,
 * while local hosts and SSH hosts reachable at the OS/SSH layer (e.g. only
 * missing Codex CLI) remain eligible for resource telemetry.
 */
export function telemetryTargets(hosts: Host[]): string[] {
  return hosts
    .filter((host) => {
      if (host.enabled === false || host.status === 'disabled') return false;
      if (host.kind === 'local' && host.status !== 'auth-required') return true;
      if (
        host.kind === 'ssh' &&
        (host.hostReachable === true || host.errorKind === 'cli-missing')
      ) {
        return true;
      }
      return host.status !== 'offline' && host.status !== 'auth-required';
    })
    .map((host) => host.id);
}

export function batchItems<T>(items: T[], size: number): T[][] {
  const width = Math.max(1, Math.floor(size));
  const batches: T[][] = [];
  for (let index = 0; index < items.length; index += width) {
    batches.push(items.slice(index, index + width));
  }
  return batches;
}
