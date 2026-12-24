import type { ThemePreference } from '../../domain/types';

export const MOBILE_PREFERENCES_SCHEMA_VERSION = 'mobile-preferences-v1' as const;
export const MOBILE_LANGUAGE_PREFERENCES = ['system', 'en', 'zh'] as const;
export const MOBILE_ROUTE_PREFERENCES = ['auto', 'relay', 'ssh'] as const;

export type MobileLanguagePreference = (typeof MOBILE_LANGUAGE_PREFERENCES)[number];
export type MobileRoutePreference = (typeof MOBILE_ROUTE_PREFERENCES)[number];

/**
 * Connection preferences store only an opaque paired-Gateway ID and a route
 * class. Hostnames, ports, usernames, route IDs, origins, and key paths remain
 * in the approved pairing record on Windows/native storage.
 */
export interface MobileConnectionPreferences {
  readonly gatewayId: string | null;
  readonly preferredRoute: MobileRoutePreference;
}

export interface MobilePreferences {
  readonly schemaVersion: typeof MOBILE_PREFERENCES_SCHEMA_VERSION;
  readonly theme: ThemePreference;
  readonly language: MobileLanguagePreference;
  readonly connection: MobileConnectionPreferences;
  readonly hideNotificationPreviews: boolean;
}

export interface MobilePreferencePatch {
  readonly theme?: ThemePreference;
  readonly language?: MobileLanguagePreference;
  readonly connection?: {
    readonly gatewayId?: string | null;
    readonly preferredRoute?: MobileRoutePreference;
  };
  readonly hideNotificationPreviews?: boolean;
}

export const DEFAULT_MOBILE_PREFERENCES: MobilePreferences = Object.freeze({
  schemaVersion: MOBILE_PREFERENCES_SCHEMA_VERSION,
  theme: 'system',
  language: 'system',
  connection: Object.freeze({
    gatewayId: null,
    preferredRoute: 'auto',
  }),
  hideNotificationPreviews: false,
});

export type MobileSettingsErrorCode =
  | 'secret_write_forbidden'
  | 'path_write_forbidden'
  | 'desktop_only_setting'
  | 'connection_details_desktop_only'
  | 'invalid_preference'
  | 'invalid_gateway_id'
  | 'preferences_invalid'
  | 'preferences_unavailable'
  | 'preferences_persist_failed'
  | 'preferences_save_in_progress'
  | 'preferences_not_ready';

export type PreferencePatchValidation =
  | {
      readonly ok: true;
      readonly patch: MobilePreferencePatch;
    }
  | {
      readonly ok: false;
      readonly code: MobileSettingsErrorCode;
    };

export interface MobilePreferenceStorage {
  read(): Promise<string | null>;
  write(serialized: string): Promise<void>;
  remove?(): Promise<void>;
}

export type MobileSettingsPhase = 'idle' | 'loading' | 'ready' | 'error' | 'disposed';

export interface MobileSettingsState {
  readonly phase: MobileSettingsPhase;
  readonly preferences: MobilePreferences;
  readonly saving: boolean;
  readonly errorCode: MobileSettingsErrorCode | null;
  readonly revision: number;
}

export interface MobileSettingsUpdateResult {
  readonly ok: boolean;
  readonly code?: MobileSettingsErrorCode;
  readonly preferences: MobilePreferences;
}

export const INITIAL_MOBILE_SETTINGS_STATE: MobileSettingsState = Object.freeze({
  phase: 'idle',
  preferences: DEFAULT_MOBILE_PREFERENCES,
  saving: false,
  errorCode: null,
  revision: 0,
});
