import { useEffect, useRef, useState } from 'react';
import { createFixturePreferenceStorage } from './fixtureStorage';
import { MobileSettingsController } from './settingsController';
import {
  INITIAL_MOBILE_SETTINGS_STATE,
  type MobileSettingsState,
  type MobileSettingsUpdateResult,
} from './types';

export function useFixtureSettings(): {
  readonly state: MobileSettingsState;
  readonly controller: MobileSettingsController | null;
  update: (patch: unknown) => Promise<MobileSettingsUpdateResult>;
  reset: () => Promise<MobileSettingsUpdateResult>;
  reload: () => Promise<void>;
} {
  const [state, setState] = useState<MobileSettingsState>(INITIAL_MOBILE_SETTINGS_STATE);
  const controllerRef = useRef<MobileSettingsController | null>(null);

  useEffect(() => {
    const controller = new MobileSettingsController(createFixturePreferenceStorage());
    controllerRef.current = controller;
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);
    void controller.load();
    return () => {
      unsubscribe();
      controllerRef.current = null;
      void controller.dispose();
    };
  }, []);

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
