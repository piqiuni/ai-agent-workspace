import type { ThemePreference } from '../../domain/types';
import { detectLocale, type AppLocale } from '../../i18n/copy';
import {
  DEFAULT_MOBILE_PREFERENCES,
  MOBILE_LANGUAGE_PREFERENCES,
  MOBILE_PREFERENCES_SCHEMA_VERSION,
  MOBILE_ROUTE_PREFERENCES,
  type MobileLanguagePreference,
  type MobilePreferencePatch,
  type MobilePreferences,
  type MobileRoutePreference,
  type MobileSettingsErrorCode,
  type PreferencePatchValidation,
} from './types';

const THEMES: readonly ThemePreference[] = ['system', 'light', 'dark'];
const SAFE_GATEWAY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SECRET_VALUE =
  /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bBearer\s+\S+|\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{8,}|\bAKIA[0-9A-Z]{16}\b|\b(?:ch_session|sessionid|session_id)=[^\s;]+)/i;

const ALLOWED_PATCH_KEYS = new Set([
  'theme',
  'language',
  'connection',
  'hideNotificationPreviews',
]);
const ALLOWED_CONNECTION_PATCH_KEYS = new Set(['gatewayId', 'preferredRoute']);
const ALLOWED_STORED_KEYS = new Set([
  'schemaVersion',
  'theme',
  'language',
  'connection',
  'hideNotificationPreviews',
]);
const ALLOWED_STORED_CONNECTION_KEYS = new Set(['gatewayId', 'preferredRoute']);

const SECRET_KEY_TOKENS = [
  'apikey',
  'modelkey',
  'providerkey',
  'upstreamkey',
  'clientkey',
  'sessionkey',
  'privatekey',
  'sshkey',
  'keymaterial',
  'credential',
  'secret',
  'token',
  'cookie',
  'authorization',
  'password',
  'passphrase',
] as const;
const PATH_KEY_TOKENS = [
  'path',
  'filepath',
  'directory',
  'cwd',
  'rootdir',
  'knownhosts',
  'keyfile',
  'workspacepath',
  'worktreepath',
] as const;
const DESKTOP_ONLY_KEY_TOKENS = [
  'baseurl',
  'endpoint',
  'providerauth',
  'plugins',
  'plugininstall',
  'systemconfig',
  'secretbundle',
  'profile',
  'cliconfig',
] as const;
const CONNECTION_DETAIL_KEY_TOKENS = [
  'host',
  'hostname',
  'hostkey',
  'hostkeyfingerprint',
  'port',
  'username',
  'relayorigin',
  'routeid',
  'proxy',
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function matchesKeyToken(normalized: string, token: string): boolean {
  return (
    normalized === token ||
    normalized.startsWith(token) ||
    normalized.endsWith(token)
  );
}

function forbiddenKeyCode(key: string): MobileSettingsErrorCode | null {
  const normalized = normalizeKey(key);
  const containsSensitivePart = [
    'apikey',
    'privatekey',
    'sshkey',
    'keymaterial',
    'credential',
    'secret',
    'token',
    'cookie',
    'authorization',
    'password',
    'passphrase',
  ].some((token) => normalized.includes(token));
  if (
    containsSensitivePart ||
    SECRET_KEY_TOKENS.some((token) => matchesKeyToken(normalized, token))
  ) {
    return 'secret_write_forbidden';
  }
  if (normalized === 'key' || normalized.endsWith('key')) return 'secret_write_forbidden';
  if (PATH_KEY_TOKENS.some((token) => matchesKeyToken(normalized, token))) {
    return 'path_write_forbidden';
  }
  if (DESKTOP_ONLY_KEY_TOKENS.some((token) => matchesKeyToken(normalized, token))) {
    return 'desktop_only_setting';
  }
  if (CONNECTION_DETAIL_KEY_TOKENS.some((token) => matchesKeyToken(normalized, token))) {
    return 'connection_details_desktop_only';
  }
  return null;
}

function scanForbiddenKeys(
  value: unknown,
  depth = 0,
): MobileSettingsErrorCode | null {
  if (depth > 10) return 'invalid_preference';
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = scanForbiddenKeys(entry, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (!isPlainRecord(value)) return null;
  for (const [key, entry] of Object.entries(value)) {
    const found = forbiddenKeyCode(key);
    if (found) return found;
    const nested = scanForbiddenKeys(entry, depth + 1);
    if (nested) return nested;
  }
  return null;
}

function isTheme(value: unknown): value is ThemePreference {
  return THEMES.includes(value as ThemePreference);
}

function isLanguage(value: unknown): value is MobileLanguagePreference {
  return MOBILE_LANGUAGE_PREFERENCES.includes(value as MobileLanguagePreference);
}

function isRoute(value: unknown): value is MobileRoutePreference {
  return MOBILE_ROUTE_PREFERENCES.includes(value as MobileRoutePreference);
}

export function isSafeGatewayId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    SAFE_GATEWAY_ID.test(value) &&
    !value.includes('..') &&
    !value.includes('://') &&
    !SECRET_VALUE.test(value)
  );
}

