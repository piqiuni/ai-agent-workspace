import assert from 'node:assert/strict';
import test from 'node:test';
import {
  projectDiff,
} from '../src/features/artifacts/diffModel';
import {
  containsSensitiveArtifactPathSegment,
  hasAbsolutePathMarker,
  projectArtifactPath,
  sanitizeRelativeArtifactPath,
} from '../src/features/artifacts/pathPrivacy';
import type { DiffDirectoryTreeNode, DiffTreeNode } from '../src/features/artifacts/types';

function rawDiffFile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'diff-1',
    path: 'src/app.ts',
    status: 'modified',
    additions: 1,
    deletions: 1,
    binary: false,
    truncated: false,
    patch: [
      'diff --git a/src/app.ts b/src/app.ts',
      'index 1111111..2222222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,2 +1,2 @@',
      ' const stable = true;',
      '-const value = 1;',
      '+const value = 2;',
    ].join('\n'),
    ...overrides,
  };
}

function findDirectory(
  nodes: readonly DiffTreeNode[],
  name: string,
): DiffDirectoryTreeNode {
  const found = nodes.find(
    (node): node is DiffDirectoryTreeNode =>
      node.kind === 'directory' && node.name === name,
  );
  assert.ok(found, `missing directory ${name}`);
  return found;
}

function patchWithLines(count: number, prefix = 'line'): string {
  return [
    'diff --git a/src/large.ts b/src/large.ts',
    '--- a/src/large.ts',
    '+++ b/src/large.ts',
    `@@ -0,0 +1,${count} @@`,
    ...Array.from({ length: count }, (_, index) => `+${prefix}${index}`),
  ].join('\n');
}

test('relative paths are normalized and unsafe or ambiguous paths are rejected', () => {
  assert.equal(
    sanitizeRelativeArtifactPath('mobile\\src\\features\\artifacts\\diffModel.ts'),
    'mobile/src/features/artifacts/diffModel.ts',
  );

  for (const unsafe of [
    '../secret.txt',
    'mobile/../secret.txt',
    'mobile/%2e%2e/secret.txt',
    'src/%2eenv',
    'foo%2f..%2fsecret',
    '/home/alice/secret.txt',
    'C:\\Users\\alice\\secret.txt',
    '\\\\server\\share\\secret.txt',
    '\\\\?\\C:\\Users\\alice\\secret.txt',
    'file:///tmp/secret.txt',
    '~/secret.txt',
    'folder/file.txt:stream',
    'CON.txt',
    'folder/trailing.',
    'folder/\u202eexe.ts',
    '.env',
    'config/.env.local',
    '.ssh/id_rsa',
    'mobile/.ssh/id_rsa',
  ]) {
    assert.equal(sanitizeRelativeArtifactPath(unsafe), null, unsafe);
  }
  assert.equal(sanitizeRelativeArtifactPath('src/100%2e5'), 'src/100%2e5');
  assert.equal(
    sanitizeRelativeArtifactPath('progress 100%2e5 complete'),
    'progress 100%2e5 complete',
  );
});

test('sensitive relative paths fail closed across file trees and diff metadata', () => {
  const sensitivePaths = [
    { path: '.env', leaks: ['.env'] },
    { path: 'service/.env.local', leaks: ['.env.local'] },
    { path: '.ssh/id_rsa', leaks: ['.ssh', 'id_rsa'] },
    { path: 'mobile/.ssh/id_rsa', leaks: ['.ssh', 'id_rsa'] },
  ];

  for (const { path, leaks } of sensitivePaths) {
    assert.equal(sanitizeRelativeArtifactPath(path), null, path);
    const projected = projectArtifactPath(path);
    assert.deepEqual(
      projected,
      {
        displayPath: '[redacted path]',
        relativePath: null,
        redacted: true,
        invalid: false,
      },
      path,
    );

    const model = projectDiff([
      rawDiffFile({
        id: 'diff-sensitive-relative',
        path,
        patch: [
          `diff --git a/${path} b/${path}`,
          `--- a/${path}`,
          `+++ b/${path}`,
          `Binary files a/${path} and b/${path} differ`,
          `copy from ${path}`,
          '@@ -1 +1 @@',
          '-old',
          '+new',
        ].join('\n'),
      }),
    ]);
    const file = model.files[0];
    assert.ok(file, path);
    assert.equal(file.displayPath, '[redacted path]', path);
    assert.equal(file.relativePath, null, path);
    assert.equal(file.pathRedacted, true, path);
    assert.equal(file.failure, null, path);
    assert.deepEqual(
      file.lines
        .filter((line) => line.kind === 'meta')
        .map((line) => (line.kind === 'meta' ? line.text : '')),
      [
        'diff --git [path hidden]',
        '--- [hidden path]',
        '+++ [hidden path]',
        'Binary files [path hidden] differ',
        '[file metadata hidden]',
      ],
      path,
    );
    const serialized = JSON.stringify(model);
    for (const leak of leaks) {
      assert.equal(serialized.includes(leak), false, `${path} leaked ${leak}`);
    }
  }
});

test('control-obfuscated and percent-encoded sensitive metadata fails closed', () => {
  const escape = '\u001b[31m';
  assert.equal(containsSensitiveArtifactPathSegment(`src/${escape}.env`), true);
  assert.equal(containsSensitiveArtifactPathSegment('src/%2eenv'), true);
  assert.equal(containsSensitiveArtifactPathSegment('src/%2e%2e/secret'), true);
  assert.equal(containsSensitiveArtifactPathSegment('foo%2f..%2fsecret'), true);
  assert.equal(containsSensitiveArtifactPathSegment('progress 100%2e5 complete'), false);
  assert.equal(containsSensitiveArtifactPathSegment('src/100%2e5'), false);
  assert.equal(containsSensitiveArtifactPathSegment(`src/${escape}safe.ts`), false);

  const model = projectDiff([
    rawDiffFile({
      id: 'diff-obfuscated-meta',
      patch: [
        'diff --git a/src/app.ts b/src/app.ts',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        `Binary files a/src/${escape}.env and b/src/${escape}.env differ`,
        `Binary files a/src/${escape}logo.png and b/src/${escape}logo.png differ`,
        'copy from src/%2eenv',
        'copy from src/%2essh/id_rsa',
        'copy from src/%2e%2e/secret',
        'copy from foo%2f..%2fsecret',
        'copy from progress 100%2e5 complete',
        'copy from src/100%2e5',
        `copy from src/${escape}%2eenv`,
        `copy from /workspace/${escape}secret.ts`,
        `copy from src/${escape}safe.ts`,
        'copy from src/\u202e.env',
        '@@ -1 +1 @@',
        ' const stable = true;',
      ].join('\n'),
    }),
  ]);
  const metadata = model.files[0]?.lines
    .filter((line) => line.kind === 'meta')
    .map((line) => (line.kind === 'meta' ? line.text : ''));
  assert.deepEqual(metadata, [
    'diff --git a/src/app.ts b/src/app.ts',
    '--- src/app.ts',
    '+++ src/app.ts',
    'Binary files [path hidden] differ',
    'Binary files a/src/logo.png and b/src/logo.png differ',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    'copy from progress 100%2e5 complete',
    'copy from src/100%2e5',
    '[file metadata hidden]',
    '[file metadata hidden]',
    'copy from src/safe.ts',
    '[file metadata hidden]',
  ]);
  const serialized = JSON.stringify(model);
  assert.equal(serialized.includes('\u001b'), false);
  assert.equal(serialized.includes('\u202e'), false);
  assert.equal(serialized.includes('%2eenv'), false);
  assert.equal(serialized.includes('%2essh'), false);
  assert.equal(serialized.includes('%2e%2e'), false);
  assert.equal(serialized.includes('foo%2f'), false);
  assert.equal(serialized.includes('/workspace/'), false);
});

