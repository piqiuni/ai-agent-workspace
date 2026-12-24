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

  for (const [code, phase, errorCode] of [
    ['revoked', 'revoked', 'usage_revoked'],
    ['auth-rejected', 'auth-rejected', 'usage_auth_rejected'],
    ['incompatible', 'incompatible', 'usage_incompatible'],
    ['timeout', 'timeout', 'usage_timeout'],
  ] as const) {
    const controller = new MobileUsageController(rejectingClient(code));
    await controller.load('7d');
    assert.equal(controller.getState().phase, phase);
    assert.equal(controller.getState().errorCode, errorCode);
    assert.equal(controller.getState().summary, null);
    await controller.dispose();
  }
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

test('usage validation rejects extended URL, path, identity, control, and hostile text variants', async () => {
  const base = await readyRaw();
  const variants = [
    '/Users?x',
    '/etc#passwd',
    '/workspace#frag',
    '/workspace:secret',
    '/workspace%2Falice',
    '%2Fworkspace%2Falice',
    '%2FUsers%2Falice%2Fsecret',
    'C:Users\\alice',
    'C:foo.txt',
    'about:blank',
    'about:config',
    'vbscript:msgbox',
    'chrome:settings',
    'intent:#Intent;end',
    'view-source:foo',
    '..\\foo\\bar',
    '<alice@example.com>',
    '[alice@example.com]',
    '{alice@example.com}',
    '“alice@example.com”',
    '联系人：alice@example.com',
    '（alice@example.com）',
    'x/foo@example.com',
    'dir\\foo@example.com',
    'x/@alice',
    '<@alice>',
    'alice@example.com',
    'alice@prod-host',
    '@alice',
    'fullwidth＠example.com',
    'mailto:alice@example.com',
    'mailto:alice',
    'ftp://files.example.invalid/a',
    'file:///workspace/secret',
    'ssh://alice:secret@prod-host',
    'wss://user:pass@example.invalid/socket',
    'git+ssh://alice@example.invalid/repo',
    '/workspace/alice/secret',
    '/projects/acme/private',
    '/home/alice/.ssh/id_rsa',
    '/app/private',
    '~/models/private',
    '~alice/private',
    '~alice\\private',
    '\\Users\\alice\\secret',
    '\\workspace\\alice\\secret',
    '\\\\prod-host\\share\\secret',
    '//host/share',
    '\\\\?\\C:\\Users\\alice\\secret',
    'C:\\Users\\alice\\secret',
    'control\u0007char',
    'word\u2060joiner',
    'word\u200djoiner',
    'zero\u200bwidth',
    'bidi\u202eoverride',
    'qwen2.5-coder:32b',
    'localhost',
    'LOCALHOST',
    'my-localhost-host',
    '127.0.0.1',
    '192.168.1.1',
    'host:8080',
    '[2001:db8::1]',
    '::1',
    '..',
    '../foo',
    'x/../y',
    'x/./y',
    'x//y',
    '/openai/gpt',
    'openai//gpt',
    'x/workspace/alice',
    'x/Users/alice',
    'x/etc/passwd',
    'x/home/alice',
    '%2e%2e/foo',
    'openai/workspace',
    'openai/projects/model',
    'openai/app',
    'a|b',
    'a<b',
    'a>b',
    'a{b}',
    'a"b',
    'a`b',
    'a=b',
    'a;b',
    'a$b',
    'a^b',
    'a*b',
    'a!b',
    'a[b]',
    'line\u2028separator',
    'para\u2029separator',
    'c1\u0085control',
    'soft\u00adhyphen',
    'lrm\u200emark',
    'lri\u2066isolate',
    'word\u206fjoiner',
    'bom\ufeffmark',
    'tab\tchar',
    'newline\nchar',
  ];
  for (const variant of variants) {
    const host = clone(base);
    host.quotas[0]!.hostName = variant;
    assert.equal(validateMobileUsageOverview(host), null, `hostName ${variant}`);
    const limit = clone(base);
    limit.quotas[0]!.limitName = variant;
    assert.equal(validateMobileUsageOverview(limit), null, `limitName ${variant}`);
    const plan = clone(base);
    plan.quotas[0]!.planType = variant;
    assert.equal(validateMobileUsageOverview(plan), null, `planType ${variant}`);
    const model = clone(base);
    model.byModel[0]!.model = variant;
    assert.equal(validateMobileUsageOverview(model), null, `model ${variant}`);
    const hostId = clone(base);
    hostId.quotas[0]!.hostId = variant;
    assert.equal(validateMobileUsageOverview(hostId), null, `hostId ${variant}`);
  }
});

