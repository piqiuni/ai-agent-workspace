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
  type TelemetryGpuCardItem,
} from '../../lib/environmentsSummary';
import type { TelemetryVisibleMetrics } from '../../lib/telemetryPrefs';
import { hasAnyMetricData } from './telemetryError';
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
  slotKey?: 'cpu' | 'gpu' | 'memory' | 'disk' | 'network';
  label: string;
  value: string;
  percent: number | null;
  detail: string;
  empty?: boolean;
  mutedValue?: boolean;
  className?: string;
  thermalsLabel?: string | null;
}

function shortGpuModelLabel(name: string): string {
  return name.replace(/^(?:NVIDIA\s+GeForce\s+|AMD\s+Radeon\s+)/i, '').trim() || name;
}

function MetricTile({
  tileKey,
  slotKey,
  label,
  value,
  percent,
  detail,
  detailTitle,
  empty = false,
  mutedValue = false,
  className = '',
  thermalsLabel = null,
}: MetricTileProps & { detailTitle?: string }) {
  return (
    <div
      className={`nodes-metric nodes-clean-metric${
        className ? ` ${className}` : ''
      }${empty ? ' nodes-clean-metric--empty' : ''}`}
      data-metric-tile={tileKey}
      data-metric-slot={slotKey}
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
        title={detailTitle ?? detail}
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

interface MultiGpuSlotTileProps {
  cards: TelemetryGpuCardItem[];
}

/**
 * Issue 612: Merges multi-GPU hosts (e.g. dual-GPU servers) into the single GPU
 * slot using compact stacked per-GPU bars so single-GPU, multi-GPU, and no-GPU
 * host cards keep a strictly aligned 5-slot structure and identical tile height.
 */
function MultiGpuSlotTile({ cards }: MultiGpuSlotTileProps) {
  const { t } = useT();
  const validPercents = cards
    .map((card) => card.percent ?? card.barPercent)
    .filter((value): value is number => value !== null);
  const peakPercent = validPercents.length > 0 ? Math.max(...validPercents) : null;
  const headerValue =
    peakPercent !== null
      ? `${peakPercent}%`
      : t('shell.nodes.hosts.gpuMultiCount', { count: cards.length });

  const isWideMultiGpu = cards.length >= 2;
  return (
    <div
      className={`nodes-metric nodes-clean-metric nodes-clean-metric--gpu-multi${
        isWideMultiGpu ? ' nodes-clean-metric--gpu-multi-wide' : ''
      }`}
      data-metric-tile="gpu"
      data-metric-slot="gpu"
      data-gpu-multi="true"
      data-gpu-count={cards.length}
      data-gpu-layout={isWideMultiGpu ? 'grid' : 'stack'}
    >
      <div className="nodes-metric__head">
        <span className="nodes-metric__label">
          {t('shell.nodes.hosts.metricGpu')}
          <span className="nodes-clean-gpu-count">
            {t('shell.nodes.hosts.gpuMultiCount', { count: cards.length })}
          </span>
        </span>
        <span className="nodes-metric__value">{headerValue}</span>
      </div>
      <div
        className={`nodes-clean-gpu-stack${
          isWideMultiGpu ? ' nodes-clean-gpu-stack--grid' : ''
        }`}
      >
        {cards.map((card) => {
          const rowTitle = [
            `${card.title} ${card.modelName}`,
            card.valueLabel,
            card.vramLabel,
            card.thermalsLabel,
          ]
            .filter(Boolean)
            .join(' · ');
          const vramCompact = card.vramLabel ? card.vramLabel.replace(/\s*\/\s*/g, '/') : '';
          return (
            <div
              key={card.key}
              className="nodes-clean-gpu-row"
              data-gpu-row={card.index}
              title={rowTitle}
            >
              <div className="nodes-clean-gpu-row__head">
                <span className="nodes-clean-gpu-row__id">{card.title}</span>
                <span className="nodes-clean-gpu-row__model" title={card.modelName}>
                  {shortGpuModelLabel(card.modelName)}
                </span>
                <span className="nodes-clean-gpu-row__val">{card.valueLabel}</span>
              </div>
              <div className="nodes-clean-gpu-row__bar">
                {card.barPercent !== null ? (
                  <div
                    className={meterToneClass(card.barPercent)}
                    style={{ width: `${card.barPercent}%` }}
                  />
                ) : null}
              </div>
              {vramCompact || card.thermalsLabel ? (
                <div className="nodes-clean-gpu-row__meta" title={[card.vramLabel, card.thermalsLabel].filter(Boolean).join(' · ')}>
                  <span className="nodes-clean-gpu-row__vram">{vramCompact}</span>
                  {card.thermalsLabel ? (
                    <span className="nodes-clean-gpu-row__temp">{card.thermalsLabel}</span>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface HostCardMetricsProps {
  sample: HostTelemetry | null;
  metrics: TelemetryVisibleMetrics;
}

export function HostCardMetrics({ sample, metrics }: HostCardMetricsProps) {
  const { t } = useT();
  if (!hasAnyMetricData(sample)) {
    const rows: Array<[string, string]> = [
      ['cpu', t('shell.nodes.hosts.metricCpu')],
      ['memory', t('shell.nodes.hosts.metricMemory')],
      ['disk', t('shell.nodes.hosts.metricDisk')],
      ['network', t('shell.nodes.hosts.metricNetwork')],
      ['gpu', t('shell.nodes.hosts.metricGpu')],
    ];
    return (
      <div
        className="nodes-skeleton-rows"
        data-metrics-layout="skeleton"
        role="status"
        aria-label={t('shell.nodes.hosts.skeletonLabel')}
      >
        {rows.map(([key, label]) => (
          <div key={key} className="nodes-skeleton-row" data-skeleton-row={key}>
            <span className="nodes-skeleton-row__label">{label}</span>
            <span className="nodes-skeleton-row__bar" aria-hidden="true" />
          </div>
        ))}
      </div>
    );
  }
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
  const hasLoadFallback = !hasTrafficValues && !bandwidthLabel && sample?.load1 != null;
  const loadPercent =
    hasLoadFallback && sample?.load1 != null && sample.cpuCount && sample.cpuCount > 0
      ? clampPercent((sample.load1 / sample.cpuCount) * 100)
      : null;
  const loadDetailParts = [
    sample?.cpuCount ? t('shell.nodes.hosts.cores', { count: sample.cpuCount }) : null,
    sample?.uptimeSec != null
      ? t('shell.nodes.hosts.uptimeLabel', {
          value: formatUptimeDuration(sample.uptimeSec, t),
        })
      : null,
  ].filter(Boolean);
  const swapPercent = sample?.swap ? clampPercent(sample.swap.percent) : null;
  const hasUptime = sample?.uptimeSec != null;
  const hasSwap = Boolean(sample?.swap);

  const singleGpuCard = gpuCards.length === 1 ? gpuCards[0]! : null;

  return (
    <div className="nodes-metrics-grid nodes-clean-metrics" data-metrics-layout="5-slot">
      {metrics.cpu ? (
        <MetricTile
          tileKey="cpu"
          slotKey="cpu"
          label={t('shell.nodes.hosts.metricCpu')}
          value={cpuPercent === null ? t('shell.nodes.hosts.metricEmpty') : `${cpuPercent}%`}
          percent={cpuPercent}
          detail={cpuDetail}
          empty={cpuPercent === null}
        />
      ) : null}

      {metrics.memory ? (
        <MetricTile
          tileKey="memory"
          slotKey="memory"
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
          slotKey="disk"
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
            data-metric-slot="network"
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
        ) : hasLoadFallback ? (
          <MetricTile
            tileKey="network"
            slotKey="network"
            label={t('shell.nodes.hosts.metricLoad')}
            value={sample!.load1!.toFixed(2)}
            percent={loadPercent}
            detail={
              loadDetailParts.length > 0
                ? loadDetailParts.join(' · ')
                : t('shell.nodes.hosts.load', { value: sample!.load1!.toFixed(2) })
            }
            className="nodes-clean-metric--network"
          />
        ) : (
          <MetricTile
            tileKey="network"
            slotKey="network"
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

      {metrics.gpuPerCard && gpuCards.length > 1 ? (
        <MultiGpuSlotTile cards={gpuCards} />
      ) : singleGpuCard ? (
        <MetricTile
          tileKey="gpu"
          slotKey="gpu"
          label={singleGpuCard.title}
          value={singleGpuCard.valueLabel}
          percent={singleGpuCard.barPercent}
          detail={[shortGpuModelLabel(singleGpuCard.modelName), singleGpuCard.vramLabel]
            .filter(Boolean)
            .join(' · ')}
          detailTitle={singleGpuCard.detailLabel}
          className={`nodes-clean-metric--gpu-card${
            singleGpuCard.thermalsLabel ? ' nodes-clean-metric--gpu-thermals' : ''
          }`}
          thermalsLabel={singleGpuCard.thermalsLabel}
        />
      ) : (
        <MetricTile
          tileKey="gpu"
          slotKey="gpu"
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