test('absolute, UNC, file URI, and control-bearing paths never expose their raw prefix', () => {
  const windows = projectArtifactPath('C:\\Users\\alice\\repo\\src\\app.ts');
  assert.equal(windows.displayPath, '.../src/app.ts');
  assert.equal(windows.relativePath, null);
  assert.equal(windows.redacted, true);
  assert.equal(JSON.stringify(windows).includes('alice'), false);
  assert.equal(JSON.stringify(windows).includes('C:'), false);

  const unc = projectArtifactPath('\\\\server\\share\\secret\\report.pdf');
  assert.equal(unc.displayPath, '.../secret/report.pdf');
  assert.equal(JSON.stringify(unc).includes('server'), false);

  const device = projectArtifactPath('\\\\?\\C:\\Users\\alice\\notes.txt');
  assert.equal(device.displayPath, '.../notes.txt');
  assert.equal(JSON.stringify(device).includes('alice'), false);
  assert.equal(JSON.stringify(device).includes('?'), false);

  const posix = projectArtifactPath('/home/alice/notes/plan.md');
  assert.equal(posix.displayPath, '.../notes/plan.md');
  assert.equal(JSON.stringify(posix).includes('home'), false);

  const uri = projectArtifactPath('file:///C:/Users/alice/notes/plan.md');
  assert.equal(uri.displayPath, '.../notes/plan.md');

  const sensitive = projectArtifactPath('C:\\Users\\alice\\.ssh\\id_rsa');
  assert.equal(sensitive.displayPath, '[redacted path]');
  assert.equal(JSON.stringify(sensitive).includes('id_rsa'), false);
  const history = projectArtifactPath('/home/alice/.bash_history');
  assert.equal(history.displayPath, '[redacted path]');

  const traversal = projectArtifactPath('../secret.txt');
  assert.equal(traversal.displayPath, '[hidden path]');
  assert.equal(traversal.invalid, true);
  assert.equal(JSON.stringify(traversal).includes('secret'), false);

  const control = projectArtifactPath('C:\\Users\\alice\\repo\\\u001b[31mapp.ts');
  assert.equal(JSON.stringify(control).includes('\u001b'), false);
  assert.equal(JSON.stringify(control).includes('alice'), false);
});

test('metadata path detection generalizes across path forms, quotes, and Unicode punctuation', () => {
  for (const value of [
    '/repo/notes.md',
    '/build/x',
    '/code/x',
    '\\workspace\\notes.md',
    '/workspace\\notes.md',
    '\\\\server\\share\\notes.md',
    '"/repo/notes.md"',
    "'/repo/notes.md'",
    '`/repo/notes.md`',
    '"\\workspace\\notes.md"',
    '`\\workspace\\notes.md`',
    'source:/workspace/notes.md',
    'source=[/mnt/secret.ts]',
    '\u8def\u5f84\uff1a/repo/notes.md',
    '\u8def\u5f84\u3002/repo/notes.md',
    '\u8def\u5f84\u3001/repo/notes.md',
    '\u8def\u5f84\uff1a\u201c/repo/notes.md\u201d',
    '\u6765\u6e90\uff1a[/mnt/secret.ts]',
    '\uff08/build/x\uff09',
    '\u8def\u5f84\uff1a\u300c\\workspace\\notes.md\u300d',
  ]) {
    assert.equal(hasAbsolutePathMarker(value), true, value);
  }

  for (const value of [
    '/dev/null',
    '/dev/null.',
    '/dev/null\u3002',
    '/dev/null...',
    'source:/dev/null',
    'source:[ /dev/null ]',
    'source:/dev/null)',
    'source:/dev/null,',
    '"/dev/null".',
    'https://example.com/repo/notes.md',
    'https://example.com/?path=/repo/notes.md',
    'https://repo/notes.md',
    'diff --git a/repo/notes.md b/repo/notes.md',
    'ordinary text a/build/x',
    'copy from \\n',
    'a/repo/notes.md',
    './repo/notes.md',
    '../repo/notes.md',
    'src/../repo/notes.md',
    'pages/[id]/route.ts',
    'app/(dashboard)/layout.tsx',
    'C++/src/main.cpp',
    'a-/notes.md',
    'copy from pages/[id]/route.ts',
    'copy from app/(dashboard)/layout.tsx',
    'copy from C++/src/main.cpp',
    'copy from a-/notes.md',
  ]) {
    assert.equal(hasAbsolutePathMarker(value), false, value);
  }

  for (const value of [
    '/dev/shm/secret',
    'source:/dev/shm/secret',
    'source:[/dev/zero]',
    'copy from /dev/null/secret',
    'source:/dev/null.bak',
    'source:/dev/null-1',
    'C:/dev/null',
    'file:///dev/null',
  ]) {
    assert.equal(hasAbsolutePathMarker(value), true, value);
  }

  const model = projectDiff([
    rawDiffFile({
      id: 'diff-general-metadata',
      patch: [
        'diff --git a/src/app.ts b/src/app.ts',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        'Binary files /dev/null and b/app/logo.png differ',
        'Binary files /dev/null. and b/app/logo.png differ',
        'Binary files /dev/shm/secret.bin and b/app/logo.png differ',
        'copy from /dev/null',
        'copy from /dev/null.',
        'copy from /dev/null\u3002',
        'copy from "/dev/null".',
        'copy from /dev/shm/secret.ts',
        'copy from /repo/notes.md',
        'copy from /build/x',
        'copy from /code/x',
        'copy from \\workspace\\notes.md',
        'copy from /workspace\\notes.md',
        'copy from \\\\server\\share\\notes.md',
        "copy from '/repo/notes.md'",
        'copy from "/repo/notes.md"',
        'copy from `/repo/notes.md`',
        '\u8def\u5f84\uff1a\u201c/repo/notes.md\u201d',
        '\u6765\u6e90\uff1a\\workspace\\notes.md',
        '\uff08/build/x\uff09',
        'copy from https://example.com/repo/notes.md',
        'copy from https://example.com/?path=/repo/notes.md',
        'copy from a/repo/notes.md',
        'copy from progress 100%2e5 complete',
        'copy from src/100%2e5',
        '@@ -1 +1 @@',
        ' const stable = true;',
      ].join('\n'),
    }),
  ]);
  const metadata = model.files[0]?.lines
    .filter((line) => line.kind === 'meta')
    .map((line) => (line.kind === 'meta' ? line.text : ''));
  assert.deepEqual(metadata, [
    'diff --git a/src/app.ts b/src/app.ts',
    '--- src/app.ts',
    '+++ src/app.ts',
    'Binary files /dev/null and b/app/logo.png differ',
    'Binary files /dev/null. and b/app/logo.png differ',
    'Binary files [path hidden] differ',
    'copy from /dev/null',
    'copy from /dev/null.',
    'copy from /dev/null\u3002',
    'copy from "/dev/null".',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    'copy from https://example.com/repo/notes.md',
    'copy from https://example.com/?path=/repo/notes.md',
    'copy from a/repo/notes.md',
    'copy from progress 100%2e5 complete',
    'copy from src/100%2e5',
  ]);
});

