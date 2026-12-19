import { demoData } from '../../fixtures/demoData';
import type { ScenarioId } from '../../domain/types';
import type {
  WorkGatewayClient,
  WorkGatewaySnapshot,
  WorkGatewaySubscription,
} from './types';

const SNAPSHOT: WorkGatewaySnapshot = {
  epoch: 'fixture-work-v1',
  sequence: 0,
  hosts: demoData.hosts,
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
