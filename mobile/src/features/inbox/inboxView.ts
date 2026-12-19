import type { MobileInboxItem } from './types';

export type InboxFilter = 'all' | MobileInboxItem['kind'];

const STATUS_ORDER: Readonly<Record<MobileInboxItem['status'], number>> = {
  acting: 0,
  open: 1,
  outcome_unknown: 2,
  expired: 3,
  resolved: 4,
};

const SEVERITY_ORDER: Readonly<Record<MobileInboxItem['severity'], number>> = {
  danger: 0,
  warning: 1,
  normal: 2,
};

function compareItems(left: MobileInboxItem, right: MobileInboxItem): number {
  const status = STATUS_ORDER[left.status] - STATUS_ORDER[right.status];
  if (status !== 0) return status;
  const severity = SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity];
  if (severity !== 0) return severity;
  if (left.expiresAt !== null && right.expiresAt !== null && left.expiresAt !== right.expiresAt) {
    return left.expiresAt - right.expiresAt;
  }
  if (left.expiresAt !== null && right.expiresAt === null) return -1;
  if (left.expiresAt === null && right.expiresAt !== null) return 1;
  const created = right.createdAt - left.createdAt;
  return created !== 0 ? created : left.id.localeCompare(right.id);
}

export function filterAndSortInboxItems(
  items: readonly MobileInboxItem[],
  filter: InboxFilter,
): readonly MobileInboxItem[] {
  return items
    .filter((item) => filter === 'all' || item.kind === filter)
    .sort(compareItems);
}
