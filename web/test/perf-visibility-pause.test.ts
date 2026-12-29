import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('useSessionStream pauses SSE and fallback timer when document.hidden', () => {
  const source = fs.readFileSync(
    path.join(webRoot, 'src/views/console/useSessionStream.ts'),
    'utf8',
  );
  assert.match(source, /document\.hidden/);
  assert.match(source, /addEventListener\('visibilitychange',\s*onVisibilityChange\)/);
  assert.match(source, /removeEventListener\('visibilitychange',\s*onVisibilityChange\)/);
  assert.match(source, /const closeStream = \(\) =>/);
  assert.match(source, /const openStream = \(\) =>/);
});

test('useAgentSpeedStream unsubscribes shared speed stream when document.hidden', () => {
  const source = fs.readFileSync(
    path.join(webRoot, 'src/views/usage/useAgentSpeedStream.ts'),
    'utf8',
  );
  assert.match(source, /const isDocHidden = \(\) =>/);
  assert.match(source, /disconnectStream\(\)/);
  assert.match(source, /if \(!isDocHidden\(\)\) \{[\s\S]*connectStream\(\)/);
  assert.match(source, /addEventListener\('visibilitychange',\s*onVisibility\)/);
});

test('QuickWindowTranscript gates SSE on docHidden via visibilitychange', () => {
  const source = fs.readFileSync(
    path.join(webRoot, 'src/views/quickWindow/QuickWindowTranscript.tsx'),
    'utf8',
  );
  assert.match(source, /addEventListener\('visibilitychange'/);
  assert.match(source, /if \(!expanded \|\| hidden \|\| docHidden/);
});

test('notificationsBrowser skips polling when document.hidden and polls on restore', () => {
  const source = fs.readFileSync(
    path.join(webRoot, 'src/lib/notificationsBrowser.ts'),
    'utf8',
  );
  assert.match(source, /if \(disposed \|\| running \|\| isDocHidden\(\)\) return;/);
  assert.match(source, /addEventListener\('visibilitychange',\s*onVisibilityChange\)/);
  assert.match(source, /removeEventListener\('visibilitychange',\s*onVisibilityChange\)/);
});

test('main.tsx imports boot-critical components-core.css while keeping full components.css intact', () => {
  const mainTsx = fs.readFileSync(path.join(webRoot, 'src/main.tsx'), 'utf8');
  assert.match(mainTsx, /import\('\.\/styles\/components-core\.css'\)/);
  const coreCss = fs.readFileSync(path.join(webRoot, 'src/styles/components-core.css'), 'utf8');
  const fullCss = fs.readFileSync(path.join(webRoot, 'src/styles/components.css'), 'utf8');
  assert.ok(coreCss.length < fullCss.length);
  assert.equal(/72-m5-plan\.css/.test(coreCss), false);
  assert.equal(/12b-settings-pairing\.css/.test(coreCss), false);
  assert.equal(/38-usage-analytics\.css/.test(coreCss), true);
  assert.equal(/72-m5-plan\.css/.test(fullCss), true);
  assert.equal(/12b-settings-pairing\.css/.test(fullCss), true);
});
