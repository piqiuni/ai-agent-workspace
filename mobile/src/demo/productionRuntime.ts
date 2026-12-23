import { INITIAL_COMPOSER_STATE } from '../features/composer/types';
import type { ReadyGatewaySource } from '../features/session/gatewaySource';
import { INITIAL_MOBILE_SETTINGS_STATE } from '../features/settings/types';
import { INITIAL_MOBILE_TEMPLATE_STATE } from '../features/templates/types';
import { INITIAL_MOBILE_USAGE_STATE } from '../features/usage/types';
import type { ScenarioId, SessionSummary } from '../domain/types';
import type { DemoRuntime } from './runtimeContract';

const unavailableSettingsResult = Object.freeze({
  ok: false,
  code: 'preferences_not_ready' as const,
  preferences: INITIAL_MOBILE_SETTINGS_STATE.preferences,
});

export const demoRuntime: DemoRuntime = {
  createGatewaySource(_scenarioId: ScenarioId): ReadyGatewaySource | null {
    return null;
  },
  createRunsSource() {
    return null;
  },
  createInboxGateway() {
    return null;
  },
  createDirectAssistantClient() {
    return null;
  },
  createComposeCatalog() {
    return null;
  },
  useDemoComposer() {
    return { state: INITIAL_COMPOSER_STATE, controller: null };
  },
  useDemoUsage(_enabled, _scenarioId, initialRange = '7d') {
    return {
      state: Object.freeze({ ...INITIAL_MOBILE_USAGE_STATE, range: initialRange }),
      controller: null,
      reload: async () => undefined,
    };
  },
  useDemoTemplates() {
    return {
      state: INITIAL_MOBILE_TEMPLATE_STATE,
      controller: null,
      refresh: async () => undefined,
    };
  },
  useDemoSettings() {
    return {
      state: INITIAL_MOBILE_SETTINGS_STATE,
      controller: null,
      update: async () => unavailableSettingsResult,
      reset: async () => unavailableSettingsResult,
      reload: async () => undefined,
    };
  },
};
