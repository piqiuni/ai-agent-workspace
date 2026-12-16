import { desktopBridge } from './desktop';
import type { UsageSpeedPanelConfig } from './api';

const STORAGE_KEY = 'sovrel.usage.speedPanel';
const CHANGE_EVENT = 'sovrel:usage-speed-prefs-changed';
const memoryFallback = new Map<string, string>();

export const DEFAULT_USAGE_SPEED_PANEL: UsageSpeedPanelConfig = {
  enabled: true,
  position: 'both',
  hostIds: [],
  metrics: {
    concurrency: true,
    tps: true,
    peakTps: true,
    tokenRate: true,
    quotaBurn: false,
  },
  refreshSec: 3,
};

function readStorage(key: string): string | null {
  try {
    const value = desktopBridge.storage.getItem(key);
    if (value !== null) return value;
  } catch {
    /* restricted WebViews use the in-memory fallback below */
  }
  return memoryFallback.get(key) ?? null;
}

function writeStorage(key: string, value: string): void {
  memoryFallback.set(key, value);
  try {
    desktopBridge.storage.setItem(key, value);
  } catch {
    /* keep the in-memory value */
  }
}

export function normalizeUsageSpeedPanel(raw: unknown): UsageSpeedPanelConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_USAGE_SPEED_PANEL };
  }
  const value = raw as Partial<UsageSpeedPanelConfig>;
  const position =
    value.position === 'pill' ||
    value.position === 'usage' ||
    value.position === 'both' ||
    value.position === 'hidden'
      ? value.position
      : DEFAULT_USAGE_SPEED_PANEL.position;
  const refreshSec =
    value.refreshSec === 3 ||
    value.refreshSec === 5 ||
    value.refreshSec === 10 ||
    value.refreshSec === 15 ||
    value.refreshSec === 30 ||
    value.refreshSec === 60
      ? value.refreshSec
      : DEFAULT_USAGE_SPEED_PANEL.refreshSec;
  const hostIds = Array.isArray(value.hostIds)
    ? value.hostIds.filter(
        (id, index, list) =>
          typeof id === 'string' &&
          id.trim().length > 0 &&
          id.length <= 128 &&
          list.indexOf(id) === index,
      )
    : [];
  const metrics = { ...DEFAULT_USAGE_SPEED_PANEL.metrics };
  if (value.metrics && typeof value.metrics === 'object') {
    for (const key of Object.keys(metrics) as Array<keyof typeof metrics>) {
      if (typeof value.metrics[key] === 'boolean') metrics[key] = value.metrics[key]!;
    }
  }
  return {
    enabled: typeof value.enabled === 'boolean' ? value.enabled : true,
    position,
    hostIds,
    metrics,
    refreshSec,
  };
}

export function loadUsageSpeedPrefs(): UsageSpeedPanelConfig {
  const raw = readStorage(STORAGE_KEY);
  if (!raw) return { ...DEFAULT_USAGE_SPEED_PANEL };
  try {
    return normalizeUsageSpeedPanel(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_USAGE_SPEED_PANEL };
  }
}

export function saveUsageSpeedPrefs(raw: unknown): UsageSpeedPanelConfig {
  const next = normalizeUsageSpeedPanel(raw);
  writeStorage(STORAGE_KEY, JSON.stringify(next));
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<UsageSpeedPanelConfig>(CHANGE_EVENT, { detail: next }),
    );
  }
  return next;
}

export function subscribeUsageSpeedPrefs(
  listener: (prefs: UsageSpeedPanelConfig) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const onCustom = (event: Event) => {
    const detail = (event as CustomEvent<UsageSpeedPanelConfig | undefined>).detail;
    listener(detail ?? loadUsageSpeedPrefs());
  };
  const onStorage = () => listener(loadUsageSpeedPrefs());
  window.addEventListener(CHANGE_EVENT, onCustom);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onCustom);
    window.removeEventListener('storage', onStorage);
  };
}

export function speedPanelShows(hostId: string): boolean {
  const prefs = loadUsageSpeedPrefs();
  return (
    prefs.enabled &&
    prefs.position !== 'hidden' &&
    (prefs.hostIds.length === 0 || prefs.hostIds.includes(hostId))
  );
}
