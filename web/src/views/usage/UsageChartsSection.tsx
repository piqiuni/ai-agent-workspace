import {
  Activity,
  AlertTriangle,
  Coins,
  Cpu,
  Database,
  Gauge,
  HardDriveUpload,
  Layers,
  Link2,
  MessageSquare,
} from 'lucide-react';
import type { UsageOverviewResponse } from '../../lib/api';
import { ActivityHeatmap, type ActivityHeatmapCell } from '../../components/ActivityHeatmap';
import { useT } from '../../i18n/store';
import '../../i18n/usageCatalogs';
import { UsageStackedChart } from './UsageStackedChart';
import {
  clampPercent,
  formatRatePercent,
  formatRpm,
  formatTokensCompact,
  formatTokensFull,
  formatUsd,
  modelSeriesIndex,
  providerBadgeClass,
  providerDisplayName,
} from './usageFormat';

export interface UsageChartsSectionProps {
  overview: UsageOverviewResponse;
  activeHostsCount: number;
  totalHostsCount: number;
  onQuickPriceModel?: (model: string, mode: 'override' | 'alias') => void;
  onOpenPricingSettings?: () => void;
}

export function UsageChartsSection({
  overview,
  activeHostsCount,
  totalHostsCount,
  onQuickPriceModel,
  onOpenPricingSettings,
}: UsageChartsSectionProps) {
  const { t } = useT();
  const { totals, byCost, daily, byModel, byProvider } = overview;
  const firstUnpricedModel =
    byModel.find((item) => item.costSource === 'unpriced' && item.model && item.model !== 'unknown')
      ?.model ?? null;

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
  const heatmapCells: ActivityHeatmapCell[] = daily.map((point) => {
    const dateKey = point.day || point.dayUtc;
    return {
      dateKey,
      count: point.totalTokens,
      tooltip: t('usage.heatmap.tooltip', {
        date: dateKey,
        tokens: formatTokensCompact(point.totalTokens),
        sessions: point.sessionsCount,
        turns: point.turnCount,
        cost: formatUsd(point.totalKnownCostUsd),
      }),
    };
  });

  return (
    <>
      <section
        className="usage-kpi-grid"
        aria-label={t('usage.kpi.sessions')}
        data-testid="usage-kpi-grid"
      >
        <article className="usage-kpi-card" data-kpi="sessions">
          <div className="usage-kpi-card__head">
            <span className="usage-kpi-card__label">{t('usage.kpi.totalCount')}</span>
            <MessageSquare size={14} aria-hidden="true" />
          </div>
          <div className="usage-kpi-card__value">
            {formatTokensFull(totals.sessionsCount)}
          </div>
          <div className="usage-kpi-card__sub">
            {t('usage.kpi.sessionsSub', { turns: formatTokensFull(totals.turnCount) })}
          </div>
          <div className="usage-kpi-card__detail">
            {t('usage.kpi.hostsCompact', {
              active: activeHostsCount,
              total: totalHostsCount,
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
          <div className="usage-kpi-card__cost-rows">
            {byCost.nativeUsd > 0 ? (
              <div className="usage-kpi-card__cost-row">
                <span className="usage-kpi-card__cost-dot usage-kpi-card__cost-dot--ok" aria-hidden="true" />
                <span className="usage-kpi-card__cost-label">
                  {t('usage.kpi.costNative', { amount: '' }).trim()}
                </span>
                <span className="usage-kpi-card__cost-val">{formatUsd(byCost.nativeUsd)}</span>
              </div>
            ) : null}
            {byCost.estimatedApiUsd > 0 ? (
              <div className="usage-kpi-card__cost-row">
                <span className="usage-kpi-card__cost-dot usage-kpi-card__cost-dot--accent" aria-hidden="true" />
                <span className="usage-kpi-card__cost-label">
                  {t('usage.kpi.costApiEst', { amount: '' }).trim()}
                </span>
                <span className="usage-kpi-card__cost-val">{formatUsd(byCost.estimatedApiUsd)}</span>
              </div>
            ) : null}
            {byCost.estimatedSubscriptionUsd > 0 ? (
              <div className="usage-kpi-card__cost-row">
                <span className="usage-kpi-card__cost-dot usage-kpi-card__cost-dot--muted" aria-hidden="true" />
                <span className="usage-kpi-card__cost-label">
                  {t('usage.kpi.costSubEst', { amount: '' }).trim()}
                </span>
                <span className="usage-kpi-card__cost-val">{formatUsd(byCost.estimatedSubscriptionUsd)}</span>
              </div>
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
                {!firstUnpricedModel ? ` · ${t('usage.kpi.unpricedNoModelHint')}` : ''}
              </span>
              {(firstUnpricedModel && onQuickPriceModel) || onOpenPricingSettings ? (
                <button
                  type="button"
                  className="button button--small button--ghost"
                  data-testid="usage-unpriced-action"
                  onClick={() => {
                    if (firstUnpricedModel && onQuickPriceModel) {
                      onQuickPriceModel(firstUnpricedModel, 'override');
                    } else {
                      onOpenPricingSettings?.();
                    }
                  }}
                >
                  <span>{t('usage.kpi.unpricedAction')}</span>
                </button>
              ) : null}
            </div>
          ) : null}
        </article>

        <article className="usage-kpi-card" data-kpi="tokens">
          <div className="usage-kpi-card__head">
            <span className="usage-kpi-card__label">{t('usage.kpi.totalTokens')}</span>
            <Cpu size={14} aria-hidden="true" />
          </div>
          <div
            className="usage-kpi-card__value"
            title={formatTokensFull(totals.totalTokens)}
          >
            {formatTokensCompact(totals.totalTokens)}
          </div>
          <div className="usage-kpi-card__detail">
            {t('usage.kpi.tokenDetail', {
              input: formatTokensCompact(totals.inputTokens),
              cached: formatTokensCompact(totals.cachedInputTokens),
              output: formatTokensCompact(totals.outputTokens),
            })}
          </div>
        </article>

        <article className="usage-kpi-card" data-kpi="cache-read">
          <div className="usage-kpi-card__head">
            <span className="usage-kpi-card__label">{t('usage.kpi.cacheRead')}</span>
            <Database size={14} aria-hidden="true" />
          </div>
          <div
            className="usage-kpi-card__value"
            title={formatTokensFull(totals.cachedInputTokens)}
          >
            {formatTokensCompact(totals.cachedInputTokens)}
          </div>
          <div className="usage-kpi-card__sub">
            {totals.cacheHitRate !== null
              ? t('usage.kpi.cacheHit', {
                  rate: formatRatePercent(totals.cacheHitRate),
                })
              : t('usage.kpi.cacheHitNone')}
          </div>
        </article>

        <article className="usage-kpi-card" data-kpi="cache-write">
          <div className="usage-kpi-card__head">
            <span className="usage-kpi-card__label">{t('usage.kpi.cacheWrite')}</span>
            <HardDriveUpload size={14} aria-hidden="true" />
          </div>
          <div
            className="usage-kpi-card__value"
            title={formatTokensFull(totals.cacheWriteTokens)}
          >
            {formatTokensCompact(totals.cacheWriteTokens)}
          </div>
          <div className="usage-kpi-card__sub">
            {t('usage.kpi.reasoningSub', {
              tokens: formatTokensCompact(totals.reasoningTokens),
            })}
          </div>
        </article>

        <article className="usage-kpi-card" data-kpi="avg-rpm">
          <div className="usage-kpi-card__head">
            <span className="usage-kpi-card__label">{t('usage.kpi.avgRpm')}</span>
            <Activity size={14} aria-hidden="true" />
          </div>
          <div className="usage-kpi-card__value">
            {formatRpm(totals.avgRpm)}
          </div>
          <div className="usage-kpi-card__sub">{t('usage.kpi.avgRpmUnit')}</div>
        </article>

        <article className="usage-kpi-card" data-kpi="avg-tpm">
          <div className="usage-kpi-card__head">
            <span className="usage-kpi-card__label">{t('usage.kpi.avgTpm')}</span>
            <Gauge size={14} aria-hidden="true" />
          </div>
          <div
            className="usage-kpi-card__value"
            title={formatTokensFull(totals.avgTpm ?? 0)}
          >
            {formatTokensCompact(totals.avgTpm ?? 0)}
          </div>
          <div className="usage-kpi-card__sub">{t('usage.kpi.avgTpmUnit')}</div>
        </article>
      </section>

      <section
        className="usage-charts-grid"
        data-testid="usage-charts-section"
      >
        <UsageStackedChart
          daily={daily}
          totalKnownUsd={byCost.totalKnownUsd}
          totalTokens={totals.totalTokens}
          timezone={overview.timezone}
        />

        <div className="usage-chart-card--wide">
          <ActivityHeatmap
            title={t('usage.heatmap.title')}
            subtitle={t('usage.heatmap.subtitle')}
            cells={heatmapCells}
            weeks={16}
            mode="intensity"
            lessLabel={t('usage.heatmap.less')}
            moreLabel={t('usage.heatmap.more')}
            weekdayLabels={[
              t('usage.heatmap.mon'),
              t('usage.heatmap.wed'),
              t('usage.heatmap.fri'),
            ]}
            emptyLabel={t('usage.heatmap.empty')}
            testId="usage-daily-heatmap"
          />
        </div>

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
              {byModel.slice(0, 10).map((row) => {
                const share = clampPercent((row.totalTokens / totalModelTokens) * 100);
                const colorIdx = modelSeriesIndex(row.model);
                const isUnpriced = row.costSource === 'unpriced';
                const costLabel = isUnpriced
                  ? t('usage.costSource.unpriced')
                  : formatUsd(row.totalKnownCostUsd);
                return (
                  <div
                    className="usage-dist-row"
                    key={`${row.provider}:${row.model}`}
                  >
                    <div className="usage-dist-row__head">
                      <span className="usage-dist-row__name" title={row.model}>
                        <i className={`usage-legend-dot usage-series-bg--${colorIdx}`} />
                        <span>{row.model}</span>
                      </span>
                      <span className="usage-dist-row__meta">
                        {formatTokensCompact(row.totalTokens)} · {costLabel}
                      </span>
                    </div>
                    <div className="usage-meter">
                      <div
                        className={`usage-meter__fill usage-series-bg--${colorIdx}`}
                        style={{ width: `${share}%` }}
                      />
                    </div>
                    <div className="usage-dist-row__foot">
                      <span className="usage-dist-row__badges">
                        <span className={providerBadgeClass(row.provider)}>
                          {providerDisplayName(row.provider)}
                        </span>
                        <span>
                          {t('usage.chart.modelsSessions', {
                            count: row.sessionsCount,
                          })}
                        </span>
                      </span>
                      {isUnpriced && row.model !== 'unknown' && onQuickPriceModel ? (
                        <span
                          className="usage-dist-row__quick"
                          data-unpriced-card-model={row.model}
                        >
                          <button
                            type="button"
                            className="button button--small button--ghost"
                            onClick={() => onQuickPriceModel(row.model, 'override')}
                          >
                            {t('usage.settings.quickOverride')}
                          </button>
                          <button
                            type="button"
                            className="button button--small button--ghost"
                            onClick={() => onQuickPriceModel(row.model, 'alias')}
                          >
                            <Link2 size={10} aria-hidden="true" />
                            <span>{t('usage.settings.quickAlias')}</span>
                          </button>
                        </span>
                      ) : (
                        <span>
                          {row.cacheHitRate !== null
                            ? t('usage.kpi.cacheHit', {
                                rate: formatRatePercent(row.cacheHitRate),
                              })
                            : ''}
                        </span>
                      )}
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
                      <span className={providerBadgeClass(row.provider)}>
                        {providerDisplayName(row.provider)}
                      </span>
                      <span className="usage-dist-row__meta">
                        {formatTokensCompact(row.totalTokens)} ·{' '}
                        {formatUsd(row.totalKnownCostUsd)}
                      </span>
                    </div>
                    <div className="usage-meter">
                      <div
                        className={`usage-meter__fill usage-provider-fill--${row.provider}`}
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
