import { createFixtureArtifactGateway } from '../features/artifacts/fixtureGateway';
import { useFixtureComposer } from '../features/composer/useFixtureComposer';
import { createFixtureInboxGateway } from '../features/inbox/fixtureGateway';
import { createFixtureModelGateway } from '../features/models/fixtureGateway';
import { createFixtureRunsGateway } from '../features/runs/fixtureGateway';
import { createFixtureSessionGateway } from '../features/session/fixtureGateway';
import type { ReadyGatewaySource } from '../features/session/gatewaySource';
import { useFixtureSettings } from '../features/settings/useFixtureSettings';
import { useFixtureTemplates } from '../features/templates/useFixtureTemplates';
import { useFixtureUsage } from '../features/usage/useFixtureUsage';
import { createFixtureWorkGateway } from '../features/work/fixtureGateway';
import { FIXTURE_GATEWAY_IDENTITY } from './fixtureIdentity';
import { demoData } from '../fixtures/demoData';
import type { ScenarioId, SessionSummary } from '../domain/types';
import type { DemoRuntime } from './runtimeContract';

function createFixtureGatewaySource(scenarioId: ScenarioId): ReadyGatewaySource {
  return {
    state: 'ready',
    identity: FIXTURE_GATEWAY_IDENTITY,
    work: createFixtureWorkGateway(scenarioId),
    session: createFixtureSessionGateway(scenarioId),
    fixtureControls: true,
  };
}

function createDemoComposeCatalog() {
  return {
    workspaces: demoData.hosts.flatMap((host) =>
      host.workspaces.map((workspace) => ({
        id: workspace.id,
        label: `${host.name} · ${workspace.name}`,
      })),
    ),
    assistants: demoData.assistants,
  };
}

export const demoRuntime: DemoRuntime = {
  createGatewaySource: createFixtureGatewaySource,
  createRunsSource(scenarioId) {
    return {
      identity: FIXTURE_GATEWAY_IDENTITY,
      runs: createFixtureRunsGateway(scenarioId),
      artifactsForTask: () => createFixtureArtifactGateway(scenarioId),
    };
  },
  createInboxGateway: createFixtureInboxGateway,
  createDirectAssistantClient: createFixtureModelGateway,
  createComposeCatalog: createDemoComposeCatalog,
  useDemoComposer(enabled, session: SessionSummary | null, scenarioId) {
    return useFixtureComposer(session, scenarioId, enabled);
  },
  useDemoUsage(enabled, scenarioId, initialRange) {
    return useFixtureUsage(scenarioId, initialRange, enabled);
  },
  useDemoTemplates(enabled, scenarioId) {
    return useFixtureTemplates(scenarioId, enabled);
  },
  useDemoSettings(enabled, initial) {
    return useFixtureSettings(initial, enabled);
  },
};
