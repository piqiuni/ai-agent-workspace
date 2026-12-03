import type { Host, HostTelemetry, ProbeResult } from './api';
import { formatBytes } from './format';
import type { Translator } from '../i18n/store';

export type EnvironmentTone = 'ok' | 'warn' | 'bad' | 'idle';

export interface EnvironmentCounts {
  total: number;
  online: number;
  /** Enabled hosts that are not currently online. */
  attention: number;
  disabled: number;
}

export function environmentCounts(hosts: Host[]): EnvironmentCounts {
  let online = 0;
  let attention = 0;
  let disabled = 0;
  for (const host of hosts) {
    if (host.enabled === false || host.status === 'disabled') {
      disabled += 1;
    } else if (host.status === 'online') {
      online += 1;
    } else {
      attention += 1;
    }
  }
  return { total: hosts.length, online, attention, disabled };
}

/**
 * One-line overview for the Hosts header. Disabled hosts are hidden from the
 * rail, so they are reported separately instead of diluting the online ratio.
 */
export function environmentSummaryLabel(
  counts: EnvironmentCounts,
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
    metrics.push({
      key: 'cpu',
      label: 'CPU',
      percent: percentOf(telemetry.cpuPercent),
      detail: telemetry.cpuCount ? `${telemetry.cpuCount} cores` : '',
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
  const detail = probe.detail ?? '';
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
  telemetry: Pick<HostTelemetry, 'status' | 'expiresAt'> | null | undefined,
  now = Date.now(),
): string | null {
  if (!telemetry) return null;
  if (
    telemetry.status === 'fresh' &&
    telemetry.expiresAt !== null &&
    telemetry.expiresAt <= now
  ) {
    return 'stale';
  }
  return telemetry.status;
}

export interface HostTrouble {
  label: string;
  detail: string;
}

export function hostTrouble(host: Host, t?: Translator['t']): HostTrouble | null {
  if (host.enabled === false) return null;
  const detail = (host.error ?? '').trim();
  if (!detail && !host.errorKind) return null;
  return {
    label:
      host.errorKind === 'host-key'
        ? t
          ? t('settings.hosts.probeHostKey')
          : 'Host key verification failed'
        : host.errorKind || 'error',
    detail: detail.length > 160 ? `${detail.slice(0, 157)}...` : detail,
  };
}

/**
 * Enabled hosts whose resources may be sampled. Disabled and known-unreachable
 * hosts stay untouched so the overview never opens a connection just to fail.
 */
export function telemetryTargets(hosts: Host[]): string[] {
  return hosts
    .filter(
      (host) =>
        host.enabled !== false &&
        host.status !== 'disabled' &&
        host.status !== 'offline' &&
        host.status !== 'auth-required',
    )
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
