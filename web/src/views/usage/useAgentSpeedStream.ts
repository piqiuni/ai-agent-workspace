import { useCallback, useEffect, useRef, useState } from 'react';
import { normalizeSpeedSnapshot } from './usagePayload';
import { api, type UsageSpeedSnapshot } from '../../lib/api';
import {
  publishSharedSpeedSnapshot,
  subscribeSharedSpeedStream,
} from '../../lib/usageSpeedStream';

const FALLBACK_POLL_MS = 15_000;

export function useAgentSpeedStream(options: {
  initialSpeed?: UsageSpeedSnapshot | null;
  autoLoad?: boolean;
  refreshSec: number;
}) {
  const { initialSpeed = null, autoLoad = true, refreshSec } = options;
  const [speed, setSpeed] = useState<UsageSpeedSnapshot | null>(() => normalizeSpeedSnapshot(initialSpeed));
  const [refreshing, setRefreshing] = useState(false);
  const activeRef = useRef((initialSpeed?.activeConcurrency ?? 0) > 0);
  activeRef.current = (speed?.activeConcurrency ?? 0) > 0;

  const fetchSpeed = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = normalizeSpeedSnapshot(await api.usageSpeed(signal ? { signal } : undefined));
      if (!next) return;
      setSpeed(next);
      publishSharedSpeedSnapshot(next);
    } catch {
      /* keep last known snapshot silently */
    }
  }, []);

  useEffect(() => {
    if (!autoLoad) return;
    let cancelled = false;
    let controller: AbortController | null = null;
    let fallbackTimer: number | null = null;
    let streamFailed = false;

    const isDocHidden = () => typeof document !== 'undefined' && document.hidden;
    let unsubscribeStream: (() => void) | null = null;

    const clearFallback = () => {
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    };

    const scheduleFallback = () => {
      clearFallback();
      if (cancelled || isDocHidden() || !streamFailed) return;
      fallbackTimer = window.setTimeout(
        () => void refreshAndSchedule(),
        activeRef.current ? Math.max(2, refreshSec) * 1_000 : FALLBACK_POLL_MS,
      );
    };

    const refreshAndSchedule = async () => {
      if (cancelled || isDocHidden()) return;
      controller?.abort();
      controller = new AbortController();
      await fetchSpeed(controller.signal);
      scheduleFallback();
    };

    const connectStream = () => {
      if (unsubscribeStream || cancelled || isDocHidden()) return;
      unsubscribeStream = subscribeSharedSpeedStream({
        onSnapshot: (snapshot) => {
          if (!cancelled) setSpeed(normalizeSpeedSnapshot(snapshot));
        },
        onPhase: (phase) => {
          streamFailed = phase === 'failed';
          if (streamFailed) scheduleFallback();
          else clearFallback();
        },
        onReconnect: () => {
          if (!cancelled && !isDocHidden()) void refreshAndSchedule();
        },
      });
    };

    const disconnectStream = () => {
      unsubscribeStream?.();
      unsubscribeStream = null;
      streamFailed = false;
    };

    // Bootstrap immediately over REST, then keep live via the shared SSE stream.
    if (!isDocHidden()) {
      void refreshAndSchedule();
      connectStream();
    }

    const onFocus = () => {
      if (isDocHidden()) return;
      connectStream();
      void refreshAndSchedule();
    };
    const onVisibility = () => {
      if (isDocHidden()) {
        clearFallback();
        controller?.abort();
        disconnectStream();
      } else {
        connectStream();
        void refreshAndSchedule();
      }
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      clearFallback();
      controller?.abort();
      disconnectStream();
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [autoLoad, fetchSpeed, refreshSec]);

  const manualRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await fetchSpeed();
    } finally {
      setRefreshing(false);
    }
  }, [fetchSpeed]);

  return { speed, refreshing, manualRefresh };
}
