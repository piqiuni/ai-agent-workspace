import type { ScenarioId } from '../../domain/types';
import {
  MobileTemplateGatewayError,
  type MobilePromptTemplate,
  type MobileTemplateGatewayClient,
} from './types';

const FIXTURE_TEMPLATES: readonly MobilePromptTemplate[] = [
  {
    id: 'review-boundary',
    title: 'Security boundary review',
    description: 'Review a change for trust boundaries, unsafe defaults, and missing tests.',
    category: 'Review',
    prompt:
      'Review the selected change for security boundaries, unsafe defaults, and missing regression tests. Report concrete risks before proposing edits.',
    targetProvider: 'any',
  },
  {
    id: 'debug-regression',
    title: 'Regression debug plan',
    description: 'Reproduce a failure, isolate its cause, and prove the fix.',
    category: 'Debugging',
    prompt:
      'Reproduce the reported regression with the smallest deterministic case. Explain the root cause, implement the scoped fix, and run the relevant tests.',
    targetProvider: 'codex',
  },
  {
    id: 'release-summary',
    title: 'Release note draft',
    description: 'Summarize user-visible changes and verification boundaries.',
    category: 'Writing',
    prompt:
      'Draft concise release notes from the completed changes. Separate user-visible impact, verification evidence, and known limitations.',
    targetProvider: 'claude',
  },
];

export function createFixtureTemplateGateway(
  scenarioId: ScenarioId,
): MobileTemplateGatewayClient {
  return {
    readTemplates() {
      if (scenarioId === 'loading') {
        return new Promise<unknown>(() => undefined);
      }
      if (scenarioId === 'error') {
        return Promise.reject(new MobileTemplateGatewayError('unknown'));
      }
      if (scenarioId === 'empty') return Promise.resolve([]);
      return Promise.resolve(FIXTURE_TEMPLATES.map((template) => ({ ...template })));
    },
  };
}