test('usage validation accepts allowlisted display/model samples and normalizes safe NFKC text', async () => {
  const positives: Array<readonly [string, string]> = [
    ['gpt-5.2', 'gpt-5.2'],
    ['claude-sonnet-4-5', 'claude-sonnet-4-5'],
    ['Studio PC', 'Studio PC'],
    ['中文模型名', '中文模型名'],
    ['openai/gpt-4.1', 'openai/gpt-4.1'],
    ['meta-llama/Llama-3.3', 'meta-llama/Llama-3.3'],
    ['Team/Plus', 'Team/Plus'],
    ['gateway.example.com', 'gateway.example.com'],
    ["O'Brien Labs", "O'Brien Labs"],
    ['A & B', 'A & B'],
    ['Model (Beta)', 'Model (Beta)'],
    ['Ｓｔｕｄｉｏ ＰＣ', 'Studio PC'],
    ['ｇｐｔ－５．２', 'gpt-5.2'],
  ];
  for (const [input, expected] of positives) {
    const raw = clone(await readyRaw());
    raw.quotas[0]!.hostName = input;
    raw.quotas[0]!.limitName = input;
    raw.quotas[0]!.planType = input;
    raw.byModel[0]!.model = input;
    const validated = validateMobileUsageOverview(raw);
    assert.ok(validated, input);
    assert.equal(validated.quotas[0]?.hostName, expected, input);
    assert.equal(validated.quotas[0]?.limitName, expected, input);
    assert.equal(validated.quotas[0]?.planType, expected, input);
    assert.equal(validated.byModel[0]?.model, expected, input);
  }
});

test('mixed model cost source preserves native and estimated amounts without folding', async () => {
  const raw = clone(await readyRaw());
  raw.byModel[0]!.nativeCostUsd = 1.25;
  raw.byModel[0]!.estimatedCostUsd = 0.25;
  raw.byModel[0]!.totalKnownCostUsd = 1.5;
  raw.byModel[0]!.costSource = 'mixed';
  const validated = validateMobileUsageOverview(raw);
  assert.ok(validated);
  const summary = projectMobileUsage(validated);
  assert.deepEqual([...summary.mixedModels], ['gpt-5.2']);
  assert.equal(summary.models[0]?.nativeCostUsd, 1.25);
  assert.equal(summary.models[0]?.estimatedCostUsd, 0.25);
  assert.equal(summary.models[0]?.costSource, 'mixed');

  const zeroEstimated = clone(raw);
  zeroEstimated.byModel[0]!.estimatedCostUsd = 0;
  zeroEstimated.byModel[0]!.totalKnownCostUsd = 1.25;
  assert.equal(validateMobileUsageOverview(zeroEstimated), null);

  const foldedNative = clone(await readyRaw());
  foldedNative.byModel[0]!.estimatedCostUsd = 0.25;
  foldedNative.byModel[0]!.totalKnownCostUsd = 1.5;
  assert.equal(validateMobileUsageOverview(foldedNative), null);
});

test('usage validation rejects inconsistent budget math and contradictory sync metadata', async () => {
  const base = await readyRaw();
  const mutations: Array<(raw: MutableDeep<MobileUsageOverview>) => void> = [
    (raw) => { raw.budgets[0]!.remainingUsd = 0.5; },
    (raw) => { raw.budgets[0]!.usdUsedPercent = 50; },
    (raw) => { raw.budgets[0]!.remainingTokens = 250_000; },
    (raw) => { raw.budgets[0]!.tokenUsedPercent = 50; },
    (raw) => { raw.budgets[0]!.status = 'ok'; },
    (raw) => { raw.budgets[1]!.remainingTokens = 100_000; },
    (raw) => { raw.budgets[1]!.tokenUsedPercent = 10; },
    (raw) => { raw.syncMeta.hostsSynced = 2; raw.syncMeta.hostsTotal = 1; },
    (raw) => {
      raw.budgets[0] = {
        ...raw.budgets[0]!,
        monthlyUsdLimit: 1_000_000_000,
        usedUsd: 100,
        remainingUsd: 999_990_000,
        usdUsedPercent: 0,
        monthlyTokenLimit: null,
        remainingTokens: null,
        tokenUsedPercent: null,
        status: 'ok',
      };
    },
  ];
  for (const mutate of mutations) {
    const raw = clone(base);
    mutate(raw);
    assert.equal(validateMobileUsageOverview(raw), null);
  }
});

test('truncated response metadata validates and preserves totals without claiming empty details', async () => {
  const raw = clone(await readyRaw());
  raw.byModel = [];
  raw.truncatedArrays = ['byModel'];
  const validated = validateMobileUsageOverview(raw);
  assert.ok(validated);
  const summary = projectMobileUsage(validated);
  assert.deepEqual([...summary.truncatedArrays], ['byModel']);
  assert.equal(summary.totals.unpricedSessions, 2);
  assert.equal(summary.unpricedModels.length, 0);
  assert.equal(summary.mixedModels.length, 0);

  const quotasTrimmed = clone(await readyRaw());
  quotasTrimmed.quotas = [];
  quotasTrimmed.truncatedArrays = ['quotas'];
  const validatedQuotas = validateMobileUsageOverview(quotasTrimmed);
  assert.ok(validatedQuotas);
  assert.deepEqual([...projectMobileUsage(validatedQuotas).truncatedArrays], ['quotas']);

  const base = await readyRaw();
  for (const bad of [
    ['evil'],
    ['byModel', 'byModel'],
    ['byModel', 'quotas', 'byModel'],
    'byModel',
  ]) {
    const candidate = clone(base);
    candidate.truncatedArrays = bad as never;
    assert.equal(validateMobileUsageOverview(candidate), null, JSON.stringify(bad));
  }
  const missing = clone(base) as unknown as Record<string, unknown>;
  delete missing.truncatedArrays;
  assert.equal(validateMobileUsageOverview(missing), null);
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