test('leading-dot and device paths redact consistently in metadata and projection', () => {
  const cases = [
    { input: '/./workspace/notes.md', display: '.../notes.md' },
    { input: '/../repo/notes.md', display: '.../notes.md' },
    { input: '/.gitignore', display: '[hidden path]' },
    { input: '\\workspace', display: '[hidden path]' },
    { input: '\\\\.\\pipe\\relay', display: '.../relay' },
  ];

  for (const { input, display } of cases) {
    assert.equal(hasAbsolutePathMarker(input), true, input);
    const projected = projectArtifactPath(input);
    assert.equal(projected.displayPath, display, input);
    assert.equal(projected.relativePath, null, input);
    assert.equal(projected.redacted, true, input);
    assert.equal(JSON.stringify(projected).includes(input), false, input);

    const model = projectDiff([rawDiffFile({ id: 'diff-leading-dot', path: input })]);
    assert.equal(
      JSON.stringify(model).includes(input.replace(/\\/g, '/')),
      false,
      input,
    );
  }
  assert.equal(
    JSON.stringify(projectArtifactPath('\\\\.\\pipe\\relay')).includes('pipe'),
    false,
  );

  const model = projectDiff([
    rawDiffFile({
      id: 'diff-leading-dot-metadata',
      patch: [
        'diff --git a/src/app.ts b/src/app.ts',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        'copy from /./workspace/notes.md',
        'copy from /../repo/notes.md',
        'copy from /.gitignore',
        'copy from \\workspace',
        'copy from \\\\.\\pipe\\relay',
        'Binary files /.gitignore and b/app/logo.png differ',
        'Binary files \\\\.\\pipe\\relay and b/app/logo.png differ',
        '@@ -1 +1 @@',
        ' const stable = true;',
      ].join('\n'),
    }),
  ]);
  const metadata = model.files[0]?.lines
    .filter((line) => line.kind === 'meta')
    .map((line) => (line.kind === 'meta' ? line.text : ''));
  assert.deepEqual(metadata, [
    'diff --git a/src/app.ts b/src/app.ts',
    '--- src/app.ts',
    '+++ src/app.ts',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    'Binary files [path hidden] differ',
    'Binary files [path hidden] differ',
  ]);
});

test('encoded separators decode into sensitive segments while numeric percent text stays visible', () => {
  for (const value of ['src%2F.env', 'src%2F%2eenv', 'foo%5C.env']) {
    assert.equal(containsSensitiveArtifactPathSegment(value), true, value);
    assert.equal(sanitizeRelativeArtifactPath(value), null, value);
    assert.deepEqual(
      projectArtifactPath(value),
      {
        displayPath: '[redacted path]',
        relativePath: null,
        redacted: true,
        invalid: false,
      },
      value,
    );
  }
  assert.equal(containsSensitiveArtifactPathSegment('progress 100%2e5 complete'), false);
  assert.deepEqual(projectArtifactPath('progress 100%2e5 complete'), {
    displayPath: 'progress 100%2e5 complete',
    relativePath: 'progress 100%2e5 complete',
    redacted: false,
    invalid: false,
  });

  const model = projectDiff([
    rawDiffFile({
      id: 'diff-encoded-separators',
      patch: [
        'diff --git a/src%2F.env b/src%2F.env',
        '--- a/src%2F.env',
        '+++ b/src%2F.env',
        'rename from src%2F.env',
        'Binary files a/src%2F.env and b/src%2F.env differ',
        'copy from src%2F.env',
        'copy from src%2F%2eenv',
        'copy from foo%5C.env',
        'copy from progress 100%2e5 complete',
        'copy from src/100%2e5',
        '@@ -1 +1 @@',
        ' const stable = true;',
      ].join('\n'),
    }),
  ]);
  const metadata = model.files[0]?.lines
    .filter((line) => line.kind === 'meta')
    .map((line) => (line.kind === 'meta' ? line.text : ''));
  assert.deepEqual(metadata, [
    'diff --git [path hidden]',
    '--- [hidden path]',
    '+++ [hidden path]',
    'rename from [hidden path]',
    'Binary files [path hidden] differ',
    '[file metadata hidden]',
    '[file metadata hidden]',
    '[file metadata hidden]',
    'copy from progress 100%2e5 complete',
    'copy from src/100%2e5',
  ]);
});

test('arbitrary bracket and quote wrappers cannot hide absolute or sensitive headers', () => {
  const model = projectDiff([
    rawDiffFile({
      id: 'diff-wrapper-headers',
      path: 'src/app.ts',
      patch: [
        'diff --git \u00ab/repo/notes.md\u00bb \u00ab/repo/notes.md\u00bb',
        'diff --git \u2039/repo/notes.md\u203a \u2039/repo/notes.md\u203a',
        'diff --git [/repo/notes.md] [/repo/notes.md]',
        'diff --git {/repo/notes.md} {/repo/notes.md}',
        '--- \u00ab/repo/notes.md\u00bb',
        '--- \u2039/repo/notes.md\u203a',
        '--- [/repo/notes.md]',
        '--- {/repo/notes.md}',
        '--- \u00ab/repo/notes.md\u203a',
        'rename from \u00ab/repo/notes.md\u00bb',
        'rename from \u2039/repo/notes.md\u203a',
        'rename from [/repo/notes.md]',
        'rename from {/repo/notes.md}',
        '--- \u00absrc%2F.env\u00bb',
        '--- [src%2F.env]',
        '--- {src/.env}',
        '--- \u2039src/.env\u203a',
        '@@ -1 +1 @@',
        ' const stable = true;',
      ].join('\n'),
    }),
  ]);
  const metadata = model.files[0]?.lines
    .filter((line) => line.kind === 'meta')
    .map((line) => (line.kind === 'meta' ? line.text : ''));
  assert.deepEqual(metadata, [
    'diff --git [path hidden]',
    'diff --git [path hidden]',
    'diff --git [path hidden]',
    'diff --git [path hidden]',
    '--- [hidden path]',
    '--- [hidden path]',
    '--- [hidden path]',
    '--- [hidden path]',
    '--- [hidden path]',
    'rename from [hidden path]',
    'rename from [hidden path]',
    'rename from [hidden path]',
    'rename from [hidden path]',
    '--- [hidden path]',
    '--- [hidden path]',
    '--- [hidden path]',
    '--- [hidden path]',
  ]);
  const serialized = JSON.stringify(model);
  for (const leak of ['/repo', '.env']) {
    assert.equal(serialized.includes(leak), false, leak);
  }
});

