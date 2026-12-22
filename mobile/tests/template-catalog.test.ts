import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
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

function assertSanitizedText(
  input: string,
  expected: string,
  forbidden: readonly string[],
): void {
  const sanitized = sanitizeTemplateText(input);
  assert.equal(sanitized, expected);
  for (const value of forbidden) {
    assert.equal(sanitized.includes(value), false);
  }
  assert.equal(sanitizeTemplateText(sanitized), sanitized);
}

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

test('template sanitization redacts bare, quoted, and JSON credential values without leaking them', () => {
  const bareValue = 'plain-bare-value-42';
  const quotedValue = 'quoted value with spaces';
  const jsonValues = {
    api_key: 'json-api-value-42',
    access_token: 'json-access-value-42',
    auth_token: 'json-auth-value-42',
    token: 'json-token-value-42',
    password: 'json-password-value-42',
    passwd: 'json-passwd-value-42',
    secret: 'json-secret-value-42',
    cookie: 'json-cookie-value-42',
  };
  const json = JSON.stringify(jsonValues);
  const expectedJson = JSON.stringify(
    Object.fromEntries(Object.keys(jsonValues).map((key) => [key, '[redacted-secret]'])),
  );

  assert.equal(sanitizeTemplateText(`passwd=${bareValue}`), 'passwd=[redacted-secret]');
  assert.equal(
    sanitizeTemplateText(`apiKey: "${quotedValue}"`),
    'apiKey: "[redacted-secret]"',
  );
  assert.equal(
    sanitizeTemplateText(`{"api_key":${JSON.stringify(quotedValue)}}`),
    '{"api_key":"[redacted-secret]"}',
  );
  assert.equal(
    sanitizeTemplateText(`'access_token': "${quotedValue}"`),
    "'access_token': \"[redacted-secret]\"",
  );
  assert.equal(
    sanitizeTemplateText('{ "password": plainBareValue42 }'),
    '{ "password": [redacted-secret] }',
  );
  assert.equal(sanitizeTemplateText(json), expectedJson);

  const combined = [json, `passwd=${bareValue}`, `apiKey: "${quotedValue}"`].join('\n');
  const sanitized = sanitizeTemplateText(combined);
  for (const value of [...Object.values(jsonValues), bareValue, quotedValue]) {
    assert.equal(sanitized.includes(value), false);
  }
  assert.equal(sanitized.match(/\[redacted-secret\]/g)?.length, 10);
  assert.equal(sanitizeTemplateText(sanitized), sanitized);
});

test('template sanitization redacts common POSIX roots while preserving prose and relative paths', () => {
  const absolutePaths = [
    '/workspace/project/secret.txt',
    '/projects/client/secret.json',
    '/app/config/credentials.env',
    '/data/private/input.csv',
    '/srv/releases/secret.key',
    '/opt/company/secrets.yaml',
    '/var/lib/service/secret',
    '/Users/alice/Desktop/secret.txt',
    '/home/alice/project/secret.ts',
    '/tmp/session/token.txt',
    '/Volumes/Private/secret.txt',
    '/private/var/secret.txt',
    '/mnt/volume/secret.txt',
    '/nix/store/secret.txt',
  ];
  for (const path of absolutePaths) {
    assert.equal(
      sanitizeTemplateText(`Inspect ${path} carefully.`),
      'Inspect [redacted-path] carefully.',
    );
  }

  const quotedPath = '/workspace/My Project/secret.txt';
  assert.equal(
    sanitizeTemplateText(`Review "${quotedPath}" before continuing.`),
    'Review "[redacted-path]" before continuing.',
  );
  assert.equal(
    sanitizeTemplateText(`{"path":"${quotedPath}"}`),
    '{"path":"[redacted-path]"}',
  );

  const preserved = [
    'Review the API key rotation checklist and keep the password manager updated.',
    'Explain why a token bucket avoids bursts; do not include secret values.',
    'Open src/features/templates/templateValidation.ts, ./README.md, or ../packages/mobile-contracts/package.json.',
    'Compare a/b and either/or values.',
    'Call GET /api/v1/templates for the catalog.',
    'Visit https://example.com/projects/demo/workspace/docs for reference.',
  ].join('\n');
  assert.equal(sanitizeTemplateText(preserved), preserved);
  assert.equal(
    sanitizeTemplateText('Inspect [redacted-path] carefully.'),
    'Inspect [redacted-path] carefully.',
  );
});

