import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { build } from 'esbuild';
import { setLocale } from '../src/i18n/store';
import { recapEn, recapZh } from '../src/i18n/recapCatalogs';
import { recapMirrorEn, recapMirrorZh } from '../src/i18n/recapMirrorCatalogs';
import { DEFAULT_RECAP_SCOPE, type RecapSettings } from '../src/lib/api/recap';
import type { SafeDirectModelEndpoint } from '../src/lib/api/recapMirror';
import type { HostProviderCapability, ModelInfo } from '../src/lib/api/types';
import { loadCss } from './cssStyles';

const here = path.dirname(fileURLToPath(import.meta.url));
Object.assign(globalThis, { React });

const { RecapMirrorAndExecutorSettings } = await import(
  '../src/views/recap/RecapMirrorAndExecutorSettings'
);
const { RecapSettingsDrawer } = await import('../src/views/recap/RecapSettingsDrawer');
const {
  RecapCliModelCombobox,
  buildCliModelMenuEntries,
  defaultCliModelActiveIndex,
} = await import('../src/views/recap/RecapCliModelCombobox');
const { filterCliModelOptions, resolveCliModelCatalog } = await import(
  '../src/views/recap/recapCliModels'
);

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

  assert.doesNotMatch(html, /data-recap-executor-select/);
  assert.match(html, /data-recap-executor-toggle="direct-model"/);
  assert.match(html, /data-recap-mirror-executor-settings="true"/);
  assert.match(html, /data-recap-cli-model-combobox="true"/);
});

test('resolveCliModelCatalog adapts candidates per CLI provider and merges detected host models', () => {
  assert.deepEqual(Object.keys(recapEn).sort(), Object.keys(recapZh).sort());

  const hostModels: ModelInfo[] = [
    {
      id: 'gpt-5.4-preview',
      displayName: 'GPT-5.4 Preview',
      description: 'Detected on host',
      isDefault: true,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high'],
    },
    {
      id: 'gpt-5.4',
      displayName: 'gpt-5.4',
      description: null,
      isDefault: false,
      defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high'],
    },
  ];

  const capabilities = [
    {
      hostId: 'h1',
      provider: 'codex',
      availability: 'available',
      version: '0.42.0',
      capabilities: {},
    },
    {
      hostId: 'h1',
      provider: 'claude-code',
      availability: 'available',
      version: '2.1.0',
      capabilities: {},
    },
    {
      hostId: 'h1',
      provider: 'agy',
      availability: 'missing',
      version: null,
      capabilities: {},
    },
  ] as unknown as HostProviderCapability[];

  const codexCatalog = resolveCliModelCatalog('codex', {
    hostId: 'h1',
    providerCapabilities: capabilities,
    hostModels,
  });
  assert.equal(codexCatalog.providerAvailability, 'available');
  assert.equal(codexCatalog.providerVersion, '0.42.0');
  assert.equal(codexCatalog.defaultModelHint, 'gpt-5.4-preview');
  assert.equal(codexCatalog.options[0]?.id, 'gpt-5.4-preview');
  assert.equal(codexCatalog.options[0]?.source, 'detected');
  assert.equal(
    codexCatalog.options.filter((item) => item.id === 'gpt-5.4').length,
    1,
    'detected and recommended duplicates must be deduplicated',
  );

  const claudeCatalog = resolveCliModelCatalog('claude-code', {
    hostId: 'h1',
    providerCapabilities: capabilities,
    hostModels,
  });
  assert.equal(claudeCatalog.providerAvailability, 'available');
  assert.equal(claudeCatalog.defaultModelHint, 'claude-sonnet-4-6');
  assert.equal(
    claudeCatalog.options.some((item) => item.id === 'gpt-5.4-preview'),
    false,
    'Codex hostModels must not leak into Claude Code suggestions',
  );
  assert.ok(claudeCatalog.options.some((item) => item.id === 'claude-opus-4-6'));

  const agyCatalog = resolveCliModelCatalog('agy', {
    hostId: 'h1',
    providerCapabilities: capabilities,
    hostModels,
  });
  assert.equal(agyCatalog.providerAvailability, 'unavailable');
  assert.ok(agyCatalog.options.some((item) => item.id === 'gemini-2.5-pro'));

  assert.deepEqual(
    filterCliModelOptions(claudeCatalog.options, 'haiku').map((item) => item.id),
    ['claude-haiku-4-5'],
  );
});

