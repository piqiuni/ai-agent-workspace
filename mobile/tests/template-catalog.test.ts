import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixtureTemplateGateway } from '../src/features/templates/fixtureGateway';
import { MobileTemplateController } from '../src/features/templates/templateController';
import {
  filterPromptTemplates,
  formatTemplateCacheTime,
  promptTemplateCategories,
  selectTemplatePromptForDraft,
} from '../src/features/templates/templateProjection';
import {
  sanitizeTemplateText,
  validateMobilePromptTemplates,
} from '../src/features/templates/templateValidation';
import {
  MobileTemplateGatewayError,
  type MobileTemplateGatewayClient,
} from '../src/features/templates/types';

test('template catalog is read-only, sorted, and selection only returns sanitized draft text', async () => {
  const fixture = createFixtureTemplateGateway('ready');
  let reads = 0;
  const client: MobileTemplateGatewayClient = {
    async readTemplates() {
      reads += 1;
      return fixture.readTemplates();
    },
  };
  assert.deepEqual(Object.keys(client), ['readTemplates']);
  const controller = new MobileTemplateController(client, () => 1_234);
  await controller.load();
  const state = controller.getState();
  assert.equal(state.phase, 'ready');
  assert.equal(state.cachedAt, 1_234);
  assert.deepEqual(
    state.templates.map((template) => template.id),
    ['debug-regression', 'release-summary', 'review-boundary'],
  );
  assert.equal(reads, 1);
  const prompt = controller.selectForDraft('review-boundary');
  assert.match(prompt ?? '', /security boundaries/i);
  assert.equal(reads, 1);
  assert.equal(controller.selectForDraft('missing'), null);
  assert.equal(Object.getOwnPropertyNames(MobileTemplateController.prototype).includes('send'), false);
  assert.equal(Object.getOwnPropertyNames(MobileTemplateController.prototype).includes('install'), false);
  assert.equal(Object.getOwnPropertyNames(MobileTemplateController.prototype).includes('apply'), false);
  assert.equal(
    selectTemplatePromptForDraft(state.templates, 'debug-regression'),
    state.templates.find((template) => template.id === 'debug-regression')?.prompt,
  );
  await controller.dispose();
  assert.equal(controller.selectForDraft('review-boundary'), null);
});

test('template sanitization strips credentials, private keys, cookies, and absolute paths before display', () => {
  const privateBlock = [
    '-----BEGIN',
    'OPENSSH PRIVATE KEY-----',
    'synthetic-body',
    '-----END',
    'OPENSSH PRIVATE KEY-----',
  ].join(' ');
  const syntheticKey = ['sk', 'synthetic123456'].join('-');
  const cookie = ['ch_session', 'synthetic-value'].join('=');
  const windowsPath = ['C:', 'Users', 'Alice', 'project', 'secret.txt'].join('\\');
  const posixPath = ['', 'home', 'alice', 'project', 'secret.ts'].join('/');
  const raw = [
    {
      id: 'review-safe',
      title: `Review ${windowsPath}`,
      description: `Inspect ${posixPath}`,
      category: 'Review',
      prompt: [
        privateBlock,
        `api_key=${syntheticKey}`,
        cookie,
        'Authorization: Bearer synthetic-token-value',
        windowsPath,
        posixPath,
      ].join('\n'),
      targetProvider: 'any',
    },
  ];
  const parsed = validateMobilePromptTemplates(raw);
  assert.ok(parsed);
  assert.equal(parsed.length, 1);
  const serialized = JSON.stringify(parsed);
  assert.equal(serialized.includes('PRIVATE KEY'), false);
  assert.equal(serialized.includes(syntheticKey), false);
  assert.equal(serialized.includes(cookie), false);
  assert.equal(serialized.includes('synthetic-token-value'), false);
  assert.equal(serialized.includes('Alice'), false);
  assert.equal(serialized.includes('alice'), false);
  assert.equal(serialized.includes(['C:', 'Users'].join('\\')), false);
  assert.equal(serialized.includes(posixPath), false);
  assert.match(parsed[0]!.prompt, /\[redacted-secret\]/);
  assert.match(parsed[0]!.prompt, /\[redacted-cookie\]/);
  assert.match(parsed[0]!.prompt, /\[redacted-path\]/);
  assert.equal(sanitizeTemplateText(parsed[0]!.prompt), parsed[0]!.prompt);
});

