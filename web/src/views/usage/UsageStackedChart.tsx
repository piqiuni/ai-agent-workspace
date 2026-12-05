import { useMemo, useState } from 'react';
import { AreaChart, BarChart3 } from 'lucide-react';
import type { UsageDailyPoint, UsageTimeZone } from '../../lib/api';
import { useT } from '../../i18n/store';
import {
  formatTokensCompact,
  formatTokensFull,
  formatUsd,
  modelSeriesIndex,
} from './usageFormat';

export interface UsageStackedChartProps {
  daily: readonly UsageDailyPoint[];
  totalKnownUsd: number;
  totalTokens: number;
  timezone?: UsageTimeZone;
}

type ChartMode = 'bar' | 'area';
type ChartMetric = 'cost' | 'tokens';

interface SeriesEntry {
  model: string;
  colorIdx: number;
  total: number;
  values: number[];
}

const MAX_NAMED_SERIES = 11;
const SVG_W = 680;
const SVG_H = 210;
const PAD_L = 52;
const PAD_R = 14;
const PAD_T = 14;
const PAD_B = 26;
const PLOT_W = SVG_W - PAD_L - PAD_R;
const PLOT_H = SVG_H - PAD_T - PAD_B;

function shortDayLabel(day: string): string {
  return day.length >= 10 ? day.slice(5) : day;
}

