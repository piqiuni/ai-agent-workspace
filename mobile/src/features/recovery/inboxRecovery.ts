import type {
  InboxGatewayClient,
  InboxItemGuard,
} from '../inbox/types';
import {
  dispositionForRecoveryStatus,
  queryRecoveryOperationStatus,
} from './operationStatus';

const MAX_RECONCILE_GUARDS = 64;

export interface ReconciledInboxGuards {
  readonly guards: readonly InboxItemGuard[];
  readonly confirmedSuccessItemIds: readonly string[];
  readonly changed: boolean;
}

export async function reconcileInboxRecoveryGuards(
  client: InboxGatewayClient,
  guards: ReadonlyMap<string, InboxItemGuard>,
): Promise<ReconciledInboxGuards> {
  if (!client.resolveOperation) {
    return Object.freeze({
      guards: Object.freeze([...guards.values()].map((guard) => Object.freeze({ ...guard }))),
      confirmedSuccessItemIds: Object.freeze([]),
      changed: false,
    });
  }
  const unknown = [...guards.values()]
    .filter((guard) => guard.status === 'outcome_unknown')
    .slice(0, MAX_RECONCILE_GUARDS);
  if (unknown.length === 0) {
    return Object.freeze({
      guards: Object.freeze([...guards.values()].map((guard) => Object.freeze({ ...guard }))),
      confirmedSuccessItemIds: Object.freeze([]),
      changed: false,
    });
  }
  const resolutions = await Promise.all(
    unknown.map(async (guard) => ({
      guard,
      resolution: await queryRecoveryOperationStatus(client, guard.operationId, 2_000),
    })),
  );
  const next = new Map(guards);
  const confirmedSuccess: string[] = [];
  let changed = false;
  for (const { guard, resolution } of resolutions) {
    const disposition = dispositionForRecoveryStatus(resolution.state);
    if (disposition === 'known_noop') {
      next.delete(guard.itemId);
      changed = true;
    } else if (disposition === 'known_success') {
      confirmedSuccess.push(guard.itemId);
    }
  }
  return Object.freeze({
    guards: Object.freeze([...next.values()].map((guard) => Object.freeze({ ...guard }))),
    confirmedSuccessItemIds: Object.freeze(confirmedSuccess),
    changed,
  });
}
