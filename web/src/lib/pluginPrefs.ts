import { desktopBridge, type KeyValueStore } from './desktop';

/**
 * ADR 0025 §1.4: Purely local per-user plugin enabled/disabled preferences.
 * Stored exclusively in `desktopBridge.storage` — never persisted to server DB,
 * never touches OS keychains or SecretBundle, and never triggers backend execution.
 */

export const PLUGIN_ENABLED_PREFS_PREFIX = 'sovrel.prefs.plugins.enabled.v1.';
export const PLUGIN_ORDER_PREFS_PREFIX = 'sovrel.prefs.plugins.order.v1.';
export const PLUGIN_ACTIVITY_PIN_PREFS_PREFIX = 'sovrel.prefs.plugins.activityPin.v1.';
export const ACTIVITY_ORDER_STORAGE_KEY = 'sovrel.prefs.activities.order.v1';
export const PINNED_ACTIVITIES_STORAGE_KEY = 'sovrel.ui.pinnedActivities';
export const MEETINGS_PLUGIN_ID = 'meetings' as const;
export const DEFAULT_DISABLED_PLUGIN_IDS: ReadonlySet<string> = new Set([
  MEETINGS_PLUGIN_ID,
]);
export const DEFAULT_PINNED_ACTIVITY_IDS: readonly string[] = Object.freeze([
  'sessions',
  'workspaces',
  'plan',
  'models',
]);
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-_]{1,47}$/;

export type PluginEnabledPrefs = Record<string, boolean>;

export function pluginPrefsStorageKey(userId: string): string {
  const safeUser = String(userId || 'anonymous')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_');
  return `${PLUGIN_ENABLED_PREFS_PREFIX}${safeUser || 'anonymous'}`;
}

