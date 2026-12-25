import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, AlertTriangle, Server, Zap } from 'lucide-react';
import { api, type UsageSpeedSnapshot } from '../lib/api';
import { hasAnyActiveOptimisticSend, SEND_ACTIVITY_EVENT } from '../lib/optimisticSend';
import type { StreamPhase } from '../lib/sse';
import {
  publishSharedSpeedSnapshot,
  subscribeSharedSpeedStream,
} from '../lib/usageSpeedStream';
import { useT } from '../i18n/store';
import {
  loadUsageSpeedPrefs,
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
const BLUR_RELEASE_MS = 400;

export interface AgentSpeedPillProps {
  /** Optional fixture for deterministic SSR / unit tests. */
  initialSpeed?: UsageSpeedSnapshot | null;
  initialOpen?: boolean;
  autoLoad?: boolean;
}

function formatTps(tps: number): string {
  if (!Number.isFinite(tps) || tps <= 0) return '0';
  return tps >= 100 ? String(Math.round(tps)) : tps.toFixed(1);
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
  const [speed, setSpeed] = useState<UsageSpeedSnapshot | null>(initialSpeed);
  const [sendingActive, setSendingActive] = useState(false);
  const [open, setOpen] = useState(initialOpen);
  const [prefs, setPrefs] = useState(() => loadUsageSpeedPrefs());
  const rootRef = useRef<HTMLDivElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const activeRef = useRef((initialSpeed?.activeConcurrency ?? 0) > 0);
  activeRef.current = (speed?.activeConcurrency ?? 0) > 0 || sendingActive;

  useEffect(() => subscribeUsageSpeedPrefs(setPrefs), []);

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
    let blurTimer: number | null = null;
    let controller: AbortController | null = null;
    let unsubscribeStream: (() => void) | null = null;
    let streamPhase: StreamPhase = 'stopped';

    const shouldHoldStream = () =>
      !cancelled && !document.hidden && (document.hasFocus() || openRef.current);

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
      if (blurTimer !== null) {
        window.clearTimeout(blurTimer);
        blurTimer = null;
      }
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
      if (blurTimer !== null) {
        window.clearTimeout(blurTimer);
        blurTimer = null;
      }
      if (document.hidden) return;
      connectStream();
      // Always fetch fresh snapshot immediately on focus so active thinking/streaming
      // sessions never lag behind stale pre-blur UI state.
      void run();
    };

    const onBlur = () => {
      if (openRef.current || blurTimer !== null) return;
      // Release the persistent SSE slot quickly when another window (such as
      // Quick Window) takes focus so Chromium's HTTP/1.1 pool is never starved.
      blurTimer = window.setTimeout(() => {
        blurTimer = null;
        if (!document.hasFocus() && !openRef.current) {
          disconnectStream();
          stopPoll();
        }
      }, BLUR_RELEASE_MS);
    };

    const onVisibility = () => {
      if (document.hidden) {
        disconnectStream();
        stopPoll();
        return;
      }
      if (document.hasFocus() || openRef.current) {
        connectStream();
        void run();
      } else {
        // Even an unfocused visible window should reflect fresh concurrency immediately.
        void fetchSpeed();
      }
    };

    setSendingActive(hasAnyActiveOptimisticSend());
    if (shouldHoldStream()) {
      connectStream();
      void run();
    } else if (!document.hidden) {
      void fetchSpeed();
    }
    window.addEventListener(SEND_ACTIVITY_EVENT, onSendActivity);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      cancelStartup();
      disconnectStream();
      stopPoll();
      controller?.abort();
      window.removeEventListener(SEND_ACTIVITY_EVENT, onSendActivity);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [autoLoad, fetchSpeed, pillVisible, prefs.refreshSec]);

  useEffect(() => {
    if (!open || !autoLoad) return;
    void fetchSpeed();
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

  const concurrency = Math.max(speed?.activeConcurrency ?? 0, sendingActive ? 1 : 0);
  const currentTps = speed?.currentTps ?? 0;
  const peakTps = speed?.peakTps60s ?? 0;
  const isActive = concurrency > 0;
  const slowdown = Boolean(speed?.slowdownDetected);
  const sparkline = speed?.sparkline ?? [];
  const sparkMax = Math.max(1, ...sparkline.map((b) => b.tps));
  const byHost = (speed?.byHost ?? []).filter(
    (host) => prefs.hostIds.length === 0 || prefs.hostIds.includes(host.hostId),
  );
  const activeSessions = (speed?.activeSessions ?? []).filter(
    (session) => prefs.hostIds.length === 0 || prefs.hostIds.includes(session.hostId),
  );

  if (!pillVisible) {
    return null;
  }

  const speedMode = isActive ? (currentTps > 0 ? 'streaming' : 'thinking') : 'idle';
  const pillLabel = isActive
    ? currentTps > 0
      ? t('usage.speed.pillActive', {
          count: concurrency,
          tps: formatTps(currentTps),
        })
      : t('usage.speed.pillThinking', { count: concurrency })
    : t('usage.speed.pillIdle');

  return (
    <div
      ref={rootRef}
      className="agent-speed-root"
      data-tauri-drag-region="false"
    >
      <button
        type="button"
        className={`agent-speed-pill${isActive ? ' is-active' : ''}${slowdown ? ' is-slowdown' : ''}`}
        data-testid="agent-speed-pill"
        data-speed-active={isActive ? 'true' : 'false'}
        data-speed-mode={speedMode}
        data-speed-slowdown={slowdown ? 'true' : 'false'}
        aria-expanded={open}
        aria-label={t('usage.speed.title')}
        title={t('usage.speed.title')}
        onClick={() => setOpen((cur) => !cur)}
      >
        <span
          className={`agent-speed-pill__dot${isActive ? ' is-active' : ''}${slowdown ? ' is-slowdown' : ''}`}
          aria-hidden="true"
        />
        <Zap size={12} aria-hidden="true" className="agent-speed-pill__icon" />
        <span className="agent-speed-pill__text">{pillLabel}</span>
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
            {slowdown ? (
              <span
                className="canvas-chip canvas-chip--warn"
                data-testid="agent-speed-slowdown"
              >
                <AlertTriangle size={11} aria-hidden="true" />
                <span>{t('usage.speed.slowdown')}</span>
              </span>
            ) : (
              <span className={`canvas-chip${isActive ? ' canvas-chip--ok' : ''}`}>
                {t('usage.speed.concurrencyChip', { count: concurrency })}
              </span>
            )}
          </div>

          <div className="agent-speed-metrics">
            {prefs.metrics.tps ? <div className="agent-speed-metric">
              <span className="agent-speed-metric__label">{t('usage.speed.currentTps')}</span>
              <span className="agent-speed-metric__val">{`${formatTps(currentTps)} tok/s`}</span>
            </div> : null}
            {prefs.metrics.peakTps ? <div className="agent-speed-metric">
              <span className="agent-speed-metric__label">{t('usage.speed.peakTps')}</span>
              <span className="agent-speed-metric__val">{`${formatTps(peakTps)} tok/s`}</span>
            </div> : null}
            {prefs.metrics.tokenRate ? <div className="agent-speed-metric">
              <span className="agent-speed-metric__label">{t('usage.speed.tokens60s')}</span>
              <span className="agent-speed-metric__val">
                {formatTokensCompact(
                  (speed?.outputTokens60s ?? 0) > 0
                    ? speed?.outputTokens60s
                    : speed?.totalTokens60s ?? 0,
                )}
              </span>
            </div> : null}
          </div>

          {sparkline.length > 0 ? (
            <div className="agent-speed-spark">
              <svg
                className="agent-speed-spark__svg"
                viewBox="0 0 180 32"
                role="img"
                aria-label={t('usage.speed.sparklineLabel')}
              >
                {sparkline.map((bucket, idx) => {
                  const h = Math.max(2, Math.round((bucket.tps / sparkMax) * 28));
                  const x = idx * 15 + 2;
                  return (
                    <rect
                      key={bucket.ts}
                      className={`agent-speed-spark__bar${bucket.tps > 0 ? ' is-lit' : ''}`}
                      x={x}
                      y={30 - h}
                      width={11}
                      height={h}
                      rx={2}
                    >
                      <title>{`${formatTps(bucket.tps)} tok/s`}</title>
                    </rect>
                  );
                })}
              </svg>
            </div>
          ) : null}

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
                      {`${host.activeConcurrency} · ${formatTps(host.currentTps)} tok/s`}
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
                {activeSessions.slice(0, 6).map((sess) => (
                  <li
                    key={`${sess.hostId}:${sess.provider}:${sess.sessionId}`}
                    className="agent-speed-row"
                  >
                    <span className="agent-speed-row__name">
                      <span className={providerBadgeClass(sess.provider)}>
                        {providerDisplayName(sess.provider)}
                      </span>
                      <span className="agent-speed-row__model" title={sess.model || sess.sessionId}>
                        {sess.model || shortSessionId(sess.sessionId)}
                      </span>
                    </span>
                    <span className="agent-speed-row__meta">
                      {sess.active && sess.currentTps <= 0
                        ? t('usage.speed.sessionThinking')
                        : `${formatTps(sess.currentTps)} tok/s`}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="agent-speed-empty">{t('usage.speed.idleHint')}</p>
          )}
        </div>
      ) : null}
    </div>
  );
}
