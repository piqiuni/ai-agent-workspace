import { desktopBridge, type KeyValueStore } from './desktop';

/**
 * ADR 0025 §1.4: Purely local per-user plugin enabled/disabled preferences.
 * Stored exclusively in `desktopBridge.storage` — never persisted to server DB,
 * never touches OS keychains or SecretBundle, and never triggers backend execution.
 */

export const PLUGIN_ENABLED_PREFS_PREFIX = 'sovrel.prefs.plugins.enabled.v1.';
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
  return prefs[pluginId] !== false;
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