test('RecapCliModelCombobox renders provider-aware suggestions, default hint, and custom model entry', () => {
  const capabilities = [
    {
      hostId: 'h1',
      provider: 'codex',
      availability: 'available',
      version: '0.42.0',
      capabilities: {},
    },
    {
      hostId: 'h1',
      provider: 'claude-code',
      availability: 'available',
      version: '2.1.0',
      capabilities: {},
    },
  ] as unknown as HostProviderCapability[];

  setLocale('en-US');
  const codexEmptyHtml = renderToStaticMarkup(
    createElement(RecapCliModelCombobox, {
      provider: 'codex',
      hostId: 'h1',
      value: null,
      onChange: () => {},
      providerCapabilities: capabilities,
      defaultOpen: true,
    }),
  );
  assert.match(codexEmptyHtml, /role="combobox"/);
  assert.match(codexEmptyHtml, /data-recap-cli-provider="codex"/);
  assert.match(codexEmptyHtml, /data-recap-cli-provider-status="available"/);
  assert.match(codexEmptyHtml, /Codex 0\.42\.0/);
  assert.match(codexEmptyHtml, /data-recap-cli-model-option="gpt-5\.4"/);
  assert.match(codexEmptyHtml, /uses the Codex CLI default model \(recommended: gpt-5\.4\)/);
  assert.doesNotMatch(codexEmptyHtml, /⟦recap\./);

  const claudeCustomHtml = renderToStaticMarkup(
    createElement(RecapCliModelCombobox, {
      provider: 'claude-code',
      hostId: 'h1',
      value: 'my-custom-claude-model',
      onChange: () => {},
      providerCapabilities: capabilities,
      defaultOpen: true,
    }),
  );
  assert.match(claudeCustomHtml, /data-recap-cli-provider="claude-code"/);
  assert.match(claudeCustomHtml, /value="my-custom-claude-model"/);
  assert.match(claudeCustomHtml, /data-recap-cli-model-option="claude-sonnet-4-6"/);
  assert.match(claudeCustomHtml, /data-recap-cli-model-custom="my-custom-claude-model"/);
  assert.match(claudeCustomHtml, /Custom model ID \(my-custom-claude-model\)/);
  assert.doesNotMatch(claudeCustomHtml, /data-recap-cli-model-option="gpt-5\.4"/);

  setLocale('zh-CN');
  const zhHtml = renderToStaticMarkup(
    createElement(RecapMirrorAndExecutorSettings, {
      draft: { ...BASE_SETTINGS, cliProvider: 'agy', cliModel: null },
      onDraftChange: () => {},
      autoLoad: false,
      defaultCliModelMenuOpen: true,
    }),
  );
  assert.match(zhHtml, /data-recap-cli-agent-panel="true"/);
  assert.match(zhHtml, /data-recap-cli-model-option="gemini-2\.5-pro"/);
  assert.match(zhHtml, /当前留空，将使用 AGY CLI 默认模型/);
  assert.doesNotMatch(zhHtml, /⟦recap\./);
});

