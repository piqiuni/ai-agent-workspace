import {
  createExpoSecureKeyValueStore,
  type SecureKeyValueStore,
} from '../../security/secureKeyValueStore';
import { isOpaqueUserScope } from '../../transport/e2eeContracts';
import { mobileRouteKey } from '../../transport/routes/routeSelection';
import { loadComposerConnectionUnknownOperationIds } from '../composer/unknownWriteGuard';
import { validRecoveredGuards } from '../inbox/inboxRecoveryValidation';
import { loadSecureInboxRecoveryStore } from '../inbox/secureRecoveryStore';
import {
  createOperationRecoveryJournal,
  operationRecoveryScopeKey,
  recoverConnectedRoute,
  type OperationRecoveryJournal,
  type OperationRecoveryScope,
} from '../recovery';
import {
  isReadyState,
  type ApprovedGatewayRecord,
  type AutomaticConnectionBlock,
  type ConnectionState,
} from './types';

export type ConnectionRecoveryStatus =
  | 'idle'
  | 'checking'
  | 'required'
  | 'unavailable'
  | 'recovering'
  | 'failed';

export type ConnectionRecoveryReadResult =
  | {
      readonly status: 'ready';
      readonly scope: OperationRecoveryScope;
      readonly journal: OperationRecoveryJournal;
      readonly unknownOperationIds: readonly string[];
      readonly block: AutomaticConnectionBlock | null;
    }
  | { readonly status: 'unscoped' }
  | { readonly status: 'unavailable' };

export interface ConnectionRouteRecoveryController {
  getState(): ConnectionState;
  connectRoute(routeKey: string): Promise<ConnectionState>;
  disconnect(): Promise<void>;
}

export type ConnectionRouteRecoveryResult =
  | {
      readonly ok: true;
      readonly unknownOperationIds: readonly string[];
      readonly block: AutomaticConnectionBlock | null;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'unscoped'
        | 'journal_unavailable'
        | 'route_unknown'
        | 'recovery_failed';
    };

export function authenticatedConnectionRecoveryScope(
  record: ApprovedGatewayRecord | null,
  state: ConnectionState,
): OperationRecoveryScope | null {
  if (
    !record ||
    !state.hasApprovedGateway ||
    state.gateway?.id !== record.gateway.id ||
    state.deviceId !== record.deviceId ||
    state.deviceStatus !== 'active' ||
    state.lastConnectedAt === undefined ||
    !Number.isSafeInteger(state.lastConnectedAt) ||
    state.lastConnectedAt < 0 ||
    !isOpaqueUserScope(state.userScope)
  ) {
    return null;
  }
  const scope = Object.freeze({
    gatewayId: record.gateway.id,
    deviceId: record.deviceId,
    userScope: state.userScope,
  });
  try {
    operationRecoveryScopeKey(scope);
    return scope;
  } catch {
    return null;
  }
}

export async function readConnectionRecovery(input: {
  readonly record: ApprovedGatewayRecord | null;
  readonly state: ConnectionState;
  readonly storage?: SecureKeyValueStore;
}): Promise<ConnectionRecoveryReadResult> {
  const scope = authenticatedConnectionRecoveryScope(input.record, input.state);
  if (!scope) return { status: 'unscoped' };
  const storage = input.storage ?? createExpoSecureKeyValueStore();
  const journal = createOperationRecoveryJournal(scope, { storage });
  let entries: Awaited<ReturnType<OperationRecoveryJournal['load']>>;
  try {
    entries = await journal.load();
  } catch {
    return { status: 'unavailable' };
  }
  let composerOperationIds: readonly string[];
  let inboxOperationIds: readonly string[];
  try {
    composerOperationIds = await loadComposerConnectionUnknownOperationIds(scope, storage);
    const inbox = await loadSecureInboxRecoveryStore(
      `real:scope:${operationRecoveryScopeKey(scope)}`,
      storage,
      `real:${scope.gatewayId}:${scope.deviceId}`,
    );
    const guards = validRecoveredGuards(inbox.read());
    if (!guards) throw new Error('inbox_recovery_unavailable');
    inboxOperationIds = Object.freeze(
      guards
        .filter((guard) => guard.status === 'outcome_unknown')
        .map((guard) => guard.operationId),
    );
  } catch {
    return { status: 'unavailable' };
  }
  const unknownOperationIds = Object.freeze(
    [...new Set([
      ...entries
        .filter((entry) => entry.state === 'outcome_unknown')
        .map((entry) => entry.operationId),
      ...composerOperationIds,
      ...inboxOperationIds,
    ])].sort(),
  );
  return {
    status: 'ready',
    scope,
    journal,
    unknownOperationIds,
    block: unknownOperationIds.length > 0 ? 'write_outcome_unknown' : null,
  };
}

export async function readAutomaticConnectionRecoveryBlock(input: {
  readonly record: ApprovedGatewayRecord | null;
  readonly state: ConnectionState;
  readonly storage?: SecureKeyValueStore;
}): Promise<AutomaticConnectionBlock | null> {
  if (input.state.lastConnectedAt === undefined || input.state.userScope === undefined) {
    return null;
  }
  const recovery = await readConnectionRecovery(input);
  return recovery.status === 'ready' ? recovery.block : 'recovery_unavailable';
}

export async function recoverConnectionOnRoute(input: {
  readonly record: ApprovedGatewayRecord | null;
  readonly state: ConnectionState;
  readonly routeKey: string;
  readonly storage?: SecureKeyValueStore;
  readonly controller: ConnectionRouteRecoveryController;
}): Promise<ConnectionRouteRecoveryResult> {
  const recovery = await readConnectionRecovery(input);
  if (recovery.status === 'unscoped') return { ok: false, reason: 'unscoped' };
  if (recovery.status === 'unavailable') {
    return { ok: false, reason: 'journal_unavailable' };
  }
  if (!input.record?.routes.some((route) => mobileRouteKey(route) === input.routeKey)) {
    return { ok: false, reason: 'route_unknown' };
  }

  await input.controller.disconnect();
  let result: Awaited<ReturnType<typeof recoverConnectedRoute>>;
  try {
    result = await recoverConnectedRoute({
      routes: input.record.routes,
      routeKey: input.routeKey,
      journal: recovery.journal,
      additionalUnknownOperationIds: recovery.unknownOperationIds,
      recoveryRequired: recovery.unknownOperationIds.length > 0,
      dialer: {
        async connect(routeKey) {
          const connected = await input.controller.connectRoute(routeKey);
          if (
            !isReadyState(connected) ||
            !connected.connectionEpoch ||
            !connected.capabilitySetDigest
          ) {
            throw new Error('route_recovery_connect_failed');
          }
          return {
            connectionEpoch: connected.connectionEpoch,
            capabilityDigest: connected.capabilitySetDigest,
          };
        },
        disconnect: () => input.controller.disconnect(),
      },
    });
  } catch {
    return { ok: false, reason: 'recovery_failed' };
  }
  if (!result.ok) return { ok: false, reason: 'recovery_failed' };
  const updated = await readConnectionRecovery({
    record: input.record,
    state: input.controller.getState(),
    ...(input.storage ? { storage: input.storage } : {}),
  });
  if (updated.status !== 'ready') {
    return {
      ok: true,
      unknownOperationIds: recovery.unknownOperationIds,
      block: 'recovery_unavailable',
    };
  }
  return {
    ok: true,
    unknownOperationIds: updated.unknownOperationIds,
    block: updated.block,
  };
}
