import { useEffect, useState } from 'react';
import { desktopBridge } from './desktop';

export type TelemetryIntervalSec = 5 | 10 | 15 | 30 | 60 | 0;

export const TELEMETRY_INTERVAL_OPTIONS: readonly TelemetryIntervalSec[] = [
  5, 10, 15, 30, 60, 0,
];
export const TELEMETRY_DEFAULT_INTERVAL_SEC: TelemetryIntervalSec = 15;

export interface TelemetryPrefs {
  intervalSec: TelemetryIntervalSec;
  paused: boolean;
}

const INTERVAL_STORAGE_KEY = 'sovrel.telemetry.intervalSec';
const PAUSED_STORAGE_KEY = 'sovrel.telemetry.paused';
const CHANGE_EVENT = 'sovrel:telemetry-prefs-changed';
const memoryFallback = new Map<string, string>();

function readStorage(key: string): string | null {
  try {
    const val = desktopBridge.storage.getItem(key);
    if (val !== null) return val;
  } catch {
    /* ignore */
  }
  return memoryFallback.get(key) ?? null;
}

function writeStorage(key: string, value: string): void {
  memoryFallback.set(key, value);
  try {
    desktopBridge.storage.setItem(key, value);
  } catch {
    /* ignore storage errors in restricted WebViews */
  }
}

function normalizeIntervalSec(raw: unknown): TelemetryIntervalSec {
  const numeric = typeof raw === 'number' ? raw : Number(raw);
  if (
    numeric === 5 ||
    numeric === 10 ||
    numeric === 15 ||
    numeric === 30 ||
    numeric === 60 ||
    numeric === 0
  ) {
    return numeric;
  }
  return TELEMETRY_DEFAULT_INTERVAL_SEC;
}

export function loadTelemetryPrefs(): TelemetryPrefs {
  const rawInterval = readStorage(INTERVAL_STORAGE_KEY);
  const rawPaused = readStorage(PAUSED_STORAGE_KEY);
  return {
    intervalSec:
      rawInterval === null ? TELEMETRY_DEFAULT_INTERVAL_SEC : normalizeIntervalSec(rawInterval),
    paused: rawPaused === '1' || rawPaused === 'true',
  };
}

export function saveTelemetryPrefs(patch: Partial<TelemetryPrefs>): TelemetryPrefs {
  const current = loadTelemetryPrefs();
  const next: TelemetryPrefs = {
    intervalSec:
      patch.intervalSec !== undefined
        ? normalizeIntervalSec(patch.intervalSec)
        : current.intervalSec,
    paused: patch.paused !== undefined ? Boolean(patch.paused) : current.paused,
  };
  writeStorage(INTERVAL_STORAGE_KEY, String(next.intervalSec));
  writeStorage(PAUSED_STORAGE_KEY, next.paused ? '1' : '0');
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<TelemetryPrefs>(CHANGE_EVENT, { detail: next }));
  }
  return next;
}

/**
 * Effective polling period in ms, or null when paused / manual-only.
 */
export function telemetryPollingIntervalMs(prefs: TelemetryPrefs): number | null {
  if (prefs.paused || prefs.intervalSec <= 0) return null;
  return prefs.intervalSec * 1_000;
}

/**
 * Server-side cache TTL matching the configured polling cadence so active
 * hosts stay marked fresh between ticks without premature expiry flashes.
 */
export function telemetryRequestTtlMs(prefs: TelemetryPrefs): number {
  if (prefs.intervalSec <= 0) return 60_000;
  return Math.max(20_000, Math.min(120_000, prefs.intervalSec * 2_000));
}

/**
 * Client-side freshness grace window while active polling is running.
 */
export function telemetryGraceMs(prefs: TelemetryPrefs): number {
  if (prefs.paused || prefs.intervalSec <= 0) return 0;
  return Math.max(5_000, prefs.intervalSec * 1_000);
}

export function useTelemetryPrefs() {
  const [prefs, setPrefs] = useState<TelemetryPrefs>(() => loadTelemetryPrefs());

  useEffect(() => {
    const sync = () => setPrefs(loadTelemetryPrefs());
    const onCustom = (event: Event) => {
      const detail = (event as CustomEvent<TelemetryPrefs | undefined>).detail;
      if (detail) setPrefs(detail);
      else sync();
    };
    window.addEventListener(CHANGE_EVENT, onCustom);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(CHANGE_EVENT, onCustom);
      window.removeEventListener('storage', sync);
    };
  }, []);

  return {
    prefs,
    setIntervalSec: (intervalSec: TelemetryIntervalSec) =>
      setPrefs(saveTelemetryPrefs({ intervalSec })),
    setPaused: (paused: boolean) => setPrefs(saveTelemetryPrefs({ paused })),
    togglePaused: () => setPrefs(saveTelemetryPrefs({ paused: !loadTelemetryPrefs().paused })),
  };
}
