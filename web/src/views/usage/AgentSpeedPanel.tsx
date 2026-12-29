import { useEffect, useId, useState } from 'react';
import { Activity, AlertTriangle, RefreshCw, Zap } from 'lucide-react';
import type { UsageSpeedBucket, UsageSpeedSnapshot, UsageTpsMode } from '../../lib/api';
import { buildSpeedSparklineGeometry } from '../../components/AgentSpeedPill';
import { useT } from '../../i18n/store';
import {
  formatSpeedTps,
  formatTtftMs,
  loadUsageSpeedPrefs,
  saveUsageSpeedPrefs,
  selectSpeedForPrefs,
  subscribeUsageSpeedPrefs,
} from '../../lib/usageSpeedPrefs';
import { AgentSpeedSessionList } from './AgentSpeedSessionList';
import { useAgentSpeedStream } from './useAgentSpeedStream';
import { formatTokensCompact } from './usageFormat';

const SPARK_W = 360;
const SPARK_H = 64;
const SPARK_BARS = 12;

export interface AgentSpeedPanelProps {
  /** Optional preloaded snapshot for deterministic SSR / unit tests. */
  initialSpeed?: UsageSpeedSnapshot | null;
  autoLoad?: boolean;
}

function emptySparkline(): UsageSpeedBucket[] {
  return Array.from({ length: SPARK_BARS }, (_, i) => ({ ts: i, tps: 0, tokens: 0, concurrency: 0 }));
}

/**
 * Cross-host real-time concurrency & dual-mode TPS panel inside
 * UsageAnalyticsView. Covers Codex, Claude Code, and AGY streams.
 */