test('leading closing wrappers before absolute paths fail closed across metadata surfaces', () => {
  const closingWrappers = [
    '\u201d',
    '\u2019',
    '\u00bb',
    '\u203a',
    '\u300d',
    '\uff09',
    ']',
    ')',
    '}',
  ];

  for (const wrapper of closingWrappers) {
    for (const suffix of ['/repo/notes.md', '\\workspace\\notes.md']) {
      const value = `${wrapper}${suffix}`;
      assert.equal(hasAbsolutePathMarker(value), true, value);
      assert.equal(hasAbsolutePathMarker(`copy from ${value}`), true, value);
      assert.equal(sanitizeRelativeArtifactPath(value), null, value);
      const projected = projectArtifactPath(value);
      assert.equal(projected.displayPath, '[hidden path]', value);
      assert.equal(projected.relativePath, null, value);
      assert.equal(projected.redacted, true, value);
      assert.equal(JSON.stringify(projected).includes('/repo/notes.md'), false, value);
      assert.equal(JSON.stringify(projected).includes('workspace'), false, value);
    }
    const relative = `${wrapper}notes.md`;
    assert.equal(sanitizeRelativeArtifactPath(relative), null, relative);
    assert.equal(projectArtifactPath(relative).displayPath, '[hidden path]', relative);
  }

  assert.equal(hasAbsolutePathMarker(' \u201d/repo/notes.md'), true);
  assert.equal(sanitizeRelativeArtifactPath(' \u201d/repo/notes.md'), null);
  assert.equal(projectArtifactPath(' \u201d/repo/notes.md').displayPath, '[hidden path]');
  assert.equal(hasAbsolutePathMarker('pages/[id]/route.ts'), false);
  assert.equal(hasAbsolutePathMarker('app/(dashboard)/layout.tsx'), false);
  assert.equal(hasAbsolutePathMarker('notes\u201d/repo/notes.md'), false);
  assert.equal(
    projectArtifactPath('pages/[id]/route.ts').relativePath,
    'pages/[id]/route.ts',
  );

  const model = projectDiff([
    rawDiffFile({
      id: 'diff-closing-wrappers',
      path: 'src/app.ts',
      patch: [
        'diff --git a/src/app.ts b/src/app.ts',
        'diff --git \u201d/repo/notes.md \u201d/repo/notes.md',
        'diff --git ]/workspace/notes.md ]/workspace/notes.md',
        '--- \u201d/repo/notes.md',
        '+++ ]/workspace/notes.md',
        'rename from ]/workspace/notes.md',
        'rename to \u201d/repo/notes.md',
        'Binary files \u201d/repo/notes.md and b/app/logo.png differ',
        'Binary files ]/workspace/notes.md and b/app/logo.png differ',
        'copy from \u201d/repo/notes.md',
        'copy from ]/workspace/notes.md',
        '\\ copy from \u201d/repo/notes.md',
        '\\ copy from ]/workspace/notes.md',
        '@@ -1 +1 @@ \u201d/repo/notes.md',
        '@@ -2 +2 @@ ]/workspace/notes.md',
        ' const stable = true;',
      ].join('\n'),
    }),
  ]);
  const lines = model.files[0]?.lines ?? [];
  assert.deepEqual(
    lines
      .filter((line) => line.kind === 'meta')
      .map((line) => (line.kind === 'meta' ? line.text : '')),
    [
      'diff --git a/src/app.ts b/src/app.ts',
      'diff --git [path hidden]',
      'diff --git [path hidden]',
      '--- [hidden path]',
      '+++ [hidden path]',
      'rename from [hidden path]',
      'rename to [hidden path]',
      'Binary files [path hidden] differ',
      'Binary files [path hidden] differ',
      '[file metadata hidden]',
      '[file metadata hidden]',
      '[file metadata hidden]',
      '[file metadata hidden]',
    ],
  );
  assert.deepEqual(
    lines
      .filter((line) => line.kind === 'hunk')
      .map((line) => (line.kind === 'hunk' ? line.text : '')),
    ['@@ -1 +1 @@ [hidden path]', '@@ -2 +2 @@ [hidden path]'],
  );
  const serialized = JSON.stringify(model);
  assert.equal(serialized.includes('/repo/notes.md'), false);
  assert.equal(serialized.includes('/workspace/notes.md'), false);
});

test('leading closing wrappers before tilde-home paths fail closed across metadata surfaces', () => {
  const wrappedHomePaths = [
    '\u201d~/notes.md',
    '\u2019~/notes.md',
    '\u00bb~/notes.md',
    '\u203a~/notes.md',
    '\u300d~/notes.md',
    '\uff09~/notes.md',
    ']~/notes.md',
    ')~/notes.md',
    '}~/notes.md',
    '\u201d]~/notes.md',
    ']]~/notes.md',
  ];

  for (const value of wrappedHomePaths) {
    assert.equal(hasAbsolutePathMarker(value), true, value);
    assert.equal(hasAbsolutePathMarker(`copy from ${value}`), true, value);
    assert.equal(sanitizeRelativeArtifactPath(value), null, value);
    const projected = projectArtifactPath(value);
    assert.equal(projected.displayPath, '[hidden path]', value);
    assert.equal(projected.relativePath, null, value);
    assert.equal(projected.redacted, true, value);
    assert.equal(JSON.stringify(projected).includes(value), false, value);
  }

  assert.equal(hasAbsolutePathMarker('~/notes.md'), true);
  assert.equal(hasAbsolutePathMarker('copy from ~/notes.md'), true);
  assert.equal(hasAbsolutePathMarker('copy from \u201c~/notes.md\u201d'), true);
  assert.equal(hasAbsolutePathMarker('copy from foo~/notes.md'), false);
  assert.equal(hasAbsolutePathMarker('copy from notes~/file'), false);
  assert.equal(projectArtifactPath('~/notes.md').displayPath, '.../notes.md');

  const model = projectDiff([
    rawDiffFile({
      id: 'diff-closing-wrappers-home',
      path: 'src/app.ts',
      patch: [
        'diff --git a/src/app.ts b/src/app.ts',
        'diff --git \u201d~/notes.md \u201d~/notes.md',
        '--- \u201d~/notes.md',
        '+++ ]~/notes.md',
        'rename from ]~/notes.md',
        'rename to \u201d~/notes.md',
        'Binary files \u201d~/notes.md and b/app/logo.png differ',
        'Binary files ]~/notes.md and b/app/logo.png differ',
        'Binary files \u201d]~/notes.md and b/app/logo.png differ',
        'copy from \u201d~/notes.md',
        'copy from ]~/notes.md',
        'copy from \u201d]~/notes.md',
        'copy from ~/notes.md',
        'copy from foo~/notes.md',
        '\\ copy from \u201d~/notes.md',
        '\\ copy from ]~/notes.md',
        '@@ -1 +1 @@ \u201d~/notes.md',
        '@@ -2 +2 @@ ]~/notes.md',
        '@@ -3 +3 @@ \u201d]~/notes.md',
        ' const stable = true;',
      ].join('\n'),
    }),
  ]);
  const lines = model.files[0]?.lines ?? [];
  assert.deepEqual(
    lines
      .filter((line) => line.kind === 'meta')
      .map((line) => (line.kind === 'meta' ? line.text : '')),
    [
      'diff --git a/src/app.ts b/src/app.ts',
      'diff --git [path hidden]',
      '--- [hidden path]',
      '+++ [hidden path]',
      'rename from [hidden path]',
      'rename to [hidden path]',
      'Binary files [path hidden] differ',
      'Binary files [path hidden] differ',
      'Binary files [path hidden] differ',
      '[file metadata hidden]',
      '[file metadata hidden]',
      '[file metadata hidden]',
      '[file metadata hidden]',
      'copy from foo~/notes.md',
      '[file metadata hidden]',
      '[file metadata hidden]',
    ],
  );
  assert.deepEqual(
    lines
      .filter((line) => line.kind === 'hunk')
      .map((line) => (line.kind === 'hunk' ? line.text : '')),
    [
      '@@ -1 +1 @@ [hidden path]',
      '@@ -2 +2 @@ [hidden path]',
      '@@ -3 +3 @@ [hidden path]',
    ],
  );
  const serialized = JSON.stringify(model);
  assert.equal(serialized.includes('copy from ~/notes.md'), false);
  assert.equal(serialized.includes('\u201d~/notes.md'), false);
  assert.equal(serialized.includes(']~/notes.md'), false);
});

