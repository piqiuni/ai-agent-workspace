import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import {
  providerAccountPickerEn,
  providerAccountPickerZh,
} from '../src/i18n/providerAccountPickerCatalogs';
import { imageStudio as enImageStudio } from '../src/i18n/locales/en-US/imageStudio';
import { imageStudio as zhImageStudio } from '../src/i18n/locales/zh-CN/imageStudio';
import {
  api,
  configureHubClient,
  createHubClient,
  type ImageStudioSettingsPublic,
  type RelayStationSummary,
} from '../src/lib/api';

Object.assign(globalThis, { React });

const { ProviderAccountPicker } = await import('../src/components/ProviderAccountPicker');
const { ImageStudioSettingsDrawer } = await import(
  '../src/views/imageStudio/ImageStudioSettingsDrawer'
);
const { ImageStudioProtocolTestBox, recommendImageStudioProtocolClient } = await import(
  '../src/views/imageStudio/ImageStudioProtocolTestBox'
);
const { DEFAULT_COMPOSER_DRAFT, ImageStudioComposer } = await import(
  '../src/views/imageStudio/ImageStudioComposer'
);

const sampleAccounts: RelayStationSummary[] = [
  {
    id: 'relay-img-ok',
    name: 'Main Relay',
    baseUrl: 'https://relay.example.com',
    codexUrl: 'https://relay.example.com/v1',
    claudeUrl: 'https://relay.example.com',
    agyUrl: 'https://relay.example.com',
    maskedApiKey: 'sk-...9876',
    defaultModel: 'gpt-image-1',
    wireApi: 'responses',
    claudeAuthField: 'ANTHROPIC_AUTH_TOKEN',
    targets: [],
    appliedTargets: [],
    discoveredModels: ['gpt-image-1', 'gpt-4o'],
    lastTestedAt: Date.now(),
    lastTestOk: true,
    lastTestError: null,
    syncedModelGateway: false,
    syncedRelayQuota: false,
    kind: 'relay',
    adapter: 'newapi',
    networkClass: 'public-https',
    scopes: ['chat', 'image'],
    credentialRevision: 1,
    encryptedAtRest: true,
    importSource: null,
    createdAt: 1,
    updatedAt: 2,
  },
  {
    id: 'relay-no-img',
    name: 'Chat Only Relay',
    baseUrl: 'https://chat.example.com',
    codexUrl: 'https://chat.example.com/v1',
    claudeUrl: 'https://chat.example.com',
    agyUrl: 'https://chat.example.com',
    maskedApiKey: 'sk-...1111',
    defaultModel: null,
    wireApi: 'chat',
    claudeAuthField: 'ANTHROPIC_AUTH_TOKEN',
    targets: [],
    appliedTargets: [],
    discoveredModels: ['gpt-4.1'],
    lastTestedAt: Date.now(),
    lastTestOk: false,
    lastTestError: 'HTTP 401',
    syncedModelGateway: false,
    syncedRelayQuota: false,
    kind: 'official',
    adapter: 'litellm',
    networkClass: 'owner-private',
    scopes: ['chat'],
    credentialRevision: 1,
    encryptedAtRest: true,
    importSource: null,
    createdAt: 1,
    updatedAt: 2,
  },
];

const baseSettings: ImageStudioSettingsPublic = {
  activeProvider: 'openai-compatible',
  providers: {
    'openai-compatible': {
      provider: 'openai-compatible',
      apiBaseUrl: 'https://api.example.com/v1',
      model: 'gpt-image-1',
      apiKeyConfigured: false,
      apiKeyHint: null,
      modelEndpointId: null,
      providerAccountId: null,
    },
    'gemini-imagen': {
      provider: 'gemini-imagen',
      apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'imagen-3.0-generate-002',
      apiKeyConfigured: false,
      apiKeyHint: null,
      modelEndpointId: null,
      providerAccountId: null,
    },
    'gemini-generate': {
      provider: 'gemini-generate',
      apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.0-flash-exp-image-generation',
      apiKeyConfigured: false,
      apiKeyHint: null,
      modelEndpointId: null,
      providerAccountId: null,
    },
  },
  defaults: {
    model: 'gpt-image-1',
    size: '1024x1024',
    aspectRatio: '1:1',
    quality: 'auto',
    style: '',
    n: 1,
    responseFormat: 'b64_json',
    steps: null,
    guidanceScale: null,
  },
  updatedAt: null,
};

