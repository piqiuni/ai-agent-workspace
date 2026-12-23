import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixtureInboxGateway } from '../src/features/inbox/fixtureGateway';

test('offline fixture serves one cached snapshot and keeps reconnect attempts read-only', async () => {
  const gateway = createFixtureInboxGateway('offline');
  const now = 1_800_000_000_000;
  const snapshot = await gateway.list({ now });
  assert.equal('items' in snapshot ? snapshot.items.length : snapshot.length, 6);
  await assert.rejects(() => gateway.list({ now }), /transport offline/);
});