test('safe boundary policy preserves framework-relative paths while recognizing explicit openings', () => {
  for (const value of [
    '/repo/notes.md',
    'see /repo/notes.md',
    '\t/repo/notes.md',
    '"/repo/notes.md"',
    "'/repo/notes.md'",
    '`/repo/notes.md`',
    '(/repo/notes.md)',
    '[/repo/notes.md]',
    '{/repo/notes.md}',
    '\u00ab/repo/notes.md\u00bb',
    '\u2039/repo/notes.md\u203a',
    '\u201c/repo/notes.md\u201d',
    '\u2018/repo/notes.md\u2019',
    '\u300c/repo/notes.md\u300d',
    '\u300e/repo/notes.md\u300f',
    '\u300a/repo/notes.md\u300b',
    '\u3008/repo/notes.md\u3009',
    '\u3010/repo/notes.md\u3011',
    '\uff08/repo/notes.md\uff09',
    'source:/repo/notes.md',
    '\u6765\u6e90\uff1a/repo/notes.md',
    'source=/repo/notes.md',
    'source</repo/notes.md',
    'source>/repo/notes.md',
    'source|/repo/notes.md',
  ]) {
    assert.equal(hasAbsolutePathMarker(value), true, value);
  }

  for (const value of [
    'pages/[id]/route.ts',
    'app/(dashboard)/layout.tsx',
    'C++/src/main.cpp',
    'a-/notes.md',
    'copy from pages/[id]/route.ts',
    'copy from app/(dashboard)/layout.tsx',
    'copy from C++/src/main.cpp',
    'copy from a-/notes.md',
  ]) {
    assert.equal(hasAbsolutePathMarker(value), false, value);
    assert.equal(containsSensitiveArtifactPathSegment(value), false, value);
  }

  for (const value of [
    'pages/[id]/route.ts',
    'app/(dashboard)/layout.tsx',
    'C++/src/main.cpp',
    'a-/notes.md',
  ]) {
    assert.equal(projectArtifactPath(value).relativePath, value, value);
  }

  const model = projectDiff([
    rawDiffFile({
      id: 'diff-framework-relative',
      path: 'pages/[id]/route.ts',
      patch: [
        'diff --git a/pages/[id]/route.ts b/pages/[id]/route.ts',
        '--- a/app/(dashboard)/layout.tsx',
        '+++ b/app/(dashboard)/layout.tsx',
        'rename from C++/src/main.cpp',
        'rename from pages/[id]/route.ts',
        'rename from app/(dashboard)/layout.tsx',
        'rename from a-/notes.md',
        'Binary files a/pages/[id]/route.ts and b/pages/[id]/route.ts differ',
        'Binary files a/app/(dashboard)/layout.tsx and b/app/(dashboard)/layout.tsx differ',
        'copy from pages/[id]/route.ts',
        'copy from app/(dashboard)/layout.tsx',
        'copy from C++/src/main.cpp',
        'copy from a-/notes.md',
        '@@ -1 +1 @@',
        ' const stable = true;',
      ].join('\n'),
    }),
  ]);
  const metadata = model.files[0]?.lines
    .filter((line) => line.kind === 'meta')
    .map((line) => (line.kind === 'meta' ? line.text : ''));
  assert.deepEqual(metadata, [
    'diff --git a/pages/[id]/route.ts b/pages/[id]/route.ts',
    '--- app/(dashboard)/layout.tsx',
    '+++ app/(dashboard)/layout.tsx',
    'rename from C++/src/main.cpp',
    'rename from pages/[id]/route.ts',
    'rename from app/(dashboard)/layout.tsx',
    'rename from a-/notes.md',
    'Binary files a/pages/[id]/route.ts and b/pages/[id]/route.ts differ',
    'Binary files a/app/(dashboard)/layout.tsx and b/app/(dashboard)/layout.tsx differ',
    'copy from pages/[id]/route.ts',
    'copy from app/(dashboard)/layout.tsx',
    'copy from C++/src/main.cpp',
    'copy from a-/notes.md',
  ]);
});

test('POSIX absolute paths never retain their leading filesystem root', () => {
  const cases = [
    { input: '/workspace/notes.md', display: '.../notes.md', root: '/workspace/' },
    { input: '/projects/notes.md', display: '.../notes.md', root: '/projects/' },
    { input: '/app/notes.md', display: '.../notes.md', root: '/app/' },
    { input: '/mnt/notes.md', display: '.../notes.md', root: '/mnt/' },
    { input: '/opt/notes.md', display: '.../notes.md', root: '/opt/' },
    { input: '/repo/notes.md', display: '.../notes.md', root: '/repo/' },
    { input: '/build/x', display: '.../x', root: '/build/' },
    { input: '/code/x', display: '.../x', root: '/code/' },
    { input: '/a/notes.md', display: '.../notes.md', root: '/a/' },
    { input: '/\u9879\u76ee/\u7b14\u8bb0.md', display: '.../\u7b14\u8bb0.md', root: '/\u9879\u76ee/' },
  ];

  for (const { input, display, root } of cases) {
    const projected = projectArtifactPath(input);
    assert.equal(projected.displayPath, display, input);
    assert.equal(projected.relativePath, null, input);
    assert.equal(projected.redacted, true, input);
    assert.equal(JSON.stringify(projected).includes(input), false, input);
    assert.equal(JSON.stringify(projected).includes(root), false, input);

    const model = projectDiff([rawDiffFile({ id: 'diff-root-tail', path: input })]);
    assert.equal(JSON.stringify(model).includes(input), false, input);
    assert.equal(JSON.stringify(model).includes(root), false, input);
    assert.equal(JSON.stringify(model.tree).includes(root), false, input);
  }

  for (const rootOnly of ['/repo', '/workspace', '/build', '/code']) {
    assert.equal(projectArtifactPath(rootOnly).displayPath, '[hidden path]', rootOnly);
  }
  assert.equal(
    projectArtifactPath('file:///repo/notes.md').displayPath,
    '.../notes.md',
  );
  assert.equal(projectArtifactPath('file:///build/x').displayPath, '.../x');
  assert.deepEqual(projectArtifactPath('repo/notes.md'), {
    displayPath: 'repo/notes.md',
    relativePath: 'repo/notes.md',
    redacted: false,
    invalid: false,
  });
  assert.deepEqual(projectArtifactPath('build/x'), {
    displayPath: 'build/x',
    relativePath: 'build/x',
    redacted: false,
    invalid: false,
  });
});

