import { demoData } from '../../fixtures/demoData';
import type { HostGroup, ScenarioId, SessionSummary } from '../../domain/types';
import type {
  WorkGatewayClient,
  WorkGatewaySnapshot,
  WorkGatewaySubscription,
} from './types';

function protocolHosts(hosts: HostGroup[]): HostGroup[] {
  return hosts.map((host) => ({
    ...host,
    workspaces: host.workspaces.map((workspace) => ({
      ...workspace,
      sessions: workspace.sessions
        .filter((session) => session.provider !== 'direct')
        .map((session) => ({
          ...session,
          provider: (session.provider === 'claude' ? 'claude-code' : session.provider) as SessionSummary['provider'],
        })),
    })),
  }));
}

const SNAPSHOT: WorkGatewaySnapshot = {
  epoch: 'fixture-work-v1',
  sequence: 0,
  hosts: protocolHosts(demoData.hosts),
  attention: demoData.attention,
};

const EMPTY_SNAPSHOT: WorkGatewaySnapshot = {
  epoch: 'fixture-work-v1',
  sequence: 0,
  hosts: [],
  attention: [],
};

export function createFixtureWorkGateway(scenarioId: ScenarioId): WorkGatewayClient {
  return {
    fetchSnapshot() {
      if (scenarioId === 'loading') {
        return new Promise<WorkGatewaySnapshot>(() => undefined);
      }
      if (scenarioId === 'error') {
        return Promise.reject(Object.assign(new Error('snapshot failed'), { code: 'snapshot_failed' }));
      }
      return Promise.resolve(scenarioId === 'empty' ? EMPTY_SNAPSHOT : SNAPSHOT);
    },
    subscribe() {
      if (scenarioId === 'offline') {
        return Promise.reject(
          Object.assign(new Error('transport offline'), { code: 'transport_offline' }),
        );
      }
      return Promise.resolve<WorkGatewaySubscription>({ close() {} });
    },
  };
}