test('template sanitization redacts env-prefixed, escaped-key, and YAML block credentials', () => {
  assert.equal(
    sanitizeTemplateText('DB_PASSWORD=plain-secret-42'),
    'DB_PASSWORD=[redacted-secret]',
  );
  assert.equal(
    sanitizeTemplateText('GITHUB_TOKEN=plain-secret-42'),
    'GITHUB_TOKEN=[redacted-secret]',
  );
  assert.equal(
    sanitizeTemplateText('export DB_PASSWORD="plain-secret-42"'),
    'export DB_PASSWORD="[redacted-secret]"',
  );
  assert.equal(
    sanitizeTemplateText(
      '{"DB_PASSWORD":"plain-secret-42","GITHUB_TOKEN":"plain-secret-42"}',
    ),
    '{"DB_PASSWORD":"[redacted-secret]","GITHUB_TOKEN":"[redacted-secret]"}',
  );

  const normalizedJson = '{"api_key":"[redacted-secret]"}';
  assert.equal(
    sanitizeTemplateText('{"api\\u005fkey":"plain-secret-42"}'),
    normalizedJson,
  );
  assert.equal(
    sanitizeTemplateText('{"api\\u005Fkey":"plain-secret-42"}'),
    normalizedJson,
  );
  assert.equal(
    sanitizeTemplateText('{"DB\\u005fPASSWORD":"plain-secret-42"}'),
    '{"DB_PASSWORD":"[redacted-secret]"}',
  );

  const pipeBlock = [
    'password: |',
    '  plain-secret-42',
    '  second-secret-43',
    'next: safe',
  ].join('\n');
  assert.equal(
    sanitizeTemplateText(pipeBlock),
    ['password: |', '  [redacted-secret]', 'next: safe'].join('\n'),
  );

  const foldedBlock = [
    'DB_PASSWORD: >-',
    '    plain-secret-42',
    '    second-secret-43',
    'safe: yes',
  ].join('\n');
  assert.equal(
    sanitizeTemplateText(foldedBlock),
    ['DB_PASSWORD: >-', '    [redacted-secret]', 'safe: yes'].join('\n'),
  );

  const nestedBlock = [
    '  "GITHUB_TOKEN": >',
    '    plain-secret-42',
    '  next: safe',
  ].join('\n');
  assert.equal(
    sanitizeTemplateText(nestedBlock),
    ['  "GITHUB_TOKEN": >', '    [redacted-secret]', '  next: safe'].join('\n'),
  );
  assert.equal(
    sanitizeTemplateText('cookie: |\n  plain-cookie-42'),
    'cookie: |\n  [redacted-secret]',
  );
  const listBlock = [
    '- password: |',
    '    plain-secret-42',
    '  next: safe',
  ].join('\n');
  assert.equal(
    sanitizeTemplateText(listBlock),
    ['- password: |', '    [redacted-secret]', '  next: safe'].join('\n'),
  );

  const sanitizedOutputs = [
    normalizedJson,
    sanitizeTemplateText(pipeBlock),
    sanitizeTemplateText(foldedBlock),
    sanitizeTemplateText(nestedBlock),
    sanitizeTemplateText(listBlock),
  ];
  for (const sanitized of sanitizedOutputs) {
    assert.equal(sanitized.includes('plain-secret-42'), false);
    assert.equal(sanitizeTemplateText(sanitized), sanitized);
  }
});