test('common absolute roots are hidden across file trees and diff metadata', () => {
  const absoluteRoots = [
    'workspace',
    'projects',
    'app',
    'mnt',
    'opt',
    'usr',
    'srv',
    'media',
    'volumes',
    'private',
  ];

  for (const root of absoluteRoots) {
    const rootPath = `/${root}/repo/notes.md`;
    const binaryA = `/${root}/repo/logo.png`;
    const binaryB = `/${root}/repo/logo-v2.png`;
    const metadataLines = [
      `diff --git ${rootPath} ${rootPath}`,
      `diff --git a//${root}/repo/notes.md b//${root}/repo/notes.md`,
      `--- ${rootPath}`,
      `+++ ${rootPath}`,
      `Binary files ${binaryA} and ${binaryB} differ`,
      `Binary files a//${root}/repo/logo.png and b//${root}/repo/logo-v2.png differ`,
      `copy from ${rootPath}`,
    ];
    for (const line of metadataLines) {
      assert.equal(hasAbsolutePathMarker(line), true, line);
    }
    assert.equal(
      hasAbsolutePathMarker(`Binary files /${root} and /${root} differ`),
      true,
    );
    assert.equal(
      hasAbsolutePathMarker(
        'Binary files a//custom/logo.png and b//custom/logo.png differ',
      ),
      true,
    );

    const model = projectDiff([
      rawDiffFile({
        id: 'diff-absolute-root',
        path: rootPath,
        patch: [
          ...metadataLines,
          '@@ -1 +1 @@',
          '-old',
          '+new',
        ].join('\n'),
      }),
    ]);
    const file = model.files[0];
    assert.ok(file, root);
    assert.equal(file.displayPath, '.../repo/notes.md', root);
    assert.equal(file.relativePath, null, root);
    assert.equal(file.pathRedacted, true, root);
    assert.equal(file.failure, null, root);
    assert.deepEqual(
      file.lines
        .filter((line) => line.kind === 'meta')
        .map((line) => (line.kind === 'meta' ? line.text : '')),
      [
        'diff --git [path hidden]',
        'diff --git [path hidden]',
        '--- [hidden path]',
        '+++ [hidden path]',
        'Binary files [path hidden] differ',
        'Binary files [path hidden] differ',
        '[file metadata hidden]',
      ],
      root,
    );
    assert.equal(JSON.stringify(model.tree).includes(`/${root}/`), false, root);
    assert.equal(JSON.stringify(model).includes(`/${root}/`), false, root);
  }
});

test('ordinary relative paths and diff syntax remain visible', () => {
  const allowedPath = 'app/projects/workspace/notes.md';
  assert.deepEqual(projectArtifactPath(allowedPath), {
    displayPath: allowedPath,
    relativePath: allowedPath,
    redacted: false,
    invalid: false,
  });

  const metadataLines = [
    `diff --git a/${allowedPath} b/${allowedPath}`,
    `--- a/${allowedPath}`,
    `+++ b/${allowedPath}`,
    'Binary files a/app/logo.png and b/app/logo.png differ',
    'Binary files /dev/null and b/app/logo.png differ',
    'copy from src/app/workspace/notes.md',
  ];
  const expectedMetadata = [
    `diff --git a/${allowedPath} b/${allowedPath}`,
    `--- ${allowedPath}`,
    `+++ ${allowedPath}`,
    'Binary files a/app/logo.png and b/app/logo.png differ',
    'Binary files /dev/null and b/app/logo.png differ',
    'copy from src/app/workspace/notes.md',
  ];
  for (const line of metadataLines) {
    assert.equal(hasAbsolutePathMarker(line), false, line);
    assert.equal(containsSensitiveArtifactPathSegment(line), false, line);
  }

  const model = projectDiff([
    rawDiffFile({
      id: 'diff-allowed-relative',
      path: allowedPath,
      patch: [
        ...metadataLines,
        '@@ -1 +1 @@',
        '-old',
        '+new',
      ].join('\n'),
    }),
  ]);
  const file = model.files[0];
  assert.ok(file);
  assert.equal(file.displayPath, allowedPath);
  assert.equal(file.relativePath, allowedPath);
  assert.equal(file.pathRedacted, false);
  assert.equal(file.failure, null);
  assert.deepEqual(
    file.lines
      .filter((line) => line.kind === 'meta')
      .map((line) => (line.kind === 'meta' ? line.text : '')),
    expectedMetadata,
  );
  assert.equal(findDirectory(model.tree, 'app').children[0]?.name, 'projects');
});

test('hunk headers and backslash metadata lines redact paths and controls', () => {
  const model = projectDiff([
    rawDiffFile({
      id: 'diff-hunk-redaction',
      path: 'src/app.ts',
      additions: 2,
      deletions: 1,
      patch: [
        'diff --git a/src/app.ts b/src/app.ts',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -1 +1 @@ /workspace/secret/file.ts',
        '-const before = 1;',
        '+const before = 2;',
        '@@ -2 +2 @@ source:/mnt/secret.ts',
        ' const state = true;',
        '@@ -3 +3 @@ source:[/opt/\u001b[31msecret.ts]',
        '@@ -4 +4 @@ `/repo/notes.md`',
        String.raw`@@ -5 +5 @@ '\workspace\notes.md'`,
        '\\ copy from /workspace/secret.ts',
        '\\ copy from src/%2eenv',
        '\\ copy from /workspace/\u001b[31msecret.ts',
        String.raw`\/workspace/secret.ts`,
        '\\ copy from `/repo/notes.md`',
        String.raw`\ copy from \workspace\notes.md`,
        '`\\workspace\\notes.md`',
        '\\ No newline at end of file',
      ].join('\n'),
    }),
  ]);
  const lines = model.files[0]?.lines ?? [];
  assert.deepEqual(
    lines
      .filter((line) => line.kind === 'hunk')
      .map((line) => (line.kind === 'hunk' ? line.text : '')),
    [
      '@@ -1 +1 @@ [hidden path]',
      '@@ -2 +2 @@ [hidden path]',
      '@@ -3 +3 @@ [hidden path]',
      '@@ -4 +4 @@ [hidden path]',
      '@@ -5 +5 @@ [hidden path]',
    ],
  );
  assert.deepEqual(
    lines
      .filter((line) => line.kind === 'meta')
      .map((line) => (line.kind === 'meta' ? line.text : '')),
    [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- src/app.ts',
      '+++ src/app.ts',
      '[file metadata hidden]',
      '[file metadata hidden]',
      '[file metadata hidden]',
      '[file metadata hidden]',
      '[file metadata hidden]',
      '[file metadata hidden]',
      '[file metadata hidden]',
      '\\ No newline at end of file',
    ],
  );
  const serialized = JSON.stringify(model);
  assert.equal(serialized.includes('/workspace/secret'), false);
  assert.equal(serialized.includes('source:/mnt/secret.ts'), false);
  assert.equal(serialized.includes('/opt/'), false);
  assert.equal(serialized.includes('%2eenv'), false);
  assert.equal(serialized.includes('\u001b'), false);
});

