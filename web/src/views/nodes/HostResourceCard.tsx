import * as React from 'react';
import {
  Pencil,
  Power,
  RefreshCw,
  Sparkles,
  Terminal,
} from 'lucide-react';
import type {
  Host,
  HostProviderAuthGroup,
  HostTelemetry,
  ProbeResult,
} from '../../lib/api';
import {
  effectiveHostStatus,
  effectiveTelemetryStatus,
  formatLinkBandwidth,
  formatNetworkRate,
  formatTelemetryCpuSummary,
  formatTelemetryGpuCards,
  formatTelemetryGpuSummary,
  formatUptimeDuration,
  hostStatusLabel,
  hostTrouble,
  telemetryStatusLabel,
} from '../../lib/environmentsSummary';
import {
  TELEMETRY_DEFAULT_METRICS,
  type TelemetryVisibleMetrics,
} from '../../lib/telemetryPrefs';
import { formatBytes, formatRelative } from '../../lib/format';
import { detectHostAssistIssue, dispatchLaunchAssistSession } from '../../lib/agentAssistPrompts';
import { PROVIDER_AUTH_LABELS, providerAuthBadge } from '../../lib/providerAuth';
import { IconButton, Spinner, StatusDot } from '../../components/ui';
import { useT } from '../../i18n/store';
import '../../i18n/settingsCatalogs';

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

function meterToneClass(percent: number): string {
  if (percent >= 88) return 'nodes-metric__fill nodes-metric__fill--danger';
  if (percent >= 72) return 'nodes-metric__fill nodes-metric__fill--warn';
  return 'nodes-metric__fill';
}

export interface HostResourceCardProps {
  host: Host;
  sample: HostTelemetry | null;
  probe: ProbeResult | null;
  cliGroup: HostProviderAuthGroup | null;
  sampling: boolean;
  telemetryGraceMs: number;
  paused: boolean;
  metrics?: TelemetryVisibleMetrics;
  probeBusy: boolean;
  cliBusy: boolean;
  anyCliBusy: boolean;
  toggleBusy: boolean;
  onProbe: (host: Host) => void;
  onRefreshCli: (host: Host) => void;
  onToggleHost: (host: Host) => void;
  onEditHost: (host: Host) => void;
  onOpenHostTerminal?: (host: Host) => void;
}