test('template validation rejects malformed, duplicate, oversized, and secret-bearing field sets', () => {
  const valid = {
    id: 'safe-template',
    title: 'Safe template',
    description: null,
    category: 'Review',
    prompt: 'Review this change carefully.',
    targetProvider: 'any',
  };
  assert.ok(validateMobilePromptTemplates([valid]));
  assert.equal(
    validateMobilePromptTemplates([{ ...valid, baseUrl: 'https://example.invalid' }]),
    null,
  );
  assert.equal(
    validateMobilePromptTemplates([{ ...valid, apiKey: 'synthetic-value' }]),
    null,
  );
  assert.equal(validateMobilePromptTemplates([{ ...valid, id: '../escape' }]), null);
  assert.equal(validateMobilePromptTemplates([{ ...valid, prompt: '   ' }]), null);
  assert.equal(validateMobilePromptTemplates([valid, { ...valid }]), null);
  assert.equal(
    validateMobilePromptTemplates(
      Array.from({ length: 201 }, (_, index) => ({ ...valid, id: `template-${index}` })),
    ),
    null,
  );
});

test('template filtering is deterministic, provider-aware, and does not mutate input', async () => {
  const templates = validateMobilePromptTemplates(
    await createFixtureTemplateGateway('ready').readTemplates(),
  )!;
  const originalIds = templates.map((template) => template.id);
  assert.deepEqual([...promptTemplateCategories(templates)], ['Debugging', 'Review', 'Writing']);
  assert.deepEqual(
    filterPromptTemplates(templates, { provider: 'agy' }).map((template) => template.id),
    ['review-boundary'],
  );
  assert.deepEqual(
    filterPromptTemplates(templates, { provider: 'claude' }).map((template) => template.id),
    ['release-summary', 'review-boundary'],
  );
  assert.deepEqual(
    filterPromptTemplates(templates, { category: 'writing' }).map((template) => template.id),
    ['release-summary'],
  );
  assert.deepEqual(
    filterPromptTemplates(templates, { query: 'deterministic' }).map((template) => template.id),
    ['debug-regression'],
  );
  assert.deepEqual(templates.map((template) => template.id), originalIds);
});

test('template states distinguish failure, malformed data, empty, offline cache, unsupported, and permission', async () => {
  const controllerWith = (client: MobileTemplateGatewayClient) =>
    new MobileTemplateController(client);

  const unknown = controllerWith({
    async readTemplates() {
      throw new MobileTemplateGatewayError('unknown');
    },
  });
  await unknown.load();
  assert.equal(unknown.getState().phase, 'error');
  assert.equal(unknown.getState().errorCode, 'templates_unknown');
  await unknown.dispose();

  const malformed = controllerWith({
    async readTemplates() {
      return { templates: [] };
    },
  });
  await malformed.load();
  assert.equal(malformed.getState().phase, 'error');
  assert.equal(malformed.getState().errorCode, 'templates_invalid');
  await malformed.dispose();

  const empty = controllerWith(createFixtureTemplateGateway('empty'));
  await empty.load();
  assert.equal(empty.getState().phase, 'empty');
  await empty.dispose();

  const offline = controllerWith(createFixtureTemplateGateway('offline'));
  await offline.load();
  offline.markOffline();
  assert.equal(offline.getState().phase, 'stale');
  assert.equal(offline.getState().cached, true);
  assert.equal(typeof offline.getState().cachedAt, 'number');
  assert.ok(offline.selectForDraft('review-boundary'));
  await offline.dispose();

  const unsupported = controllerWith({
    async readTemplates() {
      throw new MobileTemplateGatewayError('unsupported');
    },
  });
  await unsupported.load();
  assert.equal(unsupported.getState().phase, 'unsupported');
  await unsupported.dispose();

  const denied = controllerWith({
    async readTemplates() {
      throw new MobileTemplateGatewayError('permission-denied');
    },
  });
  await denied.load();
  assert.equal(denied.getState().phase, 'permission-denied');
  await denied.dispose();

  assert.equal(formatTemplateCacheTime(0), '1970-01-01 00:00 UTC');
  assert.equal(formatTemplateCacheTime(null), '--');
});
