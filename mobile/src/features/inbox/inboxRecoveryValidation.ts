import { isInboxOperationId } from './inboxValidation';
import type { InboxItemGuard } from './types';

const MAX_RECOVERED_GUARDS = 10_000;
const GUARD_STATUSES = new Set(['resolved', 'expired', 'outcome_unknown']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function safeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

export function validRecoveredGuards(value: unknown): readonly InboxItemGuard[] | null {
  if (!Array.isArray(value) || value.length > MAX_RECOVERED_GUARDS) return null;
  const itemIds = new Set<string>();
  const guards: InboxItemGuard[] = [];
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      !safeId(entry.itemId) ||
      itemIds.has(entry.itemId) ||
      !isInboxOperationId(entry.operationId) ||
      typeof entry.revision !== 'number' ||
      !Number.isSafeInteger(entry.revision) ||
      entry.revision < 1 ||
      !GUARD_STATUSES.has(entry.status as string)
    ) {
      return null;
    }
    itemIds.add(entry.itemId);
    guards.push(
      Object.freeze({
        itemId: entry.itemId,
        operationId: entry.operationId,
        revision: entry.revision,
        status: entry.status as InboxItemGuard['status'],
      }),
    );
  }
  return Object.freeze(guards);
}