export function classifyForbiddenSettingKey(
  key: string,
): MobileSettingsErrorCode | null {
  return forbiddenKeyCode(key);
}

export function validatePreferencePatch(value: unknown): PreferencePatchValidation {
  if (!isPlainRecord(value)) {
    return Object.freeze({ ok: false, code: 'invalid_preference' });
  }
  const forbidden = scanForbiddenKeys(value);
  if (forbidden) return Object.freeze({ ok: false, code: forbidden });
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.some((key) => !ALLOWED_PATCH_KEYS.has(key))) {
    const unknownKey = keys.find((key) => !ALLOWED_PATCH_KEYS.has(key));
    const code = unknownKey ? forbiddenKeyCode(unknownKey) : 'invalid_preference';
    return Object.freeze({ ok: false, code: code ?? 'desktop_only_setting' });
  }

  let theme: ThemePreference | undefined;
  let language: MobileLanguagePreference | undefined;
  let connection: MobilePreferencePatch['connection'];
  let hideNotificationPreviews: boolean | undefined;
  if ('theme' in value) {
    if (!isTheme(value.theme)) return Object.freeze({ ok: false, code: 'invalid_preference' });
    theme = value.theme;
  }
  if ('language' in value) {
    if (!isLanguage(value.language)) {
      return Object.freeze({ ok: false, code: 'invalid_preference' });
    }
    language = value.language;
  }
  if ('hideNotificationPreviews' in value) {
    if (typeof value.hideNotificationPreviews !== 'boolean') {
      return Object.freeze({ ok: false, code: 'invalid_preference' });
    }
    hideNotificationPreviews = value.hideNotificationPreviews;
  }
  if ('connection' in value) {
    if (!isPlainRecord(value.connection)) {
      return Object.freeze({ ok: false, code: 'invalid_preference' });
    }
    const connectionKeys = Object.keys(value.connection);
    if (
      connectionKeys.length === 0 ||
      connectionKeys.some((key) => !ALLOWED_CONNECTION_PATCH_KEYS.has(key))
    ) {
      const unknownKey = connectionKeys.find((key) => !ALLOWED_CONNECTION_PATCH_KEYS.has(key));
      const code = unknownKey ? forbiddenKeyCode(unknownKey) : 'invalid_preference';
      return Object.freeze({ ok: false, code: code ?? 'connection_details_desktop_only' });
    }
    let gatewayId: string | null | undefined;
    let preferredRoute: MobileRoutePreference | undefined;
    if ('gatewayId' in value.connection) {
      const candidate = value.connection.gatewayId;
      if (candidate !== null && !isSafeGatewayId(candidate)) {
        return Object.freeze({ ok: false, code: 'invalid_gateway_id' });
      }
      gatewayId = candidate;
    }
    if ('preferredRoute' in value.connection) {
      if (!isRoute(value.connection.preferredRoute)) {
        return Object.freeze({ ok: false, code: 'invalid_preference' });
      }
      preferredRoute = value.connection.preferredRoute;
    }
    connection = Object.freeze({
      ...(gatewayId !== undefined ? { gatewayId } : {}),
      ...(preferredRoute !== undefined ? { preferredRoute } : {}),
    });
  }
  return Object.freeze({
    ok: true,
    patch: Object.freeze({
      ...(theme !== undefined ? { theme } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(connection !== undefined ? { connection } : {}),
      ...(hideNotificationPreviews !== undefined
        ? { hideNotificationPreviews }
        : {}),
    }),
  });
}