export function AgentSpeedPanel({ initialSpeed = null, autoLoad = true }: AgentSpeedPanelProps) {
  const { t } = useT();
  const gradientId = `speed-panel-grad-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const [prefs, setPrefs] = useState(() => loadUsageSpeedPrefs());
  useEffect(() => subscribeUsageSpeedPrefs(setPrefs), []);
  const { speed, refreshing, manualRefresh } = useAgentSpeedStream({
    initialSpeed,
    autoLoad,
    refreshSec: prefs.refreshSec,
  });

  const view = selectSpeedForPrefs(speed, prefs);
  const {
    tpsMode,
    concurrency,
    displayTps,
    peakTps,
    avgTps,
    tokens60s,
    ttftMs,
    byHost,
    activeSessions,
    finishedHostNames,
    hostBreakdownLabel,
  } = view;
  const isActive = concurrency > 0;
  const isDecaying = !isActive && displayTps > 0;
  const slowdown = Boolean(speed?.slowdownDetected) && isActive;
  const sparkline = speed && speed.sparkline.length > 0 ? speed.sparkline : emptySparkline();
  const sparkMax = Math.max(1, ...sparkline.map((b) => b.tps));
  const hasTraffic = isActive || isDecaying || byHost.length > 0 || activeSessions.length > 0;
  const ttftLabel = formatTtftMs(ttftMs);

  const setTpsMode = (nextMode: UsageTpsMode) => {
    setPrefs(saveUsageSpeedPrefs({ ...prefs, tpsMode: nextMode }));
  };

  if (!prefs.enabled || prefs.position === 'hidden' || prefs.position === 'pill') {
    return null;
  }

  return (
    <section
      className={`canvas-card agent-speed-panel${isActive ? ' is-active' : ''}${slowdown ? ' is-slowdown' : ''}`}
      data-testid="agent-speed-panel"
      data-speed-active={isActive ? 'true' : 'false'}
      data-speed-mode={isActive ? (displayTps > 0 ? 'streaming' : 'thinking') : isDecaying ? 'decaying' : 'idle'}
      data-tps-mode={tpsMode}
      data-speed-slowdown={slowdown ? 'true' : 'false'}
      aria-label={t('usage.speed.panelTitle')}
    >
      <header className="agent-speed-panel__head">
        <div className="agent-speed-panel__title-wrap">
          <div className="agent-speed-panel__title">
            <Zap size={14} aria-hidden="true" className="agent-speed-panel__icon" />
            <h2 className="canvas-card__title">{t('usage.speed.panelTitle')}</h2>
            {slowdown ? (
              <span className="canvas-chip canvas-chip--warn" data-testid="agent-speed-panel-slowdown">
                <AlertTriangle size={11} aria-hidden="true" />
                <span>{t('usage.speed.slowdown')}</span>
              </span>
            ) : isActive ? (
              <span className="canvas-chip canvas-chip--ok agent-speed-panel__live-chip" data-testid="agent-speed-panel-status">
                <span className="agent-speed-pill__dot is-active" aria-hidden="true" />
                <span>{displayTps > 0 ? t('usage.speed.pillActive', { count: concurrency, tps: formatSpeedTps(displayTps) }) : t('usage.speed.pillThinking', { count: concurrency })}</span>
              </span>
            ) : isDecaying ? (
              <span className="canvas-chip canvas-chip--ok" data-testid="agent-speed-panel-status">
                <span>
                  {finishedHostNames.length > 0
                    ? t('usage.speed.recentlyFinishedHostChip', { host: finishedHostNames.join(' / ') })
                    : t('usage.speed.recentlyFinishedChip')}
                </span>
              </span>
            ) : (
              <span className="canvas-chip" data-testid="agent-speed-panel-status">
                {t('usage.speed.standbyChip')}
              </span>
            )}
          </div>
          <p className="agent-speed-panel__subtitle">{t('usage.speed.panelSubtitle')}</p>
        </div>

        <div className="canvas-card__actions">
          <div
            className="usage-segmented"
            role="group"
            aria-label={t('usage.speed.tpsModeLabel')}
            data-testid="agent-speed-tps-mode-toggle"
          >
            <button
              type="button"
              className={`usage-segmented__btn${tpsMode === 'end_to_end' ? ' is-active' : ''}`}
              aria-pressed={tpsMode === 'end_to_end'}
              data-tps-mode="end_to_end"
              onClick={() => setTpsMode('end_to_end')}
            >
              {t('usage.speed.tpsModeEndToEnd')}
            </button>
            <button
              type="button"
              className={`usage-segmented__btn${tpsMode === 'post_ttft' ? ' is-active' : ''}`}
              aria-pressed={tpsMode === 'post_ttft'}
              data-tps-mode="post_ttft"
              onClick={() => setTpsMode('post_ttft')}
            >
              {t('usage.speed.tpsModePostTtft')}
            </button>
          </div>
          <button
            type="button"
            className="button button--small button--ghost"
            aria-label={t('usage.action.refresh')}
            disabled={refreshing}
            onClick={() => void manualRefresh()}
          >
            <RefreshCw size={12} aria-hidden="true" />
            <span>{t('usage.action.refresh')}</span>
          </button>
        </div>
      </header>

      <div className="agent-speed-panel__body">
        <div className="agent-speed-panel__stats">
          {prefs.metrics.concurrency ? <div className="agent-speed-panel__stat">
            <span className="agent-speed-metric__label">{t('usage.speed.concurrencyLabel')}</span>
            <span className="agent-speed-panel__val">{concurrency}</span>
          </div> : null}
          {prefs.metrics.tps ? <div className="agent-speed-panel__stat">
            <span className="agent-speed-metric__label">
              {tpsMode === 'post_ttft' ? t('usage.speed.tpsModePostTtft') : t('usage.speed.tpsModeEndToEnd')}
            </span>
            <span className="agent-speed-panel__val">{`${formatSpeedTps(displayTps)} tok/s`}</span>
            {hostBreakdownLabel || ttftLabel ? (
              <span className="agent-speed-panel__sub" data-testid="agent-speed-tps-hosts">
                {[hostBreakdownLabel, ttftLabel ? t('usage.speed.ttftLabel', { ms: ttftLabel }) : '']
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            ) : null}
          </div> : null}
          {prefs.metrics.peakTps ? <div className="agent-speed-panel__stat">
            <span className="agent-speed-metric__label">{t('usage.speed.peakTps')}</span>
            <span className="agent-speed-panel__val">{`${formatSpeedTps(peakTps)} tok/s`}</span>
          </div> : null}
          {prefs.metrics.tokenRate ? <div className="agent-speed-panel__stat">
            <span className="agent-speed-metric__label">{t('usage.speed.tokens60s')}</span>
            <span className="agent-speed-panel__val">{formatTokensCompact(tokens60s)}</span>
            <span className="agent-speed-panel__sub">{t('usage.speed.avgTps', { tps: formatSpeedTps(avgTps) })}</span>
          </div> : null}
          {prefs.metrics.quotaBurn ? (
            <div className="agent-speed-panel__stat" data-testid="agent-speed-quota-burn">
              <span className="agent-speed-metric__label">
                {t('usage.settings.speedMetricQuotaBurn')}
              </span>
              <span className="agent-speed-panel__val">
                {t('usage.speed.quotaBurnUnsupported')}
              </span>
            </div>
          ) : null}
        </div>

        <div className="agent-speed-panel__wave">
          <div className="agent-speed-panel__wave-head">
            <div className="agent-speed-section__title">
              <Activity size={11} aria-hidden="true" />
              <span>{t('usage.speed.waveformTitle')}</span>
            </div>
            <span className="agent-speed-panel__wave-peak">{`${formatSpeedTps(sparkMax)} tok/s`}</span>
          </div>
          <svg
            className="agent-speed-panel__svg agent-speed-spark__svg"
            viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
            role="img"
            aria-label={t('usage.speed.sparklineLabel')}
            data-testid="agent-speed-panel-sparkline"
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--accent-cyan)" stopOpacity="0.28" />
                <stop offset="100%" stopColor="var(--accent-cyan)" stopOpacity="0.02" />
              </linearGradient>
            </defs>
            <line className="usage-grid-line" x1={0} x2={SPARK_W} y1={16} y2={16} />
            <line className="usage-grid-line" x1={0} x2={SPARK_W} y1={38} y2={38} />
            <line className="usage-axis-base" x1={0} x2={SPARK_W} y1={60} y2={60} />
            {(() => {
              const series = sparkline.slice(-SPARK_BARS);
              const geom = buildSpeedSparklineGeometry(series, sparkMax, {
                width: SPARK_W,
                height: SPARK_H,
                padX: 6,
                topY: 8,
                bottomY: 60,
              });
              const sliceW = SPARK_W / Math.max(1, series.length);
              return (
                <>
                  <path
                    className="agent-speed-spark__area"
                    d={geom.areaPath}
                    fill={`url(#${gradientId})`}
                  />
                  <path
                    className="agent-speed-spark__line"
                    d={geom.linePath}
                    fill="none"
                  />
                  {geom.latest ? (
                    <circle
                      className={`agent-speed-spark__dot${geom.latest.tps > 0 ? ' is-lit' : ''}`}
                      cx={geom.latest.x}
                      cy={geom.latest.y}
                      r={3}
                    />
                  ) : null}
                  {series.map((bucket, idx) => (
                    <rect
                      key={`${bucket.ts}-${idx}`}
                      className="agent-speed-spark__hit"
                      x={idx * sliceW}
                      y={0}
                      width={sliceW}
                      height={SPARK_H}
                    >
                      <title>{`${formatSpeedTps(bucket.tps)} tok/s · ${t('usage.speed.hostConcurrency', { count: bucket.concurrency })}`}</title>
                    </rect>
                  ))}
                </>
              );
            })()}
          </svg>
        </div>
      </div>

      {hasTraffic ? (
        <AgentSpeedSessionList byHost={byHost} activeSessions={activeSessions} tpsMode={tpsMode} />
      ) : (
        <div className="agent-speed-panel__standby" data-testid="agent-speed-panel-standby">
          <span className="agent-speed-pill__dot" aria-hidden="true" />
          <span>{t('usage.speed.standbyDetail')}</span>
        </div>
      )}
    </section>
  );
}