test('template sanitization consumes quote-bearing paths and preserves sentence punctuation', () => {
  assert.equal(
    sanitizeTemplateText('{"path":"/Users/alice/John\'s Project/secret.txt"}'),
    '{"path":"[redacted-path]"}',
  );
  assert.equal(
    sanitizeTemplateText(
      'Review \'/workspace/John "JJ" Project/secret.txt\' now.',
    ),
    "Review '[redacted-path]' now.",
  );
  assert.equal(
    sanitizeTemplateText("Inspect /workspace/O'Brien/secret.txt carefully."),
    'Inspect [redacted-path] carefully.',
  );
  assert.equal(
    sanitizeTemplateText("Inspect /workspace/O'Brien/secret.txt. carefully."),
    'Inspect [redacted-path]. carefully.',
  );
  assert.equal(sanitizeTemplateText('See /workspace.'), 'See [redacted-path].');
  assert.equal(
    sanitizeTemplateText('See /workspace...'),
    'See [redacted-path]...',
  );
  assert.equal(
    sanitizeTemplateText('See /workspace/secret.txt.'),
    'See [redacted-path].',
  );
  assert.equal(
    sanitizeTemplateText('Read "/workspace/secret.txt".'),
    'Read "[redacted-path]".',
  );
  assert.equal(
    sanitizeTemplateText('Check /workspace/secret.txt, then continue.'),
    'Check [redacted-path], then continue.',
  );
  assert.equal(
    sanitizeTemplateText('Open (/workspace/secret.txt).'),
    'Open ([redacted-path]).',
  );
  assert.equal(
    sanitizeTemplateText('Open /workspace/secret.txt?'),
    'Open [redacted-path]?',
  );
  assert.equal(
    sanitizeTemplateText('/workspace.example/path'),
    '/workspace.example/path',
  );

  const sanitized =
    'Review "[redacted-path]" and inspect [redacted-path].';
  assert.equal(sanitizeTemplateText(sanitized), sanitized);
});

test('template sanitization distinguishes safe HTTP API routes from filesystem paths', () => {
  for (const route of [
    'GET /projects/42',
    'GET /app/health',
    'GET /users/me',
    'GET /app/health/',
    'Use GET /app/health. Then stop.',
    'GET /projects/42, GET /users/me.',
  ]) {
    assert.equal(sanitizeTemplateText(route), route);
  }

  assert.equal(
    sanitizeTemplateText('/workspace/project/secret.txt'),
    '[redacted-path]',
  );
  assert.equal(
    sanitizeTemplateText('/projects/secret.txt'),
    '[redacted-path]',
  );
  assert.equal(sanitizeTemplateText('/app/config'), '[redacted-path]');
  assert.equal(
    sanitizeTemplateText('GET /app/config'),
    'GET [redacted-path]',
  );
  assert.equal(
    sanitizeTemplateText('GET /projects/secret.txt'),
    'GET [redacted-path]',
  );
  assert.equal(
    sanitizeTemplateText('GET /workspace/project/secret.txt'),
    'GET [redacted-path]',
  );
  assert.equal(
    sanitizeTemplateText('GET /users/config'),
    'GET [redacted-path]',
  );
  assert.equal(
    sanitizeTemplateText('Use /projects/42 as a raw path.'),
    'Use [redacted-path] as a raw path.',
  );

  const preserved =
    'Review the API key rotation checklist; call GET /api/v1/templates, visit https://example.com/projects/42, or load src/features/templates/templateValidation.ts.';
  assert.equal(sanitizeTemplateText(preserved), preserved);
});

test('template sanitization decodes JSON escapes before credential and path redaction', () => {
  const secret = 'plain-secret-42';
  for (const [input, expected] of [
    [
      '{"\\u0070assword":"plain-secret-42"}',
      '{"password":"[redacted-secret]"}',
    ],
    [
      '{"pass\\u0077ord":"plain-secret-42"}',
      '{"password":"[redacted-secret]"}',
    ],
    [
      '{"tok\\u0065n":"plain-secret-42"}',
      '{"token":"[redacted-secret]"}',
    ],
    [
      '{"\\\\u0070assword":"plain-secret-42"}',
      '{"password":"[redacted-secret]"}',
    ],
    [
      '{\\"password\\":\\"plain-secret-42\\"}',
      '{"password":"[redacted-secret]"}',
    ],
  ] as const) {
    assertSanitizedText(input, expected, [secret]);
  }

  assertSanitizedText(
    '{"path":"\\/workspace\\/secret.txt"}',
    '{"path":"[redacted-path]"}',
    ['/workspace', 'secret.txt'],
  );
  assertSanitizedText(
    '{"path":"\\u002fworkspace\\u002fsecret.txt"}',
    '{"path":"[redacted-path]"}',
    ['/workspace', 'secret.txt'],
  );
  assertSanitizedText(
    '{"path":"/workspace/John\\u0027s Project/secret.txt"}',
    '{"path":"[redacted-path]"}',
    ['/workspace', "'s Project", 'secret.txt'],
  );
});

