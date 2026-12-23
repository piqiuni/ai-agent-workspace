import { useEffect, useRef, useState } from 'react';
import { createFixturePreferenceStorage } from './fixtureStorage';
import { MobileSettingsController } from './settingsController';
import { serializeMobilePreferences } from './settingsPolicy';
import {
  DEFAULT_MOBILE_PREFERENCES,
  INITIAL_MOBILE_SETTINGS_STATE,
  type MobilePreferences,
  type MobileSettingsState,
  type MobileSettingsUpdateResult,
} from './types';

export function useFixtureSettings(
  initial?: Pick<MobilePreferences, 'theme' | 'language'>,
  enabled = true,
): {
  readonly state: MobileSettingsState;
  readonly controller: MobileSettingsController | null;
  update: (patch: unknown) => Promise<MobileSettingsUpdateResult>;
  reset: () => Promise<MobileSettingsUpdateResult>;
  reload: () => Promise<void>;
} {
  const [state, setState] = useState<MobileSettingsState>(INITIAL_MOBILE_SETTINGS_STATE);
  const controllerRef = useRef<MobileSettingsController | null>(null);
  const initialSeedRef = useRef<string | null | undefined>(undefined);
  if (initialSeedRef.current === undefined) {
    initialSeedRef.current = initial
      ? serializeMobilePreferences({
          ...DEFAULT_MOBILE_PREFERENCES,
          theme: initial.theme,
          language: initial.language,
        })
      : null;
  }

  useEffect(() => {
    if (!enabled) {
      controllerRef.current = null;
      setState(INITIAL_MOBILE_SETTINGS_STATE);
      return undefined;
    }
    const controller = new MobileSettingsController(
      createFixturePreferenceStorage(initialSeedRef.current ?? null),
    );
    controllerRef.current = controller;
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);
    void controller.load();
    return () => {
      unsubscribe();
      controllerRef.current = null;
      void controller.dispose();
    };
  }, [enabled]);

  return {
    state,
    controller: controllerRef.current,
    update: (patch) =>
      controllerRef.current?.update(patch) ??
      Promise.resolve({
        ok: false,
        code: 'preferences_not_ready',
        preferences: state.preferences,
      }),
    reset: () =>
      controllerRef.current?.reset() ??
      Promise.resolve({
        ok: false,
        code: 'preferences_not_ready',
        preferences: state.preferences,
      }),
    reload: () => controllerRef.current?.load() ?? Promise.resolve(),
  };
}
