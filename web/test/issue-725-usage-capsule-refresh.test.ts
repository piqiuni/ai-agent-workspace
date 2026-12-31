import assert from 'node:assert/strict';
import test from 'node:test';
import { api, configureHubClient, createHubClient } from '../src/lib/api';
import { localUsageDayKey } from '../src/components/AgentSpeedPill';
import {
  markUsageDirty,
  maybeAutoSyncUsage,
  resetUsageAutoSyncState,
  scheduleStartupUsageSync,
  USAGE_SYNCED_EVENT,
} from '../src/views/usage/usageAutoSync';

test('#725: api.usageOverview sends includeQuotas=0 when requested', async () => {
  const urls: string[] = [];
  configureHubClient(
    createHubClient({
      baseUrl: '/api',
      fetcher: (async (input: RequestInfo | URL) => {
        urls.push(String(input));
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    }),
  );

  await api.usageOverview({
    range: 'today',
    includeQuotas: false,
    tzOffsetMinutes: 480,
    tzName: 'Asia/Shanghai',
  });
  assert.equal(
    urls[0],
    '/api/usage/overview?range=today&includeQuotas=0&tzOffsetMinutes=480&tzName=Asia%2FShanghai',
  );
});

test('#725: localUsageDayKey detects local midnight rollover', () => {
  const beforeMidnight = Date.parse('2026-12-31T23:59:59+08:00');
  const afterMidnight = Date.parse('2027-01-01T00:00:00+08:00');
  assert.equal(localUsageDayKey(beforeMidnight, 480), '2026-12-31');
  assert.equal(localUsageDayKey(afterMidnight, 480), '2027-01-01');
});

test('#725: maybeAutoSyncUsage keeps incremental sync for dirty hint, dispatches USAGE_SYNCED_EVENT, and preserves force=true when explicit', async () => {
  const origWindow = (globalThis as { window?: unknown }).window;
  const origCustomEvent = (globalThis as { CustomEvent?: unknown }).CustomEvent;
  const dispatched: string[] = [];
  const fakeWindow = {
    dispatchEvent(event: { type: string }) {
      dispatched.push(event.type);
      return true;
    },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  class FakeCustomEvent {
    type: string;
    constructor(type: string) {
      this.type = type;
    }
  }
  (globalThis as { window?: unknown }).window = fakeWindow;
  (globalThis as { CustomEvent?: unknown }).CustomEvent = FakeCustomEvent;
  resetUsageAutoSyncState();

  const requests: Array<{ url: string; body: string }> = [];
  configureHubClient(
    createHubClient({
      baseUrl: '/api',
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        requests.push({ url, body: String(init?.body ?? '') });
        if (url.includes('/usage/overview')) {
          return new Response(
            JSON.stringify({
              syncMeta: { lastSyncedAt: 1, hostsSynced: 1, hostsTotal: 1, stale: true },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ syncedHosts: 1, updatedSessions: 2, skippedUnchanged: 10, syncedAt: 2, warnings: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    }),
  );

  try {
    markUsageDirty();
    let updatedCount = 0;
    const dirtyResult = await maybeAutoSyncUsage(
      { lastSyncedAt: Date.now(), hostsSynced: 1, hostsTotal: 1, stale: false },
      () => { updatedCount += 1; },
      { now: Date.now() },
    );
    assert.equal(dirtyResult.synced, true);
    assert.equal(updatedCount, 1);
    const firstSync = requests.find((r) => r.url === '/api/usage/sync');
    assert.ok(firstSync);
    assert.equal(firstSync.body, '{}', 'dirty hint must run incremental sync without force=true');
    assert.ok(dispatched.includes(USAGE_SYNCED_EVENT), 'must dispatch USAGE_SYNCED_EVENT on update');

    // Explicit force: true still sends { force: true }
    requests.length = 0;
    await maybeAutoSyncUsage(
      { lastSyncedAt: Date.now(), hostsSynced: 1, hostsTotal: 1, stale: false },
      undefined,
      { force: true, now: Date.now() },
    );
    assert.equal(requests[0]?.url, '/api/usage/sync');
    assert.equal(requests[0]?.body, '{"force":true}');

    // Startup check requests includeQuotas=0 and timezone query
    requests.length = 0;
    resetUsageAutoSyncState();
    const cancel = scheduleStartupUsageSync();
    await new Promise((resolve) => setTimeout(resolve, 4_200));
    cancel();
    const overviewReq = requests.find((r) => r.url.includes('/usage/overview'));
    assert.ok(overviewReq, 'startup check should request overview');
    assert.match(overviewReq.url, /includeQuotas=0/);
    assert.match(overviewReq.url, /tzOffsetMinutes=/);
  } finally {
    resetUsageAutoSyncState();
    (globalThis as { window?: unknown }).window = origWindow;
    (globalThis as { CustomEvent?: unknown }).CustomEvent = origCustomEvent;
  }
});