test('RecapCliModelCombobox menu ordering and aria-activedescendant prioritize custom input over default', () => {
  const codexCatalog = resolveCliModelCatalog('codex');

  const emptyEntries = buildCliModelMenuEntries(codexCatalog.options, '', false);
  assert.equal(emptyEntries[0]?.kind, 'default');
  assert.equal(defaultCliModelActiveIndex(emptyEntries, ''), 0);

  const customEntries = buildCliModelMenuEntries([], 'my-custom-codex-v9', false);
  assert.equal(customEntries[0]?.kind, 'custom');
  assert.equal(customEntries[0]?.value, 'my-custom-codex-v9');
  assert.equal(defaultCliModelActiveIndex(customEntries, 'my-custom-codex-v9'), 0);

  const prefixFiltered = filterCliModelOptions(codexCatalog.options, 'gpt-5');
  const prefixEntries = buildCliModelMenuEntries(prefixFiltered, 'gpt-5', false);
  assert.equal(prefixEntries[0]?.kind, 'custom');
  assert.equal(prefixEntries[0]?.value, 'gpt-5');
  assert.equal(defaultCliModelActiveIndex(prefixEntries, 'gpt-5'), 0);

  const exactEntries = buildCliModelMenuEntries(codexCatalog.options, 'gpt-5.4', true);
  const exactIdx = defaultCliModelActiveIndex(exactEntries, 'gpt-5.4');
  assert.equal(exactEntries[exactIdx]?.kind, 'option');
  assert.equal(exactEntries[exactIdx]?.value, 'gpt-5.4');

  setLocale('en-US');
  const openHtml = renderToStaticMarkup(
    createElement(RecapCliModelCombobox, {
      provider: 'codex',
      value: 'my-custom-codex-v9',
      onChange: () => {},
      defaultOpen: true,
    }),
  );
  const activeDescMatch = openHtml.match(/aria-activedescendant="([^"]+)"/);
  assert.ok(activeDescMatch, 'open combobox input must declare aria-activedescendant');
  assert.match(
    openHtml,
    new RegExp(`<li id="${activeDescMatch[1]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" role="option"`),
    'aria-activedescendant must reference an existing option element id',
  );
});

test('RecapCliModelCombobox keyboard Enter preserves and commits typed custom model ID', async (context) => {
  const browser = await chromium
    .launch({
      channel:
        process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined),
      headless: true,
    })
    .catch(() => null);
  if (!browser) {
    context.skip('Chromium/Edge is unavailable for RecapCliModelCombobox keyboard test');
    return;
  }

  const entrySource = `
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { setLocale } from './web/src/i18n/store';
    import { RecapCliModelCombobox } from './web/src/views/recap/RecapCliModelCombobox';

    setLocale('en-US');
    function Harness() {
      const [provider, setProvider] = useState('codex');
      const [model, setModel] = useState(null);
      window.__state = () => ({ provider, model });
      return React.createElement(
        'div',
        { style: { padding: 16, maxWidth: 420 } },
        React.createElement(
          'button',
          {
            type: 'button',
            id: 'switch-claude',
            onClick: () => { setProvider('claude-code'); setModel(null); },
          },
          'Switch to Claude',
        ),
        React.createElement(RecapCliModelCombobox, {
          provider,
          value: model,
          onChange: (next) => setModel(next),
        }),
      );
    }
    createRoot(document.getElementById('root')).render(React.createElement(Harness));
  `;

  try {
    const bundle = await build({
      stdin: {
        contents: entrySource,
        resolveDir: path.resolve(here, '../..'),
        loader: 'tsx',
        sourcefile: 'recap-cli-combobox-fixture.tsx',
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const css = loadCss('theme.css', 'components.css');
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(
      `<!doctype html><html><head><style>${css}</style></head><body><div id="root"></div></body></html>`,
    );
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });

    const input = page.locator('[data-recap-cli-model-input="true"]');
    await input.click();
    await input.fill('my-custom-codex-v9');

    const activeId = await input.getAttribute('aria-activedescendant');
    assert.ok(activeId, 'aria-activedescendant must be populated while typing');
    assert.equal(await page.locator(`#${activeId}[role="option"]`).count(), 1);

    await page.keyboard.press('Enter');
    assert.equal(await input.inputValue(), 'my-custom-codex-v9');
    assert.equal(
      await page.evaluate(() => (window as unknown as { __state: () => { model: string | null } }).__state().model),
      'my-custom-codex-v9',
    );
    assert.equal(await page.locator('[data-recap-cli-model-menu="true"]').count(), 0);

    // Prefix match + ArrowDown selects recommended preset cleanly
    await input.click();
    await input.fill('gpt-5');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    assert.equal(await input.inputValue(), 'gpt-5.4');

    // Switching CLI provider updates dropdown candidates cleanly
    await page.locator('#switch-claude').click();
    await input.click();
    await page.locator('[data-recap-cli-model-option="claude-sonnet-4-6"]').waitFor();
    assert.equal(await page.locator('[data-recap-cli-model-option="gpt-5.4"]').count(), 0);
  } finally {
    await browser.close();
  }
});