test('quoted file tokens unwrap exact pairs and reject mismatched wrappers', () => {
  const model = projectDiff([
    rawDiffFile({
      id: 'diff-quoted-headers',
      path: 'src/app.ts',
      patch: [
        'diff --git a/src/app.ts b/src/app.ts',
        "--- '/repo/notes.md'",
        '+++ "/workspace/notes.md"',
        'rename from `/code/x`',
        "rename to '/repo/notes.md\"",
        "--- \"src/app.ts'",
        "--- 'src/.env'",
        "--- 'src/guide.md'",
        'rename from "src/guide.md"',
        'rename to `src/guide.md`',
        '--- `/repo/notes.md`',
        '--- \u201c/repo/notes.md\u201d',
        '--- \u201csrc/guide.md\u201d',
        '--- \u201csrc/guide.md\u2019',
        '--- /dev/null',
        "--- '/dev/null'",
        '+++ "/dev/null"',
        '--- ""',
        '@@ -1 +1 @@',
        ' const stable = true;',
      ].join('\n'),
    }),
  ]);
  const metadata = model.files[0]?.lines
    .filter((line) => line.kind === 'meta')
    .map((line) => (line.kind === 'meta' ? line.text : ''));
  assert.deepEqual(metadata, [
    'diff --git a/src/app.ts b/src/app.ts',
    '--- [hidden path]',
    '+++ [hidden path]',
    'rename from [hidden path]',
    'rename to [hidden path]',
    '--- [hidden path]',
    '--- [hidden path]',
    '--- src/guide.md',
    'rename from src/guide.md',
    'rename to src/guide.md',
    '--- [hidden path]',
    '--- [hidden path]',
    '--- src/guide.md',
    '--- [hidden path]',
    '--- /dev/null',
    '--- /dev/null',
    '+++ /dev/null',
    '--- [hidden path]',
  ]);
  const serialized = JSON.stringify(model);
  for (const leak of ['/repo', '/workspace', '/code', '.env']) {
    assert.equal(serialized.includes(leak), false, leak);
  }
});

test('distinct sensitive paths keep opaque identities and separate tree leaves', () => {
  const changes = [
    rawDiffFile({ id: 'diff-visible-env', path: '.env' }),
    rawDiffFile({ id: 'diff-visible-ssh', path: '.ssh/id_rsa' }),
  ];
  const model = projectDiff(changes);
  assert.equal(model.files.length, 2);
  assert.equal(model.files[0]?.failure, null);
  assert.equal(model.files[1]?.failure, null);
  assert.equal(model.files[0]?.displayPath, '[redacted path]');
  assert.equal(model.files[1]?.displayPath, '[redacted path]');
  assert.equal(model.files[0]?.relativePath, null);
  assert.equal(model.files[1]?.relativePath, null);

  const treeFiles = model.tree.filter((node) => node.kind === 'file');
  assert.equal(treeFiles.length, 2);
  assert.deepEqual(
    treeFiles
      .map((node) => (node.kind === 'file' ? node.fileId : ''))
      .sort(),
    ['diff-visible-env', 'diff-visible-ssh'],
  );
  const serialized = JSON.stringify(model);
  for (const leak of ['.env', '.ssh', 'id_rsa']) {
    assert.equal(serialized.includes(leak), false, leak);
  }
  assert.deepEqual(projectDiff(changes), model);

  const duplicate = projectDiff([
    rawDiffFile({ id: 'diff-duplicate-env-1', path: '.env' }),
    rawDiffFile({ id: 'diff-duplicate-env-2', path: '.env' }),
  ]);
  assert.equal(duplicate.files[0]?.failure, null);
  assert.equal(duplicate.files[1]?.failure?.code, 'duplicate_path');

  const sameDisplayRoots = projectDiff([
    rawDiffFile({ id: 'diff-redacted-a', path: '/workspace/notes.md' }),
    rawDiffFile({ id: 'diff-redacted-b', path: '/projects/notes.md' }),
  ]);
  assert.equal(sameDisplayRoots.files[0]?.failure, null);
  assert.equal(sameDisplayRoots.files[1]?.failure, null);
  assert.equal(
    sameDisplayRoots.tree[0]?.kind === 'directory'
      ? sameDisplayRoots.tree[0].fileCount
      : 0,
    2,
  );
});

test('diff projection builds a deterministic file tree with line-numbered hunks', () => {
  const changes = [
    rawDiffFile({
      id: 'diff-modify',
      path: 'src/features/a.ts',
      status: 'modified',
      additions: 2,
      deletions: 1,
      patch: [
        'diff --git a/src/features/a.ts b/src/features/a.ts',
        '--- a/src/features/a.ts',
        '+++ b/src/features/a.ts',
        '@@ -1,2 +1,3 @@',
        ' const x = 1;',
        '-const y = 2;',
        '+const y = 3;',
        '+export { y };',
      ].join('\n'),
    }),
    rawDiffFile({
      id: 'diff-add',
      path: 'docs/guide.md',
      status: 'added',
      additions: 1,
      deletions: 0,
      patch: [
        'diff --git a/docs/guide.md b/docs/guide.md',
        '--- /dev/null',
        '+++ b/docs/guide.md',
        '@@ -0,0 +1 @@',
        '+# Guide',
      ].join('\n'),
    }),
  ];
  const model = projectDiff(changes);
  assert.equal(model.files.length, 2);
  assert.deepEqual(model.totals, { files: 2, additions: 3, deletions: 1 });
  assert.deepEqual(
    model.tree.map((node) => node.name),
    ['docs', 'src'],
  );

  const src = findDirectory(model.tree, 'src');
  assert.equal(src.fileCount, 1);
  assert.equal(src.additions, 2);
  assert.equal(src.deletions, 1);
  const features = findDirectory(src.children, 'features');
  const fileNode = features.children[0];
  assert.equal(fileNode?.kind, 'file');
  assert.equal(fileNode?.name, 'a.ts');

  const modified = model.files.find((file) => file.id === 'diff-modify');
  assert.ok(modified);
  const hunk = modified.lines.find((line) => line.kind === 'hunk');
  assert.deepEqual(hunk, {
    kind: 'hunk',
    text: '@@ -1,2 +1,3 @@',
    oldLine: 1,
    newLine: 1,
  });
  const deletion = modified.lines.find((line) => line.kind === 'delete');
  assert.equal(deletion?.kind, 'delete');
  if (deletion?.kind === 'delete') {
    assert.equal(deletion.oldLine, 2);
    assert.equal(deletion.newLine, null);
  }
  const additions = modified.lines.filter((line) => line.kind === 'add');
  assert.deepEqual(
    additions.map((line) =>
      line.kind === 'add' ? [line.oldLine, line.newLine, line.text] : null,
    ),
    [
      [null, 2, '+const y = 3;'],
      [null, 3, '+export { y };'],
    ],
  );
  assert.equal(modified.failure, null);
  assert.equal(modified.truncated, false);
});

