import { useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Coins,
  Cpu,
  Layers,
  MessageSquare,
  Server,
} from 'lucide-react';
import type { UsageOverviewResponse } from '../../lib/api';
import { useT } from '../../i18n/store';
import {
  clampPercent,
  formatRatePercent,
  formatTokensCompact,
  formatTokensFull,
  formatUsd,
  providerDisplayName,
} from './usageFormat';

export interface UsageChartsSectionProps {
  overview: UsageOverviewResponse;
  activeHostsCount: number;
  totalHostsCount: number;
}

type TrendMetric = 'tokens' | 'cost';

export function UsageChartsSection({
  overview,
  activeHostsCount,
  totalHostsCount,
}: UsageChartsSectionProps) {
  const { t } = useT();
  const [trendMetric, setTrendMetric] = useState<TrendMetric>('tokens');
  const { totals, byCost, daily, byModel, byProvider } = overview;

  const dailyValues = daily.map((point) =>
    trendMetric === 'tokens' ? point.totalTokens : point.totalKnownCostUsd,
  );
  const dailyMax = Math.max(...dailyValues, 0.0001);
  const totalModelTokens = Math.max(
    1,
    byModel.reduce((acc, row) => acc + row.totalTokens, 0),
  );
  const totalProviderTokens = Math.max(
    1,
    byProvider.reduce((acc, row) => acc + row.totalTokens, 0),
  );

  const hasSubscriptionCost = byCost.estimatedSubscriptionUsd > 0;
  const knownCostDenom = Math.max(0.0001, byCost.totalKnownUsd);

  return (
    <>
      <section
        className="usage-kpi-grid"
        aria-label={t('usage.kpi.sessions')}
        data-testid="usage-kpi-grid"
      >
        <article className="usage-kpi-card" data-kpi="sessions">
          <div className="usage-kpi-card__head">
            <span className="usage-kpi-card__label">{t('usage.kpi.sessions')}</span>
            <MessageSquare size={14} aria-hidden="true" />
          </div>
          <div className="usage-kpi-card__value">
            {formatTokensFull(totals.sessionsCount)}
          </div>
          <div className="usage-kpi-card__sub">
            {t('usage.kpi.sessionsSub', { turns: formatTokensFull(totals.turnCount) })}
          </div>
        </article>

        <article className="usage-kpi-card" data-kpi="tokens">
          <div className="usage-kpi-card__head">
            <span className="usage-kpi-card__label">{t('usage.kpi.tokens')}</span>
            <Cpu size={14} aria-hidden="true" />
          </div>
          <div
            className="usage-kpi-card__value"
            title={formatTokensFull(totals.totalTokens)}
          >
            {formatTokensCompact(totals.totalTokens)}
          </div>
          <div className="usage-kpi-card__sub">
            {totals.cacheHitRate !== null
              ? t('usage.kpi.cacheHit', {
                  rate: formatRatePercent(totals.cacheHitRate),
                })
              : t('usage.kpi.cacheHitNone')}
          </div>
          <div className="usage-kpi-card__detail">
            {t('usage.kpi.tokenDetail', {
              input: formatTokensCompact(totals.inputTokens),
              cached: formatTokensCompact(totals.cachedInputTokens),
              output: formatTokensCompact(totals.outputTokens),
            })}
          </div>
        </article>

        <article className="usage-kpi-card" data-kpi="cost">
          <div className="usage-kpi-card__head">
            <span className="usage-kpi-card__label">{t('usage.kpi.cost')}</span>
            <Coins size={14} aria-hidden="true" />
          </div>
          <div className="usage-kpi-card__value">
            {formatUsd(byCost.totalKnownUsd)}
          </div>
          <div className="usage-kpi-card__tags">
            {byCost.nativeUsd > 0 ? (
              <span className="canvas-chip canvas-chip--ok">
                {t('usage.kpi.costNative', { amount: formatUsd(byCost.nativeUsd) })}
              </span>
            ) : null}
            {byCost.estimatedApiUsd > 0 ? (
              <span className="canvas-chip canvas-chip--accent">
                {t('usage.kpi.costApiEst', {
                  amount: formatUsd(byCost.estimatedApiUsd),
                })}
              </span>
            ) : null}
            {byCost.estimatedSubscriptionUsd > 0 ? (
              <span className="canvas-chip">
                {t('usage.kpi.costSubEst', {
                  amount: formatUsd(byCost.estimatedSubscriptionUsd),
                })}
              </span>
            ) : null}
          </div>
          {byCost.unpricedSessions > 0 ? (
            <div className="usage-kpi-card__warn" data-testid="usage-unpriced-warn">
              <AlertTriangle size={12} aria-hidden="true" />
              <span>
                {t('usage.kpi.unpricedWarn', {
                  sessions: byCost.unpricedSessions,
                  tokens: formatTokensCompact(byCost.unpricedTokens),
                })}
              </span>
            </div>
          ) : null}
        </article>

        <article className="usage-kpi-card" data-kpi="hosts">
          <div className="usage-kpi-card__head">
            <span className="usage-kpi-card__label">{t('usage.kpi.hosts')}</span>
            <Server size={14} aria-hidden="true" />
          </div>
          <div className="usage-kpi-card__value">{activeHostsCount}</div>
          <div className="usage-kpi-card__sub">
            {t('usage.kpi.hostsSub', { total: totalHostsCount })}
          </div>
        </article>
      </section>

      <section
        className="usage-charts-grid"
        data-testid="usage-charts-section"
      >
        <article className="canvas-card usage-chart-card usage-chart-card--wide">
          <header className="canvas-card__head">
            <div className="canvas-card__title-group">
              <BarChart3 size={14} aria-hidden="true" />
              <h2 className="canvas-card__title">{t('usage.chart.dailyTitle')}</h2>
            </div>
            <div className="usage-segmented" role="group">
              <button
                type="button"
                className={`usage-segmented__btn${trendMetric === 'tokens' ? ' is-active' : ''}`}
                aria-pressed={trendMetric === 'tokens'}
                onClick={() => setTrendMetric('tokens')}
              >
                {t('usage.chart.metricTokens')}
              </button>
              <button
                type="button"
                className={`usage-segmented__btn${trendMetric === 'cost' ? ' is-active' : ''}`}
                aria-pressed={trendMetric === 'cost'}
                onClick={() => setTrendMetric('cost')}
              >
                {t('usage.chart.metricCost')}
              </button>
            </div>
          </header>

          {daily.length === 0 ? (
            <p className="canvas-note">{t('usage.chart.dailyEmpty')}</p>
          ) : (
            <div className="usage-trend-wrap">
              <svg
                className="usage-trend-svg"
                viewBox={`0 0 ${Math.max(daily.length * 36, 240)} 132`}
                role="img"
                aria-label={t('usage.chart.dailyTitle')}
                preserveAspectRatio="none"
              >
                {daily.map((point, index) => {
                  const raw =
                    trendMetric === 'tokens'
                      ? point.totalTokens
                      : point.totalKnownCostUsd;
                  const height = Math.max(
                    raw > 0 ? 4 : 1,
                    Math.round((raw / dailyMax) * 98),
                  );
                  const step = Math.max(daily.length * 36, 240) / daily.length;
                  const barWidth = Math.max(8, Math.min(24, step - 8));
                  const x = index * step + (step - barWidth) / 2;
                  const y = 108 - height;
                  const formatted =
                    trendMetric === 'tokens'
                      ? `${formatTokensFull(point.totalTokens)} tokens`
                      : formatUsd(point.totalKnownCostUsd);
                  return (
                    <g key={point.dayUtc}>
                      <rect
                        className="usage-trend-bar"
                        x={x}
                        y={y}
                        width={barWidth}
                        height={height}
                        rx={3}
                      >
                        <title>{`${point.dayUtc}: ${formatted}`}</title>
                      </rect>
                    </g>
                  );
                })}
              </svg>
              <div className="usage-trend-axis">
                <span>{daily[0]?.dayUtc ?? ''}</span>
                {daily.length > 2 ? (
                  <span>{daily[Math.floor(daily.length / 2)]?.dayUtc ?? ''}</span>
                ) : null}
                <span>{daily[daily.length - 1]?.dayUtc ?? ''}</span>
              </div>
            </div>
          )}
        </article>

        <article className="canvas-card usage-chart-card">
          <header className="canvas-card__head">
            <div className="canvas-card__title-group">
              <Cpu size={14} aria-hidden="true" />
              <h2 className="canvas-card__title">{t('usage.chart.modelsTitle')}</h2>
            </div>
            <span className="canvas-chip">{byModel.length}</span>
          </header>

          {byModel.length === 0 ? (
            <p className="canvas-note">{t('usage.chart.modelsEmpty')}</p>
          ) : (
            <div className="usage-dist-list">
              {byModel.slice(0, 8).map((row) => {
                const share = clampPercent((row.totalTokens / totalModelTokens) * 100);
                const costLabel =
                  row.costSource === 'unpriced'
                    ? t('usage.costSource.unpriced')
                    : formatUsd(row.totalKnownCostUsd);
                return (
                  <div
                    className="usage-dist-row"
                    key={`${row.provider}:${row.model}`}
                  >
                    <div className="usage-dist-row__head">
                      <span className="usage-dist-row__name" title={row.model}>
                        {row.model}
                      </span>
                      <span className="usage-dist-row__meta">
                        {formatTokensCompact(row.totalTokens)} · {costLabel}
                      </span>
                    </div>
                    <div className="usage-meter">
                      <div
                        className="usage-meter__fill"
                        style={{ width: `${share}%` }}
                      />
                    </div>
                    <div className="usage-dist-row__foot">
                      <span>
                        {providerDisplayName(row.provider)} ·{' '}
                        {t('usage.chart.modelsSessions', {
                          count: row.sessionsCount,
                        })}
                      </span>
                      <span>
                        {row.cacheHitRate !== null
                          ? t('usage.kpi.cacheHit', {
                              rate: formatRatePercent(row.cacheHitRate),
                            })
                          : ''}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </article>

        <article className="canvas-card usage-chart-card">
          <header className="canvas-card__head">
            <div className="canvas-card__title-group">
              <Layers size={14} aria-hidden="true" />
              <h2 className="canvas-card__title">
                {t('usage.chart.providersTitle')}
              </h2>
            </div>
          </header>

          {byProvider.length === 0 ? (
            <p className="canvas-note">{t('usage.chart.providersEmpty')}</p>
          ) : (
            <div className="usage-dist-list">
              {byProvider.map((row) => {
                const share = clampPercent(
                  (row.totalTokens / totalProviderTokens) * 100,
                );
                return (
                  <div className="usage-dist-row" key={row.provider}>
                    <div className="usage-dist-row__head">
                      <span className="usage-dist-row__name">
                        {providerDisplayName(row.provider)}
                      </span>
                      <span className="usage-dist-row__meta">
                        {formatTokensCompact(row.totalTokens)} ·{' '}
                        {formatUsd(row.totalKnownCostUsd)}
                      </span>
                    </div>
                    <div className="usage-meter">
                      <div
                        className="usage-meter__fill"
                        style={{ width: `${share}%` }}
                      />
                    </div>
                    <div className="usage-dist-row__foot">
                      <span className="canvas-chip">
                        {row.billingMode === 'subscription'
                          ? t('usage.billingMode.subscription')
                          : t('usage.billingMode.api')}
                      </span>
                      <span>
                        {t('usage.chart.modelsSessions', {
                          count: row.sessionsCount,
                        })}
                      </span>
                    </div>
                  </div>
                );
              })}

              {byCost.totalKnownUsd > 0 ? (
                <div className="usage-cost-split">
                  <div className="usage-cost-split__label">
                    {t('usage.chart.billingBreakdown')}
                  </div>
                  <div className="usage-cost-split__bar">
                    {byCost.nativeUsd > 0 ? (
                      <div
                        className="usage-cost-split__seg usage-cost-split__seg--native"
                        style={{
                          width: `${clampPercent((byCost.nativeUsd / knownCostDenom) * 100)}%`,
                        }}
                        title={t('usage.kpi.costNative', {
                          amount: formatUsd(byCost.nativeUsd),
                        })}
                      />
                    ) : null}
                    {byCost.estimatedApiUsd > 0 ? (
                      <div
                        className="usage-cost-split__seg usage-cost-split__seg--api"
                        style={{
                          width: `${clampPercent((byCost.estimatedApiUsd / knownCostDenom) * 100)}%`,
                        }}
                        title={t('usage.kpi.costApiEst', {
                          amount: formatUsd(byCost.estimatedApiUsd),
                        })}
                      />
                    ) : null}
                    {byCost.estimatedSubscriptionUsd > 0 ? (
                      <div
                        className="usage-cost-split__seg usage-cost-split__seg--sub"
                        style={{
                          width: `${clampPercent((byCost.estimatedSubscriptionUsd / knownCostDenom) * 100)}%`,
                        }}
                        title={t('usage.kpi.costSubEst', {
                          amount: formatUsd(byCost.estimatedSubscriptionUsd),
                        })}
                      />
                    ) : null}
                  </div>
                </div>
              ) : null}

              {hasSubscriptionCost ? (
                <p className="canvas-note">{t('usage.chart.subscriptionNote')}</p>
              ) : null}
            </div>
          )}
        </article>
      </section>
    </>
  );
}
