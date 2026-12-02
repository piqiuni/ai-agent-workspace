import type { AcpUsage } from './api';
import { asRecord, readNumber, readString } from './format';

/** Shared reader for ACP `usage` events and Codex rollout usage projections. */
export function readUsage(data: unknown): AcpUsage | null {
  const record = asRecord(data);
  if (!record) return null;
  const used = readNumber(record, 'used');
  const size = readNumber(record, 'size');
  const steps = readNumber(record, 'steps') ?? 0;
  const cost = asRecord(record.cost);
  const amount = cost ? readNumber(cost, 'amount') : null;
  const currency = cost ? readString(cost, 'currency') : null;
  return {
    used,
    size,
    cost: amount !== null && currency ? { amount, currency } : null,
    steps,
    updatedAt: readNumber(record, 'sampledAt') ?? readNumber(record, 'updatedAt') ?? Date.now(),
  };
}

export type UsageTone = 'warn' | 'hot' | null;

/** Context pressure is advisory; it never blocks the session. */
export function usageTone(used: number | null): UsageTone {
  if (used === null || !Number.isFinite(used)) return null;
  if (used >= 400_000) return 'hot';
  if (used >= 300_000) return 'warn';
  return null;
}
