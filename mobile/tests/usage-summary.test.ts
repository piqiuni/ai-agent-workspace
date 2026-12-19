import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixtureUsageGateway } from '../src/features/usage/fixtureGateway';
import { MobileUsageController } from '../src/features/usage/usageController';
import {
  formatUsagePercent,
  formatUsageReset,
  formatUsageTimestamp,
  formatUsageTokens,
  formatUsageUsd,
  formatUsageWindow,
} from '../src/features/usage/usageFormat';
import { projectMobileUsage } from '../src/features/usage/usageProjection';
import { validateMobileUsageOverview } from '../src/features/usage/usageValidation';
import {
  MobileUsageGatewayError,
  type MobileUsageGatewayClient,
  type MobileUsageOverview,
} from '../src/features/usage/types';

type MutableDeep<T> = T extends readonly (infer Entry)[]
  ? MutableDeep<Entry>[]
  : T extends object
    ? { -readonly [Key in keyof T]: MutableDeep<T[Key]> }
    : T;

function clone<T>(value: T): MutableDeep<T> {
  return JSON.parse(JSON.stringify(value)) as MutableDeep<T>;
}

async function readyRaw(): Promise<MobileUsageOverview> {
  return (await createFixtureUsageGateway('ready').readOverview({ range: '7d' })) as MobileUsageOverview;
}

function rejectingClient(code: ConstructorParameters<typeof MobileUsageGatewayError>[0]): MobileUsageGatewayClient {
  return {
    async readOverview() {
      throw new MobileUsageGatewayError(code);
    },
  };
}

test('usage client is read-only and projects honest native, estimated, and unpriced sources', async () => {
  const client = createFixtureUsageGateway('ready');
  assert.deepEqual(Object.keys(client), ['readOverview']);
  assert.equal('sync' in client, false);
  assert.equal('updateSettings' in client, false);

  const controller = new MobileUsageController(client);
  await controller.load('7d');
  const state = controller.getState();
  assert.equal(state.phase, 'ready');
  assert.equal(state.cached, false);
  const summary = state.summary!;
  assert.equal(summary.cost.coverage, 'partial');
  assert.equal(summary.cost.nativeUsd, 1.25);
  assert.equal(summary.cost.estimatedApiUsd, 0.75);
  assert.equal(summary.cost.estimatedSubscriptionUsd, 2);
  assert.equal(summary.cost.totalKnownUsd, 4);
  assert.equal(summary.cost.unpricedTokens, 184_000);
  assert.equal(summary.cost.unpricedSessions, 2);
  assert.deepEqual([...summary.unpricedModels], ['future-model']);
  assert.equal(summary.unknownModelPresent, false);
  assert.equal(summary.alertTone, 'danger');
  assert.deepEqual(
    summary.cost.rows.map((row) => row.kind),
    ['native', 'estimated-api', 'estimated-subscription', 'unpriced'],
  );
  assert.equal(summary.cost.rows.find((row) => row.kind === 'unpriced')?.amountUsd, null);
  assert.equal(summary.cost.rows.find((row) => row.kind === 'estimated-api')?.estimated, true);
  assert.equal(summary.quotas.find((quota) => quota.provider === 'codex')?.tone, 'warning');
  assert.equal(summary.quotas.find((quota) => quota.provider === 'agy')?.tone, 'danger');
  assert.deepEqual(
    summary.budgets.map((budget) => [budget.scope, budget.tone]),
    [
      ['global', 'warning'],
      ['claude-code', 'warning'],
    ],
  );
  assert.equal(summary.sync.state, 'fresh');
  assert.equal(
    JSON.stringify(state).includes(['C:', 'Users'].join('\\')),
    false,
  );
  assert.equal(JSON.stringify(state).includes(['sk', 'synthetic123456'].join('-')), false);
  await controller.dispose();
});

test('unpriced and unknown usage never collapses into a zero-dollar bill', async () => {
  const raw = clone(await readyRaw());
  raw.totals.cacheHitRate = null;
  raw.totals.nativeCostUsd = 0;
  raw.totals.estimatedCostUsd = 0;
  raw.totals.totalKnownCostUsd = 0;
  raw.totals.unpricedTokens = raw.totals.totalTokens;
  raw.totals.unpricedSessions = raw.totals.sessionsCount;
  raw.byCost.nativeUsd = 0;
  raw.byCost.estimatedApiUsd = 0;
  raw.byCost.estimatedSubscriptionUsd = 0;
  raw.byCost.totalKnownUsd = 0;
  raw.byCost.unpricedTokens = raw.totals.totalTokens;
  raw.byCost.unpricedSessions = raw.totals.sessionsCount;
  raw.quotas = [];

  const validated = validateMobileUsageOverview(raw);
  assert.ok(validated);
  const summary = projectMobileUsage(validated);
  assert.equal(summary.cost.coverage, 'unpriced');
  assert.equal(summary.alertTone, 'warning');
  assert.equal(summary.totals.cacheHitRate, null);
  const unpriced = summary.cost.rows.find((row) => row.kind === 'unpriced');
  assert.equal(unpriced?.amountUsd, null);
  assert.equal(formatUsageUsd(unpriced?.amountUsd), '--');
  assert.equal(formatUsageUsd(0), '$0.00');
  assert.equal(formatUsagePercent(summary.totals.cacheHitRate), '--');
});

