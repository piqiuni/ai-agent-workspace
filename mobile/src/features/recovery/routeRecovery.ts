import { GatewayRouteManager as RouteManager } from '../../transport/routes/routeManager';
import { isMobileOperationId } from '../../shared/mobileOperationIds';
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
  readonly additionalUnknownOperationIds?: readonly string[];
  readonly recoveryRequired?: boolean;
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
  const unknownOperationIds = [
    ...new Set([
      ...entries
        .filter((entry) => entry.state === 'outcome_unknown')
        .map((entry) => entry.operationId),
      ...(input.additionalUnknownOperationIds ?? []),
    ]),
  ];
  const restorableOperationIds = unknownOperationIds.filter(isMobileOperationId).slice(0, 1_000);
  if (restorableOperationIds.length > 0) {
    input.manager.restoreUnknownWrites(restorableOperationIds);
  }
  return input.manager.switchTo(input.routeKey, {
    strict: input.strict ?? true,
    recovery: unknownOperationIds.length > 0 || input.recoveryRequired === true,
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
  readonly additionalUnknownOperationIds?: readonly string[];
  readonly recoveryRequired?: boolean;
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
    ...(input.additionalUnknownOperationIds
      ? { additionalUnknownOperationIds: input.additionalUnknownOperationIds }
      : {}),
    ...(input.recoveryRequired === undefined
      ? {}
      : { recoveryRequired: input.recoveryRequired }),
  });
}
