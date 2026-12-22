import assert from 'node:assert/strict';
import test from 'node:test';
import { filterAndSortInboxItems } from '../src/features/inbox/inboxView';
import type { MobileInboxItem } from '../src/features/inbox/types';

function item(
  id: string,
  overrides: Partial<MobileInboxItem> = {},
): MobileInboxItem {
  return {
    id,
    kind: 'approval',
    title: id,
    summary: id,
    sessionId: 'session-1',
    workspaceLabel: 'workspace',
    hostLabel: 'host',
    createdAt: 1_000,
    expiresAt: null,
    severity: 'normal',
    allowedActions: ['approve', 'deny'],
    requiresConfirmation: false,
    revision: 1,
    status: 'open',
    form: [],
    ...overrides,
  };
}

test('Inbox ordering puts actionable and dangerous items first without mutating the snapshot', () => {
  const resolved = item('resolved', { status: 'resolved', severity: 'danger' });
  const expired = item('expired', { status: 'expired', severity: 'warning' });
  const unknown = item('unknown', { kind: 'unknown', status: 'outcome_unknown', severity: 'danger' });
  const normal = item('normal', { severity: 'normal' });
  const warning = item('warning', {
    severity: 'warning',
    expiresAt: 5_000,
  });
  const urgent = item('urgent', {
    severity: 'danger',
    expiresAt: 4_000,
  });
  const input = [resolved, expired, unknown, normal, warning, urgent];
  const ordered = filterAndSortInboxItems(input, 'all');
  assert.deepEqual(
    ordered.map((entry) => entry.id),
    ['urgent', 'warning', 'normal', 'unknown', 'expired', 'resolved'],
  );
  assert.deepEqual(
    input.map((entry) => entry.id),
    ['resolved', 'expired', 'unknown', 'normal', 'warning', 'urgent'],
  );
});

test('Inbox filters keep the selected domain and retain deterministic existing status order', () => {
  const items = [
    item('approval-new', { kind: 'approval', status: 'open' }),
    item('input', { kind: 'user-input', status: 'open' }),
    item('approval-resolved', { kind: 'approval', status: 'resolved' }),
    item('failure', { kind: 'failure', status: 'open', severity: 'danger' }),
    item('completion', { kind: 'completion', status: 'resolved' }),
    item('unknown', { kind: 'unknown', status: 'outcome_unknown', severity: 'danger' }),
  ];
  assert.deepEqual(
    filterAndSortInboxItems(items, 'approval').map((entry) => entry.id),
    ['approval-new', 'approval-resolved'],
  );
  assert.deepEqual(
    filterAndSortInboxItems(items, 'unknown').map((entry) => entry.id),
    ['unknown'],
  );
  assert.deepEqual(
    filterAndSortInboxItems(items, 'completion').map((entry) => entry.id),
    ['completion'],
  );
});
