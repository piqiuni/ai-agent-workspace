import { useEffect, useState } from 'react';
import { desktopBridge } from './desktop';

export type TelemetryIntervalSec = 1 | 2 | 5 | 10 | 15 | 30 | 60 | 0;

export const TELEMETRY_INTERVAL_OPTIONS: readonly TelemetryIntervalSec[] = [
  1, 2, 5, 10, 15, 30, 60, 0,
];
export const TELEMETRY_DEFAULT_INTERVAL_SEC: TelemetryIntervalSec = 10;
export const TELEMETRY_HIGH_FREQ_WARN_THRESHOLD_SEC = 3;

export function isTelemetryIntervalHighFrequency(intervalSec: TelemetryIntervalSec): boolean {
  return intervalSec > 0 && intervalSec < TELEMETRY_HIGH_FREQ_WARN_THRESHOLD_SEC;
}

export interface TelemetryVisibleMetrics {
  cpu: boolean;
  memory: boolean;
  disk: boolean;
  gpuPerCard: boolean;
  gpuTempPower: boolean;
  networkTraffic: boolean;
  networkBandwidth: boolean;
  swapUptime: boolean;
}

export type TelemetryMetricKey = keyof TelemetryVisibleMetrics;

export const TELEMETRY_METRIC_KEYS: readonly TelemetryMetricKey[] = [
  'cpu',
  'memory',
  'disk',
  'gpuPerCard',
  'gpuTempPower',
  'networkTraffic',
  'networkBandwidth',
  'swapUptime',
];

export const TELEMETRY_DEFAULT_METRICS: TelemetryVisibleMetrics = {
  cpu: true,
  memory: true,
  disk: true,
  gpuPerCard: true,
  gpuTempPower: true,
  networkTraffic: true,
  networkBandwidth: true,
  swapUptime: false,
};

export interface TelemetryPrefs {
  intervalSec: TelemetryIntervalSec;
  paused: boolean;
  metrics: TelemetryVisibleMetrics;
}

const INTERVAL_STORAGE_KEY = 'sovrel.telemetry.intervalSec';
const PAUSED_STORAGE_KEY = 'sovrel.telemetry.paused';
const METRICS_STORAGE_KEY = 'sovrel.telemetry.metrics';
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
    numeric === 1 ||
    numeric === 2 ||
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

function normalizeMetrics(raw: unknown): TelemetryVisibleMetrics {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...TELEMETRY_DEFAULT_METRICS };
  }
  const obj = raw as Record<string, unknown>;
  const out = { ...TELEMETRY_DEFAULT_METRICS };
  for (const key of TELEMETRY_METRIC_KEYS) {
    if (typeof obj[key] === 'boolean') out[key] = obj[key];
  }
  return out;
}

export function loadTelemetryPrefs(): TelemetryPrefs {
  const rawInterval = readStorage(INTERVAL_STORAGE_KEY);
  const rawPaused = readStorage(PAUSED_STORAGE_KEY);
  const rawMetrics = readStorage(METRICS_STORAGE_KEY);
  let parsedMetrics: unknown = null;
  if (rawMetrics) {
    try {
      parsedMetrics = JSON.parse(rawMetrics);
    } catch {
      parsedMetrics = null;
    }
  }
  return {
    intervalSec:
      rawInterval === null ? TELEMETRY_DEFAULT_INTERVAL_SEC : normalizeIntervalSec(rawInterval),
    paused: rawPaused === '1' || rawPaused === 'true',
    metrics: normalizeMetrics(parsedMetrics),
  };
}

export function saveTelemetryPrefs(
  patch: Partial<Omit<TelemetryPrefs, 'metrics'>> & {
    metrics?: Partial<TelemetryVisibleMetrics>;
  },
): TelemetryPrefs {
  const current = loadTelemetryPrefs();
  const next: TelemetryPrefs = {
    intervalSec:
      patch.intervalSec !== undefined
        ? normalizeIntervalSec(patch.intervalSec)
        : current.intervalSec,
    paused: patch.paused !== undefined ? Boolean(patch.paused) : current.paused,
    metrics: patch.metrics
      ? normalizeMetrics({ ...current.metrics, ...patch.metrics })
      : current.metrics,
  };
  writeStorage(INTERVAL_STORAGE_KEY, String(next.intervalSec));
  writeStorage(PAUSED_STORAGE_KEY, next.paused ? '1' : '0');
  writeStorage(METRICS_STORAGE_KEY, JSON.stringify(next.metrics));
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
  if (prefs.intervalSec < 10) return Math.max(1_000, prefs.intervalSec * 2_000);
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
    setMetrics: (metrics: Partial<TelemetryVisibleMetrics>) =>
      setPrefs(saveTelemetryPrefs({ metrics })),
    toggleMetric: (key: TelemetryMetricKey) => {
      const current = loadTelemetryPrefs();
      return setPrefs(
        saveTelemetryPrefs({
          metrics: { ...current.metrics, [key]: !current.metrics[key] },
        }),
      );
    },
  };
}
