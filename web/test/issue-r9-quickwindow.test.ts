import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { normalizeQuickWindowBootstrap } from '../src/views/quickWindow/useQuickWindowBootstrap';
import { buildQuickWindowPickerGroups } from '../src/views/quickWindow/QuickWindowProjectPicker';
import { zhCN } from '../src/i18n/locales/zh-CN';
import { enUS } from '../src/i18n/locales/en-US';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => fs.readFileSync(path.resolve(HERE, '..', rel), 'utf8');

test('bootstrap normalisation survives an empty / partial payload', () => {
  const empty = normalizeQuickWindowBootstrap({});
  assert.deepEqual(empty.hosts, []);
  assert.deepEqual(empty.workspaces, []);
  assert.deepEqual(empty.projects, []);
  assert.equal(empty.voiceDuplexSettings, null);
  assert.equal(empty.settings.defaultMode, 'temporary');
  assert.doesNotThrow(() => normalizeQuickWindowBootstrap(null));

  const partial = normalizeQuickWindowBootstrap({
    projects: [{ id: 'p1', name: 'P' } as never],
    voiceDuplexSettings: { autoSendEnabled: true } as never,
  });
  assert.deepEqual(partial.projects[0]?.workspaces, []);
  assert.equal(partial.voiceDuplexSettings?.enabled, false);
  assert.equal(partial.voiceDuplexSettings?.autoSendEnabled, true);
});

test('picker lists workspaces from all hosts grouped by host and tolerates missing arrays', () => {
  const hosts = ['win', 'piqiuni', 'zgca'].map((id) => ({ id, name: id, enabled: true, status: 'online' })) as never[];
  const workspaces = hosts.map((h: { id: string }, i) => ({
    id: `w${i}`, projectId: null, hostId: h.id, cwd: `/work/${h.id}`, kind: 'checkout',
  }));
  const { groups } = buildQuickWindowPickerGroups({ hosts, logicalProjects: undefined as never, workspaces });
  assert.deepEqual(groups.map((g) => g.hostId), ['win', 'piqiuni', 'zgca']);
  assert.equal(groups[2]?.items[0]?.hostId, 'zgca');
  assert.doesNotThrow(() => buildQuickWindowPickerGroups({ hosts: undefined as never, logicalProjects: [] }));
});

test('header grouped, empty state + chips, handoff preserved', () => {
  const header = read('src/views/quickWindow/QuickWindowHeader.tsx');
  assert.match(header, /quick-window__header-sep/);
  assert.match(header, /data-qw-open-main-btn/);
  const view = read('src/views/QuickComposeView.tsx');
  assert.match(view, /openInMainWindow/);
  assert.match(view, /onPickPrompt/);
  assert.ok(view.split('\n').length <= 800);
  const bar = read('src/views/quickWindow/QuickWindowComposerBar.tsx');
  assert.match(bar, /quick-compose__chip-group/);
  assert.match(bar, /quick-compose__icon-group/);
});

test('r9 css uses tokens only and focus ring token', () => {
  const css = read('src/styles/components/89-quick-window-r9.css');
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|backdrop-filter/);
  assert.match(css, /var\(--focus\)/);
  assert.match(css, /font-size: var\(--fs-/);
  assert.match(read('src/styles/quick-window.css'), /89-quick-window-r9\.css/);
});

test('i18n keys exist in zh and en', () => {
  for (const key of ['quickWindow.transcript.emptyTitle', 'quickWindow.transcript.suggest.explain', 'quickWindow.header.groupWindow', 'quickWindow.composer.toolsGroup']) {
    assert.ok((zhCN as Record<string, string>)[key], `zh ${key}`);
    assert.ok((enUS as Record<string, string>)[key], `en ${key}`);
  }
});
