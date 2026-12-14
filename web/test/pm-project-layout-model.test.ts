import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyLayout, layoutKey, parseLayout, serializeLayout } from '../src/views/shell/projectLayouts/model';

test('layout preferences isolate user/project and persist only supported locators', () => {
  assert.notEqual(layoutKey('a', 'b:c'), layoutKey('a:b', 'c'));
  assert.notEqual(layoutKey('a', 'b'), layoutKey('other', 'b'));
  const raw = JSON.stringify({ version: 1, primary: { kind: 'doc', path: 'docs/req.md', content: 'secret' },
    secondary: { kind: 'session', runId: 'run-1', commands: ['run'] }, ratio: 0.99, focus: 'secondary',
    conversation: 'not persisted' });
  const value = parseLayout(raw);
  assert.equal(value.ratio, 0.75);
  assert.equal(value.focus, 'secondary');
  assert.deepEqual(value.primary, { kind: 'doc', path: 'docs/req.md' });
  assert.deepEqual(value.secondary, { kind: 'session', runId: 'run-1' });
  assert.equal(serializeLayout(value).includes('secret'), false);
  assert.equal(serializeLayout(value).includes('commands'), false);
});
test('unknown versions malformed records and invalid references fail closed', () => {
  assert.deepEqual(parseLayout('{'), emptyLayout());
  assert.deepEqual(parseLayout('{"version":2}'), emptyLayout());
  const value = parseLayout(JSON.stringify({ version: 1, primary: { kind: 'script', path: 'a' },
    secondary: { kind: 'task', ref: 'MD-1' }, ratio: null, focus: 'bad' }));
  assert.equal(value.primary, null); assert.equal(value.secondary, null);
  assert.equal(value.ratio, 0.5); assert.equal(value.focus, 'primary');
});
