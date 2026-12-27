import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { zhCN } from '../src/i18n/locales/zh-CN';
import { enUS } from '../src/i18n/locales/en-US';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => fs.readFileSync(path.resolve(HERE, '..', rel), 'utf8');

test('sidebar tree row no longer renders the inline directory preview card', () => {
  const src = read('src/components/rail/WorkspaceTreeRow.tsx');
  assert.ok(!src.includes('<WorkspaceDirectoryPreview'));
  assert.ok(src.includes('data-workspace-warning={ws.workspaceKey}'));
  assert.ok(src.includes('data-workspace-warning-toggle'));
  assert.ok(src.includes('renderSessions()'));
});

test('image studio parameter column scrolls with sticky footer and tokenised selects', () => {
  const css = read('src/styles/components/76-image-studio.css');
  assert.match(css, /grid-template-rows:\s*minmax\(0,\s*1fr\)/);
  assert.match(css, /\.image-studio-composer-actions\s*\{[^}]*position:\s*sticky/);
  assert.match(css, /\.image-studio-field select\s*\{[^}]*appearance:\s*none/);
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsl\(|backdrop-filter/.test(css));
});

test('schedules template rows have icon, left description, use button, normalised tabs', () => {
  const src = read('src/views/schedules/SchedulesView.tsx');
  assert.ok(src.includes('schedules-tpl-row__use'));
  assert.ok(src.includes('PROVIDER_ICON'));
  assert.ok(src.includes("agy: 'AGY'"));
  assert.ok(!src.includes('key.toUpperCase()'));
  const css = read('src/styles/components/67-w20-schedules.css');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsl\(|backdrop-filter/.test(css));
  for (const k of ['schedules.tpl.use', 'schedules.filter.allShort']) {
    assert.ok(k in zhCN && k in enUS);
  }
});
