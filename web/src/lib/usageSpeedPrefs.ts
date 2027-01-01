import { desktopBridge } from './desktop';
import { aggregateTrustedTpsMetrics } from './trustedTps';
import type {
  UsageSpeedHostItem,
  UsageSpeedPanelConfig,
  UsageSpeedSessionItem,
  UsageSpeedSnapshot,
  UsageTrustedTpsMetrics,
  UsageTpsMode,
} from './api';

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
  tpsMode: 'end_to_end',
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
  const tpsMode: UsageTpsMode =
    value.tpsMode === 'post_ttft' ? 'post_ttft' : 'end_to_end';
  return {
    enabled: typeof value.enabled === 'boolean' ? value.enabled : true,
    position,
    hostIds,
    metrics,
    refreshSec,
    tpsMode,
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

function roundTps(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 10) / 10;
}

export function formatSpeedTps(tps: number): string {
  if (!Number.isFinite(tps) || tps <= 0) return '0';
  return tps >= 100 ? String(Math.round(tps)) : tps.toFixed(1);
}

export function formatTtftMs(ttftMs: number | null | undefined): string | null {
  if (typeof ttftMs !== 'number' || !Number.isFinite(ttftMs) || ttftMs < 0) return null;
  if (ttftMs < 1_000) return `${Math.round(ttftMs)}ms`;
  return `${(ttftMs / 1_000).toFixed(ttftMs >= 10_000 ? 0 : 1)}s`;
}

export function pickModeTps(
  item: { currentTps?: number; endToEndTps?: number; postTtftTps?: number } | null | undefined,
  tpsMode: UsageTpsMode,
): number {
  if (!item) return 0;
  if (tpsMode === 'post_ttft') {
    return typeof item.postTtftTps === 'number' ? item.postTtftTps : (item.currentTps ?? 0);
  }
  return typeof item.endToEndTps === 'number' ? item.endToEndTps : (item.currentTps ?? 0);
}

export interface DerivedSpeedView {
  tpsMode: UsageTpsMode;
  concurrency: number;
  currentTps: number;
  endToEndTps: number;
  postTtftTps: number;
  displayTps: number;
  peakTps: number;
  avgTps: number;
  tokens60s: number;
  ttftMs: number | null;
  byHost: UsageSpeedHostItem[];
  activeSessions: UsageSpeedSessionItem[];
  activeHostNames: string[];
  finishedHostNames: string[];
  hostBreakdownLabel: string;
  trustedTps: UsageTrustedTpsMetrics;
}

