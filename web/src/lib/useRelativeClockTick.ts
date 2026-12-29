import { useEffect, useState } from 'react';

/**
 * Visibility-aware periodic ticker so relative timestamps (e.g. "6 小时前")
 * stay fresh without spinning timers in hidden background windows.
 */
export function useRelativeClockTick(intervalMs = 60_000): number {
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (typeof window === 'undefined' || intervalMs <= 0) return;
    let timer: number | null = null;
    const stop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const start = () => {
      stop();
      if (typeof document !== 'undefined' && document.hidden) return;
      timer = window.setInterval(() => setTick((value) => value + 1), intervalMs);
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        stop();
      } else {
        setTick((value) => value + 1);
        start();
      }
    };
    start();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      stop();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [intervalMs]);

  return tick;
}