test('diff metadata and file paths redact absolute machine locations', () => {
  const model = projectDiff([
    rawDiffFile({
      id: 'diff-windows',
      path: 'C:\\Users\\alice\\secret\\repo\\app.ts',
      patch: [
        'diff --git a/C:/Users/alice/secret/repo/app.ts b/C:/Users/alice/secret/repo/app.ts',
        '--- a/C:\\Users\\alice\\secret\\repo\\app.ts',
        '+++ b/C:\\Users\\alice\\secret\\repo\\app.ts',
        '@@ -1 +1 @@',
        '-const value = 1;',
        '+const value = 2;',
      ].join('\n'),
    }),
  ]);
  const file = model.files[0];
  assert.ok(file);
  assert.equal(file.displayPath, '.../repo/app.ts');
  assert.equal(file.relativePath, null);
  assert.equal(file.pathRedacted, true);
  const serialized = JSON.stringify(file);
  for (const secret of ['C:', 'Users', 'alice', 'secret']) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  const metadata = file.lines
    .filter((line) => line.kind === 'meta')
    .map((line) => (line.kind === 'meta' ? line.text : ''));
  assert.equal(metadata[0], 'diff --git [path hidden]');
  assert.equal(metadata[1], '--- [hidden path]');
  assert.equal(metadata[2], '+++ [hidden path]');
});

test('traversal paths, duplicate paths, and invalid entries become visible failure placeholders', () => {
  const model = projectDiff([
    rawDiffFile({ id: 'traversal', path: '../secret/passwd' }),
    rawDiffFile({ id: 'valid-first', path: 'src/same.ts' }),
    rawDiffFile({ id: 'duplicate', path: 'src/same.ts' }),
    { id: 'invalid', path: 'src/bad.ts', status: 'modified' },
  ]);

  assert.equal(model.files[0]?.failure?.code, 'invalid_path');
  assert.equal(JSON.stringify(model.files[0]).includes('passwd'), false);
  assert.equal(model.files[1]?.failure, null);
  assert.equal(model.files[2]?.failure?.code, 'duplicate_path');
  assert.equal(model.files[3]?.failure?.code, 'invalid_diff_file');
  assert.ok(model.files[0]?.lines.some((line) => line.kind === 'notice'));
});

test('large diffs stop at byte, per-file line, total line, and file-count budgets', () => {
  const original = [
    rawDiffFile({ id: 'large-1', path: 'src/large-1.ts', patch: patchWithLines(40) }),
    rawDiffFile({ id: 'large-2', path: 'src/large-2.ts', patch: patchWithLines(40) }),
    rawDiffFile({ id: 'large-3', path: 'src/large-3.ts', patch: patchWithLines(40) }),
    rawDiffFile({ id: 'large-4', path: 'src/large-4.ts', patch: patchWithLines(40) }),
  ];
  const snapshot = JSON.stringify(original);
  const model = projectDiff(original, {
    maxDiffFiles: 3,
    maxDiffLinesPerFile: 5,
    maxDiffLinesTotal: 7,
    maxPatchBytesPerFile: 4_096,
    maxPatchBytesTotal: 8_192,
    maxDiffLineCharacters: 120,
  });

  assert.equal(model.omittedFiles, 1);
  assert.equal(model.truncated, true);
  assert.equal(model.files.length, 3);
  assert.ok((model.files[0]?.lines.length ?? 0) <= 6);
  assert.ok((model.files[1]?.lines.length ?? 0) <= 3);
  assert.equal(model.files[0]?.truncated, true);
  assert.ok(model.files[0]?.truncationReasons.includes('line_limit'));
  assert.ok(model.files[1]?.truncationReasons.includes('total_limit'));
  assert.equal(model.files[2]?.failure, null);
  assert.deepEqual(model.files[2]?.lines, [
    { kind: 'notice', code: 'diff_truncated' },
  ]);
  assert.ok(
    model.files[0]?.lines.some(
      (line) => line.kind === 'notice' && line.code === 'diff_truncated',
    ),
  );
  assert.equal(JSON.stringify(original), snapshot);

  const byteLimited = projectDiff([rawDiffFile({ patch: patchWithLines(40) })], {
    maxPatchBytesPerFile: 72,
    maxPatchBytesTotal: 72,
  });
  assert.ok(byteLimited.files[0]?.truncationReasons.includes('byte_limit'));
  assert.ok((byteLimited.files[0]?.lines.length ?? 0) < 40);

  const longLine = projectDiff(
    [
      rawDiffFile({
        patch: [
          'diff --git a/src/min.ts b/src/min.ts',
          '--- a/src/min.ts',
          '+++ b/src/min.ts',
          '@@ -0,0 +1 @@',
          `+${'x'.repeat(600)}`,
        ].join('\n'),
      }),
    ],
    { maxDiffLineCharacters: 40 },
  );
  const added = longLine.files[0]?.lines.find((line) => line.kind === 'add');
  assert.equal(added?.kind, 'add');
  assert.ok((added?.kind === 'add' ? added.text.length : 999) <= 40);
  assert.ok(longLine.files[0]?.truncationReasons.includes('line_length'));
});

test('binary, gateway-truncated, and empty diffs expose explicit placeholders', () => {
  const binary = projectDiff([
    rawDiffFile({
      id: 'binary',
      path: 'assets/logo.png',
      binary: true,
      additions: 0,
      deletions: 0,
      patch: null,
    }),
  ]).files[0];
  assert.equal(binary?.binary, true);
  assert.equal(binary?.failure, null);
  assert.deepEqual(binary?.lines, [
    { kind: 'notice', code: 'binary_diff_unavailable' },
  ]);

  const gatewayTruncated = projectDiff([
    rawDiffFile({
      id: 'gateway-cut',
      patch: null,
      truncated: true,
      additions: 5,
      deletions: 0,
    }),
  ]).files[0];
  assert.equal(gatewayTruncated?.failure?.code, 'diff_unavailable');
  assert.ok(gatewayTruncated?.truncationReasons.includes('gateway'));
  assert.ok(
    gatewayTruncated?.lines.some(
      (line) => line.kind === 'notice' && line.code === 'diff_truncated',
    ),
  );

  const empty = projectDiff([
    rawDiffFile({
      id: 'empty',
      additions: 0,
      deletions: 0,
      patch: null,
    }),
  ]).files[0];
  assert.equal(empty?.failure, null);
  assert.deepEqual(empty?.lines, [{ kind: 'notice', code: 'no_text_diff' }]);
});
