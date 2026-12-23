import { INITIAL_COMPOSER_STATE } from '../features/composer/types';
import type { ReadyGatewaySource } from '../features/session/gatewaySource';
import { INITIAL_MOBILE_TEMPLATE_STATE } from '../features/templates/types';
import { INITIAL_MOBILE_USAGE_STATE } from '../features/usage/types';
import type { ScenarioId, SessionSummary } from '../domain/types';
import type { DemoRuntime } from './runtimeContract';

export const demoRuntime: DemoRuntime = {
  available: false,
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
};