function uniqueNames(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function meanTtft(values: readonly (number | null | undefined)[]): number | null {
  const nums = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  if (nums.length === 0) return null;
  return Math.round(nums.reduce((a, b) => a + b, 0) / nums.length);
}

export function selectSpeedForPrefs(
  speed: UsageSpeedSnapshot | null,
  prefs: UsageSpeedPanelConfig,
): DerivedSpeedView {
  const tpsMode: UsageTpsMode = prefs.tpsMode === 'post_ttft' ? 'post_ttft' : 'end_to_end';
  const filtered = prefs.hostIds.length > 0;
  const byHost = (speed?.byHost ?? []).filter(
    (h) => !filtered || prefs.hostIds.includes(h.hostId),
  );
  const activeSessions = (speed?.activeSessions ?? []).filter(
    (s) => !filtered || prefs.hostIds.includes(s.hostId),
  );
  const trustedTps = filtered
    ? aggregateTrustedTpsMetrics(byHost.map((host) => host.trustedTps))
    : aggregateTrustedTpsMetrics([speed?.trustedTps]);

  let concurrency = 0;
  let currentTps = 0;
  let endToEndTps = 0;
  let postTtftTps = 0;
  let displayTps = 0;
  let peakTps = 0;
  let avgTps = 0;
  let tokens60s = 0;
  let ttftMs: number | null = null;

  if (filtered) {
    concurrency = byHost.reduce((sum, h) => sum + h.activeConcurrency, 0);
    if (concurrency === 0) {
      concurrency = activeSessions.filter((s) => s.active).length;
    }
    currentTps = roundTps(byHost.reduce((sum, h) => sum + h.currentTps, 0));
    endToEndTps = roundTps(byHost.reduce((sum, h) => sum + (h.endToEndTps ?? h.currentTps), 0));
    postTtftTps = roundTps(byHost.reduce((sum, h) => sum + (h.postTtftTps ?? h.currentTps), 0));
    const hasDualHost = byHost.some((h) =>
      tpsMode === 'post_ttft'
        ? typeof h.postTtftTps === 'number'
        : typeof h.endToEndTps === 'number',
    );
    const outSum = byHost.reduce((sum, h) => sum + h.outputTokens60s, 0);
    const totSum = byHost.reduce((sum, h) => sum + h.totalTokens60s, 0);
    tokens60s = outSum > 0 ? outSum : totSum;
    avgTps = roundTps(tokens60s / 60);
    displayTps = hasDualHost
      ? (tpsMode === 'post_ttft' ? postTtftTps : endToEndTps)
      : (currentTps > 0 ? currentTps : avgTps);
    const coversAll =
      speed !== null &&
      speed.byHost.length > 0 &&
      byHost.length === speed.byHost.length;
    peakTps = coversAll
      ? speed.peakTps60s
      : byHost.length === 0
        ? 0
        : roundTps(
            Math.max(
              displayTps,
              ...byHost.map((h) => Math.max(h.currentTps, pickModeTps(h, tpsMode))),
              ...activeSessions.map((s) => Math.max(s.currentTps, pickModeTps(s, tpsMode))),
            ),
          );
    ttftMs = meanTtft(activeSessions.map((s) => s.ttftMs));
  } else {
    concurrency = speed?.activeConcurrency ?? 0;
    currentTps = speed?.currentTps ?? 0;
    endToEndTps = typeof speed?.endToEndTps === 'number' ? speed.endToEndTps : currentTps;
    postTtftTps = typeof speed?.postTtftTps === 'number' ? speed.postTtftTps : currentTps;
    tokens60s =
      (speed?.outputTokens60s ?? 0) > 0
        ? (speed?.outputTokens60s ?? 0)
        : (speed?.totalTokens60s ?? 0);
    peakTps = speed?.peakTps60s ?? 0;
    avgTps = speed?.avgTps60s ?? 0;
    const hasDualSnap =
      tpsMode === 'post_ttft'
        ? typeof speed?.postTtftTps === 'number'
        : typeof speed?.endToEndTps === 'number';
    displayTps = hasDualSnap
      ? (tpsMode === 'post_ttft' ? postTtftTps : endToEndTps)
      : (currentTps > 0 ? currentTps : avgTps);
    ttftMs = speed?.ttftMs ?? null;
  }

  const activeHostNames = uniqueNames([
    ...activeSessions.filter((s) => s.active).map((s) => s.hostName),
    ...byHost.filter((h) => h.activeConcurrency > 0).map((h) => h.hostName),
  ]);
  const finishedHostNames = uniqueNames([
    ...activeSessions.filter((s) => !s.active && pickModeTps(s, tpsMode) > 0).map((s) => s.hostName),
    ...byHost.filter((h) => pickModeTps(h, tpsMode) > 0).map((h) => h.hostName),
    ...byHost.filter((h) => h.outputTokens60s > 0 || h.totalTokens60s > 0).map((h) => h.hostName),
  ]);
  const hostBreakdownLabel = byHost
    .filter((h) => pickModeTps(h, tpsMode) > 0 || h.activeConcurrency > 0)
    .map((h) => `${h.hostName} ${formatSpeedTps(pickModeTps(h, tpsMode))}`)
    .join(' · ');

  return {
    tpsMode,
    concurrency,
    currentTps,
    endToEndTps,
    postTtftTps,
    displayTps,
    peakTps,
    avgTps,
    tokens60s,
    ttftMs,
    byHost,
    activeSessions,
    activeHostNames,
    finishedHostNames,
    hostBreakdownLabel,
    trustedTps,
  };
}
