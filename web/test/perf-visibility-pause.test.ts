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

test('startVisibilityInterval pauses on hidden/blur, catches up on restore, and disposes cleanly', async () => {
  const { startVisibilityInterval } = await import('../src/lib/visibilityInterval');
  const docListeners = new Set<() => void>();
  const winListeners = new Map<string, Set<() => void>>();
  let timerId = 0;
  const activeTimers = new Map<number, () => void>();
  const doc = {
    hidden: false,
    visibilityState: 'visible',
    hasFocus: () => !blurred,
    addEventListener: (_type: 'visibilitychange', fn: () => void) => { docListeners.add(fn); },
    removeEventListener: (_type: 'visibilitychange', fn: () => void) => { docListeners.delete(fn); },
  };
  let blurred = false;
  const win = {
    addEventListener: (type: 'focus' | 'blur', fn: () => void) => {
      const set = winListeners.get(type) ?? new Set<() => void>();
      set.add(fn);
      winListeners.set(type, set);
    },
    removeEventListener: (type: 'focus' | 'blur', fn: () => void) => {
      winListeners.get(type)?.delete(fn);
    },
    setInterval: (fn: () => void) => {
      const id = ++timerId;
      activeTimers.set(id, fn);
      return id as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: (handle: ReturnType<typeof setInterval>) => {
      activeTimers.delete(handle as unknown as number);
    },
  };

  let ticks = 0;
  const stop = startVisibilityInterval(() => { ticks += 1; }, 1_000, {
    pauseOnBlur: true,
    immediate: true,
    documentRef: doc,
    windowRef: win,
  });
  assert.equal(ticks, 1);
  assert.equal(activeTimers.size, 1);

  blurred = true;
  for (const fn of winListeners.get('blur') ?? []) fn();
  assert.equal(activeTimers.size, 0);

  blurred = false;
  for (const fn of winListeners.get('focus') ?? []) fn();
  assert.equal(ticks, 2, 'focus restore runs catch-up callback immediately');
  assert.equal(activeTimers.size, 1);

  doc.hidden = true;
  doc.visibilityState = 'hidden';
  for (const fn of docListeners) fn();
  assert.equal(activeTimers.size, 0);

  doc.hidden = false;
  doc.visibilityState = 'visible';
  for (const fn of docListeners) fn();
  assert.equal(ticks, 3, 'visibility restore runs catch-up callback immediately');
  assert.equal(activeTimers.size, 1);

  stop();
  assert.equal(activeTimers.size, 0);
  assert.equal(docListeners.size, 0);
  assert.equal(winListeners.get('focus')?.size ?? 0, 0);
  assert.equal(winListeners.get('blur')?.size ?? 0, 0);
});

test('residual polling modules adopt startVisibilityInterval', () => {
  for (const rel of [
    'src/components/CodexWorkerPanel.tsx',
    'src/components/UserInputRequestPanel.tsx',
    'src/views/ApprovalInboxDialog.tsx',
    'src/views/TasksDialog.tsx',
    'src/views/nodes/HostResourceCard.tsx',
    'src/views/HostDialog.tsx',
    'src/components/composer/OptimisticSendCard.tsx',
    'src/components/DelegationCapabilityIssuer.tsx',
  ]) {
    const source = fs.readFileSync(path.join(webRoot, rel), 'utf8');
    assert.match(source, /startVisibilityInterval/, `${rel} must use startVisibilityInterval`);
  }
});
