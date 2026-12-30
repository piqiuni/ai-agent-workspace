import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Activity, Server, Zap } from 'lucide-react';
import { api, type UsageOverviewResponse, type UsageSpeedBucket, type UsageSpeedSnapshot } from '../lib/api';
import '../i18n/uxOverhaulCatalogs';
import { hasAnyActiveOptimisticSend, SEND_ACTIVITY_EVENT } from '../lib/optimisticSend';
import type { StreamPhase } from '../lib/sse';
import {
  publishSharedSpeedSnapshot,
  subscribeSharedSpeedStream,
} from '../lib/usageSpeedStream';
import { useT } from '../i18n/store';
import {
  formatSpeedTps,
  loadUsageSpeedPrefs,
  pickModeTps,
  saveUsageSpeedPrefs,
  selectSpeedForPrefs,
  subscribeUsageSpeedPrefs,
} from '../lib/usageSpeedPrefs';
import '../i18n/usageCatalogs';
import {
  formatTokensCompact,
  providerBadgeClass,
  providerDisplayName,
} from '../views/usage/usageFormat';
import { scheduleStartupUsageSync } from '../views/usage/usageAutoSync';

const IDLE_POLL_MS = 30_000;
const SPARK_W = 280;
const SPARK_H = 32;
const SPARK_PAD_X = 6;
const SPARK_TOP_Y = 4;
const SPARK_BOTTOM_Y = 28;

export interface SparklinePoint {
  x: number;
  y: number;
  tps: number;
  ts: number;
}

export interface SparklineGeometry {
  points: SparklinePoint[];
  linePath: string;
  areaPath: string;
  latest: SparklinePoint | null;
}

export interface SparklineDimensions {
  width?: number;
  height?: number;
  padX?: number;
  topY?: number;
  bottomY?: number;
}

function clampSparkY(value: number, topY = SPARK_TOP_Y, bottomY = SPARK_BOTTOM_Y): number {
  return Math.max(topY, Math.min(bottomY, value));
}

function fmtCoord(value: number): string {
  return value.toFixed(1);
}

/**
 * Builds smooth, overshoot-free monotone-cubic SVG paths for the speed sparkline.
 */