test('template sanitization parses YAML tags and anchors for sensitive block scalars', () => {
  const tagged = [
    'password: !!str |',
    '  plain-secret-42',
    '  second-secret-43',
    'next: safe',
  ].join('\n');
  assertSanitizedText(
    tagged,
    ['password: !!str |', '  [redacted-secret]', 'next: safe'].join('\n'),
    ['plain-secret-42', 'second-secret-43'],
  );

  const anchored = [
    'password: &secret |',
    '  plain-secret-42',
    'next: safe',
  ].join('\n');
  assertSanitizedText(
    anchored,
    ['password: &secret |', '  [redacted-secret]', 'next: safe'].join('\n'),
    ['plain-secret-42'],
  );

  const combined = [
    'password: !!str &secret >-',
    '  plain-secret-42',
    'next: safe',
  ].join('\n');
  assertSanitizedText(
    combined,
    ['password: !!str &secret >-', '  [redacted-secret]', 'next: safe'].join(
      '\n',
    ),
    ['plain-secret-42'],
  );

  const proxy = [
    'Proxy-Authorization: !!str >',
    '  proxy-secret-42',
    'next: safe',
  ].join('\n');
  assertSanitizedText(
    proxy,
    ['Proxy-Authorization: !!str >', '  [redacted-secret]', 'next: safe'].join(
      '\n',
    ),
    ['proxy-secret-42'],
  );

  const privateKey = [
    'PRIVATE_KEY: !<tag:yaml.org,2002:str> |',
    '  plain-secret-42',
  ].join('\n');
  assertSanitizedText(
    privateKey,
    ['PRIVATE_KEY: !<tag:yaml.org,2002:str> |', '  [redacted-secret]'].join(
      '\n',
    ),
    ['plain-secret-42'],
  );
});

test('template sanitization protects explicit HTTP routes before path redaction', () => {
  for (const route of [
    'Call GET "/app/health" now.',
    'Call GET `/app/health` now.',
    'Call GET “/app/health” now.',
    'GET /users/me?expand=roles',
    'GET /projects/{projectId}',
    'GET "/app/health?expand=roles" now.',
    'GET `/app/health?expand=roles` now.',
    'GET /projects/{projectId}/items/{itemId}?expand=roles',
    '[GET /app/health]',
  ]) {
    assertSanitizedText(route, route, []);
  }

  assertSanitizedText(
    'GET "/app/config"',
    'GET "[redacted-path]"',
    ['/app/config'],
  );
  assertSanitizedText(
    'GET `/workspace/secret.txt`',
    'GET `[redacted-path]`',
    ['/workspace', 'secret.txt'],
  );
  assertSanitizedText(
    'GET /users/me?token=plain-secret-42',
    'GET /users/me?token=[redacted-secret]',
    ['plain-secret-42'],
  );
  assertSanitizedText(
    'GET /app/secret/health',
    'GET [redacted-path]',
    ['/app/secret'],
  );
});

test('template sanitization handles Unicode path delimiters and prose punctuation', () => {
  assertSanitizedText(
    'Inspect “/workspace/secret.txt” now.',
    'Inspect “[redacted-path]” now.',
    ['/workspace', 'secret.txt'],
  );
  assertSanitizedText(
    'Inspect “/workspace/My Project/secret.txt” now.',
    'Inspect “[redacted-path]” now.',
    ['/workspace', 'My Project', 'secret.txt'],
  );
  assertSanitizedText(
    '路径：/workspace/secret.txt',
    '路径：[redacted-path]',
    ['/workspace', 'secret.txt'],
  );
  assertSanitizedText(
    '检查（/workspace/secret.txt）',
    '检查（[redacted-path]）',
    ['/workspace', 'secret.txt'],
  );
  assertSanitizedText(
    'See /workspace/secret.txt: details.',
    'See [redacted-path]: details.',
    ['/workspace', 'secret.txt'],
  );
  assertSanitizedText(
    'See /workspace/secret.txt; details.',
    'See [redacted-path]; details.',
    ['/workspace', 'secret.txt'],
  );
});