export function validateMobilePreferences(value: unknown): MobilePreferences | null {
  if (!isPlainRecord(value)) return null;
  const keys = Object.keys(value);
  if (
    keys.some((key) => !ALLOWED_STORED_KEYS.has(key)) ||
    !Object.hasOwn(value, 'schemaVersion') ||
    !Object.hasOwn(value, 'theme') ||
    !Object.hasOwn(value, 'language') ||
    !Object.hasOwn(value, 'connection') ||
    value.schemaVersion !== MOBILE_PREFERENCES_SCHEMA_VERSION ||
    !isTheme(value.theme) ||
    !isLanguage(value.language) ||
    !isPlainRecord(value.connection)
  ) {
    return null;
  }
  if (
    'hideNotificationPreviews' in value &&
    typeof value.hideNotificationPreviews !== 'boolean'
  ) {
    return null;
  }
  const connectionKeys = Object.keys(value.connection);
  if (
    connectionKeys.length !== ALLOWED_STORED_CONNECTION_KEYS.size ||
    connectionKeys.some((key) => !ALLOWED_STORED_CONNECTION_KEYS.has(key))
  ) {
    return null;
  }
  const gatewayId = value.connection.gatewayId;
  const preferredRoute = value.connection.preferredRoute;
  if (
    (gatewayId !== null && !isSafeGatewayId(gatewayId)) ||
    !isRoute(preferredRoute)
  ) {
    return null;
  }
  return Object.freeze({
    schemaVersion: MOBILE_PREFERENCES_SCHEMA_VERSION,
    theme: value.theme,
    language: value.language,
    connection: Object.freeze({ gatewayId, preferredRoute }),
    hideNotificationPreviews: value.hideNotificationPreviews === true,
  });
}

export function parseStoredMobilePreferences(raw: string): MobilePreferences | null {
  try {
    return validateMobilePreferences(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export function serializeMobilePreferences(preferences: MobilePreferences): string {
  const valid = validateMobilePreferences(preferences);
  if (!valid) throw new TypeError('invalid_mobile_preferences');
  return JSON.stringify(valid);
}

export function applyMobilePreferencePatch(
  current: MobilePreferences,
  patch: MobilePreferencePatch,
): MobilePreferences {
  const validated = validatePreferencePatch(patch);
  if (!validated.ok) throw new TypeError(validated.code);
  const next = validated.patch;
  const connection = next.connection;
  return Object.freeze({
    schemaVersion: MOBILE_PREFERENCES_SCHEMA_VERSION,
    theme: next.theme ?? current.theme,
    language: next.language ?? current.language,
    connection: Object.freeze({
      gatewayId:
        connection && 'gatewayId' in connection
          ? connection.gatewayId ?? null
          : current.connection.gatewayId,
      preferredRoute:
        connection?.preferredRoute ?? current.connection.preferredRoute,
    }),
    hideNotificationPreviews:
      next.hideNotificationPreviews ?? current.hideNotificationPreviews,
  });
}

export function resolveMobileLocale(
  preference: MobileLanguagePreference,
  localeHint?: string,
): AppLocale {
  return preference === 'system' ? detectLocale(localeHint) : preference;
}

export function defaultMobilePreferences(): MobilePreferences {
  return DEFAULT_MOBILE_PREFERENCES;
}
