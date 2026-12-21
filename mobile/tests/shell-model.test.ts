import assert from 'node:assert/strict';
import test from 'node:test';
import { demoData } from '../src/fixtures/demoData';
import {
  contentStateFor,
  isWriteAllowed,
  scenarioById,
  scenarioDescriptors,
} from '../src/domain/scenarios';
import {
  decodeSessionId,
  isRootTabRoute,
  rootTabs,
  sessionRoute,
} from '../src/domain/navigation';
import {
  attentionByKind,
  filterHostGroups,
  findSession,
  sortedAttention,
  sortedRuns,
  summarizeRuns,
} from '../src/domain/viewModels';
import { palettes, type SovrelPalette } from '../src/theme/tokens';

test('defines exactly four durable mobile destinations', () => {
  assert.deepEqual(
    rootTabs.map((tab) => tab.id),
    ['work', 'inbox', 'runs', 'more'],
  );
  for (const tab of rootTabs) {
    assert.equal(isRootTabRoute(tab.route), true);
  }
  assert.equal(isRootTabRoute('/session/session-mobile'), false);
});

test('session routes are encoded and invalid route params fail closed', () => {
  assert.equal(sessionRoute('session with/slash'), '/session/session%20with%2Fslash');
  assert.equal(decodeSessionId('session%20with%2Fslash'), 'session with/slash');
  assert.equal(decodeSessionId(''), null);
  assert.equal(decodeSessionId('%E0%A4%A'), null);
  assert.equal(findSession(demoData.hosts, 'session-mobile')?.provider, 'codex');
});

test('fixtures distinguish connection, content, and write states', () => {
  assert.deepEqual(
    scenarioDescriptors.map((scenario) => scenario.id),
    ['ready', 'loading', 'offline', 'empty', 'error'],
  );
  assert.equal(contentStateFor('offline'), 'ready');
  assert.equal(contentStateFor('empty'), 'empty');
  assert.equal(contentStateFor('error'), 'error');
  assert.equal(isWriteAllowed('offline'), false);
  assert.equal(isWriteAllowed('loading'), false);
  assert.equal(isWriteAllowed('ready'), true);
  assert.equal(scenarioById('empty').usesCachedData, false);
});

test('Paseo workspace filtering keeps host and workspace context', () => {
  const filtered = filterHostGroups(demoData.hosts, 'relay');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]?.name, 'Studio PC');
  assert.deepEqual(
    filtered[0]?.workspaces.flatMap((workspace) =>
      workspace.sessions.map((session) => session.id),
    ),
    ['session-relay'],
  );
  assert.equal(filterHostGroups(demoData.hosts, 'no-such-session').length, 0);
});

test('attention and run projections preserve safety ordering', () => {
  assert.deepEqual(
    sortedAttention(demoData.attention).map((item) => item.severity),
    ['danger', 'warning', 'warning', 'normal'],
  );
  assert.equal(attentionByKind(demoData.attention, 'approval')[0]?.id, 'attention-command');

  const runs = sortedRuns(demoData.runs);
  assert.equal(runs[0]?.state, 'outcome-unknown');
  assert.deepEqual(summarizeRuns(runs), {
    active: 2,
    waiting: 1,
    failed: 1,
    unknown: 1,
  });
});

function luminance(hex: string): number {
  const channels = hex
    .replace('#', '')
    .match(/.{2}/g)
    ?.map((channel) => Number.parseInt(channel, 16) / 255)
    .map((channel) =>
      channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
    );
  if (!channels || channels.length !== 3) throw new Error(`Invalid hex color: ${hex}`);
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrast(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function assertPrimaryContrast(palette: SovrelPalette) {
  assert.ok(contrast(palette.text, palette.canvas) >= 7);
  assert.ok(contrast(palette.textSecondary, palette.canvas) >= 7);
  assert.ok(contrast(palette.muted, palette.canvas) >= 4.5);
  assert.ok(contrast(palette.inverseText, palette.accentStrong) >= 4.5);
}

test('dark and light semantic palettes meet primary contrast gates', () => {
  assertPrimaryContrast(palettes.dark);
  assertPrimaryContrast(palettes.light);
});
