import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type { KeyValueStore } from '../src/lib/desktop';
import type {
  CollabTimelineResponse,
  Host,
  PluginsDiscoveryResponse,
} from '../src/lib/api';
import {
  isPluginEnabled,
  isSafePluginExternalUrl,
  loadPluginEnabledPrefs,
  pluginPrefsStorageKey,
  setPluginEnabledPref,
} from '../src/lib/pluginPrefs';

setLocale('en-US');
Object.assign(globalThis, { React });

const {
  BUILT_IN_ACTIVITIES,
  BUILT_IN_ACTIVITY_IDS,
  createActivityRegistry,
  isBuiltInActivityId,
} = await import('../src/views/shell/activityRegistry');
const { ExtensionsSlotView } = await import(
  '../src/views/shell/ExtensionsSlotView'
);
const { CollabRoomPanel } = await import('../src/views/shell/CollabRoomPanel');

function createMemoryStorage(): KeyValueStore {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

const sampleHost: Host = {
  id: 'host-local',
  name: 'Local Dev',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: 1_700_000_000_000,
  error: null,
  serverVersion: null,
};

const sampleDiscovery: PluginsDiscoveryResponse = {
  schemaVersion: 'sovrel-plugin-v1',
  scannedAt: 1_700_000_000_000,
  plugins: [
    {
      schemaVersion: 'sovrel-plugin-v1',
      id: 'team-runbook',
      version: '1.0.0',
      displayName: 'Team Runbook',
      description: 'Read-only runbook card.',
      entrySlot: 'extensions',
      capabilities: ['readonly-panel', 'external-link', 'quick-action'],
      panelSummary: 'Always inspect diff before apply.',
      externalUrl: 'https://docs.example.com/runbook',
      externalLabel: 'Open Docs',
      quickAction: 'open-orchestrate',
      quickActionLabel: 'Jump Orchestrate',
      dirName: 'team-runbook',
    },
    {
      schemaVersion: 'sovrel-plugin-v1',
      id: 'unsafe-link-plugin',
      version: '1.0.0',
      displayName: 'Unsafe Link Test',
      description: 'Should strip non-https link.',
      entrySlot: 'extensions',
      capabilities: ['external-link'],
      panelSummary: null,
      externalUrl: 'javascript:alert(1)',
      externalLabel: 'Evil',
      quickAction: null,
      quickActionLabel: null,
      dirName: 'unsafe-link-plugin',
    },
  ],
  diagnostics: [
    {
      dirName: 'bad-plugin',
      code: 'unknown_capability',
      detail: 'Unknown capability "shell-exec"',
    },
  ],
};

const sampleTimeline: CollabTimelineResponse = {
  schemaVersion: 'sovrel-collab-timeline-v1',
  readOnly: true,
  order: 'desc',
  limit: 100,
  totalMatched: 3,
  truncated: false,
  counts: {
    all: 3,
    'agy-swarm': 1,
    'codex-worker': 1,
    delegation: 1,
  },
  generatedAt: 1_700_000_100_000,
  items: [
    {
      id: 'agy-swarm:c62d:183',
      source: 'agy-swarm',
      timestamp: 1_700_000_090_000,
      hostId: 'host-local',
      hostName: 'Local Dev',
      sessionId: 'agy:c62d83f8-e959-47db-b035-184c27c44e42',
      actor: 'coordinator',
      title: 'M4 Wave 1',
      summary: 'Assigned #63 to @m4-plugins',
      status: 'brief',
      seq: 183,
      mentions: ['m4-plugins'],
      changedFilesCount: null,
      tokensUsed: null,
      delegationId: null,
      executionId: null,
      truncated: false,
    },
    {
      id: 'codex-worker:exec-1',
      source: 'codex-worker',
      timestamp: 1_700_000_080_000,
      hostId: 'host-local',
      hostName: 'Local Dev',
      sessionId: 'session-42',
      actor: 'codex-worker',
      title: 'Implement manifest loader',
      summary: 'All checks green.',
      status: 'succeeded',
      seq: null,
      mentions: [],
      changedFilesCount: 4,
      tokensUsed: 1850,
      delegationId: 'del-1',
      executionId: 'exec-1',
      truncated: false,
    },
    {
      id: 'delegation:plan:del-1',
      source: 'delegation',
      timestamp: 1_700_000_070_000,
      hostId: 'host-local',
      hostName: 'Local Dev',
      sessionId: null,
      actor: 'Planner',
      title: 'Delegation plan #1',
      summary: 'Human dispatch confirmed',
      status: 'confirmed',
      seq: null,
      mentions: [],
      changedFilesCount: null,
      tokensUsed: null,
      delegationId: 'del-1',
      executionId: null,
      truncated: false,
    },
  ],
};

test('pluginPrefs isolates local enabled state per userId and validates URLs', () => {
  const storage = createMemoryStorage();
  assert.equal(
    pluginPrefsStorageKey('user-1'),
    'sovrel.prefs.plugins.enabled.v1.user-1',
  );

  assert.equal(isPluginEnabled(loadPluginEnabledPrefs('user-1', storage), 'team-runbook'), true);
  setPluginEnabledPref('user-1', 'team-runbook', false, storage);
  assert.equal(isPluginEnabled(loadPluginEnabledPrefs('user-1', storage), 'team-runbook'), false);
  // Separate user remains unaffected
  assert.equal(isPluginEnabled(loadPluginEnabledPrefs('user-2', storage), 'team-runbook'), true);

  // Corrupt JSON degrades safely
  storage.setItem(pluginPrefsStorageKey('user-3'), '{bad-json');
  assert.deepEqual(loadPluginEnabledPrefs('user-3', storage), {});

  // URL guard
  assert.equal(isSafePluginExternalUrl('https://docs.example.com/path'), true);
  assert.equal(isSafePluginExternalUrl('javascript:alert(1)'), false);
  assert.equal(isSafePluginExternalUrl('http://example.com'), false);
  assert.equal(isSafePluginExternalUrl('file:///etc/passwd'), false);
  assert.equal(isSafePluginExternalUrl('data:text/html,hi'), false);
  assert.equal(isSafePluginExternalUrl('https://user:pass@example.com'), false);
});

test('ActivityRegistry built-in domain helpers protect built-in slots from override', () => {
  assert.deepEqual([...BUILT_IN_ACTIVITY_IDS], [
    'sessions',
    'workspaces',
    'plan',
    'orchestrate',
    'nodes',
    'extensions',
    'usage',
    'schedules',
    'recap',
    'image-studio',
    'models',
  ]);
  assert.equal(isBuiltInActivityId('workspaces'), true);
  assert.equal(isBuiltInActivityId('plan'), true);
  assert.equal(isBuiltInActivityId('extensions'), true);
  assert.equal(isBuiltInActivityId('usage'), true);
  assert.equal(isBuiltInActivityId('schedules'), true);
  assert.equal(isBuiltInActivityId('models'), true);
  assert.equal(isBuiltInActivityId('meetings'), false);
  assert.equal(isBuiltInActivityId('team-runbook'), false);
  const registry = createActivityRegistry();
  assert.equal(registry.unregister('extensions'), false);
  assert.equal(registry.unregister('workspaces'), false);
  assert.equal(registry.unregister('models'), false);
});

test('ExtensionsSlotView renders local plugin manifests, toggles, safe links, diagnostics, and blocks unsafe URLs', () => {
  setLocale('en-US');
  const markup = renderToStaticMarkup(
    createElement(ExtensionsSlotView, {
      activities: BUILT_IN_ACTIVITIES,
      onSelectActivity: () => {},
      user: { id: 'u-1', username: 'alice', role: 'member' },
      hosts: [sampleHost],
      initialTab: 'plugins',
      initialDiscovery: sampleDiscovery,
      autoLoad: false,
    }),
  );

  assert.match(markup, /Team Runbook/);
  assert.match(markup, /Always inspect diff before apply\./);
  assert.match(markup, /role="switch"/);
  assert.match(markup, /href="https:\/\/docs\.example\.com\/runbook"/);
  assert.match(markup, /rel="noopener noreferrer"/);
  assert.match(markup, /Jump Orchestrate/);
  assert.match(markup, /unknown_capability/);
  assert.doesNotMatch(markup, /javascript:alert/);
  assert.match(markup, /ADR 0025/);
});

test('CollabRoomPanel renders multi-source timeline with jump button and strictly zero compose/broadcast inputs', () => {
  setLocale('en-US');
  const markup = renderToStaticMarkup(
    createElement(CollabRoomPanel, {
      hosts: [sampleHost],
      onOpenSession: () => {},
      initialTimeline: sampleTimeline,
      autoLoad: false,
    }),
  );

  assert.match(markup, /data-collab-readonly="true"/);
  assert.match(markup, /ADR 0017/);
  assert.match(markup, /#183/);
  assert.match(markup, /4 files changed/);
  assert.match(markup, /1850 tokens/);
  assert.match(markup, /Jump to session/);
  assert.match(markup, /No linked session/);

  // ADR 0017 / ADR 0025 hard invariant: zero message-sending / broadcast controls
  assert.equal(/<textarea\b/i.test(markup), false, 'CollabRoom must never render a textarea');
  assert.equal(/<input\b/i.test(markup), false, 'CollabRoom must never render a text input');
  assert.equal(/<form\b/i.test(markup), false, 'CollabRoom must never render a compose form');
});

test('35-plugins-collab.css has zero color literals, zero undefined CSS variables, and <= 800 lines', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const stylesRoot = path.resolve(here, '../src/styles');
  const themeCss = fs.readFileSync(path.join(stylesRoot, 'theme.css'), 'utf8');
  const pluginCss = fs.readFileSync(
    path.join(stylesRoot, 'components/35-plugins-collab.css'),
    'utf8',
  );

  assert.ok(pluginCss.split(/\r?\n/).length <= 800);
  const clean = pluginCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, 'must not contain hex colors');
  assert.equal(
    /\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean),
    false,
    'must not contain rgb/rgba/hsl/hsla literals',
  );

  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const darkVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]),
  );
  const usedVars = [
    ...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1])),
  ];
  const undefinedVars = usedVars.filter((name) => !darkVars.has(name));
  assert.deepEqual(undefinedVars, [], '35-plugins-collab.css must not use undefined CSS vars');
});