export function UsageStackedChart({
  daily,
  totalKnownUsd,
  totalTokens,
  timezone,
}: UsageStackedChartProps) {
  const { t } = useT();
  const [chartMode, setChartMode] = useState<ChartMode>('bar');
  const [metric, setMetric] = useState<ChartMetric>(
    totalKnownUsd > 0 ? 'cost' : 'tokens',
  );
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const days = useMemo(
    () => daily.map((point) => point.day || point.dayUtc),
    [daily],
  );

  const { series, dayTotals, maxTotal } = useMemo(() => {
    const modelTotals = new Map<string, number>();
    const perDayMaps = daily.map((point) => {
      const m = new Map<string, number>();
      if (point.byModel && point.byModel.length > 0) {
        for (const slice of point.byModel) {
          const val = metric === 'cost' ? slice.costUsd : slice.tokens;
          if (val <= 0) continue;
          const prev = m.get(slice.model) ?? 0;
          m.set(slice.model, prev + val);
          modelTotals.set(slice.model, (modelTotals.get(slice.model) ?? 0) + val);
        }
      } else {
        const val = metric === 'cost' ? point.totalKnownCostUsd : point.totalTokens;
        if (val > 0) {
          m.set('all', val);
          modelTotals.set('all', (modelTotals.get('all') ?? 0) + val);
        }
      }
      return m;
    });

    const ranked = [...modelTotals.entries()].sort((a, b) => b[1] - a[1]);
    const topNames = ranked.slice(0, MAX_NAMED_SERIES).map(([name]) => name);
    const hasOther = ranked.length > MAX_NAMED_SERIES;
    const otherLabel = t('usage.chart.otherModels');

    const built: SeriesEntry[] = topNames.map((name, idx) => ({
      model: name,
      colorIdx: name === 'all' ? 0 : (modelSeriesIndex(name) + idx) % 12 === idx ? modelSeriesIndex(name) : modelSeriesIndex(name),
      total: modelTotals.get(name) ?? 0,
      values: perDayMaps.map((m) => m.get(name) ?? 0),
    }));

    // Ensure distinct palette indices across visible series when possible
    const usedColors = new Set<number>();
    for (const item of built) {
      let c = item.colorIdx;
      let tries = 0;
      while (usedColors.has(c) && tries < 12) {
        c = (c + 1) % 12;
        tries += 1;
      }
      item.colorIdx = c;
      usedColors.add(c);
    }

    if (hasOther) {
      const topSet = new Set(topNames);
      const values = perDayMaps.map((m) => {
        let sum = 0;
        for (const [k, v] of m.entries()) {
          if (!topSet.has(k)) sum += v;
        }
        return sum;
      });
      built.push({
        model: otherLabel,
        colorIdx: 11,
        total: values.reduce((a, b) => a + b, 0),
        values,
      });
    }

    const totals = daily.map((_, i) =>
      built.reduce((acc, s) => acc + (s.values[i] ?? 0), 0),
    );
    const maxVal = Math.max(0.0001, ...totals);
    return { series: built, dayTotals: totals, maxTotal: maxVal };
  }, [daily, metric, t]);

  const formatVal = (v: number): string =>
    metric === 'cost' ? formatUsd(v) : formatTokensCompact(v);

  const headlineTotal =
    metric === 'cost'
      ? formatUsd(totalKnownUsd)
      : formatTokensCompact(totalTokens);

  const tzLabel = timezone?.tzName
    ? timezone.tzName
    : t('usage.tz.local');

  const yTicks = [0, 0.25, 0.5, 0.75, 1];
  const count = daily.length;
  const stepX = count > 0 ? PLOT_W / count : PLOT_W;
  const barW = Math.max(6, Math.min(34, stepX * 0.64));
  const areaX = (idx: number): number =>
    count <= 1
      ? PAD_L + PLOT_W / 2
      : PAD_L + (idx / (count - 1)) * PLOT_W;
  const yCoord = (val: number): number =>
    PAD_T + PLOT_H - (val / maxTotal) * PLOT_H;

  // Precompute stacked area paths
  const areaPolygons = useMemo(() => {
    if (chartMode !== 'area' || count === 0) return [];
    const cumBottom = new Array<number>(count).fill(0);
    return series.map((s) => {
      const topPts: Array<[number, number]> = [];
      const botPts: Array<[number, number]> = [];
      for (let i = 0; i < count; i += 1) {
        const x = areaX(i);
        const bot = cumBottom[i]!;
        const top = bot + (s.values[i] ?? 0);
        cumBottom[i] = top;
        topPts.push([x, yCoord(top)]);
        botPts.push([x, yCoord(bot)]);
      }
      const lineStr = topPts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
      const areaD =
        count === 1
          ? ''
          : `M ${topPts.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join(' L ')} L ${botPts
              .slice()
              .reverse()
              .map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`)
              .join(' L ')} Z`;
      return { model: s.model, colorIdx: s.colorIdx, areaD, lineStr, topPts };
    });
  }, [chartMode, count, maxTotal, series]);

  const hoveredDay = hoveredIdx !== null ? days[hoveredIdx] ?? null : null;
  const hoveredBreakdown =
    hoveredIdx !== null
      ? series
          .map((s) => ({
            model: s.model === 'all' ? t('usage.chart.allModels') : s.model,
            colorIdx: s.colorIdx,
            value: s.values[hoveredIdx] ?? 0,
          }))
          .filter((item) => item.value > 0)
          .sort((a, b) => b.value - a.value)
      : [];

  return (
    <article
      className="canvas-card usage-chart-card usage-chart-card--wide"
      data-testid="usage-stacked-chart"
      data-chart-mode={chartMode}
      data-chart-metric={metric}
    >
      <header className="canvas-card__head">
        <div className="canvas-card__title-group">
          {chartMode === 'area' ? (
            <AreaChart size={14} aria-hidden="true" />
          ) : (
            <BarChart3 size={14} aria-hidden="true" />
          )}
          <h2 className="canvas-card__title">
            {t('usage.chart.distributionTitle', { total: headlineTotal })}
          </h2>
          <span className="canvas-chip" data-testid="usage-chart-tz">
            {tzLabel}
          </span>
        </div>

        <div className="usage-chart-controls">
          <div
            className="usage-segmented"
            role="group"
            aria-label={t('usage.chart.modeLabel')}
          >
            <button
              type="button"
              className={`usage-segmented__btn${chartMode === 'bar' ? ' is-active' : ''}`}
              data-chart-mode-btn="bar"
              aria-pressed={chartMode === 'bar'}
              onClick={() => setChartMode('bar')}
            >
              {t('usage.chart.modeBar')}
            </button>
            <button
              type="button"
              className={`usage-segmented__btn${chartMode === 'area' ? ' is-active' : ''}`}
              data-chart-mode-btn="area"
              aria-pressed={chartMode === 'area'}
              onClick={() => setChartMode('area')}
            >
              {t('usage.chart.modeArea')}
            </button>
          </div>

          <div
            className="usage-segmented"
            role="group"
            aria-label={t('usage.chart.metricLabel')}
          >
            <button
              type="button"
              className={`usage-segmented__btn${metric === 'cost' ? ' is-active' : ''}`}
              aria-pressed={metric === 'cost'}
              onClick={() => setMetric('cost')}
            >
              {t('usage.chart.metricCost')}
            </button>
            <button
              type="button"
              className={`usage-segmented__btn${metric === 'tokens' ? ' is-active' : ''}`}
              aria-pressed={metric === 'tokens'}
              onClick={() => setMetric('tokens')}
            >
              {t('usage.chart.metricTokens')}
            </button>
          </div>
        </div>
      </header>

      {count === 0 ? (
        <p className="canvas-note">{t('usage.chart.dailyEmpty')}</p>
      ) : (
        <div
          className="usage-stacked-wrap"
          onMouseLeave={() => setHoveredIdx(null)}
        >
          <svg
            className="usage-stacked-svg"
            viewBox={`0 0 ${SVG_W} ${SVG_H}`}
            role="img"
            aria-label={t('usage.chart.distributionTitle', { total: headlineTotal })}
          >
            {yTicks.map((ratio) => {
              const y = PAD_T + PLOT_H * (1 - ratio);
              const tickVal = maxTotal * ratio;
              return (
                <g key={ratio}>
                  <line
                    className="usage-grid-line"
                    x1={PAD_L}
                    x2={SVG_W - PAD_R}
                    y1={y}
                    y2={y}
                  />
                  <text
                    className="usage-axis-text"
                    x={PAD_L - 6}
                    y={y + 3}
                    textAnchor="end"
                  >
                    {ratio === 0 ? '0' : formatVal(tickVal)}
                  </text>
                </g>
              );
            })}

            {chartMode === 'bar'
              ? days.map((day, idx) => {
                  const cx = PAD_L + idx * stepX + (stepX - barW) / 2;
                  let acc = 0;
                  const activeSlices = series
                    .map((s) => ({
                      model: s.model,
                      colorIdx: s.colorIdx,
                      val: s.values[idx] ?? 0,
                    }))
                    .filter((item) => item.val > 0);
                  return (
                    <g
                      key={day}
                      className={`usage-day-col${hoveredIdx === idx ? ' is-hovered' : ''}`}
                      onMouseEnter={() => setHoveredIdx(idx)}
                    >
                      <rect
                        className="usage-day-hit"
                        x={PAD_L + idx * stepX}
                        y={PAD_T}
                        width={stepX}
                        height={PLOT_H}
                      />
                      {activeSlices.map((slice, sIdx) => {
                        const yBot = yCoord(acc);
                        acc += slice.val;
                        const yTop = yCoord(acc);
                        const h = Math.max(1.5, yBot - yTop);
                        const isTop = sIdx === activeSlices.length - 1;
                        return (
                          <rect
                            key={slice.model}
                            className={`usage-series-fill--${slice.colorIdx}`}
                            x={cx}
                            y={yTop}
                            width={barW}
                            height={h}
                            rx={isTop ? 2.5 : 0}
                          >
                            <title>{`${day} · ${slice.model}: ${
                              metric === 'cost'
                                ? formatUsd(slice.val)
                                : `${formatTokensFull(slice.val)} tokens`
                            }`}</title>
                          </rect>
                        );
                      })}
                    </g>
                  );
                })
              : (
                <>
                  {areaPolygons.map((poly) => (
                    <g key={poly.model}>
                      {poly.areaD ? (
                        <path
                          className={`usage-series-area usage-series-fill--${poly.colorIdx}`}
                          d={poly.areaD}
                        />
                      ) : null}
                      {count > 1 ? (
                        <polyline
                          className={`usage-series-line usage-series-stroke--${poly.colorIdx}`}
                          points={poly.lineStr}
                        />
                      ) : (
                        <circle
                          className={`usage-series-fill--${poly.colorIdx}`}
                          cx={poly.topPts[0]?.[0] ?? PAD_L}
                          cy={poly.topPts[0]?.[1] ?? PAD_T}
                          r={4}
                        />
                      )}
                    </g>
                  ))}
                  {days.map((day, idx) => (
                    <rect
                      key={day}
                      className="usage-day-hit"
                      x={count === 1 ? PAD_L : areaX(idx) - PLOT_W / Math.max(2, count * 2)}
                      y={PAD_T}
                      width={count === 1 ? PLOT_W : PLOT_W / Math.max(1, count - 1)}
                      height={PLOT_H}
                      onMouseEnter={() => setHoveredIdx(idx)}
                    />
                  ))}
                </>
              )}

            {days.map((day, idx) => {
              const showTick =
                count <= 7 ||
                idx === 0 ||
                idx === count - 1 ||
                idx % Math.ceil(count / 6) === 0;
              if (!showTick) return null;
              const tx =
                chartMode === 'area'
                  ? areaX(idx)
                  : PAD_L + idx * stepX + stepX / 2;
              return (
                <text
                  key={`x-${day}`}
                  className="usage-axis-text"
                  x={tx}
                  y={SVG_H - 6}
                  textAnchor="middle"
                >
                  {shortDayLabel(day)}
                </text>
              );
            })}
          </svg>

          {hoveredIdx !== null && hoveredDay ? (
            <div className="usage-chart-tooltip" data-testid="usage-chart-tooltip">
              <div className="usage-chart-tooltip__head">
                <strong>{hoveredDay}</strong>
                <span>{formatVal(dayTotals[hoveredIdx] ?? 0)}</span>
              </div>
              {hoveredBreakdown.slice(0, 6).map((item) => (
                <div key={item.model} className="usage-chart-tooltip__row">
                  <span className="usage-chart-tooltip__name">
                    <i className={`usage-legend-dot usage-series-bg--${item.colorIdx}`} />
                    <span>{item.model}</span>
                  </span>
                  <span>{formatVal(item.value)}</span>
                </div>
              ))}
            </div>
          ) : null}

          <div className="usage-chart-legend" data-testid="usage-chart-legend">
            {series.map((s) => (
              <div key={s.model} className="usage-legend-item">
                <i className={`usage-legend-dot usage-series-bg--${s.colorIdx}`} />
                <span className="usage-legend-item__name" title={s.model}>
                  {s.model === 'all' ? t('usage.chart.allModels') : s.model}
                </span>
                <span className="usage-legend-item__val">{formatVal(s.total)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </article>
  );
}