test('template sanitization expands sensitive key suffixes without flagging ordinary configuration', () => {
  const secret = 'plain-secret-42';
  assertSanitizedText(
    `SECRET_KEY=${secret}`,
    'SECRET_KEY=[redacted-secret]',
    [secret],
  );
  assertSanitizedText(
    `AWS_SECRET_ACCESS_KEY=${secret}`,
    'AWS_SECRET_ACCESS_KEY=[redacted-secret]',
    [secret],
  );
  assertSanitizedText(
    `PRIVATE_KEY=${secret}`,
    'PRIVATE_KEY=[redacted-secret]',
    [secret],
  );
  assertSanitizedText(
    `{"AWS_SECRET_ACCESS_KEY":"${secret}"}`,
    '{"AWS_SECRET_ACCESS_KEY":"[redacted-secret]"}',
    [secret],
  );

  const preserved = [
    'Use max_tokens=4096, token_count=5, public_key=abc, primary_key=id, and password_hint=pet.',
    'Use the secret key from the vault and rotate the private key regularly.',
  ].join('\n');
  assert.equal(sanitizeTemplateText(preserved), preserved);
});

test('template sanitization recursively sanitizes nested JSON and preserves harmless escapes', () => {
  const nestedCredential = String.raw`{"payload":"{\"password\":\"secret-42\"}"}`;
  const credentialOutput = String.raw`{"payload":"{\"password\":\"[redacted-secret]\"}"}`;
  assertSanitizedText(nestedCredential, credentialOutput, ['secret-42']);
  const credentialOuter = JSON.parse(
    sanitizeTemplateText(nestedCredential),
  ) as { payload: string };
  const credentialInner = JSON.parse(credentialOuter.payload) as {
    password: string;
  };
  assert.equal(credentialInner.password, '[redacted-secret]');

  const nestedPath = String.raw`{"payload":"{\"path\":\"\\/workspace\\/secret.txt\"}"}`;
  const pathOutput = String.raw`{"payload":"{\"path\":\"[redacted-path]\"}"}`;
  assertSanitizedText(nestedPath, pathOutput, ['/workspace', 'secret.txt']);
  const pathOuter = JSON.parse(sanitizeTemplateText(nestedPath)) as {
    payload: string;
  };
  const pathInner = JSON.parse(pathOuter.payload) as { path: string };
  assert.equal(pathInner.path, '[redacted-path]');

  const brokenOutput = sanitizeTemplateText(
    '{"payload":"{broken password=secret-42"}',
  );
  assertSanitizedText(
    '{"payload":"{broken password=secret-42"}',
    '{"payload":"[redacted-secret]"}',
    ['secret-42'],
  );
  assert.deepEqual(JSON.parse(brokenOutput), {
    payload: '[redacted-secret]',
  });

  for (const harmless of [
    String.raw`He wrote \"hello\"`,
    String.raw`const escaped = "\\u4f60\\u597d";`,
    String.raw`{"note":"\u4f60\u597d"}`,
  ]) {
    assert.equal(sanitizeTemplateText(harmless), harmless);
    assert.equal(sanitizeTemplateText(sanitizeTemplateText(harmless)), harmless);
  }
});

test('template sanitization sanitizes escaped JSON wrappers anywhere in mixed text', () => {
  const prefixed = String.raw`note: {\"password\":\"secret-42\"} suffix`;
  const prefixedExpected = 'note: {"password":"[redacted-secret]"} suffix';
  assertSanitizedText(prefixed, prefixedExpected, ['secret-42', '\\"password\\"']);
  const prefixedContainer = prefixedExpected.slice(
    prefixedExpected.indexOf('{'),
    prefixedExpected.indexOf('}') + 1,
  );
  assert.deepEqual(JSON.parse(prefixedContainer), {
    password: '[redacted-secret]',
  });

  const multiple = String.raw`first {\"password\":\"secret-42\"} second {\"path\":\"/workspace/secret.txt\"} tail`;
  const multipleExpected =
    'first {"password":"[redacted-secret]"} second {"path":"[redacted-path]"} tail';
  assertSanitizedText(multiple, multipleExpected, [
    'secret-42',
    '/workspace',
    'secret.txt',
  ]);
  const firstContainer = multipleExpected.slice(
    multipleExpected.indexOf('{'),
    multipleExpected.indexOf('}') + 1,
  );
  const secondContainer = multipleExpected.slice(
    multipleExpected.lastIndexOf('{'),
    multipleExpected.lastIndexOf('}') + 1,
  );
  assert.deepEqual(JSON.parse(firstContainer), {
    password: '[redacted-secret]',
  });
  assert.deepEqual(JSON.parse(secondContainer), {
    path: '[redacted-path]',
  });
});