test('usage phases keep error, unknown, empty, offline, unsupported, and permission-denied distinct', async () => {
  const unknown = new MobileUsageController(rejectingClient('unknown'));
  await unknown.load();
  assert.equal(unknown.getState().phase, 'error');
  assert.equal(unknown.getState().errorCode, 'usage_unknown');
  assert.equal(unknown.getState().summary, null);
  await unknown.dispose();

  const empty = new MobileUsageController(createFixtureUsageGateway('empty'));
  await empty.load();
  assert.equal(empty.getState().phase, 'empty');
  assert.equal(empty.getState().summary?.isEmpty, true);
  assert.equal(empty.getState().errorCode, null);
  await empty.dispose();

  const offline = new MobileUsageController(createFixtureUsageGateway('offline'));
  await offline.load();
  offline.markOffline();
  assert.equal(offline.getState().phase, 'stale');
  assert.equal(offline.getState().cached, true);
  assert.equal(offline.getState().errorCode, 'usage_offline');
  await offline.dispose();

  const staleEmpty = new MobileUsageController(createFixtureUsageGateway('empty'));
  await staleEmpty.load();
  staleEmpty.markOffline();
  assert.equal(staleEmpty.getState().phase, 'stale');
  assert.equal(staleEmpty.getState().summary?.isEmpty, true);
  assert.equal(staleEmpty.getState().cached, true);
  await staleEmpty.dispose();

  const unsupported = new MobileUsageController(rejectingClient('unsupported'));
  await unsupported.load();
  assert.equal(unsupported.getState().phase, 'unsupported');
  assert.equal(unsupported.getState().errorCode, 'usage_unsupported');
  await unsupported.dispose();

  const denied = new MobileUsageController(rejectingClient('permission-denied'));
  await denied.load();
  assert.equal(denied.getState().phase, 'permission-denied');
  assert.equal(denied.getState().errorCode, 'usage_permission_denied');
  await denied.dispose();
});

test('refresh failure preserves the last confirmed snapshot as explicitly stale', async () => {
  let calls = 0;
  const client: MobileUsageGatewayClient = {
    async readOverview() {
      calls += 1;
      if (calls === 1) return readyRaw();
      throw new MobileUsageGatewayError('unknown');
    },
  };
  const controller = new MobileUsageController(client);
  await controller.load('7d');
  const confirmed = controller.getState().summary;
  assert.equal(controller.getState().phase, 'ready');
  await controller.refresh();
  assert.equal(calls, 2);
  assert.equal(controller.getState().phase, 'stale');
  assert.equal(controller.getState().cached, true);
  assert.equal(controller.getState().errorCode, 'usage_unknown');
  assert.equal(controller.getState().summary, confirmed);
  await controller.dispose();
});

test('usage validation rejects leaked paths, secret-shaped text, mismatched range, and false pricing states', async () => {
  const base = await readyRaw();
  assert.ok(validateMobileUsageOverview(base));

  const leakedPath = clone(base);
  leakedPath.quotas[0]!.hostName = ['C:', 'Users', 'alice', 'secret'].join('\\');
  assert.equal(validateMobileUsageOverview(leakedPath), null);

  const leakedSecret = clone(base);
  leakedSecret.quotas[0]!.limitName = ['sk', 'synthetic123456'].join('-');
  assert.equal(validateMobileUsageOverview(leakedSecret), null);

  const mismatch = clone(base);
  mismatch.budgets[0]!.status = 'ok';
  assert.equal(validateMobileUsageOverview(mismatch), null);

  const badCost = clone(base);
  badCost.totals.totalKnownCostUsd = 9;
  assert.equal(validateMobileUsageOverview(badCost), null);

  const badWindow = clone(base);
  badWindow.quotas[0]!.primary!.remainingPercent = 10;
  assert.equal(validateMobileUsageOverview(badWindow), null);

  const extraSecretField = clone(base) as MobileUsageOverview & { apiKey?: string };
  extraSecretField.apiKey = ['sk', 'synthetic123456'].join('-');
  assert.equal(validateMobileUsageOverview(extraSecretField), null);

  const wrongRange = new MobileUsageController({
    async readOverview() {
      return base;
    },
  });
  await wrongRange.load('30d');
  assert.equal(wrongRange.getState().phase, 'error');
  assert.equal(wrongRange.getState().errorCode, 'usage_invalid');
  await wrongRange.dispose();
});

test('usage formatting is deterministic and preserves unknown sentinels', () => {
  assert.equal(formatUsageTokens(1_534_000), '1.53M');
  assert.equal(formatUsageTokens(0), '0');
  assert.equal(formatUsageTokens(null), '--');
  assert.equal(formatUsageUsd(0.003), '$0.0030');
  assert.equal(formatUsageUsd(4), '$4.00');
  assert.equal(formatUsageUsd(null), '--');
  assert.equal(formatUsagePercent(84), '84%');
  assert.equal(formatUsagePercent(null), '--');
  assert.equal(formatUsageWindow(300), '5h');
  assert.equal(formatUsageWindow(10_080), '7d');
  assert.equal(formatUsageReset(1_000 + 90 * 60_000, 1_000), '1h 30m');
  assert.equal(formatUsageReset(null, 1_000), '--');
  assert.equal(formatUsageTimestamp(0), '1970-01-01 00:00 UTC');
  assert.equal(formatUsageTimestamp(null), '--');
});