test('catalog parity and CSS token-only gates pass for picker and drawer stylesheets', () => {
  assert.deepEqual(
    Object.keys(providerAccountPickerZh).sort(),
    Object.keys(providerAccountPickerEn).sort(),
  );
  assert.deepEqual(Object.keys(zhImageStudio).sort(), Object.keys(enImageStudio).sort());

  const cssDir = path.resolve(import.meta.dirname, '../src/styles/components');
  for (const name of ['92-provider-account-picker.css', '76b-image-studio-settings.css']) {
    const css = fs.readFileSync(path.join(cssDir, name), 'utf8');
    const lines = css.split(/\r?\n/).length;
    assert.ok(lines <= 800, `${name} exceeds 800 lines (${lines})`);
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, `${name} must not contain hex colors`);
    assert.doesNotMatch(css, /\brgba?\s*\(/i, `${name} must not contain rgb/rgba`);
    assert.doesNotMatch(css, /\bhsla?\s*\(/i, `${name} must not contain hsl/hsla`);
    assert.doesNotMatch(css, /backdrop-filter/i, `${name} must not contain backdrop-filter`);
    assert.doesNotMatch(css, /\/\*[^*]*#\d+/, `${name} must not contain issue-number comments`);
  }
});

test('ProviderAccountPicker renders metadata badges, scope disablement, and zero secret/path leaks in both locales', () => {
  setLocale('zh-CN');
  const zhHtml = renderToStaticMarkup(
    createElement(ProviderAccountPicker, {
      value: 'relay-img-ok',
      requiredScope: 'image',
      accounts: sampleAccounts,
      autoLoad: false,
      onChange: () => {},
    }),
  );
  assert.match(zhHtml, /Main Relay/);
  assert.match(zhHtml, /中转站/);
  assert.match(zhHtml, /NewAPI/);
  assert.match(zhHtml, /HTTPS/);
  assert.match(zhHtml, /sk-\.\.\.9876/);
  assert.match(zhHtml, /2 个模型/);
  assert.match(zhHtml, /测试通过/);
  assert.match(zhHtml, /允许 生图/);
  assert.match(zhHtml, /未授权 生图/);
  assert.match(zhHtml, /data-provider-account-id="relay-no-img"[^>]*disabled=""|disabled=""[^>]*data-provider-account-id="relay-no-img"/);
  assert.doesNotMatch(zhHtml, /C:\\|\/home\/|\/Users\//);
  assert.doesNotMatch(zhHtml, /⟦providerPicker\./);

  setLocale('en-US');
  const enHtml = renderToStaticMarkup(
    createElement(ProviderAccountPicker, {
      value: null,
      requiredScope: 'image',
      accounts: sampleAccounts,
      autoLoad: false,
      onChange: () => {},
    }),
  );
  assert.match(enHtml, /Saved Provider Accounts/);
  assert.match(enHtml, /Relay/);
  assert.match(enHtml, /LiteLLM/);
  assert.match(enHtml, /Private/);
  assert.match(enHtml, /Tested OK/);
  assert.match(enHtml, /Test failed/);
  assert.match(enHtml, /Missing Image/);
  assert.doesNotMatch(enHtml, /⟦providerPicker\./);
});

test('ImageStudioSettingsDrawer uses 4-step order (URL+Key before Protocol), preserves a11y/markers, and suppresses composer warning', () => {
  setLocale('en-US');
  const manualHtml = renderToStaticMarkup(
    createElement(ImageStudioSettingsDrawer, {
      open: true,
      settings: baseSettings,
      providerAccounts: sampleAccounts,
      autoLoadAccounts: false,
      modelEndpoints: [],
      onClose: () => {},
      onSaved: () => {},
    }),
  );
  assert.match(manualHtml, /aria-label="Image API Configuration"/);
  assert.match(manualHtml, /data-image-studio-credential-guide="true"/);
  assert.match(manualHtml, /data-image-studio-endpoint-select="true"/);
  assert.match(manualHtml, /data-image-studio-discover-models="true"/);
  assert.match(manualHtml, /data-image-studio-test-protocol="true"/);
  assert.match(manualHtml, /data-image-studio-save-settings="true"/);

  const idxBaseUrl = manualHtml.indexOf('data-image-studio-base-url-input="true"');
  const idxApiKey = manualHtml.indexOf('data-image-studio-api-key-input="true"');
  const idxDiscover = manualHtml.indexOf('data-image-studio-discover-models="true"');
  const idxProtocol = manualHtml.indexOf('data-image-studio-protocol-select="true"');
  const idxTest = manualHtml.indexOf('data-image-studio-test-protocol="true"');
  assert.ok(idxBaseUrl > 0 && idxApiKey > idxBaseUrl && idxDiscover > idxApiKey && idxProtocol > idxDiscover && idxTest > idxProtocol);
  assert.doesNotMatch(manualHtml, /⟦imageStudio\./);

  const linkedSettings: ImageStudioSettingsPublic = {
    ...baseSettings,
    providers: {
      ...baseSettings.providers,
      'openai-compatible': {
        ...baseSettings.providers['openai-compatible'],
        providerAccountId: 'relay-img-ok',
      },
    },
  };
  setLocale('zh-CN');
  const linkedHtml = renderToStaticMarkup(
    createElement(ImageStudioSettingsDrawer, {
      open: true,
      settings: linkedSettings,
      providerAccounts: sampleAccounts,
      autoLoadAccounts: false,
      onClose: () => {},
      onSaved: () => {},
    }),
  );
  assert.match(linkedHtml, /data-image-studio-linked-account="true"/);
  assert.match(linkedHtml, /https:\/\/relay\.example\.com\/v1/);
  assert.doesNotMatch(linkedHtml, /data-image-studio-api-key-input="true"/);
  assert.doesNotMatch(linkedHtml, /⟦imageStudio\./);

  const composerHtml = renderToStaticMarkup(
    createElement(ImageStudioComposer, {
      draft: { ...DEFAULT_COMPOSER_DRAFT, provider: 'openai-compatible' },
      settings: linkedSettings,
      generating: false,
      error: '',
      onChange: () => {},
      onGenerate: () => {},
    }),
  );
  assert.doesNotMatch(composerHtml, /class="image-studio-hint"/);
});

test('ImageStudioProtocolTestBox renders notice, structured card, 1-click protocol switch, and client recommendation', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    createElement(ImageStudioProtocolTestBox, {
      protocol: 'gemini-imagen',
      testing: false,
      result: {
        ok: false,
        protocol: 'gemini-imagen',
        model: 'gemini-2.0-flash-exp-image-generation',
        testedAt: Date.now(),
        latencyMs: 320,
        httpStatus: 404,
        errorCode: 'protocol_mismatch',
        message: 'Mismatch detected',
        suggestedProtocol: 'gemini-generate',
        detail: 'use generateContent',
      },
      onRunTest: () => {},
      onSwitchProtocol: () => {},
    }),
  );
  assert.match(html, /data-image-studio-test-notice="true"/);
  assert.match(html, /data-image-studio-test-result="protocol_mismatch"/);
  assert.match(html, /data-image-studio-switch-suggested="true"/);
  assert.match(html, /Switch to Gemini GenerateContent/);
  assert.match(html, /320 ms/);

  const rec = recommendImageStudioProtocolClient(
    [
      { id: 'imagen-3.0-generate-002', isImageModel: true, supportedGenerationMethods: ['predict'] },
      { id: 'gpt-image-1', isImageModel: true },
    ],
    'imagen-3.0-generate-002',
  );
  assert.equal(rec.protocol, 'gemini-imagen');
  assert.equal(rec.confidence, 'high');
});

test('api client calls discover-models and test-protocol endpoints cleanly', async () => {
  const seen: Array<{ url: string; method: string }> = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), method: String(init?.method ?? 'GET') });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  configureHubClient(createHubClient({ baseUrl: '/api', fetcher }));
  try {
    await api.discoverImageStudioModels({ provider: 'openai-compatible' });
    await api.testImageStudioProtocol({ provider: 'openai-compatible', model: 'gpt-image-1' });
    assert.deepEqual(seen, [
      { url: '/api/image-studio/discover-models', method: 'POST' },
      { url: '/api/image-studio/test-protocol', method: 'POST' },
    ]);
  } finally {
    configureHubClient(createHubClient());
  }
});
