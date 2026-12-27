import * as React from 'react';
import {
  AlertTriangle,
  CircleCheck,
  CircleSlash,
  Clock,
  Pencil,
  Power,
  RefreshCw,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import type {
  Host,
  HostProviderAuthGroup,
  HostProviderAuthProvider,
  HostTelemetry,
  ProbeResult,
  ProviderId,
} from '../../lib/api';
import {
  effectiveHostStatus,
  effectiveTelemetryStatus,
  hostStatusLabel,
  hostTrouble,
  probeSummary,
  telemetryStatusLabel,
} from '../../lib/environmentsSummary';
import {
  TELEMETRY_DEFAULT_METRICS,
  type TelemetryVisibleMetrics,
} from '../../lib/telemetryPrefs';
import { formatRelative } from '../../lib/format';
import { detectHostAssistIssue, dispatchLaunchAssistSession } from '../../lib/agentAssistPrompts';
import { PROVIDER_AUTH_LABELS, providerAuthBadge } from '../../lib/providerAuth';
import {
  probeResultJobPhase,
  providerJobLastSuccessAt,
  providerProbeJobPhase,
  telemetryStatusJobPhase,
  type HostJobState,
} from '../../lib/hostStatusJobs';
import { IconButton, Spinner, StatusDot } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';
import { HostCardMetrics } from './HostCardMetrics';
import { humanizeTelemetryFailure } from './telemetryError';

function useElapsedSeconds(startedAt: number | null | undefined): number | null {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!startedAt) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  if (!startedAt) return null;
  return Math.max(0, Math.floor((now - startedAt) / 1_000));
}

function providerChipTone(row: HostProviderAuthProvider): string {
  const badge = providerAuthBadge(row);
  if (badge.tone === 'ok') return ' canvas-chip--ok';
  if (badge.tone === 'error') return ' canvas-chip--danger';
  if (badge.tone === 'warn') return ' canvas-chip--warn';
  return '';
}

interface CliProviderRowProps {
  host: Host;
  row: HostProviderAuthProvider;
  job?: HostJobState;
  legacyBusy: boolean;
  onRetry?: (host: Host, provider: ProviderId) => void;
  onSkip?: (host: Host, provider: ProviderId) => void;
}

