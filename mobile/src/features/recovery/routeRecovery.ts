import { GatewayRouteManager as RouteManager } from '../../transport/routes/routeManager';
import type { RouteSwitchResult } from '../../transport/routes/types';
import type { MobileRouteDescriptor } from '../../security/contracts';
import type {
  OperationRecoveryJournal,
  RecoveryJournalEntry,
} from './operationJournal';

export async function recoverAuthorizedRouteWithJournal(input: {
  readonly manager: RouteManager;
  readonly journal: OperationRecoveryJournal;
  readonly routeKey: string;
  readonly strict?: boolean;
}): Promise<RouteSwitchResult> {
  let entries: readonly RecoveryJournalEntry[];
  try {
    entries = await input.journal.load();
  } catch {
    return Object.freeze({
      ok: false,
      routeKey: null,
      reason: 'all_routes_failed',
    });
  }
  const unknownOperationIds = entries
    .filter((entry) => entry.state === 'outcome_unknown')
    .map((entry) => entry.operationId);
  if (unknownOperationIds.length > 0) {
    input.manager.restoreUnknownWrites(unknownOperationIds);
  }
  return input.manager.switchTo(input.routeKey, {
    strict: input.strict ?? true,
    recovery: unknownOperationIds.length > 0,
  });
}

export interface ConnectedRecoveryDialer {
  connect(routeKey: string): Promise<{
    readonly connectionEpoch: string;
    readonly capabilityDigest: string;
  }>;
  disconnect(): Promise<void>;
}

export async function recoverConnectedRoute(input: {
  readonly routes: readonly MobileRouteDescriptor[];
  readonly routeKey: string;
  readonly journal: OperationRecoveryJournal;
  readonly dialer: ConnectedRecoveryDialer;
  readonly disposeTimeoutMs?: number;
}): Promise<RouteSwitchResult> {
  const manager = new RouteManager({
    routes: input.routes,
    policy: {
      preferredKinds: ['relay', 'ssh'],
      allowAutomaticFallback: false,
      failureCooldownMs: 0,
    },
    connector: {
      async connect(connectInput) {
        const connected = await input.dialer.connect(connectInput.routeKey);
        return {
          authenticated: true,
          protocolVersion: 1,
          capabilityDigest: connected.capabilityDigest,
          async resync() {
            return {
              authenticated: true as const,
              cursor: `${connected.connectionEpoch}:${connectInput.generation}`,
              capabilityDigest: connected.capabilityDigest,
            };
          },
          async close() {
            await input.dialer.disconnect();
          },
        };
      },
    },
    ...(input.disposeTimeoutMs === undefined
      ? {}
      : { disposeTimeoutMs: input.disposeTimeoutMs }),
  });
  return recoverAuthorizedRouteWithJournal({
    manager,
    journal: input.journal,
    routeKey: input.routeKey,
    strict: true,
  });
}
