import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, AlertTriangle, RefreshCw, Server, Zap } from 'lucide-react';
import { api, type UsageSpeedBucket, type UsageSpeedSnapshot } from '../../lib/api';
import { useT } from '../../i18n/store';
import { loadUsageSpeedPrefs, subscribeUsageSpeedPrefs } from '../../lib/usageSpeedPrefs';
import { formatTokensCompact, providerBadgeClass, providerDisplayName } from './usageFormat';

const IDLE_POLL_MS = 15_000;
const SPARK_W = 360;
const SPARK_H = 64;
const SPARK_BARS = 12;

export interface AgentSpeedPanelProps {
  /** Optional preloaded snapshot for deterministic SSR / unit tests. */
  initialSpeed?: UsageSpeedSnapshot | null;
  autoLoad?: boolean;
}

function formatTps(tps: number): string {
  if (!Number.isFinite(tps) || tps <= 0) return '0';
  return tps >= 100 ? String(Math.round(tps)) : tps.toFixed(1);
}

function shortSessionId(sessionId: string): string {
  const clean = sessionId.replace(/^(?:claude:|agy:)/, '');
  return clean.length > 16 ? `${clean.slice(0, 8)}…${clean.slice(-4)}` : clean;
}

function emptySparkline(): UsageSpeedBucket[] {
  return Array.from({ length: SPARK_BARS }, (_, i) => ({ ts: i, tps: 0, tokens: 0, concurrency: 0 }));
}

/**
 * Wave 11 (#128 / #10): Explicit cross-host real-time concurrency & TPS panel
 * inside UsageAnalyticsView. Covers Codex, Claude Code, and AGY streams while
 * clearly displaying standby state (`0 并发 · 待命`) when idle.
 */
