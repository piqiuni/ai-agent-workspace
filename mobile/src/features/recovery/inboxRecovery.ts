import type {
  InboxGatewayClient,
  InboxItemGuard,
  MobileInboxItem,
} from '../inbox/types';
import {
  dispositionForRecoveryStatus,
  queryRecoveryOperationStatus,
  type RecoveryStatusDisposition,
} from './operationStatus';

const MAX_RECONCILE_GUARDS = 64;

export interface InboxGuardReconcileDecision {
  readonly itemId: string;
  readonly operationId: string;
  readonly disposition: RecoveryStatusDisposition;
}

export interface InboxGuardSnapshotProjection {
  readonly output: readonly MobileInboxItem[];
  readonly nextGuards: Map<string, InboxItemGuard>;
  readonly nextConfirmed: ReadonlySet<string>;
  readonly changed: boolean;
}

export async function reconcileInboxRecoveryGuards(
  client: InboxGatewayClient,
  guards: ReadonlyMap<string, InboxItemGuard>,
): Promise<readonly InboxGuardReconcileDecision[]> {
  if (!client.resolveOperation) return Object.freeze([]);
  const unknown = [...guards.values()]
    .filter((guard) => guard.status === 'outcome_unknown')
    .slice(0, MAX_RECONCILE_GUARDS);
  if (unknown.length === 0) return Object.freeze([]);
  const resolutions = await Promise.all(
    unknown.map(async (guard) => ({
      guard,
      resolution: await queryRecoveryOperationStatus(client, guard.operationId, 2_000),
    })),
  );
  return Object.freeze(
    resolutions.map(({ guard, resolution }) =>
      Object.freeze({
        itemId: guard.itemId,
        operationId: guard.operationId,
        disposition: dispositionForRecoveryStatus(resolution.state),
      }),
    ),
  );
}

export function projectInboxGuardSnapshot(input: {
  readonly items: readonly MobileInboxItem[];
  readonly authoritative: boolean;
  readonly guards: ReadonlyMap<string, InboxItemGuard>;
  readonly confirmedByLedger: ReadonlySet<string>;
  readonly now: number;
}): InboxGuardSnapshotProjection {
  const nextGuards = new Map(input.guards);
  const nextConfirmed = new Set(input.confirmedByLedger);
  const output = input.items.map((item) => {
    const expired =
      item.expiresAt !== null &&
      item.expiresAt <= input.now &&
      item.status === 'open'
        ? Object.freeze({ ...item, status: 'expired' as const })
        : item;
    const guard = input.guards.get(item.id);
    if (!guard) return expired;
    const snapshotTerminal =
      (item.status === 'resolved' || item.status === 'expired') &&
      item.revision >= guard.revision;
    if (snapshotTerminal) {
      nextGuards.delete(item.id);
      nextConfirmed.delete(item.id);
      return expired;
    }
    return Object.freeze({
      ...expired,
      status: guard.status,
      revision: Math.max(expired.revision, guard.revision),
    });
  });
  if (input.authoritative) {
    const liveIds = new Set(input.items.map((item) => item.id));
    for (const [itemId, guard] of nextGuards) {
      if (!liveIds.has(itemId) && guard.status !== 'outcome_unknown') {
        nextGuards.delete(itemId);
        nextConfirmed.delete(itemId);
      } else if (!liveIds.has(itemId) && nextConfirmed.has(itemId)) {
        nextGuards.delete(itemId);
        nextConfirmed.delete(itemId);
      }
    }
  }
  return {
    output: Object.freeze(output),
    nextGuards,
    nextConfirmed,
    changed: nextGuards.size !== input.guards.size,
  };
}
