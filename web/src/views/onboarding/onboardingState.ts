import { desktopBridge, type KeyValueStore } from '../../lib/desktop';
import type { Host, ProviderId, ProviderProbe } from '../../lib/api';

export const ONBOARDING_COMPLETED_KEY = 'sovrel.onboarding.completed.v1';
export const ONBOARDING_REOPEN_EVENT = 'sovrel:onboarding-open';
export const ONBOARDING_TOTAL_STEPS = 4;

export const SPOTLIGHT_TOUR_COMPLETED_KEY = 'sovrel.tour.completed.v1';
export const SPOTLIGHT_TOUR_OPEN_EVENT = 'sovrel:tour-open';

export type OnboardingStep = 1 | 2 | 3 | 4;

export interface OnboardingCliItem {
  provider: ProviderId;
  label: string;
  availability: ProviderProbe['availability'];
  version: string | null;
  error: string | null;
}

const EXISTING_PREF_KEYS = [
  'codex.prefs.theme',
  'codex.prefs.font',
  'codex.prefs.locale',
] as const;

export const ONBOARDING_CLI_ORDER: ReadonlyArray<{ provider: ProviderId; label: string }> = [
  { provider: 'codex', label: 'Codex' },
  { provider: 'claude-code', label: 'Claude Code' },
  { provider: 'agy', label: 'AGY' },
];

export function buildDefaultCliItems(): OnboardingCliItem[] {
  return ONBOARDING_CLI_ORDER.map((item) => ({
    provider: item.provider,
    label: item.label,
    availability: 'unknown',
    version: null,
    error: null,
  }));
}

export function isOnboardingCompleted(
  storage: KeyValueStore = desktopBridge.storage,
): boolean {
  try {
    return storage.getItem(ONBOARDING_COMPLETED_KEY) === '1';
  } catch {
    return false;
  }
}

export function markOnboardingCompleted(
  storage: KeyValueStore = desktopBridge.storage,
): void {
  try {
    storage.setItem(ONBOARDING_COMPLETED_KEY, '1');
  } catch {
    /* private mode */
  }
}

export function resetOnboardingCompleted(
  storage: KeyValueStore = desktopBridge.storage,
): void {
  try {
    storage.removeItem(ONBOARDING_COMPLETED_KEY);
  } catch {
    /* private mode */
  }
}

export function hasExistingUserPrefs(
  storage: KeyValueStore = desktopBridge.storage,
): boolean {
  try {
    return EXISTING_PREF_KEYS.some((key) => {
      const value = storage.getItem(key);
      return value !== null && value.trim().length > 0;
    });
  } catch {
    return false;
  }
}

export interface AutoOpenOnboardingOptions {
  storage?: KeyValueStore;
  search?: string;
  webdriver?: boolean;
}

/**
 * Determines whether the onboarding wizard should auto-open on authenticated launch.
 *
 * - `?onboarding=1` forces open (useful for previews and guided demos).
 * - `?onboarding=0` or `?quick=1` suppresses auto-open.
 * - Already completed (`sovrel.onboarding.completed.v1 === '1'`) suppresses auto-open.
 * - Automated browsers (`navigator.webdriver`) and returning users with existing
 *   local preferences do not get blocked unexpectedly.
 */
export function shouldAutoOpenOnboarding(
  options: AutoOpenOnboardingOptions = {},
): boolean {
  const storage = options.storage ?? desktopBridge.storage;
  const search =
    options.search ?? (typeof window !== 'undefined' ? window.location.search : '');
  const params = new URLSearchParams(search);
  if (params.get('onboarding') === '1') return true;
  if (params.get('onboarding') === '0' || params.get('quick') === '1') return false;
  if (isOnboardingCompleted(storage)) return false;

  const isWebdriver =
    options.webdriver ?? (typeof navigator !== 'undefined' && Boolean(navigator.webdriver));
  if (isWebdriver) return false;

  if (hasExistingUserPrefs(storage)) return false;
  return true;
}

/** Dispatches a window event so any surface (e.g., Settings) can reopen onboarding. */
export function reopenOnboardingWizard(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(ONBOARDING_REOPEN_EVENT));
}

export function isTourCompleted(
  storage: KeyValueStore = desktopBridge.storage,
): boolean {
  try {
    return storage.getItem(SPOTLIGHT_TOUR_COMPLETED_KEY) === '1';
  } catch {
    return false;
  }
}

export function markTourCompleted(
  storage: KeyValueStore = desktopBridge.storage,
): void {
  try {
    storage.setItem(SPOTLIGHT_TOUR_COMPLETED_KEY, '1');
  } catch {
    /* private mode */
  }
}

export function resetTourCompleted(
  storage: KeyValueStore = desktopBridge.storage,
): void {
  try {
    storage.removeItem(SPOTLIGHT_TOUR_COMPLETED_KEY);
  } catch {
    /* private mode */
  }
}

/**
 * Determines whether the spotlight tour should auto-open on launch.
 * Suppresses auto-open for webdriver runs, `?onboarding=0`/`?quick=1`,
 * returning users with existing prefs, and users who already completed the tour.
 */
export function shouldAutoOpenTour(
  options: AutoOpenOnboardingOptions = {},
): boolean {
  const storage = options.storage ?? desktopBridge.storage;
  const search =
    options.search ?? (typeof window !== 'undefined' ? window.location.search : '');
  const params = new URLSearchParams(search);
  if (params.get('tour') === '1') return true;
  if (params.get('tour') === '0' || params.get('onboarding') === '0' || params.get('quick') === '1') {
    return false;
  }
  if (isTourCompleted(storage)) return false;

  const isWebdriver =
    options.webdriver ?? (typeof navigator !== 'undefined' && Boolean(navigator.webdriver));
  if (isWebdriver) return false;

  if (hasExistingUserPrefs(storage)) return false;
  return true;
}

/** Dispatches a window event so any surface (e.g., Settings or OnboardingWizard) can open the spotlight tour. */
export function openSpotlightTour(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(SPOTLIGHT_TOUR_OPEN_EVENT));
}

export function resolveLocalHost(hosts: readonly Host[]): Host | null {
  if (hosts.length === 0) return null;
  return (
    hosts.find((host) => host.kind === 'local' && host.enabled !== false) ??
    hosts.find((host) => host.kind === 'local') ??
    hosts.find((host) => host.enabled !== false) ??
    hosts[0] ??
    null
  );
}
