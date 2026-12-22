import { demoData } from '../../fixtures/demoData';
import type { HostGroup, ProviderId, ScenarioId } from '../../domain/types';
import type {
  WorkCursor,
  WorkGatewayClient,
  WorkGatewaySubscription,
  WorkGatewayWireHost,
  WorkGatewayWireProvider,
  WorkGatewayWireSession,
  WorkGatewayWireSnapshot,
} from './types';

export interface FixtureWorkGatewayClient extends WorkGatewayClient {
  fetchSnapshot(input: {
    readonly cursor: WorkCursor | null;
  }): Promise<WorkGatewayWireSnapshot>;
}

function protocolProvider(provider: ProviderId): WorkGatewayWireProvider | null {
  if (provider === 'claude') return 'claude-code';
  if (provider === 'codex' || provider === 'agy') return provider;
  return null;
}

function protocolHosts(hosts: readonly HostGroup[]): WorkGatewayWireHost[] {
  return hosts.map((host) => ({
    ...host,
    workspaces: host.workspaces.map((workspace) => ({
      ...workspace,
      sessions: workspace.sessions
        .flatMap((session): WorkGatewayWireSession[] => {
          const provider = protocolProvider(session.provider);
          return provider ? [{ ...session, provider }] : [];
        }),
    })),
  }));
}

const SNAPSHOT: WorkGatewayWireSnapshot = {
  streamId: 'work.overview',
  epoch: 'fixture-work-v1',
  seq: 0,
  hosts: protocolHosts(demoData.hosts),
  attention: demoData.attention,
};

const EMPTY_SNAPSHOT: WorkGatewayWireSnapshot = {
  streamId: 'work.overview',
  epoch: 'fixture-work-v1',
  seq: 0,
  hosts: [],
  attention: [],
};

export function createFixtureWorkGateway(scenarioId: ScenarioId): FixtureWorkGatewayClient {
  return {
    fetchSnapshot() {
      if (scenarioId === 'loading') {
        return new Promise<WorkGatewayWireSnapshot>(() => undefined);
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
      return Promise.resolve<WorkGatewaySubscription>({
        ack() {},
        close() {},
      });
    },
  };
}