export function HostResourceCard({
  host,
  sample,
  probe,
  cliGroup,
  sampling,
  telemetryGraceMs,
  paused,
  metrics = TELEMETRY_DEFAULT_METRICS,
  probeBusy,
  cliBusy,
  anyCliBusy,
  toggleBusy,
  onProbe,
  onRefreshCli,
  onToggleHost,
  onEditHost,
  onOpenHostTerminal,
}: HostResourceCardProps) {
  const { t } = useT();
  const enabled = host.enabled !== false;
  const hostStatus = effectiveHostStatus(host, sample);
  const telemetryStatus = effectiveTelemetryStatus(sample, Date.now(), telemetryGraceMs);
  const trouble = hostTrouble(host, t, sample);
  const assistIssue = detectHostAssistIssue({ host, hostStatus, probe, cliGroup });

  const cpuSummary = formatTelemetryCpuSummary(sample, t);
  const cpuPercent = cpuSummary?.percent ?? null;
  const cpuDetail = cpuSummary?.detail ?? t('shell.nodes.hosts.noMetric');
  const gpuSummary = formatTelemetryGpuSummary(sample, t);
  const gpuCards = metrics.gpuPerCard
    ? formatTelemetryGpuCards(sample, t, { includeThermals: metrics.gpuTempPower })
    : [];
  const gpuNone = gpuSummary.state === 'none';
  const memPercent = sample?.memory ? clampPercent(sample.memory.percent) : null;
  const diskPercent = sample?.disk ? clampPercent(sample.disk.percent) : null;
  const showNetwork = metrics.networkTraffic || metrics.networkBandwidth;
  const net = sample?.network ?? null;
  const bandwidthLabel = metrics.networkBandwidth
    ? formatLinkBandwidth(net?.linkSpeedMbps)
    : null;
  const netValueLabel = metrics.networkTraffic
    ? net && (net.rxBytesPerSec !== null || net.txBytesPerSec !== null)
      ? t('shell.nodes.hosts.netRxTx', {
          rx: formatNetworkRate(net.rxBytesPerSec),
          tx: formatNetworkRate(net.txBytesPerSec),
        })
      : t('shell.nodes.hosts.noMetric')
    : bandwidthLabel ?? t('shell.nodes.hosts.noMetric');
  const netDetailParts = [
    net?.interfaceName ?? null,
    metrics.networkTraffic ? bandwidthLabel : null,
  ].filter(Boolean);
  const netDetailLabel = netDetailParts.length > 0
    ? netDetailParts.join(' · ')
    : t('shell.nodes.hosts.noMetric');
  const netValueLines = netValueLabel.split(' · ').filter(Boolean);
  const swapPercent = sample?.swap ? clampPercent(sample.swap.percent) : null;

  const freshnessLabel = paused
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

  const freshnessTone = paused
    ? ''
    : telemetryStatus === 'fresh'
      ? ' canvas-chip--ok'
      : telemetryStatus === 'error' || telemetryStatus === 'offline'
        ? ' canvas-chip--danger'
        : telemetryStatus
          ? ' canvas-chip--warn'
          : '';

  return (
    <article
      className={`nodes-host-card nodes-host-card--clean${
        enabled ? '' : ' nodes-host-card--disabled'
      }`}
      data-nodes-host-card={host.id}
    >
      <header className="nodes-host-card__header">
        <div className="nodes-host-card__head">
          <StatusDot status={hostStatus} label="" ariaLabel={hostStatusLabel(hostStatus, t)} />
          <span className="nodes-host-card__name" data-nodes-host-name={host.id} title={host.name}>
            {host.name}
          </span>
          <span className="canvas-chip nodes-host-card__kind">{host.kind}</span>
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
              label={probeBusy ? t('shell.nodes.hosts.probing') : t('shell.nodes.hosts.probe')}
              disabled={!enabled || probeBusy}
              onClick={() => onProbe(host)}
            />
            <IconButton
              icon={Power}
              label={
                enabled ? t('common.action.disableHost') : t('common.action.enableHost')
              }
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

      <div className="nodes-metrics-grid nodes-clean-metrics">
        {metrics.cpu ? (
          <div className="nodes-metric nodes-clean-metric" data-metric-tile="cpu">
            <div className="nodes-metric__head">
              <span className="nodes-metric__label">{t('shell.nodes.hosts.metricCpu')}</span>
              <span className="nodes-metric__value">
                {cpuPercent === null ? t('shell.nodes.hosts.noMetric') : `${cpuPercent}%`}
              </span>
            </div>
            <div className="nodes-metric__bar">
              {cpuPercent !== null ? (
                <div className={meterToneClass(cpuPercent)} style={{ width: `${cpuPercent}%` }} />
              ) : null}
            </div>
            <span className="nodes-metric__detail nodes-metric__detail--wrap" title={cpuDetail}>
              {cpuDetail}
            </span>
          </div>
        ) : null}

        {metrics.gpuPerCard && gpuCards.length > 0 ? (
          gpuCards.map((card) => (
            <div
              key={card.key}
              className="nodes-metric nodes-clean-metric nodes-clean-metric--gpu-card"
              data-metric-tile={card.key}
            >
              <div className="nodes-metric__head">
                <span className="nodes-metric__label">{card.title}</span>
                <span className="nodes-metric__value">{card.valueLabel}</span>
              </div>
              <div className="nodes-metric__bar">
                {card.barPercent !== null ? (
                  <div
                    className={meterToneClass(card.barPercent)}
                    style={{ width: `${card.barPercent}%` }}
                  />
                ) : null}
              </div>
              <span className="nodes-metric__detail nodes-metric__detail--wrap" title={card.detailLabel}>
                {card.detailLabel}
              </span>
              {card.thermalsLabel ? (
                <span className="nodes-clean-gpu-thermals" title={card.thermalsLabel}>{card.thermalsLabel}</span>
              ) : null}
            </div>
          ))
        ) : (
          <div className="nodes-metric nodes-clean-metric" data-metric-tile="gpu">
            <div className="nodes-metric__head">
              <span className="nodes-metric__label">{t('shell.nodes.hosts.metricGpu')}</span>
              <span className={`nodes-metric__value${gpuNone ? ' nodes-metric__value--muted' : ''}`}>
                {gpuSummary.valueLabel}
              </span>
            </div>
            <div className="nodes-metric__bar">
              {gpuSummary.barPercent !== null ? (
                <div
                  className={meterToneClass(gpuSummary.barPercent)}
                  style={{ width: `${gpuSummary.barPercent}%` }}
                />
              ) : null}
            </div>
            <span
              className="nodes-metric__detail nodes-metric__detail--wrap"
              title={gpuSummary.detailLabel}
            >
              {gpuSummary.detailLabel}
            </span>
          </div>
        )}

        {metrics.memory ? (
          <div className="nodes-metric nodes-clean-metric" data-metric-tile="memory">
            <div className="nodes-metric__head">
              <span className="nodes-metric__label">{t('shell.nodes.hosts.metricMemory')}</span>
              <span className="nodes-metric__value">
                {memPercent === null ? t('shell.nodes.hosts.noMetric') : `${memPercent}%`}
              </span>
            </div>
            <div className="nodes-metric__bar">
              {memPercent !== null ? (
                <div className={meterToneClass(memPercent)} style={{ width: `${memPercent}%` }} />
              ) : null}
            </div>
            <span className="nodes-metric__detail">
              {sample?.memory
                ? `${formatBytes(sample.memory.usedBytes)} / ${formatBytes(sample.memory.totalBytes)}`
                : t('shell.nodes.hosts.noMetric')}
            </span>
          </div>
        ) : null}

        {metrics.disk ? (
          <div className="nodes-metric nodes-clean-metric" data-metric-tile="disk">
            <div className="nodes-metric__head">
              <span className="nodes-metric__label">{t('shell.nodes.hosts.metricDisk')}</span>
              <span className="nodes-metric__value">
                {diskPercent === null ? t('shell.nodes.hosts.noMetric') : `${diskPercent}%`}
              </span>
            </div>
            <div className="nodes-metric__bar">
              {diskPercent !== null ? (
                <div className={meterToneClass(diskPercent)} style={{ width: `${diskPercent}%` }} />
              ) : null}
            </div>
            <span className="nodes-metric__detail">
              {sample?.disk
                ? `${formatBytes(sample.disk.usedBytes)} / ${formatBytes(sample.disk.totalBytes)}`
                : t('shell.nodes.hosts.noMetric')}
            </span>
          </div>
        ) : null}

        {showNetwork ? (
          <div
            className="nodes-metric nodes-clean-metric nodes-clean-metric--network"
            data-metric-tile="network"
          >
            <div className="nodes-metric__head">
              <span className="nodes-metric__label">{t('shell.nodes.hosts.metricNetwork')}</span>
            </div>
            <div className="nodes-clean-net-lines" title={netValueLabel}>
              {netValueLines.map((line, index) => (
                <span className="nodes-clean-net-value" key={`${line}-${index}`}>
                  {line}
                </span>
              ))}
            </div>
            <span className="nodes-metric__detail nodes-metric__detail--wrap" title={netDetailLabel}>
              {netDetailLabel}
            </span>
          </div>
        ) : null}

        {metrics.swapUptime ? (
          <div className="nodes-metric nodes-clean-metric" data-metric-tile="swap-uptime">
            <div className="nodes-metric__head">
              <span className="nodes-metric__label">{t('shell.nodes.hosts.metricSwap')}</span>
              <span className="nodes-metric__value">
                {swapPercent === null ? t('shell.nodes.hosts.noMetric') : `${swapPercent}%`}
              </span>
            </div>
            <div className="nodes-metric__bar">
              {swapPercent !== null ? (
                <div className={meterToneClass(swapPercent)} style={{ width: `${swapPercent}%` }} />
              ) : null}
            </div>
            <span className="nodes-metric__detail">
              {sample?.uptimeSec != null
                ? t('shell.nodes.hosts.uptimeLabel', { value: formatUptimeDuration(sample.uptimeSec, t) })
                : sample?.swap
                  ? `${formatBytes(sample.swap.usedBytes)} / ${formatBytes(sample.swap.totalBytes)}`
                  : t('shell.nodes.hosts.noMetric')}
            </span>
          </div>
        ) : null}
      </div>

      <footer className="nodes-clean-foot">
        <div className="nodes-clean-telemetry-footer" data-nodes-telemetry-footer={host.id}>
          {sample?.sampledAt ? (
            <time
              className={`canvas-chip nodes-clean-freshness${freshnessTone}`}
              dateTime={new Date(sample.sampledAt).toISOString()}
            >
              {freshnessLabel}
            </time>
          ) : (
            <span className={`canvas-chip nodes-clean-freshness${freshnessTone}`}>
              {freshnessLabel}
            </span>
          )}
        </div>
        <div className="nodes-clean-clis">
          {cliGroup ? (
            <>
            {cliGroup.providers
              .filter((row) => row.availability === 'available')
              .map((row) => {
              const badge = providerAuthBadge(row);
              const chipTone =
                badge.tone === 'ok'
                  ? ' canvas-chip--ok'
                  : badge.tone === 'error'
                    ? ' canvas-chip--danger'
                    : badge.tone === 'warn'
                      ? ' canvas-chip--warn'
                      : '';
              return (
                <span
                  key={`${host.id}:${row.provider}`}
                  className={`canvas-chip nodes-clean-cli-pill${chipTone}`}
                  data-nodes-cli={`${host.id}:${row.provider}`}
                  title={
                    row.cachedAt
                      ? `${t(badge.detailKey)} (${t('settings.providerAuth.checkedAt', { value: formatRelative(row.cachedAt) })})`
                      : t(badge.detailKey)
                  }
                >
                  {PROVIDER_AUTH_LABELS[row.provider]}: {t(badge.labelKey)}
                  {row.version ? ` ${row.version}` : ''}
                </span>
              );
              })}
            {cliGroup.providers.some((row) => row.availability !== 'available') ? (
              <span
                className="canvas-note nodes-clean-cli-unavailable"
                data-nodes-cli-unavailable={host.id}
                title={cliGroup.providers
                  .filter((row) => row.availability !== 'available')
                  .map((row) => {
                    const badge = providerAuthBadge(row);
                    return `${PROVIDER_AUTH_LABELS[row.provider]}: ${t(badge.labelKey)}`;
                  })
                  .join(' · ')}
              >
                {t('settings.providerAuth.unavailableSummary', {
                  providers: cliGroup.providers
                    .filter((row) => row.availability !== 'available')
                    .map((row) => PROVIDER_AUTH_LABELS[row.provider])
                    .join(' · '),
                })}
              </span>
            ) : null}
            </>
          ) : (
            <span className="canvas-note">{t('shell.nodes.hosts.cliSection')}</span>
          )}
        </div>

        <div className="nodes-clean-foot__actions">
          {trouble ? (
            <span className="canvas-chip canvas-chip--warn nodes-clean-trouble" title={trouble.detail}>
              {trouble.label}
            </span>
          ) : null}
          {enabled && cliGroup ? (
            <button
              type="button"
              className="button button--small button--ghost"
              disabled={anyCliBusy}
              data-nodes-refresh-cli={host.id}
              onClick={() => onRefreshCli(host)}
            >
              {cliBusy ? <Spinner size={11} /> : <RefreshCw size={11} aria-hidden="true" />}
              <span>
                {cliBusy
                  ? t('shell.nodes.hosts.refreshingCli')
                  : t('shell.nodes.hosts.refreshCli')}
              </span>
            </button>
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
