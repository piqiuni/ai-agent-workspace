import type {
  Host,
  HostProviderAuthProvider,
  HostTelemetry,
} from '../../lib/api';
import {
  telemetryStatusLabel,
  type EffectiveHostStatus,
} from '../../lib/environmentsSummary';
import { formatRelative } from '../../lib/format';
import type { HostJobPhase, HostJobState } from '../../lib/hostStatusJobs';
import { providerAuthBadge } from '../../lib/providerAuth';
import type { Translator } from '../../i18n/store';

export const HOST_SAMPLED_JUST_NOW_MS = 15_000;

export type TranslateFn = Translator['t'];

export function providerChipTone(row: HostProviderAuthProvider): string {
  const badge = providerAuthBadge(row);
  if (badge.tone === 'ok') return ' canvas-chip--ok';
  if (badge.tone === 'error') return ' canvas-chip--danger';
  if (badge.tone === 'warn') return ' canvas-chip--warn';
  return '';
}

export function isHostTelemetryStale(params: {
  enabled: boolean;
  paused: boolean;
  sample: HostTelemetry | null;
  telemetryStatus: string | null;
  telemetryPhase: HostJobPhase;
}): boolean {
  const { enabled, paused, sample, telemetryStatus, telemetryPhase } = params;
  return (
    enabled &&
    !paused &&
    Boolean(sample) &&
    (telemetryStatus === 'stale' ||
      telemetryStatus === 'error' ||
      telemetryStatus === 'offline' ||
      telemetryPhase === 'timeout' ||
      telemetryPhase === 'error')
  );
}

export function hostStatusBadgeToneClass(params: {
  enabled: boolean;
  hostStatus: EffectiveHostStatus;
  telemetryStale: boolean;
}): string {
  const { enabled, hostStatus, telemetryStale } = params;
  if (hostStatus === 'online') {
    return telemetryStale ? ' canvas-chip--warn' : ' canvas-chip--ok';
  }
  if (hostStatus === 'offline' || hostStatus === 'auth-required') {
    return ' canvas-chip--danger';
  }
  if (hostStatus === 'degraded' || !enabled) {
    return ' canvas-chip--warn';
  }
  return '';
}

export function formatSampledFreshnessLabel(params: {
  telemetryStatus: string;
  sampledAt: number;
  nowMs: number;
  t: TranslateFn;
}): string {
  const { telemetryStatus, sampledAt, nowMs, t } = params;
  const status = telemetryStatusLabel(telemetryStatus, t);
  if (Math.abs(nowMs - sampledAt) < HOST_SAMPLED_JUST_NOW_MS) {
    return t('shell.nodes.telemetry.sampledJustNow', { status });
  }
  return t('shell.nodes.telemetry.sampledSummary', {
    status,
    time: formatRelative(sampledAt),
  });
}

export function resolveProbeLineState(params: {
  host: Host;
  hostStatus: EffectiveHostStatus;
  enabled: boolean;
  sample: HostTelemetry | null;
  telemetryStale: boolean;
  probePhase: HostJobPhase;
  probeElapsed: string;
  probeState?: HostJobState;
  probeInfo: { label: string; detail?: string; tone: string } | null;
  probeLastSuccessLabel: string | null;
  toggleError?: string | null;
  t: TranslateFn;
}): { text: string; title: string; tone: string } {
  const {
    host,
    hostStatus,
    enabled,
    sample,
    telemetryStale,
    probePhase,
    probeElapsed,
    probeState,
    probeInfo,
    probeLastSuccessLabel,
    toggleError,
    t,
  } = params;

  let text = t('shell.nodes.hosts.probeNotRun');
  let title = text;
  let tone = 'muted';
  if (probePhase === 'loading') {
    text = t('shell.nodes.hosts.probingDetail', { elapsed: probeElapsed });
    title = [text, probeLastSuccessLabel].filter(Boolean).join(' · ');
    tone = 'warn';
  } else if (probePhase === 'disabled') {
    text = t('settings.hosts.probeDisabled');
    title = text;
    tone = 'muted';
  } else if (probePhase === 'timeout') {
    text = probeState?.error || t('shell.nodes.hosts.probeTimedOut');
    title = [text, probeLastSuccessLabel].filter(Boolean).join(' · ');
    tone = 'danger';
  } else if (probePhase === 'error') {
    text = probeState?.error || t('shell.nodes.hosts.probeFailed');
    title = [text, probeLastSuccessLabel].filter(Boolean).join(' · ');
    tone = 'danger';
  } else if (probePhase === 'skipped') {
    text = t('shell.nodes.hosts.probeSkipped');
    title = [text, probeLastSuccessLabel].filter(Boolean).join(' · ');
    tone = 'muted';
  } else if (toggleError) {
    text = toggleError;
    title = toggleError;
    tone = 'danger';
  } else if (probeInfo) {
    text = [probeInfo.label, probeInfo.detail].filter(Boolean).join(' · ');
    title = text;
    tone = probeInfo.tone === 'ok' ? 'ok' : probeInfo.tone === 'warn' ? 'warn' : 'danger';
  } else if (enabled && probePhase === 'idle') {
    const hasValidTelemetry =
      Boolean(sample?.sampledAt) &&
      sample?.status !== 'offline' &&
      sample?.status !== 'error';
    if (host.kind === 'local' && hostStatus === 'online') {
      text = telemetryStale
        ? t('shell.nodes.hosts.probeLocalStale')
        : t('shell.nodes.hosts.probeLocalConnected');
      title = text;
      tone = telemetryStale ? 'warn' : 'ok';
    } else if (hostStatus === 'online' && hasValidTelemetry) {
      text = telemetryStale
        ? t('shell.nodes.hosts.probeLocalStale')
        : t('shell.nodes.hosts.probeTelemetryReachable');
      title = text;
      tone = telemetryStale ? 'warn' : 'ok';
    }
  }
  return { text, title, tone };
}