test('template sanitization accepts a lone YAML tag for sensitive block scalars', () => {
  const loneTag = [
    'password: ! |',
    '  plain-secret-42',
    '  second-secret-43',
    'next: safe',
  ].join('\n');
  assertSanitizedText(
    loneTag,
    ['password: ! |', '  [redacted-secret]', 'next: safe'].join('\n'),
    ['plain-secret-42', 'second-secret-43'],
  );

  const combined = [
    'Proxy-Authorization: ! &secret >-',
    '  proxy-secret-42',
    'next: safe',
  ].join('\n');
  assertSanitizedText(
    combined,
    ['Proxy-Authorization: ! &secret >-', '  [redacted-secret]', 'next: safe'].join(
      '\n',
    ),
    ['proxy-secret-42'],
  );
});

test('template sanitization preserves safe route queries and fragments but rejects sensitive routes', () => {
  for (const route of [
    'GET /users/me?filter[role]=admin',
    'GET /users/me#status',
    'GET /users/me?filter[role]=admin#status',
    'Call GET "/app/health?filter[role]=admin#status" now.',
    'GET `/projects/{projectId}?filter[role]=admin#status`',
    'GET /api/v1/templates?expand=roles',
  ]) {
    assertSanitizedText(route, route, []);
  }

  assertSanitizedText(
    'GET /users/id_rsa?filter[role]=admin',
    'GET [redacted-path]',
    ['id_rsa', 'filter', 'admin'],
  );
  assertSanitizedText(
    'GET "/users/id_rsa?filter[role]=admin"',
    'GET "[redacted-path]"',
    ['id_rsa', 'filter', 'admin'],
  );
  assertSanitizedText(
    'GET /app/health?filter[password]=admin',
    'GET [redacted-path]',
    ['password', 'admin'],
  );
  assertSanitizedText(
    'GET /app/health#id_rsa',
    'GET [redacted-path]',
    ['id_rsa'],
  );
  assertSanitizedText(
    'GET /projects/secret.txt?filter[role]=admin#status',
    'GET [redacted-path]',
    ['secret.txt', 'filter', 'status'],
  );
});

test('template sanitization applies structural boundaries and punctuation to every path kind', () => {
  assertSanitizedText(
    '路径：~/secret.txt.',
    '路径：[redacted-path].',
    ['secret.txt'],
  );
  assertSanitizedText(
    'Inspect “~/secret.txt” now.',
    'Inspect “[redacted-path]” now.',
    ['secret.txt'],
  );
  assertSanitizedText(
    '检查（~/secret.txt）',
    '检查（[redacted-path]）',
    ['secret.txt'],
  );
  assertSanitizedText(
    'See </workspace/secret.txt> now.',
    'See <[redacted-path]> now.',
    ['/workspace', 'secret.txt'],
  );
  assertSanitizedText(
    'path|/workspace/secret.txt',
    'path|[redacted-path]',
    ['/workspace', 'secret.txt'],
  );
  assertSanitizedText(
    '>/workspace/secret.txt',
    '>[redacted-path]',
    ['/workspace', 'secret.txt'],
  );
  assertSanitizedText(
    'See //workspace/secret.txt.',
    'See [redacted-path].',
    ['/workspace', 'secret.txt'],
  );
  assertSanitizedText(
    'See ~/secret.txt.',
    'See [redacted-path].',
    ['secret.txt'],
  );
  assertSanitizedText(
    String.raw`See C:\Users\alice\secret.txt.`,
    'See [redacted-path].',
    ['Users', 'alice', 'secret.txt'],
  );
  assertSanitizedText(
    String.raw`See \\server\share\secret.txt.`,
    'See [redacted-path].',
    ['server', 'share', 'secret.txt'],
  );
  assertSanitizedText(
    'See file:///workspace/secret.txt.',
    'See [redacted-path].',
    ['/workspace', 'secret.txt'],
  );
  assertSanitizedText(
    'See file:///workspace/secret.txt: details.',
    'See [redacted-path]: details.',
    ['/workspace', 'secret.txt'],
  );

  const preserved = [
    'https://workspace.example/secret',
    'https://example.com/projects/demo/workspace/docs',
    'src/workspace/file',
    './workspace/file',
    '../workspace/file',
    'GET /api/v1/templates',
  ].join('\n');
  assert.equal(sanitizeTemplateText(preserved), preserved);
});

