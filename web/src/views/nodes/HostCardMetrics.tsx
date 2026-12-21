import * as React from 'react';
import { CircleSlash } from 'lucide-react';
import type { HostTelemetry } from '../../lib/api';
import {
  formatLinkBandwidth,
  formatNetworkRate,
  formatTelemetryCpuSummary,
  formatTelemetryGpuCards,
  formatTelemetryGpuSummary,
  formatUptimeDuration,
} from '../../lib/environmentsSummary';
import type { TelemetryVisibleMetrics } from '../../lib/telemetryPrefs';
import { formatBytes } from '../../lib/format';
import { useT } from '../../i18n/store';

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

function meterToneClass(percent: number): string {
  if (percent >= 88) return 'nodes-metric__fill nodes-metric__fill--danger';
  if (percent >= 72) return 'nodes-metric__fill nodes-metric__fill--warn';
  return 'nodes-metric__fill';
}

interface MetricTileProps {
  tileKey: string;
  label: string;
  value: string;
  percent: number | null;
  detail: string;
  empty?: boolean;
  mutedValue?: boolean;
  className?: string;
  thermalsLabel?: string | null;
}

function MetricTile({
  tileKey,
  label,
  value,
  percent,
  detail,
  empty = false,
  mutedValue = false,
  className = '',
  thermalsLabel = null,
}: MetricTileProps) {
  return (
    <div
      className={`nodes-metric nodes-clean-metric${
        className ? ` ${className}` : ''
      }${empty ? ' nodes-clean-metric--empty' : ''}`}
      data-metric-tile={tileKey}
    >
      <div className="nodes-metric__head">
        <span className="nodes-metric__label">{label}</span>
        <span
          className={`nodes-metric__value${
            mutedValue || empty ? ' nodes-metric__value--muted' : ''
          }`}
        >
          {value}
        </span>
      </div>
      <div className="nodes-metric__bar">
        {percent !== null ? (
          <div className={meterToneClass(percent)} style={{ width: `${percent}%` }} />
        ) : null}
      </div>
      <span
        className={`nodes-metric__detail nodes-metric__detail--wrap${
          empty ? ' nodes-metric__detail--empty' : ''
        }`}
        title={detail}
      >
        {empty ? (
          <>
            <CircleSlash size={11} aria-hidden="true" />
            <span>{detail}</span>
          </>
        ) : (
          detail
        )}
      </span>
      {thermalsLabel ? (
        <span className="nodes-clean-gpu-thermals" title={thermalsLabel}>
          {thermalsLabel}
        </span>
      ) : null}
    </div>
  );
}

export interface HostCardMetricsProps {
  sample: HostTelemetry | null;
  metrics: TelemetryVisibleMetrics;
}