export function AgentSpeedPanel({ initialSpeed = null, autoLoad = true }: AgentSpeedPanelProps) {
  const { t } = useT();
  const [speed, setSpeed] = useState<UsageSpeedSnapshot | null>(initialSpeed);
  const [refreshing, setRefreshing] = useState(false);
  const [prefs, setPrefs] = useState(() => loadUsageSpeedPrefs());
  const activeRef = useRef((initialSpeed?.activeConcurrency ?? 0) > 0);
  activeRef.current = (speed?.activeConcurrency ?? 0) > 0;

  useEffect(() => subscribeUsageSpeedPrefs(setPrefs), []);

  const fetchSpeed = useCallback(async (signal?: AbortSignal) => {
    try {
      setSpeed(await api.usageSpeed(signal ? { signal } : undefined));
    } catch {
      /* keep last known snapshot silently */
    }
  }, []);

  useEffect(() => {
    if (!autoLoad) return;
    let cancelled = false;
    let timer: number | null = null;
    let controller: AbortController | null = null;

    const schedule = () => {
      if (cancelled || document.hidden) return;
      timer = window.setTimeout(
        () => void run(),
        activeRef.current ? prefs.refreshSec * 1_000 : IDLE_POLL_MS,
      );
    };
    const run = async () => {
      if (cancelled || document.hidden) return;
      controller?.abort();
      controller = new AbortController();
      await fetchSpeed(controller.signal);
      schedule();
    };
    const onVisibility = () => {
      if (document.hidden) {
        if (timer !== null) { window.clearTimeout(timer); timer = null; }
        return;
      }
      void run();
    };

    const onFocus = () => { if (!document.hidden) void run(); };

    void run();
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      controller?.abort();
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [autoLoad, fetchSpeed, prefs.refreshSec]);

  const handleManualRefresh = async () => {
    setRefreshing(true);
    try {
      await fetchSpeed();
    } finally {
      setRefreshing(false);
    }
  };

  const concurrency = speed?.activeConcurrency ?? 0;
  const currentTps = speed?.currentTps ?? 0;
  const peakTps = speed?.peakTps60s ?? 0;
  const avgTps = speed?.avgTps60s ?? 0;
  const tokens60s = (speed?.outputTokens60s ?? 0) > 0 ? speed?.outputTokens60s ?? 0 : speed?.totalTokens60s ?? 0;
  const isActive = concurrency > 0;
  const slowdown = Boolean(speed?.slowdownDetected);
  const sparkline = speed && speed.sparkline.length > 0 ? speed.sparkline : emptySparkline();
  const sparkMax = Math.max(1, ...sparkline.map((b) => b.tps));
  const byHost = (speed?.byHost ?? []).filter(
    (host) => prefs.hostIds.length === 0 || prefs.hostIds.includes(host.hostId),
  );
  const activeSessions = (speed?.activeSessions ?? []).filter(
    (session) => prefs.hostIds.length === 0 || prefs.hostIds.includes(session.hostId),
  );
  const hasTraffic = isActive || byHost.length > 0 || activeSessions.length > 0;

  if (!prefs.enabled || prefs.position === 'hidden' || prefs.position === 'pill') {
    return null;
  }

  return (
    <section
      className={`canvas-card agent-speed-panel${isActive ? ' is-active' : ''}${slowdown ? ' is-slowdown' : ''}`}
      data-testid="agent-speed-panel"
      data-speed-active={isActive ? 'true' : 'false'}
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
                <span>{currentTps > 0 ? t('usage.speed.pillActive', { count: concurrency, tps: formatTps(currentTps) }) : t('usage.speed.pillThinking', { count: concurrency })}</span>
              </span>
            ) : (
              <span className="canvas-chip" data-testid="agent-speed-panel-status">
                {t('usage.speed.standbyChip')}
              </span>
            )}
          </div>
          <p className="agent-speed-panel__subtitle">{t('usage.speed.panelSubtitle')}</p>
        </div>

        <button
          type="button"
          className="button button--small button--ghost"
          aria-label={t('usage.action.refresh')}
          disabled={refreshing}
          onClick={() => void handleManualRefresh()}
        >
          <RefreshCw size={12} aria-hidden="true" />
          <span>{t('usage.action.refresh')}</span>
        </button>
      </header>

      <div className="agent-speed-panel__body">
        <div className="agent-speed-panel__stats">
          {prefs.metrics.concurrency ? <div className="agent-speed-panel__stat">
            <span className="agent-speed-metric__label">{t('usage.speed.concurrencyLabel')}</span>
            <span className="agent-speed-panel__val">{concurrency}</span>
          </div> : null}
          {prefs.metrics.tps ? <div className="agent-speed-panel__stat">
            <span className="agent-speed-metric__label">{t('usage.speed.currentTps')}</span>
            <span className="agent-speed-panel__val">{`${formatTps(currentTps)} tok/s`}</span>
          </div> : null}
          {prefs.metrics.peakTps ? <div className="agent-speed-panel__stat">
            <span className="agent-speed-metric__label">{t('usage.speed.peakTps')}</span>
            <span className="agent-speed-panel__val">{`${formatTps(peakTps)} tok/s`}</span>
          </div> : null}
          {prefs.metrics.tokenRate ? <div className="agent-speed-panel__stat">
            <span className="agent-speed-metric__label">{t('usage.speed.tokens60s')}</span>
            <span className="agent-speed-panel__val">{formatTokensCompact(tokens60s)}</span>
            <span className="agent-speed-panel__sub">{t('usage.speed.avgTps', { tps: formatTps(avgTps) })}</span>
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
          <div className="agent-speed-section__title">
            <Activity size={11} aria-hidden="true" />
            <span>{t('usage.speed.waveformTitle')}</span>
          </div>
          <svg
            className="agent-speed-panel__svg"
            viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
            role="img"
            aria-label={t('usage.speed.sparklineLabel')}
            data-testid="agent-speed-panel-sparkline"
          >
            <line className="usage-grid-line" x1={0} x2={SPARK_W} y1={16} y2={16} />
            <line className="usage-grid-line" x1={0} x2={SPARK_W} y1={38} y2={38} />
            <line className="usage-axis-base" x1={0} x2={SPARK_W} y1={60} y2={60} />
            {sparkline.slice(-SPARK_BARS).map((bucket, idx) => {
              const barH = bucket.tps > 0 ? Math.max(6, Math.round((bucket.tps / sparkMax) * 52)) : 4;
              return (
                <rect
                  key={`${bucket.ts}-${idx}`}
                  className={`agent-speed-spark__bar${bucket.tps > 0 ? ' is-lit' : ''}`}
                  x={idx * 30 + 4}
                  y={60 - barH}
                  width={22}
                  height={barH}
                  rx={3}
                >
                  <title>{`${formatTps(bucket.tps)} tok/s · ${t('usage.speed.hostConcurrency', { count: bucket.concurrency })}`}</title>
                </rect>
              );
            })}
          </svg>
        </div>
      </div>

      {hasTraffic ? (
        <div className="agent-speed-panel__lists">
          <div className="agent-speed-panel__list-box">
            <div className="agent-speed-section__title">{t('usage.speed.byHost')}</div>
            {byHost.length === 0 ? (
              <p className="agent-speed-empty">{t('usage.speed.noActiveHosts')}</p>
            ) : (
              <ul className="agent-speed-list">
                {byHost.map((host) => (
                  <li key={host.hostId} className="agent-speed-row">
                    <span className="agent-speed-row__name">
                      <Server size={12} aria-hidden="true" />
                      <span>{host.hostName}</span>
                      {host.providers.map((prov) => (
                        <span key={prov} className={providerBadgeClass(prov)}>
                          {providerDisplayName(prov)}
                        </span>
                      ))}
                    </span>
                    <span className="agent-speed-row__meta">
                      {`${t('usage.speed.hostConcurrency', { count: host.activeConcurrency })} · ${formatTps(host.currentTps)} tok/s`}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="agent-speed-panel__list-box">
            <div className="agent-speed-section__title">{t('usage.speed.activeSessions')}</div>
            {activeSessions.length === 0 ? (
              <p className="agent-speed-empty">{t('usage.speed.idleHint')}</p>
            ) : (
              <ul className="agent-speed-list">
                {activeSessions.slice(0, 6).map((sess) => (
                  <li key={`${sess.hostId}:${sess.provider}:${sess.sessionId}`} className="agent-speed-row">
                    <span className="agent-speed-row__name">
                      <span className={providerBadgeClass(sess.provider)}>{providerDisplayName(sess.provider)}</span>
                      <span className="agent-speed-row__model" title={sess.model || sess.sessionId}>
                        {sess.model || shortSessionId(sess.sessionId)}
                      </span>
                      <span className="canvas-chip">
                        {sess.active ? t('usage.speed.sessionActive') : t('usage.speed.sessionRecent')}
                      </span>
                    </span>
                    <span className="agent-speed-row__meta">{sess.active && sess.currentTps <= 0 ? t('usage.speed.sessionThinking') : `${formatTps(sess.currentTps)} tok/s`}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : (
        <div className="agent-speed-panel__standby" data-testid="agent-speed-panel-standby">
          <span className="agent-speed-pill__dot" aria-hidden="true" />
          <span>{t('usage.speed.standbyDetail')}</span>
        </div>
      )}
    </section>
  );
}
