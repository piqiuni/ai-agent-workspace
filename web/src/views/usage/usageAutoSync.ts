import { api, type UsageSyncMeta } from '../../lib/api';

const AUTO_SYNC_COOLDOWN_MS = 5 * 60_000;
const AUTO_PRICING_COOLDOWN_MS = 60 * 60_000;
const STARTUP_CHECK_DELAY_MS = 4_000;

let lastSyncAttemptAt = 0;
let lastPricingAttemptAt = 0;
let syncInFlight: Promise<boolean> | null = null;
let pricingInFlight: Promise<boolean> | null = null;
let startupScheduled = false;

export function getLocalTimeZoneQuery(): {
  tzOffsetMinutes: number;
  tzName?: string;
} {
  const tzOffsetMinutes = -new Date().getTimezoneOffset();
  let tzName: string | undefined;
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof resolved === 'string' && resolved.trim()) tzName = resolved.trim();
  } catch {
    tzName = undefined;
  }
  return tzName ? { tzOffsetMinutes, tzName } : { tzOffsetMinutes };
}

/**
 * Wave 10A (#17): Debounced, deduplicated silent background sync for stale usage
 * (> 5 min) and stale remote pricing (> 24 h). Never surfaces intrusive errors.
 */
export async function maybeAutoSyncUsage(
  syncMeta: UsageSyncMeta | null | undefined,
  onUpdated?: () => void,
): Promise<{ synced: boolean; pricingRefreshed: boolean }> {
  if (!syncMeta) return { synced: false, pricingRefreshed: false };
  const now = Date.now();
  let synced = false;
  let pricingRefreshed = false;

  const tasks: Promise<void>[] = [];

  if (syncMeta.stale && !syncInFlight && now - lastSyncAttemptAt >= AUTO_SYNC_COOLDOWN_MS) {
    lastSyncAttemptAt = now;
    syncInFlight = api
      .usageSync({})
      .then((res) => res.updatedSessions > 0 || res.syncedHosts > 0)
      .catch(() => false)
      .finally(() => {
        syncInFlight = null;
      });
    tasks.push(
      syncInFlight.then((changed) => {
        synced = changed;
      }),
    );
  }

  if (
    syncMeta.pricingStale &&
    !pricingInFlight &&
    now - lastPricingAttemptAt >= AUTO_PRICING_COOLDOWN_MS
  ) {
    lastPricingAttemptAt = now;
    pricingInFlight = api
      .refreshUsagePricing({})
      .then((res) => Boolean(res.refreshed && res.recalculatedSessions > 0))
      .catch(() => false)
      .finally(() => {
        pricingInFlight = null;
      });
    tasks.push(
      pricingInFlight.then((changed) => {
        pricingRefreshed = changed;
      }),
    );
  }

  if (tasks.length === 0) return { synced: false, pricingRefreshed: false };
  await Promise.all(tasks);
  if (synced || pricingRefreshed) {
    onUpdated?.();
  }
  return { synced, pricingRefreshed };
}

/**
 * Triggers a single silent startup staleness check shortly after app boot.
 * Idempotent per page lifecycle so header re-renders never re-fire it.
 */
export function scheduleStartupUsageSync(): () => void {
  if (startupScheduled || typeof window === 'undefined') return () => {};
  startupScheduled = true;
  const timer = window.setTimeout(() => {
    void api
      .usageOverview({ range: 'today', ...getLocalTimeZoneQuery() })
      .then((overview) => maybeAutoSyncUsage(overview.syncMeta))
      .catch(() => {
        /* offline / unauthenticated silent fallback */
      });
  }, STARTUP_CHECK_DELAY_MS);
  return () => window.clearTimeout(timer);
}

export function resetUsageAutoSyncState(): void {
  lastSyncAttemptAt = 0;
  lastPricingAttemptAt = 0;
  syncInFlight = null;
  pricingInFlight = null;
  startupScheduled = false;
}