export function HostCardMetrics({ sample, metrics }: HostCardMetricsProps) {
  const { t } = useT();
  const cpuSummary = formatTelemetryCpuSummary(sample, t);
  const cpuPercent = cpuSummary?.percent ?? null;
  const cpuDetail = cpuSummary?.detail ?? t('shell.nodes.hosts.metricWaiting');
  const gpuSummary = formatTelemetryGpuSummary(sample, t);
  const gpuCards = metrics.gpuPerCard
    ? formatTelemetryGpuCards(sample, t, { includeThermals: metrics.gpuTempPower })
    : [];
  const memPercent = sample?.memory ? clampPercent(sample.memory.percent) : null;
  const diskPercent = sample?.disk ? clampPercent(sample.disk.percent) : null;
  const net = sample?.network ?? null;
  const bandwidthLabel = metrics.networkBandwidth
    ? formatLinkBandwidth(net?.linkSpeedMbps)
    : null;
  const rxValue =
    metrics.networkTraffic && net?.rxBytesPerSec != null
      ? formatNetworkRate(net.rxBytesPerSec)
      : null;
  const txValue =
    metrics.networkTraffic && net?.txBytesPerSec != null
      ? formatNetworkRate(net.txBytesPerSec)
      : null;
  const hasTrafficValues = Boolean(rxValue || txValue);
  const netDetailParts = [
    net?.interfaceName ?? null,
    metrics.networkTraffic ? bandwidthLabel : null,
  ].filter(Boolean);
  const netDetailLabel =
    netDetailParts.length > 0
      ? netDetailParts.join(' · ')
      : t('shell.nodes.hosts.metricWaiting');
  const swapPercent = sample?.swap ? clampPercent(sample.swap.percent) : null;
  const hasUptime = sample?.uptimeSec != null;
  const hasSwap = Boolean(sample?.swap);

  return (
    <div className="nodes-metrics-grid nodes-clean-metrics">
      {metrics.cpu ? (
        <MetricTile
          tileKey="cpu"
          label={t('shell.nodes.hosts.metricCpu')}
          value={cpuPercent === null ? t('shell.nodes.hosts.metricEmpty') : `${cpuPercent}%`}
          percent={cpuPercent}
          detail={cpuDetail}
          empty={cpuPercent === null}
        />
      ) : null}

      {metrics.gpuPerCard && gpuCards.length > 0 ? (
        gpuCards.map((card) => (
          <MetricTile
            key={card.key}
            tileKey={card.key}
            label={card.title}
            value={card.valueLabel}
            percent={card.barPercent}
            detail={card.detailLabel}
            className={`nodes-clean-metric--gpu-card${
              card.thermalsLabel ? ' nodes-clean-metric--gpu-thermals' : ''
            }`}
            thermalsLabel={card.thermalsLabel}
          />
        ))
      ) : (
        <MetricTile
          tileKey="gpu"
          label={t('shell.nodes.hosts.metricGpu')}
          value={
            gpuSummary.state === 'unavailable'
              ? t('shell.nodes.hosts.metricEmpty')
              : gpuSummary.valueLabel
          }
          percent={gpuSummary.barPercent}
          detail={
            gpuSummary.state === 'unavailable'
              ? t('shell.nodes.hosts.metricWaiting')
              : gpuSummary.detailLabel
          }
          empty={gpuSummary.state === 'unavailable'}
          mutedValue={gpuSummary.state === 'none'}
        />
      )}

      {metrics.memory ? (
        <MetricTile
          tileKey="memory"
          label={t('shell.nodes.hosts.metricMemory')}
          value={memPercent === null ? t('shell.nodes.hosts.metricEmpty') : `${memPercent}%`}
          percent={memPercent}
          detail={
            sample?.memory
              ? `${formatBytes(sample.memory.usedBytes)} / ${formatBytes(sample.memory.totalBytes)}`
              : t('shell.nodes.hosts.metricWaiting')
          }
          empty={memPercent === null}
        />
      ) : null}

      {metrics.disk ? (
        <MetricTile
          tileKey="disk"
          label={t('shell.nodes.hosts.metricDisk')}
          value={diskPercent === null ? t('shell.nodes.hosts.metricEmpty') : `${diskPercent}%`}
          percent={diskPercent}
          detail={
            sample?.disk
              ? `${formatBytes(sample.disk.usedBytes)} / ${formatBytes(sample.disk.totalBytes)}`
              : t('shell.nodes.hosts.metricWaiting')
          }
          empty={diskPercent === null}
        />
      ) : null}

      {metrics.networkTraffic || metrics.networkBandwidth ? (
        hasTrafficValues ? (
          <div
            className="nodes-metric nodes-clean-metric nodes-clean-metric--network nodes-clean-metric--network-traffic"
            data-metric-tile="network"
          >
            <div className="nodes-metric__head">
              <span className="nodes-metric__label">{t('shell.nodes.hosts.metricNetwork')}</span>
              {!metrics.networkTraffic && bandwidthLabel ? (
                <span className="nodes-metric__value">{bandwidthLabel}</span>
              ) : null}
            </div>
            <div className="nodes-metric__bar" />
            {metrics.networkTraffic ? (
              <div className="nodes-clean-net-lines">
                <span className="nodes-clean-net-value">
                  {t('shell.nodes.hosts.netDown')} {rxValue ?? t('shell.nodes.hosts.metricEmpty')}
                </span>
                <span className="nodes-clean-net-value">
                  {t('shell.nodes.hosts.netUp')} {txValue ?? t('shell.nodes.hosts.metricEmpty')}
                </span>
              </div>
            ) : null}
            <span
              className="nodes-metric__detail nodes-metric__detail--wrap"
              title={netDetailLabel}
            >
              {netDetailLabel}
            </span>
          </div>
        ) : (
          <MetricTile
            tileKey="network"
            label={t('shell.nodes.hosts.metricNetwork')}
            value={bandwidthLabel ?? t('shell.nodes.hosts.metricEmpty')}
            percent={null}
            detail={t('shell.nodes.hosts.metricWaiting')}
            empty={!bandwidthLabel}
            mutedValue={Boolean(bandwidthLabel)}
            className="nodes-clean-metric--network"
          />
        )
      ) : null}

      {metrics.swapUptime ? (
        <MetricTile
          tileKey="swap-uptime"
          label={t('shell.nodes.hosts.metricSwap')}
          value={swapPercent === null ? t('shell.nodes.hosts.metricEmpty') : `${swapPercent}%`}
          percent={swapPercent}
          detail={
            hasUptime
              ? t('shell.nodes.hosts.uptimeLabel', {
                  value: formatUptimeDuration(sample?.uptimeSec, t),
                })
              : hasSwap
                ? `${formatBytes(sample!.swap!.usedBytes)} / ${formatBytes(sample!.swap!.totalBytes)}`
                : t('shell.nodes.hosts.metricWaiting')
          }
          empty={!hasUptime && !hasSwap}
        />
      ) : null}
    </div>
  );
}
