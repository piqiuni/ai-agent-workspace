import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import { recapMirrorEn, recapMirrorZh } from '../src/i18n/recapMirrorCatalogs';
import { DEFAULT_RECAP_SCOPE, type RecapSettings } from '../src/lib/api/recap';
import type { SafeDirectModelEndpoint } from '../src/lib/api/recapMirror';

Object.assign(globalThis, { React });

const { RecapMirrorAndExecutorSettings } = await import(
  '../src/views/recap/RecapMirrorAndExecutorSettings'
);
const { RecapSettingsDrawer } = await import('../src/views/recap/RecapSettingsDrawer');

const BASE_SETTINGS: RecapSettings = {
  scope: DEFAULT_RECAP_SCOPE,
  timeZone: 'UTC',
  cutoverHour: 0,
  executorKind: 'cli-agent',
  cliHostId: null,
  cliProvider: 'codex',
  cliModel: null,
  cliEffort: null,
  directModel: {
    endpointId: 'me:v1:ep-1',
    microModel: 'gpt-4o-mini',
    synthesisModel: 'gpt-4o',
  },
  promptTemplate: 'Summarize my day.',
  timeoutMs: 120_000,
};

const SAMPLE_ENDPOINTS: SafeDirectModelEndpoint[] = [
  {
    id: 'me:v1:ep-1',
    displayName: 'Primary OpenAI',
    protocol: 'openai-compatible-chat',
    networkClass: 'public-https',
    authMode: 'bearer',
    enabled: true,
    credentialConfigured: true,
    available: true,
    models: [
      { modelId: 'gpt-4o-mini', source: 'discovered', streaming: 'supported' },
      { modelId: 'gpt-4o', source: 'discovered', streaming: 'supported' },
    ],
  },
];

test('recapMirrorCatalogs maintains exact zh-CN and en-US key parity', () => {
  assert.deepEqual(Object.keys(recapMirrorEn).sort(), Object.keys(recapMirrorZh).sort());
});

test('RecapMirrorAndExecutorSettings renders mirror validation feedback, sync-all conflicts, and CLI default', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    createElement(RecapMirrorAndExecutorSettings, {
      draft: BASE_SETTINGS,
      onDraftChange: () => {},
      autoLoad: false,
      initialMirrorConfig: { enabled: true, rootDir: 'C:\\Notes\\Recap', updatedAt: 1000 },
      initialMirrorValidation: { valid: false, code: 'path_traversal', error: 'Path traversal is not allowed' },
      initialSyncResult: {
        rootDir: 'C:\\Notes\\Recap',
        synced: [{ status: 'synced', periodKind: 'daily', periodKey: '2026-07-01', relativePath: 'daily/2026/2026-07-01.md', path: 'C:\\Notes\\Recap\\daily\\2026\\2026-07-01.md' }],
        skipped: [],
        conflicts: [{
          status: 'conflict',
          code: 'marker_conflict',
          periodKind: 'daily',
          periodKey: '2026-07-02',
          relativePath: 'daily/2026/2026-07-02.md',
          path: 'C:\\Notes\\Recap\\daily\\2026\\2026-07-02.md',
          existingDigest: 'abc',
          reason: 'missing_markers',
        }],
        errors: [],
        totals: { synced: 1, skipped: 0, conflicts: 1, errors: 0 },
      },
      initialEndpoints: SAMPLE_ENDPOINTS,
    }),
  );

  assert.match(html, /data-recap-mirror-enabled="true"[^>]*checked=""/);
  assert.match(html, /data-recap-mirror-validation="invalid"/);
  assert.match(html, /path_traversal/);
  assert.match(html, /data-recap-mirror-sync-result="true"/);
  assert.match(html, /data-recap-mirror-conflicts="true"/);
  assert.match(html, /daily\/2026\/2026-07-02\.md/);
  assert.match(html, /data-recap-executor-toggle="cli-agent"[^>]*aria-pressed="true"/);
  assert.doesNotMatch(html, /data-recap-direct-model-panel="true"/);
  assert.doesNotMatch(html, /⟦recap\.mirror\./);
});

test('RecapMirrorAndExecutorSettings renders Direct Model panel with separate models and availability status', () => {
  setLocale('zh-CN');
  const html = renderToStaticMarkup(
    createElement(RecapMirrorAndExecutorSettings, {
      draft: { ...BASE_SETTINGS, executorKind: 'direct-model' },
      onDraftChange: () => {},
      autoLoad: false,
      initialEndpoints: SAMPLE_ENDPOINTS,
      initialDirectModelValidation: {
        available: true,
        errors: [],
        micro: { endpointId: 'me:v1:ep-1', displayName: 'Primary OpenAI', protocol: 'openai-compatible-chat', modelId: 'gpt-4o-mini' },
        synthesis: { endpointId: 'me:v1:ep-1', displayName: 'Primary OpenAI', protocol: 'openai-compatible-chat', modelId: 'gpt-4o' },
      },
    }),
  );

  assert.match(html, /data-recap-executor-toggle="direct-model"[^>]*aria-pressed="true"/);
  assert.match(html, /data-recap-direct-model-panel="true"/);
  assert.match(html, /data-recap-dm-endpoint="true"/);
  assert.match(html, /Primary OpenAI/);
  assert.match(html, /data-recap-dm-micro-model="true"[^>]*value="gpt-4o-mini"/);
  assert.match(html, /data-recap-dm-synthesis-model="true"[^>]*value="gpt-4o"/);
  assert.match(html, /data-recap-dm-status="ready"/);
  assert.doesNotMatch(html, /⟦recap\.mirror\./);
});

test('RecapSettingsDrawer enables Direct Model option and embeds mirror/executor settings block', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    createElement(RecapSettingsDrawer, {
      settings: BASE_SETTINGS,
      dateKey: '2026-07-01',
      onDateKeyChange: () => {},
      hosts: [{ id: 'h1', name: 'Local Dev' }],
      workspaces: [],
      onSave: () => {},
      onClose: () => {},
    }),
  );

  assert.match(html, /<option value="direct-model">Direct Model Gateway<\/option>/);
  assert.match(html, /data-recap-mirror-executor-settings="true"/);
});