test('template sanitization redacts HTTP-prefixed non-POSIX absolute paths', () => {
  assertSanitizedText(
    String.raw`GET C:\Users\alice\secret.txt`,
    'GET [redacted-path]',
    ['Users', 'alice', 'secret.txt'],
  );
  assertSanitizedText(
    String.raw`GET "C:\Users\alice\secret.txt"`,
    'GET "[redacted-path]"',
    ['Users', 'alice', 'secret.txt'],
  );
  assertSanitizedText(
    String.raw`POST \\server\share\secret.txt`,
    'POST [redacted-path]',
    ['server', 'share', 'secret.txt'],
  );
  assertSanitizedText(
    'GET ~alice/notes.md',
    'GET [redacted-path]',
    ['alice', 'notes.md'],
  );
  assertSanitizedText(
    'POST file:///workspace/secret.txt',
    'POST [redacted-path]',
    ['/workspace', 'secret.txt'],
  );
  assertSanitizedText('GET /app/health', 'GET /app/health', []);
});

test('template sanitization normalizes rooted path variants and preserves relative/API paths', () => {
  for (const [input, forbidden] of [
    ['/./workspace/project/secret.txt', ['/workspace', 'secret.txt']],
    ['/../repo/project/secret.txt', ['/repo', 'secret.txt']],
    ['/.gitignore', ['.gitignore']],
    [String.raw`/workspace\secret.txt`, ['workspace', 'secret.txt']],
    [String.raw`\\workspace`, ['workspace']],
    [String.raw`\workspace\secret.txt`, ['workspace', 'secret.txt']],
    ['~alice/notes.md', ['alice', 'notes.md']],
  ] as const) {
    assertSanitizedText(input, '[redacted-path]', forbidden);
  }

  const preserved = [
    'app/page.tsx',
    './app/page.tsx',
    '../app/page.tsx',
    'src/app/page.tsx',
    'api/v1/templates',
    '/api/v1/templates',
    '/./api/v1/templates',
    '/../api/v1/templates',
    'GET /api/v1/templates',
    'user/alice/notes.md',
    '~alice',
  ].join('\n');
  assert.equal(sanitizeTemplateText(preserved), preserved);
});

test('template sanitization preserves exact JSON numbers and exponent literals', () => {
  const input =
    '{"password":"secret-42","id":9007199254740993,"huge":1e400,"exp":1E+400,"negativeZero":-0,"safe":{"password":"secret-43","id":9007199254740993,"huge":1e400}}';
  const expected =
    '{"password":"[redacted-secret]","id":9007199254740993,"huge":1e400,"exp":1E+400,"negativeZero":-0,"safe":{"password":"[redacted-secret]","id":9007199254740993,"huge":1e400}}';
  assertSanitizedText(input, expected, ['secret-42', 'secret-43']);
  assert.doesNotThrow(() => JSON.parse(expected));

  const nestedInput =
    '{"payload":"{\\"password\\":\\"secret-42\\",\\"id\\":9007199254740993,\\"huge\\":1e400}"}';
  const nestedExpected =
    '{"payload":"{\\"password\\":\\"[redacted-secret]\\",\\"id\\":9007199254740993,\\"huge\\":1e400}"}';
  assertSanitizedText(nestedInput, nestedExpected, ['secret-42']);
  assert.doesNotThrow(() => JSON.parse(nestedExpected));
  assert.doesNotThrow(() =>
    JSON.parse((JSON.parse(nestedExpected) as { payload: string }).payload),
  );
});

test('template sanitization scans unmatched JSON delimiters in bounded linear time', () => {
  for (const input of [
    '{'.repeat(20_000),
    '['.repeat(20_000),
    `${'{'.repeat(20_000)}\\"`,
    `${'['.repeat(20_000)}\\"`,
  ]) {
    const started = performance.now();
    const output = sanitizeTemplateText(input);
    const elapsed = performance.now() - started;
    assert.equal(output, input);
    assert.ok(elapsed < 500, `JSON scan took ${elapsed.toFixed(1)}ms`);
  }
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