function CliProviderRow({
  host,
  row,
  job,
  legacyBusy,
  onRetry,
  onSkip,
}: CliProviderRowProps) {
  const { t } = useT();
  const explicitPhase = job?.phase && job.phase !== 'idle' ? job.phase : null;
  const phase =
    host.enabled === false
      ? 'disabled'
      : explicitPhase ?? (legacyBusy ? 'loading' : providerProbeJobPhase(row));
  const busy = phase === 'loading';
  const startedAt = phase === 'loading' ? job?.startedAt : null;
  const elapsedSeconds = useElapsedSeconds(startedAt);
  const elapsed = t('shell.nodes.hosts.elapsed', { seconds: elapsedSeconds ?? 0 });
  const badge = providerAuthBadge(row);
  const providerLabel = PROVIDER_AUTH_LABELS[row.provider];
  const failed = phase === 'timeout' || phase === 'error' || phase === 'skipped';
  const lastSuccessAt = providerJobLastSuccessAt(row, job);
  const uncheckedOnly =
    phase === 'idle' &&
    !row.cachedAt &&
    (row.availability === null || row.availability === 'unknown');
  let meta = uncheckedOnly
    ? ''
    : row.cachedAt
      ? t('shell.nodes.hosts.cliUpdated', { time: formatRelative(row.cachedAt) })
      : t('settings.providerAuth.notChecked');
  if (phase === 'loading') {
    meta = t('shell.nodes.hosts.cliProbeChecking', { provider: providerLabel, elapsed });
  } else if (phase === 'timeout') {
    meta = job?.error || t('shell.nodes.hosts.cliProbeTimedOut', { provider: providerLabel });
  } else if (phase === 'error') {
    meta = job?.error || t('shell.nodes.hosts.cliProbeFailed', { provider: providerLabel });
  } else if (phase === 'skipped') {
    meta = t('shell.nodes.hosts.cliProbeSkipped', { provider: providerLabel });
  } else if (phase === 'disabled') {
    meta = t('settings.hosts.disabled');
  }
  if ((phase === 'loading' || failed) && lastSuccessAt) {
    meta += ` · ${t('shell.nodes.hosts.lastSuccess', { time: formatRelative(lastSuccessAt) })}`;
  }
  const title = `${meta} · ${t(badge.detailKey)}`;
  return (
    <div
      className={`nodes-cli-row nodes-cli-row--${phase}`}
      data-nodes-cli-row={`${host.id}:${row.provider}`}
      data-cli-phase={phase}
    >
      <div className="nodes-cli-row__body">
        <div className="nodes-cli-row__main">
          <span className="nodes-cli-row__provider">{providerLabel}</span>
          <span
            className={`canvas-chip nodes-clean-cli-pill${providerChipTone(row)}`}
            data-nodes-cli={row.availability === 'available' ? `${host.id}:${row.provider}` : undefined}
          >
            {t(badge.labelKey)}
          </span>
          {row.version ? <span className="nodes-cli-row__version">{row.version}</span> : null}
        </div>
        {meta ? (
          <div className="nodes-cli-row__meta" title={title}>
            {busy ? <Spinner size={10} /> : null}
            {failed && !busy ? <AlertTriangle size={11} aria-hidden="true" /> : null}
            <span>{meta}</span>
          </div>
        ) : null}
      </div>
      <div className="nodes-cli-row__actions">
        {busy && onSkip ? (
          <IconButton
            icon={X}
            label={t('shell.nodes.hosts.skipProvider', { provider: providerLabel })}
            title={t('shell.nodes.hosts.skipProvider', { provider: providerLabel })}
            data-cli-skip={`${host.id}:${row.provider}`}
            onClick={() => onSkip(host, row.provider)}
          />
        ) : null}
        {!busy && failed && onRetry ? (
          <IconButton
            icon={RefreshCw}
            label={t('shell.nodes.hosts.retryProvider', { provider: providerLabel })}
            title={t('shell.nodes.hosts.retryProvider', { provider: providerLabel })}
            data-cli-retry={`${host.id}:${row.provider}`}
            onClick={() => onRetry(host, row.provider)}
          />
        ) : null}
        {!busy && failed && onSkip ? (
          <IconButton
            icon={X}
            label={t('shell.nodes.hosts.skipProvider', { provider: providerLabel })}
            title={t('shell.nodes.hosts.skipProvider', { provider: providerLabel })}
            data-cli-skip={`${host.id}:${row.provider}`}
            onClick={() => onSkip(host, row.provider)}
          />
        ) : null}
      </div>
    </div>
  );
}

export interface HostResourceCardProps {
  host: Host;
  sample: HostTelemetry | null;
  probe: ProbeResult | null;
  cliGroup: HostProviderAuthGroup | null;
  sampling?: boolean;
  telemetryGraceMs: number;
  paused: boolean;
  metrics?: TelemetryVisibleMetrics;
  probeBusy?: boolean;
  cliBusy?: boolean;
  anyCliBusy?: boolean;
  toggleBusy: boolean;
  telemetryState?: HostJobState;
  probeState?: HostJobState;
  cliState?: HostJobState;
  cliProviderStates?: Partial<Record<ProviderId, HostJobState>>;
  cliFeedback?: string | null;
  toggleError?: string | null;
  onProbe: (host: Host) => void;
  onRetryProbe?: (host: Host) => void;
  onSkipProbe?: (host: Host) => void;
  onRefreshCli: (host: Host) => void;
  onRetryCliProvider?: (host: Host, provider: ProviderId) => void;
  onSkipCliProvider?: (host: Host, provider: ProviderId) => void;
  onRetryCliLoad?: () => void;
  onToggleHost: (host: Host) => void;
  onEditHost: (host: Host) => void;
  onOpenHostTerminal?: (host: Host) => void;
  onRetryTelemetry?: (host: Host) => void;
  onSkipTelemetry?: (host: Host) => void;
}

