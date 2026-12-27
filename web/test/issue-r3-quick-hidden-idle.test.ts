import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('quick window skips offline shell service worker', () => {
  const main = read('../src/main.tsx');
  assert.match(main, /if \(!isQuickWindow\) void registerOfflineShell\(\);/);
});

test('gateway status polling pauses while hidden and resumes on visibilitychange', () => {
  const app = read('../src/App.tsx');
  assert.match(app, /if \(document\.hidden \|\| checkingStatus\) return;/);
  assert.match(app, /addEventListener\('visibilitychange', onVisible\)/);
  assert.match(app, /removeEventListener\('visibilitychange', onVisible\)/);
});