export function loadPluginEnabledPrefs(
  userId: string,
  storage: KeyValueStore = desktopBridge.storage,
): PluginEnabledPrefs {
  try {
    const raw = storage.getItem(pluginPrefsStorageKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const clean: PluginEnabledPrefs = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (PLUGIN_ID_RE.test(key) && typeof value === 'boolean') {
        clean[key] = value;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function savePluginEnabledPrefs(
  userId: string,
  prefs: PluginEnabledPrefs,
  storage: KeyValueStore = desktopBridge.storage,
): PluginEnabledPrefs {
  const clean: PluginEnabledPrefs = {};
  for (const [key, value] of Object.entries(prefs)) {
    if (PLUGIN_ID_RE.test(key) && typeof value === 'boolean') {
      clean[key] = value;
    }
  }
  try {
    storage.setItem(pluginPrefsStorageKey(userId), JSON.stringify(clean));
  } catch {
    /* private / unavailable storage */
  }
  return clean;
}

export function isPluginEnabled(
  prefs: PluginEnabledPrefs,
  pluginId: string,
): boolean {
  if (DEFAULT_DISABLED_PLUGIN_IDS.has(pluginId)) {
    return prefs[pluginId] === true;
  }
  return prefs[pluginId] !== false;
}

export function resolveSafeActiveActivity<T extends string>(
  activityId: T,
  enabledPrefs: PluginEnabledPrefs,
  fallback: T = 'sessions' as T,
): T {
  if (
    activityId === MEETINGS_PLUGIN_ID &&
    !isPluginEnabled(enabledPrefs, MEETINGS_PLUGIN_ID)
  ) {
    return fallback;
  }
  return activityId;
}

export function pluginActivityPinStorageKey(userId: string): string {
  const safeUser = String(userId || 'anonymous')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_');
  return `${PLUGIN_ACTIVITY_PIN_PREFS_PREFIX}${safeUser || 'anonymous'}`;
}

export function loadPluginActivityPinPrefs(
  userId: string,
  storage: KeyValueStore = desktopBridge.storage,
): PluginEnabledPrefs {
  try {
    const raw = storage.getItem(pluginActivityPinStorageKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const clean: PluginEnabledPrefs = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (PLUGIN_ID_RE.test(key) && typeof value === 'boolean') {
        clean[key] = value;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function savePluginActivityPinPrefs(
  userId: string,
  prefs: PluginEnabledPrefs,
  storage: KeyValueStore = desktopBridge.storage,
): PluginEnabledPrefs {
  const clean: PluginEnabledPrefs = {};
  for (const [key, value] of Object.entries(prefs)) {
    if (PLUGIN_ID_RE.test(key) && typeof value === 'boolean') {
      clean[key] = value;
    }
  }
  try {
    storage.setItem(pluginActivityPinStorageKey(userId), JSON.stringify(clean));
  } catch {
    /* private / unavailable storage */
  }
  return clean;
}

export function isPluginActivityPinned(
  prefs: PluginEnabledPrefs,
  pluginId: string,
): boolean {
  return prefs[pluginId] === true;
}

export function setPluginActivityPinPref(
  userId: string,
  pluginId: string,
  pinned: boolean,
  storage: KeyValueStore = desktopBridge.storage,
): PluginEnabledPrefs {
  const current = loadPluginActivityPinPrefs(userId, storage);
  if (!PLUGIN_ID_RE.test(pluginId)) return current;
  return savePluginActivityPinPrefs(
    userId,
    { ...current, [pluginId]: Boolean(pinned) },
    storage,
  );
}

export function setPluginEnabledPref(
  userId: string,
  pluginId: string,
  enabled: boolean,
  storage: KeyValueStore = desktopBridge.storage,
): PluginEnabledPrefs {
  const current = loadPluginEnabledPrefs(userId, storage);
  if (!PLUGIN_ID_RE.test(pluginId)) return current;
  return savePluginEnabledPrefs(
    userId,
    { ...current, [pluginId]: Boolean(enabled) },
    storage,
  );
}

/**
 * Defense-in-depth URL guard for declarative `external-link` capabilities:
 * only permits `https://` URLs with no embedded credentials.
 */
export function isSafePluginExternalUrl(url: string | null | undefined): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 512) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

export function reorderIds(
  ids: readonly string[],
  fromIndex: number,
  toIndex: number,
): string[] {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= ids.length ||
    toIndex >= ids.length ||
    fromIndex === toIndex
  ) {
    return [...ids];
  }
  const next = [...ids];
  const [moved] = next.splice(fromIndex, 1);
  if (moved !== undefined) next.splice(toIndex, 0, moved);
  return next;
}

export function moveIdByStep(
  ids: readonly string[],
  id: string,
  direction: 'up' | 'down',
): string[] {
  const index = ids.indexOf(id);
  if (index < 0) return [...ids];
  const target = direction === 'up' ? index - 1 : index + 1;
  return reorderIds(ids, index, target);
}

export function applyStoredOrder<T extends { id: string }>(
  items: readonly T[],
  storedOrder: readonly string[],
): T[] {
  if (storedOrder.length === 0) return [...items];
  const rank = new Map<string, number>();
  storedOrder.forEach((id, idx) => {
    if (!rank.has(id)) rank.set(id, idx);
  });
  return items
    .map((item, idx) => ({ item, idx, r: rank.get(item.id) }))
    .sort((a, b) => {
      if (a.r !== undefined && b.r !== undefined) return a.r - b.r;
      if (a.r !== undefined) return -1;
      if (b.r !== undefined) return 1;
      return a.idx - b.idx;
    })
    .map((entry) => entry.item);
}

export function pluginOrderStorageKey(userId: string): string {
  const safeUser = String(userId || 'anonymous')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_');
  return `${PLUGIN_ORDER_PREFS_PREFIX}${safeUser || 'anonymous'}`;
}

export function loadPluginOrderPrefs(
  userId: string,
  storage: KeyValueStore = desktopBridge.storage,
): string[] {
  try {
    const raw = storage.getItem(pluginOrderStorageKey(userId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && PLUGIN_ID_RE.test(v));
  } catch {
    return [];
  }
}

export function savePluginOrderPrefs(
  userId: string,
  order: readonly string[],
  storage: KeyValueStore = desktopBridge.storage,
): string[] {
  const clean = [...new Set(order.filter((v) => typeof v === 'string' && PLUGIN_ID_RE.test(v)))];
  try {
    storage.setItem(pluginOrderStorageKey(userId), JSON.stringify(clean));
  } catch {
    /* private / unavailable storage */
  }
  return clean;
}

export function loadActivityOrderPref(
  storage: KeyValueStore = desktopBridge.storage,
): string[] {
  try {
    const raw = storage.getItem(ACTIVITY_ORDER_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  } catch {
    return [];
  }
}

export function saveActivityOrderPref(
  order: readonly string[],
  storage: KeyValueStore = desktopBridge.storage,
): string[] {
  const clean = [...new Set(order.map((v) => String(v).trim()).filter(Boolean))];
  try {
    storage.setItem(ACTIVITY_ORDER_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    /* private / unavailable storage */
  }
  return clean;
}

export function loadPinnedActivitiesPref(
  storage: KeyValueStore = desktopBridge.storage,
): string[] {
  try {
    const raw = storage.getItem(PINNED_ACTIVITIES_STORAGE_KEY);
    if (raw === null || raw === '') return [...DEFAULT_PINNED_ACTIVITY_IDS];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [...DEFAULT_PINNED_ACTIVITY_IDS];
    return [...new Set(parsed.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean))];
  } catch {
    return [...DEFAULT_PINNED_ACTIVITY_IDS];
  }
}

export function savePinnedActivitiesPref(
  pinnedIds: readonly string[],
  storage: KeyValueStore = desktopBridge.storage,
): string[] {
  const clean = [...new Set(pinnedIds.map((v) => String(v).trim()).filter(Boolean))];
  try {
    storage.setItem(PINNED_ACTIVITIES_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    /* private / unavailable storage */
  }
  return clean;
}

export function togglePinnedActivityPref(
  activityId: string,
  storage: KeyValueStore = desktopBridge.storage,
): string[] {
  const id = String(activityId).trim();
  const current = loadPinnedActivitiesPref(storage);
  if (!id) return current;
  const next = current.includes(id)
    ? current.filter((entry) => entry !== id)
    : [...current, id];
  return savePinnedActivitiesPref(next, storage);
}