export function HostResourceCard({
  host,
  sample,
  probe,
  cliGroup,
  sampling = false,
  telemetryGraceMs,
  paused,
  metrics = TELEMETRY_DEFAULT_METRICS,
  probeBusy = false,
  cliBusy = false,
  toggleBusy,
  telemetryState,
  probeState,
  cliState,
  cliProviderStates,
  cliFeedback,
  toggleError,
  onProbe,
  onRetryProbe,
  onSkipProbe,
  onRefreshCli,
  onRetryCliProvider,
  onSkipCliProvider,
  onRetryCliLoad,
  onToggleHost,
  onEditHost,
  onOpenHostTerminal,
  onRetryTelemetry,
  onSkipTelemetry,
}: HostResourceCardProps) {
  const { t } = useT();
  const enabled = host.enabled !== false;
  const hostStatus = effectiveHostStatus(host, sample);
  const telemetryStatus = effectiveTelemetryStatus(sample, Date.now(), telemetryGraceMs);
  const trouble = hostTrouble(host, t, sample);
  const assistIssue = detectHostAssistIssue({ host, hostStatus, probe, cliGroup });
  const telemetryPhase =
    !enabled
      ? 'disabled'
      : telemetryState && telemetryState.phase !== 'idle'
        ? telemetryState.phase
        : sampling
          ? 'loading'
          : telemetryStatus
            ? telemetryStatusJobPhase(telemetryStatus)
            : 'idle';
  const probePhase =
    !enabled
      ? 'disabled'
      : probeState && probeState.phase !== 'idle'
        ? probeState.phase
        : probeBusy
          ? 'loading'
          : probe
            ? probeResultJobPhase(probe)
            : 'idle';
  const probeInfo = probeSummary(probe, t);
  const telemetryStartedAt = telemetryPhase === 'loading' ? telemetryState?.startedAt : null;
  const probeStartedAt = probePhase === 'loading' ? probeState?.startedAt : null;
  const telemetryElapsedSeconds = useElapsedSeconds(telemetryStartedAt);
  const probeElapsedSeconds = useElapsedSeconds(probeStartedAt);
  const telemetryElapsed = t('shell.nodes.hosts.elapsed', { seconds: telemetryElapsedSeconds ?? 0 });
  const probeElapsed = t('shell.nodes.hosts.elapsed', { seconds: probeElapsedSeconds ?? 0 });
  const telemetryLastSuccess = telemetryState?.lastSuccessAt ?? sample?.sampledAt ?? null;
  const probeLastSuccess = probeState?.lastSuccessAt ?? null;

  let freshnessTitle: string | null = null;
  let freshnessLabel = telemetryPhase === 'disabled'
    ? t('settings.hosts.disabled')
    : paused
      ? t('shell.nodes.telemetry.paused')
      : telemetryStatus
        ? sample?.sampledAt
          ? t('shell.nodes.telemetry.sampledSummary', {
              status: telemetryStatusLabel(telemetryStatus, t),
              time: formatRelative(sample.sampledAt),
            })
          : telemetryStatusLabel(telemetryStatus, t)
        : sampling
          ? t('shell.nodes.hosts.telemetrySampling')
          : t('shell.nodes.hosts.telemetryNotSampled');
  let telemetryTone = telemetryPhase === 'disabled'
    ? ''
    : paused
      ? ''
      : telemetryStatus === 'fresh'
        ? ' canvas-chip--ok'
        : telemetryStatus === 'error' || telemetryStatus === 'offline'
          ? ' canvas-chip--danger'
          : telemetryStatus
            ? ' canvas-chip--warn'
            : '';
  if (!paused && telemetryPhase !== 'disabled') {
    if (telemetryPhase === 'loading') {
      freshnessLabel = t('shell.nodes.hosts.telemetryLoading', { elapsed: telemetryElapsed });
      telemetryTone = ' canvas-chip--warn';
    } else if (telemetryPhase === 'timeout') {
      const failure = humanizeTelemetryFailure(
        telemetryState?.error,
        t('shell.nodes.hosts.telemetryUnavailable'),
        t('shell.nodes.hosts.telemetryTimedOut'),
      );
      freshnessLabel = failure.label;
      freshnessTitle = failure.detail;
      telemetryTone = ' canvas-chip--danger';
    } else if (telemetryPhase === 'error') {
      const failure = humanizeTelemetryFailure(
        telemetryState?.error,
        t('shell.nodes.hosts.telemetryUnavailable'),
        telemetryStatusLabel(telemetryStatus ?? 'error', t),
      );
      freshnessLabel = failure.label;
      freshnessTitle = failure.detail;
      telemetryTone = ' canvas-chip--danger';
    } else if (telemetryPhase === 'skipped') {
      freshnessLabel = t('shell.nodes.hosts.telemetrySkipped');
      telemetryTone = '';
    }
  }

  const telemetryLastSuccessLabel =
    telemetryLastSuccess && telemetryPhase !== 'success'
      ? t('shell.nodes.hosts.lastSuccess', { time: formatRelative(telemetryLastSuccess) })
      : null;
  const telemetryFailure =
    telemetryPhase === 'timeout' ||
    telemetryPhase === 'error' ||
    telemetryPhase === 'skipped' ||
    telemetryPhase === 'idle';
  const telemetryBusy = telemetryPhase === 'loading';
  const probeLastSuccessLabel =
    probeLastSuccess && probePhase !== 'success'
      ? t('shell.nodes.hosts.lastSuccess', { time: formatRelative(probeLastSuccess) })
      : null;
  const probeFailure =
    probePhase === 'timeout' || probePhase === 'error' || probePhase === 'skipped';

  let probeText = t('shell.nodes.hosts.probeNotRun');
  let probeTextTitle = probeText;
  let probeTone = 'muted';
  if (probePhase === 'loading') {
    probeText = t('shell.nodes.hosts.probingDetail', { elapsed: probeElapsed });
    probeTextTitle = [probeText, probeLastSuccessLabel].filter(Boolean).join(' · ');
    probeTone = 'warn';
  } else if (probePhase === 'disabled') {
    probeText = t('settings.hosts.probeDisabled');
    probeTextTitle = probeText;
    probeTone = 'muted';
  } else if (probePhase === 'timeout') {
    probeText = probeState?.error || t('shell.nodes.hosts.probeTimedOut');
    probeTextTitle = [probeText, probeLastSuccessLabel].filter(Boolean).join(' · ');
    probeTone = 'danger';
  } else if (probePhase === 'error') {
    probeText = probeState?.error || t('shell.nodes.hosts.probeFailed');
    probeTextTitle = [probeText, probeLastSuccessLabel].filter(Boolean).join(' · ');
    probeTone = 'danger';
  } else if (probePhase === 'skipped') {
    probeText = t('shell.nodes.hosts.probeSkipped');
    probeTextTitle = [probeText, probeLastSuccessLabel].filter(Boolean).join(' · ');
    probeTone = 'muted';
  } else if (toggleError) {
    probeText = toggleError;
    probeTextTitle = toggleError;
    probeTone = 'danger';
  } else if (probeInfo) {
    probeText = [probeInfo.label, probeInfo.detail].filter(Boolean).join(' · ');
    probeTextTitle = probeText;
    probeTone = probeInfo.tone === 'ok' ? 'ok' : probeInfo.tone === 'warn' ? 'warn' : 'danger';
  } else if (enabled && probePhase === 'idle') {
    const hasValidTelemetry =
      Boolean(sample?.sampledAt) &&
      sample?.status !== 'offline' &&
      sample?.status !== 'error';
    if (host.kind === 'local' && hostStatus === 'online') {
      probeText = t('shell.nodes.hosts.probeLocalConnected');
      probeTextTitle = probeText;
      probeTone = 'ok';
    } else if (hostStatus === 'online' && hasValidTelemetry) {
      probeText = t('shell.nodes.hosts.probeTelemetryReachable');
      probeTextTitle = probeText;
      probeTone = 'ok';
    }
  }

  const cliMatrixPhase =
    cliState?.phase === 'idle' && !cliGroup
      ? 'loading'
      : cliState?.phase ?? (cliGroup ? 'success' : 'loading');
  const cliProviders = cliGroup?.providers ?? [];
  const isHostOffline = enabled && hostStatus === 'offline';
  const unavailableProviders = cliProviders.filter(
    (row) =>
      row.availability !== 'available' &&
      row.availability !== null &&
      row.availability !== 'unknown',
  );
  const allProvidersUnchecked =
    cliProviders.length > 0 &&
    cliProviders.every((row) => row.availability === null || row.availability === 'unknown');
  const unavailableLabel =
    unavailableProviders.length > 0
      ? t('settings.providerAuth.unavailableSummary', {
          providers: unavailableProviders
            .map((row) => PROVIDER_AUTH_LABELS[row.provider])
            .join(' · '),
        })
      : allProvidersUnchecked && !isHostOffline
        ? t('settings.providerAuth.notCheckedSummary')
        : null;
  const cliHeaderNote = cliFeedback || unavailableLabel;
  const kindChipLabel = host.kind === 'ssh' ? 'SSH' : null;
  const anyProviderBusy =
    cliBusy ||
    cliProviders.some((row) => cliProviderStates?.[row.provider]?.phase === 'loading');

  return (
    <article
      className={`nodes-host-card nodes-host-card--clean${
        enabled ? '' : ' nodes-host-card--disabled'
      }`}
      data-nodes-host-card={host.id}
    >
      <header className="nodes-host-card__header">
        <div className="nodes-host-card__head">
          <div className="nodes-host-card__identity">
            <span
              className="nodes-host-card__name-group"
              data-host-status-dot={host.id}
            >
              <StatusDot status={hostStatus} label="" ariaLabel={hostStatusLabel(hostStatus, t)} />
              <span className="nodes-host-card__name" data-nodes-host-name={host.id} title={host.name}>
                {host.name}
              </span>
            </span>
            {kindChipLabel ? (
              <span className="canvas-chip nodes-host-card__kind">{kindChipLabel}</span>
            ) : null}
          </div>
        </div>

        <div className="nodes-host-card__status-row">
          <span
            className={`canvas-chip nodes-host-card__status-badge${
              hostStatus === 'online'
                ? ' canvas-chip--ok'
                : hostStatus === 'degraded' || !enabled
                  ? ' canvas-chip--warn'
                  : ''
            }`}
            data-nodes-host-status={host.id}
            title={hostStatusLabel(hostStatus, t)}
          >
            {hostStatusLabel(hostStatus, t)}
          </span>
          <div className="nodes-clean-head__icons">
            {enabled &&
            (hostStatus === 'online' || hostStatus === 'degraded') &&
            onOpenHostTerminal ? (
              <IconButton
                icon={Terminal}
                label={t('shell.nodes.hosts.openTerminal')}
                title={t('shell.nodes.hosts.openTerminalTitle')}
                data-host-open-terminal={host.id}
                onClick={() => onOpenHostTerminal(host)}
              />
            ) : null}
            <IconButton
              icon={RefreshCw}
              label={probePhase === 'loading' ? t('shell.nodes.hosts.probing') : t('shell.nodes.hosts.probe')}
              title={probePhase === 'loading' ? t('shell.nodes.hosts.probing') : t('shell.nodes.hosts.probe')}
              disabled={!enabled || probePhase === 'loading'}
              data-node-probe={host.id}
              onClick={() => onProbe(host)}
            />
            <IconButton
              icon={Power}
              label={enabled ? t('common.action.disableHost') : t('common.action.enableHost')}
              disabled={toggleBusy}
              onClick={() => onToggleHost(host)}
            />
            <IconButton
              icon={Pencil}
              label={t('shell.nodes.hosts.edit')}
              onClick={() => onEditHost(host)}
            />
          </div>
        </div>
      </header>

      {isHostOffline && !sample && probePhase === 'idle' ? null : (
      <div
        className={`nodes-host-probe-line nodes-host-probe-line--${probeTone}`}
        data-nodes-probe-state={host.id}
        data-probe-phase={probePhase}
        role={probePhase === 'loading' ? 'status' : undefined}
      >
        <span className="nodes-host-job-icon" aria-hidden="true">
          {probePhase === 'loading' ? (
            <Spinner size={11} />
          ) : probeTone === 'ok' ? (
            <CircleCheck size={13} />
          ) : probeTone === 'danger' ? (
            <AlertTriangle size={13} />
          ) : probeTone === 'warn' ? (
            <Clock size={13} />
          ) : (
            <CircleSlash size={13} />
          )}
        </span>
        <span className="nodes-host-probe-line__text" title={probeTextTitle}>
          {probeText}
        </span>
        {probeLastSuccessLabel ? (
          <span className="nodes-host-job__meta" title={probeLastSuccessLabel}>
            {probeLastSuccessLabel}
          </span>
        ) : null}
        <div className="nodes-host-job-actions">
          {probePhase === 'loading' && onSkipProbe ? (
            <IconButton
              icon={X}
              label={t('shell.nodes.hosts.skipProbe')}
              title={t('shell.nodes.hosts.skipProbe')}
              data-node-skip-probe={host.id}
              onClick={() => onSkipProbe(host)}
            />
          ) : null}
          {probePhase !== 'loading' && probeFailure && onRetryProbe ? (
            <IconButton
              icon={RefreshCw}
              label={t('shell.nodes.hosts.retryProbe')}
              title={t('shell.nodes.hosts.retryProbe')}
              data-node-retry-probe={host.id}
              onClick={() => onRetryProbe(host)}
            />
          ) : null}
          {probePhase !== 'loading' && probeFailure && onSkipProbe ? (
            <IconButton
              icon={X}
              label={t('shell.nodes.hosts.skipProbe')}
              title={t('shell.nodes.hosts.skipProbe')}
              data-node-skip-probe={host.id}
              onClick={() => onSkipProbe(host)}
            />
          ) : null}
        </div>
      </div>
      )}

      <div className="nodes-host-card__metrics" aria-label={t('shell.nodes.hosts.resourceSection')}>
        {isHostOffline && !sample ? (
          <div className="nodes-host-offline-empty" data-nodes-offline-empty={host.id}>
            <CircleSlash size={18} aria-hidden="true" />
            <span>{trouble ? trouble.detail : t('settings.hosts.statusOffline')}</span>
          </div>
        ) : (
          <HostCardMetrics sample={sample} metrics={metrics} />
        )}
      </div>

      {isHostOffline && !sample ? null : (
      <section
        className={`nodes-host-telemetry nodes-host-telemetry--${telemetryPhase}`}
        data-nodes-telemetry-footer={host.id}
        data-nodes-telemetry-state={telemetryPhase}
      >
        <div className="nodes-host-section__head">
          <span className="nodes-host-section__title">{t('shell.nodes.hosts.resourceSection')}</span>
          <div className="nodes-host-telemetry__status">
            {telemetryLastSuccessLabel ? (
              <span className="nodes-host-job__meta" title={telemetryLastSuccessLabel}>
                {telemetryLastSuccessLabel}
              </span>
            ) : null}
            {telemetryPhase === 'success' && sample?.sampledAt ? (
              <time
                className={`canvas-chip nodes-clean-freshness${telemetryTone}`}
                dateTime={new Date(sample.sampledAt).toISOString()}
              >
                {freshnessLabel}
              </time>
            ) : freshnessTitle && onRetryTelemetry && !telemetryBusy ? (
              <button
                type="button"
                className={`canvas-chip nodes-clean-freshness nodes-clean-freshness--action${telemetryTone}`}
                title={freshnessTitle}
                data-nodes-retry-telemetry-pill={host.id}
                onClick={() => onRetryTelemetry(host)}
              >
                {freshnessLabel}
              </button>
            ) : (
              <span
                className={`canvas-chip nodes-clean-freshness${telemetryTone}`}
                title={freshnessTitle ?? freshnessLabel}
              >
                {freshnessLabel}
              </span>
            )}
          </div>
          <div className="nodes-host-job-actions">
            {telemetryBusy && onSkipTelemetry ? (
              <IconButton
                icon={X}
                label={t('shell.nodes.hosts.skipTelemetry')}
                title={t('shell.nodes.hosts.skipTelemetry')}
                data-nodes-skip-telemetry={host.id}
                onClick={() => onSkipTelemetry(host)}
              />
            ) : null}
            {!telemetryBusy && telemetryFailure && onRetryTelemetry ? (
              <IconButton
                icon={RefreshCw}
                label={t('shell.nodes.hosts.retryTelemetry')}
                title={t('shell.nodes.hosts.retryTelemetry')}
                data-nodes-retry-telemetry={host.id}
                onClick={() => onRetryTelemetry(host)}
              />
            ) : null}
            {!telemetryBusy &&
            (telemetryPhase === 'timeout' ||
              telemetryPhase === 'error' ||
              telemetryPhase === 'skipped') &&
            onSkipTelemetry ? (
              <IconButton
                icon={X}
                label={t('shell.nodes.hosts.skipTelemetry')}
                title={t('shell.nodes.hosts.skipTelemetry')}
                data-nodes-skip-telemetry={host.id}
                onClick={() => onSkipTelemetry(host)}
              />
            ) : null}
          </div>
        </div>
      </section>
      )}

      {isHostOffline && !sample ? null : (
      <section className="nodes-host-clis" data-nodes-cli-section={host.id}>
        <div className="nodes-host-section__head">
          <span className="nodes-host-section__title">{t('shell.nodes.hosts.cliSection')}</span>
          <span
            className="nodes-host-clis__note canvas-note"
            title={cliHeaderNote ?? undefined}
            data-nodes-cli-unavailable={unavailableProviders.length > 0 ? host.id : undefined}
          >
            {cliHeaderNote}
          </span>
          {enabled && !isHostOffline && cliGroup ? (
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={anyProviderBusy}
              data-nodes-refresh-cli={host.id}
              onClick={() => onRefreshCli(host)}
            >
              {anyProviderBusy ? <Spinner size={11} /> : <RefreshCw size={11} aria-hidden="true" />}
              <span>
                {anyProviderBusy
                  ? t('shell.nodes.hosts.refreshingCli')
                  : t('shell.nodes.hosts.refreshCli')}
              </span>
            </button>
          ) : null}
        </div>

        <div className="nodes-cli-list" data-nodes-cli-state={cliMatrixPhase}>
          {isHostOffline ? (
            <div className="nodes-cli-row nodes-cli-row--empty">
              <div className="nodes-cli-row__body">
                <div className="nodes-cli-row__meta">
                  <CircleSlash size={12} aria-hidden="true" />
                  <span>{t('settings.hosts.statusOffline')}</span>
                </div>
              </div>
            </div>
          ) : cliProviders.length > 0 ? (
            cliProviders.map((row) => (
              <CliProviderRow
                key={`${host.id}:${row.provider}`}
                host={host}
                row={row}
                job={cliProviderStates?.[row.provider]}
                legacyBusy={cliBusy}
                onRetry={onRetryCliProvider}
                onSkip={onSkipCliProvider}
              />
            ))
          ) : cliMatrixPhase === 'loading' ? (
            <div className="nodes-cli-row nodes-cli-row--loading">
              <div className="nodes-cli-row__body">
                <div className="nodes-cli-row__meta">
                  <Spinner size={11} />
                  <span>{t('shell.nodes.hosts.cliLoading')}</span>
                </div>
              </div>
            </div>
          ) : cliMatrixPhase === 'error' ? (
            <div className="nodes-cli-row nodes-cli-row--error">
              <div className="nodes-cli-row__body">
                <div className="nodes-cli-row__meta" title={cliState?.error ?? undefined}>
                  <AlertTriangle size={12} aria-hidden="true" />
                  <span>{cliState?.error || t('shell.nodes.hosts.cliLoadError')}</span>
                </div>
              </div>
              {onRetryCliLoad ? (
                <div className="nodes-cli-row__actions">
                  <IconButton
                    icon={RefreshCw}
                    label={t('shell.nodes.hosts.retry')}
                    title={t('shell.nodes.hosts.retry')}
                    onClick={onRetryCliLoad}
                  />
                </div>
              ) : null}
            </div>
          ) : (
            <div className="nodes-cli-row nodes-cli-row--empty">
              <div className="nodes-cli-row__body">
                <div className="nodes-cli-row__meta">
                  <CircleSlash size={12} aria-hidden="true" />
                  <span>{t('shell.nodes.hosts.cliNoProviders')}</span>
                </div>
              </div>
            </div>
          )}
        </div>
      </section>
      )}

      <footer className="nodes-clean-foot">
        <div className="nodes-clean-foot__actions">
          {trouble && !(isHostOffline && !sample) ? (
            <span className="canvas-chip canvas-chip--warn nodes-clean-trouble" title={trouble.detail}>
              {trouble.label}
            </span>
          ) : null}
          {assistIssue ? (
            <button
              type="button"
              className="button button--small button--ghost host-assist-btn"
              data-nodes-assist={host.id}
              onClick={() =>
                dispatchLaunchAssistSession({
                  prompt: assistIssue.prompt,
                  hostName: assistIssue.hostName,
                  kind: assistIssue.kind,
                })
              }
            >
              <Sparkles size={11} aria-hidden="true" />
              <span>{t('common.action.aiAssistTroubleshoot')}</span>
            </button>
          ) : null}
        </div>
      </footer>
    </article>
  );
}