export function buildSpeedSparklineGeometry(
  sparkline: readonly UsageSpeedBucket[],
  sparkMax: number,
  dims?: SparklineDimensions,
): SparklineGeometry {
  const width = dims?.width ?? SPARK_W;
  const padX = dims?.padX ?? SPARK_PAD_X;
  const topY = dims?.topY ?? SPARK_TOP_Y;
  const bottomY = dims?.bottomY ?? ((dims?.height ?? SPARK_H) - 4);
  if (sparkline.length === 0) {
    return { points: [], linePath: '', areaPath: '', latest: null };
  }
  const safeMax = Math.max(1, sparkMax);
  const spanX = width - padX * 2;
  const spanY = bottomY - topY;
  const points: SparklinePoint[] = sparkline.map((bucket, idx) => {
    const x = sparkline.length === 1
      ? width / 2
      : padX + (idx / (sparkline.length - 1)) * spanX;
    const ratio = Math.max(0, Math.min(1, bucket.tps / safeMax));
    const y = bottomY - ratio * spanY;
    return { x, y, tps: bucket.tps, ts: bucket.ts };
  });
  const latest = points[points.length - 1] ?? null;
  if (points.length === 1) {
    const p = points[0]!;
    const leftX = Math.max(padX, p.x - 16);
    const rightX = Math.min(width - padX, p.x + 16);
    const linePath = `M ${fmtCoord(leftX)} ${fmtCoord(p.y)} L ${fmtCoord(rightX)} ${fmtCoord(p.y)}`;
    const areaPath = `${linePath} L ${fmtCoord(rightX)} ${fmtCoord(bottomY)} L ${fmtCoord(leftX)} ${fmtCoord(bottomY)} Z`;
    return { points, linePath, areaPath, latest };
  }

  const n = points.length;
  const dx: number[] = [];
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const stepX = points[i + 1]!.x - points[i]!.x;
    dx.push(stepX);
    slopes.push((points[i + 1]!.y - points[i]!.y) / stepX);
  }
  const tangents: number[] = new Array(n).fill(0);
  tangents[0] = slopes[0]!;
  tangents[n - 1] = slopes[n - 2]!;
  for (let i = 1; i < n - 1; i += 1) {
    const prev = slopes[i - 1]!;
    const next = slopes[i]!;
    tangents[i] = prev * next <= 0 ? 0 : (prev + next) / 2;
  }
  for (let i = 0; i < n - 1; i += 1) {
    const d = slopes[i]!;
    if (d === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const a = tangents[i]! / d;
      const b = tangents[i + 1]! / d;
      const norm = a * a + b * b;
      if (norm > 9) {
        const tau = 3 / Math.sqrt(norm);
        tangents[i] = tau * a * d;
        tangents[i + 1] = tau * b * d;
      }
    }
  }

  let linePath = `M ${fmtCoord(points[0]!.x)} ${fmtCoord(points[0]!.y)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[i]!;
    const p1 = points[i + 1]!;
    const third = dx[i]! / 3;
    const cp1x = p0.x + third;
    const cp1y = clampSparkY(p0.y + tangents[i]! * third, topY, bottomY);
    const cp2x = p1.x - third;
    const cp2y = clampSparkY(p1.y - tangents[i + 1]! * third, topY, bottomY);
    linePath += ` C ${fmtCoord(cp1x)} ${fmtCoord(cp1y)}, ${fmtCoord(cp2x)} ${fmtCoord(cp2y)}, ${fmtCoord(p1.x)} ${fmtCoord(p1.y)}`;
  }
  const areaPath = `${linePath} L ${fmtCoord(points[n - 1]!.x)} ${fmtCoord(bottomY)} L ${fmtCoord(points[0]!.x)} ${fmtCoord(bottomY)} Z`;
  return { points, linePath, areaPath, latest };
}

export interface AgentSpeedPillProps {
  /** Optional fixture for deterministic SSR / unit tests. */
  initialSpeed?: UsageSpeedSnapshot | null;
  initialOpen?: boolean;
  autoLoad?: boolean;
}

function shortSessionId(sessionId: string): string {
  const clean = sessionId.replace(/^(?:claude:|agy:)/, '');
  return clean.length > 14 ? `${clean.slice(0, 8)}…${clean.slice(-4)}` : clean;
}

/**
 * Wave 10A (#1): Ultra-lightweight cross-host concurrency & real-time TPS pill
 * mounted in WorkspaceHeader. Idle overhead is near-zero (30s quiet check,
 * paused when tab hidden; 3s refresh only while streams are active or popover open).
 */
export function AgentSpeedPill({
  initialSpeed = null,
  initialOpen = false,
  autoLoad = true,
}: AgentSpeedPillProps) {
  const { t } = useT();
  const gradientId = `speed-spark-grad-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const [speed, setSpeed] = useState<UsageSpeedSnapshot | null>(initialSpeed);
  const [todayUsage, setTodayUsage] = useState<UsageOverviewResponse['totals'] | null>(null);
  const todayFetchedAtRef = useRef(0);
  const [sendingActive, setSendingActive] = useState(false);
  const [open, setOpen] = useState(initialOpen);
  const [prefs, setPrefs] = useState(() => loadUsageSpeedPrefs());
  const rootRef = useRef<HTMLDivElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const activeRef = useRef((initialSpeed?.activeConcurrency ?? 0) > 0);
  activeRef.current = (speed?.activeConcurrency ?? 0) > 0 || sendingActive;
  const prefsHydratedRef = useRef(false);

  useEffect(() => subscribeUsageSpeedPrefs(setPrefs), []);

  useEffect(() => {
    if (!autoLoad || prefsHydratedRef.current || typeof window === 'undefined') return;
    prefsHydratedRef.current = true;
    let active = true;
    void api
      .usageSettings()
      .then((res) => {
        if (!active || !res?.settings?.speedPanel) return;
        setPrefs(saveUsageSpeedPrefs(res.settings.speedPanel));
      })
      .catch(() => {
        /* keep localStorage defaults when offline or unauthenticated */
      });
    return () => {
      active = false;
    };
  }, [autoLoad]);

  const fetchTodayUsage = useCallback(async (force = false) => {
    const now = Date.now();
    if (!force && now - todayFetchedAtRef.current < 60_000) return;
    todayFetchedAtRef.current = now;
    try {
      const tzOffsetMinutes = -new Date().getTimezoneOffset();
      const res = await api.usageOverview({ range: 'today', tzOffsetMinutes });
      if (res?.totals) setTodayUsage(res.totals);
    } catch {
      /* silent fallback when unauthenticated or offline */
    }
  }, []);

  const fetchSpeed = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await api.usageSpeed(signal ? { signal } : undefined);
      setSpeed(next);
      publishSharedSpeedSnapshot(next);
    } catch {
      /* silent fallback when unauthenticated or offline */
    }
  }, []);

  const pillVisible = prefs.enabled && prefs.position !== 'hidden' && prefs.position !== 'usage';

  useEffect(() => {
    if (!autoLoad || !pillVisible || typeof window === 'undefined') return;
    const cancelStartup = scheduleStartupUsageSync();
    let cancelled = false;
    let timer: number | null = null;
    let controller: AbortController | null = null;
    let unsubscribeStream: (() => void) | null = null;
    let streamPhase: StreamPhase = 'stopped';

    const shouldHoldStream = () => !cancelled && !document.hidden;

    const stopPoll = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const schedule = () => {
      stopPoll();
      if (cancelled || document.hidden || streamPhase === 'live') return;
      const delay =
        openRef.current || activeRef.current
          ? Math.max(1_500, prefs.refreshSec * 500)
          : IDLE_POLL_MS;
      timer = window.setTimeout(() => {
        void run();
      }, delay);
    };

    const run = async () => {
      if (cancelled || document.hidden) return;
      controller?.abort();
      controller = new AbortController();
      await fetchSpeed(controller.signal);
      schedule();
    };

    const connectStream = () => {
      if (unsubscribeStream || !shouldHoldStream()) return;
      unsubscribeStream = subscribeSharedSpeedStream({
        onSnapshot: (next) => {
          if (cancelled) return;
          setSpeed(next);
          if (next.activeConcurrency > 0) setSendingActive(hasAnyActiveOptimisticSend());
        },
        onPhase: (phase) => {
          if (cancelled) return;
          streamPhase = phase;
          if (phase === 'live') stopPoll();
          else if (shouldHoldStream()) schedule();
        },
        onReconnect: () => {
          if (cancelled || document.hidden) return;
          void run();
        },
      });
    };

    const disconnectStream = () => {
      unsubscribeStream?.();
      unsubscribeStream = null;
      streamPhase = 'stopped';
    };

    const onSendActivity = (event: Event) => {
      const active = Boolean((event as CustomEvent<{ active?: boolean }> | undefined)?.detail?.active);
      setSendingActive(active || hasAnyActiveOptimisticSend());
      if (active) activeRef.current = true;
      void run();
    };

    const onFocus = () => {
      if (document.hidden) return;
      connectStream();
      // Always fetch fresh snapshot immediately on focus so active thinking/streaming
      // sessions never lag behind stale UI state.
      void run();
    };

    const onVisibility = () => {
      if (document.hidden) {
        disconnectStream();
        stopPoll();
        return;
      }
      connectStream();
      void run();
    };

    setSendingActive(hasAnyActiveOptimisticSend());
    if (shouldHoldStream()) {
      connectStream();
      void run();
      void fetchTodayUsage(true);
    }
    window.addEventListener(SEND_ACTIVITY_EVENT, onSendActivity);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      cancelStartup();
      disconnectStream();
      stopPoll();
      controller?.abort();
      window.removeEventListener(SEND_ACTIVITY_EVENT, onSendActivity);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [autoLoad, fetchSpeed, pillVisible, prefs.refreshSec]);

  useEffect(() => {
    if (!open || !autoLoad) return;
    void fetchSpeed();
    void fetchTodayUsage(false);
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [autoLoad, fetchSpeed, open]);

  const view = selectSpeedForPrefs(speed, prefs);
  const concurrency = Math.max(view.concurrency, sendingActive ? 1 : 0);
  const { tpsMode, displayTps, peakTps, tokens60s, byHost, activeSessions, activeHostNames, finishedHostNames } = view;
  const isActive = concurrency > 0;
  const isDecaying = !isActive && displayTps > 0;
  const sparkline = speed?.sparkline ?? [];
  const sparkMax = Math.max(1, ...sparkline.map((b) => b.tps));
  const todayTokens = todayUsage?.totalTokens ?? 0;
  const todayCompact = todayUsage ? formatTokensCompact(todayTokens) : null;
  const todayCachePct =
    todayUsage && typeof todayUsage.cacheHitRate === 'number' && Number.isFinite(todayUsage.cacheHitRate)
      ? `${Math.round(todayUsage.cacheHitRate * 100)}%`
      : null;
  const todayCostLabel =
    todayUsage && todayUsage.totalKnownCostUsd > 0
      ? `$${todayUsage.totalKnownCostUsd.toFixed(todayUsage.totalKnownCostUsd >= 10 ? 2 : 3)}`
      : null;

  if (!pillVisible) {
    return null;
  }

  const speedMode = isActive
    ? displayTps > 0
      ? 'streaming'
      : 'thinking'
    : isDecaying
      ? 'decaying'
      : 'idle';
  const pillHosts = isActive ? activeHostNames : isDecaying ? finishedHostNames : [];
  const pillHostBadge =
    pillHosts.length === 1
      ? pillHosts[0]!
      : pillHosts.length > 1
        ? t('usage.speed.hostCountBadge', { count: pillHosts.length })
        : null;
  const pillLabel =
    isActive
      ? displayTps > 0
        ? t('usage.speed.pillActive', {
            count: concurrency,
            tps: formatSpeedTps(displayTps),
          })
        : t('usage.speed.pillThinking', { count: concurrency })
      : isDecaying
        ? t('usage.speed.pillDecaying', { tps: formatSpeedTps(displayTps) })
        : t('usage.speed.pillIdle');

  return (
    <div
      ref={rootRef}
      className="agent-speed-root"
      data-tauri-drag-region="false"
    >
      <button
        type="button"
        className={`agent-speed-pill${isActive ? ' is-active' : ''}`}
        data-testid="agent-speed-pill"
        data-speed-active={isActive ? 'true' : 'false'}
        data-speed-mode={speedMode}
        data-tps-mode={tpsMode}
        data-speed-slowdown="false"
        aria-expanded={open}
        aria-label={t('usage.speed.title')}
        title={t('usage.speed.title')}
        onClick={() => setOpen((cur) => !cur)}
      >
        <span
          className={`agent-speed-pill__dot${isActive ? ' is-active' : ''}`}
          aria-hidden="true"
        />
        <Zap size={12} aria-hidden="true" className="agent-speed-pill__icon" />
        <span className="agent-speed-pill__text">{pillLabel}</span>
        {todayCompact ? (
          <>
            <span className="agent-speed-pill__sep" aria-hidden="true">·</span>
            <span className="agent-speed-pill__today" data-testid="agent-speed-pill-today">
              {t('usage.speed.pillTodayTokens', { tokens: todayCompact })}
            </span>
          </>
        ) : null}
        {pillHostBadge ? (
          <span className="canvas-chip" data-testid="agent-speed-pill-host">
            {pillHostBadge}
          </span>
        ) : null}
      </button>

      {open ? (
        <div
          className="agent-speed-popover"
          role="dialog"
          aria-label={t('usage.speed.title')}
          data-testid="agent-speed-popover"
        >
          <div className="agent-speed-popover__head">
            <span className="agent-speed-popover__title">
              <Activity size={13} aria-hidden="true" />
              <span>{t('usage.speed.title')}</span>
            </span>
            {isDecaying ? (
              <span className="canvas-chip canvas-chip--ok">
                {finishedHostNames.length > 0
                  ? t('usage.speed.recentlyFinishedHostChip', { host: finishedHostNames.join(' / ') })
                  : t('usage.speed.recentlyFinishedChip')}
              </span>
            ) : (
              <span className={`canvas-chip${isActive ? ' canvas-chip--ok' : ''}`}>
                {t('usage.speed.concurrencyChip', { count: concurrency })}
              </span>
            )}
          </div>

          <div className="agent-speed-metrics">
            {prefs.metrics.tps ? <div className="agent-speed-metric">
              <span className="agent-speed-metric__label">
                {tpsMode === 'post_ttft' ? t('usage.speed.tpsModePostTtft') : t('usage.speed.tpsModeEndToEnd')}
              </span>
              <span className="agent-speed-metric__val">{`${formatSpeedTps(displayTps)} tok/s`}</span>
            </div> : null}
            {prefs.metrics.peakTps ? <div className="agent-speed-metric">
              <span className="agent-speed-metric__label">{t('usage.speed.peakTps')}</span>
              <span className="agent-speed-metric__val">{`${formatSpeedTps(peakTps)} tok/s`}</span>
            </div> : null}
            {prefs.metrics.tokenRate ? <div className="agent-speed-metric">
              <span className="agent-speed-metric__label">{t('usage.speed.tokens60s')}</span>
              <span className="agent-speed-metric__val">{formatTokensCompact(tokens60s)}</span>
            </div> : null}
          </div>

          {sparkline.length > 0 ? (() => {
            const geom = buildSpeedSparklineGeometry(sparkline, sparkMax);
            const sliceW = SPARK_W / sparkline.length;
            return (
              <div className="agent-speed-spark">
                <svg
                  className="agent-speed-spark__svg"
                  viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
                  role="img"
                  aria-label={t('usage.speed.sparklineLabel')}
                >
                  <defs>
                    <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--accent-cyan)" stopOpacity="0.28" />
                      <stop offset="100%" stopColor="var(--accent-cyan)" stopOpacity="0.02" />
                    </linearGradient>
                  </defs>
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
                      r={2.5}
                    />
                  ) : null}
                  {sparkline.map((bucket, idx) => (
                    <rect
                      key={bucket.ts}
                      className="agent-speed-spark__hit"
                      x={idx * sliceW}
                      y={0}
                      width={sliceW}
                      height={SPARK_H}
                    >
                      <title>{`${formatSpeedTps(bucket.tps)} tok/s`}</title>
                    </rect>
                  ))}
                </svg>
              </div>
            );
          })() : null}

          {byHost.length > 0 ? (
            <div className="agent-speed-section">
              <div className="agent-speed-section__title">{t('usage.speed.byHost')}</div>
              <ul className="agent-speed-list">
                {byHost.map((host) => (
                  <li key={host.hostId} className="agent-speed-row">
                    <span className="agent-speed-row__name">
                      <Server size={11} aria-hidden="true" />
                      <span>{host.hostName}</span>
                    </span>
                    <span className="agent-speed-row__meta">
                      {`${host.activeConcurrency} · ${formatSpeedTps(pickModeTps(host, tpsMode))} tok/s`}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {activeSessions.length > 0 ? (
            <div className="agent-speed-section">
              <div className="agent-speed-section__title">{t('usage.speed.activeSessions')}</div>
              <ul className="agent-speed-list">
                {activeSessions.slice(0, 8).map((sess) => {
                  const sessTps = pickModeTps(sess, tpsMode);
                  return (
                    <li
                      key={`${sess.hostId}:${sess.provider}:${sess.sessionId}`}
                      className="agent-speed-row"
                    >
                      <span className="agent-speed-row__name">
                        <span className="canvas-chip" data-testid="agent-speed-popover-session-host">
                          {sess.hostName}
                        </span>
                        <span className={providerBadgeClass(sess.provider)}>
                          {providerDisplayName(sess.provider)}
                        </span>
                        <span className="agent-speed-row__model" title={sess.model || sess.sessionId}>
                          {sess.model || shortSessionId(sess.sessionId)}
                        </span>
                      </span>
                      <span className="agent-speed-row__meta">
                        {sess.active && sessTps <= 0
                          ? t('usage.speed.sessionThinking')
                          : `${formatSpeedTps(sessTps)} tok/s`}
                      </span>
                    </li>
                  );
                })}
              </ul>
              {activeSessions.length > 8 ? (
                <div className="agent-speed-row">
                  <span
                    className="canvas-chip"
                    data-testid="agent-speed-popover-overflow"
                  >
                    {t('usage.speed.overflowBadge', { count: activeSessions.length - 8 })}
                  </span>
                </div>
              ) : null}
            </div>
          ) : (
            <p className="agent-speed-empty">{t('usage.speed.idleHint')}</p>
          )}

          {todayUsage ? (
            <div className="agent-speed-today-card" data-testid="agent-speed-today-card">
              <div className="agent-speed-today-card__head">
                <span>{t('usage.speed.todayHeading')}</span>
                {todayCostLabel ? <span>{todayCostLabel}</span> : null}
              </div>
              <div className="agent-speed-today-grid">
                <div className="agent-speed-today-item">
                  <span className="agent-speed-today-item__label">{t('usage.speed.todayTotal')}</span>
                  <span className="agent-speed-today-item__val">{formatTokensCompact(todayUsage.totalTokens)}</span>
                </div>
                <div className="agent-speed-today-item">
                  <span className="agent-speed-today-item__label">{t('usage.speed.todayCache')}</span>
                  <span className="agent-speed-today-item__val">{todayCachePct ?? '—'}</span>
                </div>
                <div className="agent-speed-today-item">
                  <span className="agent-speed-today-item__label">{t('usage.speed.todayInput')}</span>
                  <span className="agent-speed-today-item__val">{formatTokensCompact(todayUsage.inputTokens)}</span>
                </div>
                <div className="agent-speed-today-item">
                  <span className="agent-speed-today-item__label">{t('usage.speed.todayOutput')}</span>
                  <span className="agent-speed-today-item__val">{formatTokensCompact(todayUsage.outputTokens)}</span>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
