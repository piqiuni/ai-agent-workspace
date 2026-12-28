import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type { RelayStationSummary } from '../src/lib/api';
import { DEFAULT_VOICE_SETTINGS } from '../src/lib/voiceSettingsStore';
import { DEFAULT_VOICE_DUPLEX_SETTINGS } from '../src/lib/voiceDuplexStore';
import { EMPTY_ENDPOINT_FORM } from '../src/views/models/modelGatewayViewState';
import type { MeetingsSettingsPublic } from '../src/lib/api/meetings';

Object.assign(globalThis, { React });

const { ModelEndpointSection } = await import('../src/views/models/ModelEndpointSection');
const { VoiceSettingsPanel } = await import('../src/views/settings/VoiceSettingsPanel');
const { VoiceDuplexSettingsSection } = await import(
  '../src/views/settings/VoiceDuplexSettingsSection'
);
const { MeetingSettingsDrawer } = await import('../src/views/meetings/MeetingSettingsDrawer');
const { RelayQuotaSettings } = await import('../src/views/usage/RelayQuotaSettings');

const chatStation: RelayStationSummary = {
  id: 'relay-chat-1',
  name: 'Unified Chat',
  baseUrl: 'https://chat.example.com',
  codexUrl: 'https://chat.example.com/v1',
  claudeUrl: 'https://chat.example.com',
  agyUrl: 'https://chat.example.com',
  maskedApiKey: 'sk-...1111',
  defaultModel: 'gpt-5-mini',
  wireApi: 'responses',
  claudeAuthField: 'ANTHROPIC_AUTH_TOKEN',
  targets: ['codex'],
  appliedTargets: [],
  discoveredModels: ['gpt-5-mini'],
  lastTestedAt: null,
  lastTestOk: null,
  lastTestError: null,
  syncedModelGateway: false,
  syncedRelayQuota: false,
  networkClass: 'public-https',
  scopes: ['chat'],
  createdAt: 1,
  updatedAt: 2,
};

const audioStation: RelayStationSummary = {
  ...chatStation,
  id: 'relay-audio-1',
  name: 'Unified Audio',
  baseUrl: 'https://audio.example.com',
  codexUrl: 'https://audio.example.com/v1',
  claudeUrl: 'https://audio.example.com',
  agyUrl: 'https://audio.example.com',
  maskedApiKey: 'sk-...2222',
  scopes: ['audio'],
};

const meetingSettingsFixture: MeetingsSettingsPublic = {
  activeProvider: 'openai-diarize',
  language: 'auto',
  localCliPath: '',
  localModelPath: '',
  autoDownloadDisabled: true,
  updatedAt: 1,
  providers: {
    deepgram: {
      provider: 'deepgram',
      apiBaseUrl: 'https://api.deepgram.com/v1',
      model: 'nova-2',
      apiKeyConfigured: false,
      apiKeyHint: null,
      providerAccountId: null,
    },
    'openai-diarize': {
      provider: 'openai-diarize',
      apiBaseUrl: 'https://audio.example.com/v1',
      model: 'gpt-4o-transcribe-diarize',
      apiKeyConfigured: true,
      apiKeyHint: null,
      providerAccountId: 'relay-audio-1',
    },
    'gemini-audio': {
      provider: 'gemini-audio',
      apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.0-flash',
      apiKeyConfigured: false,
      apiKeyHint: null,
      providerAccountId: null,
    },
    'local-cli': {
      provider: 'local-cli',
      apiBaseUrl: '',
      model: '',
      apiKeyConfigured: false,
      apiKeyHint: null,
      providerAccountId: null,
    },
  },
};

test('ModelEndpointSection filters chat-scoped stations, hides manual key when linked, and renders unlink button', () => {
  setLocale('en-US');
  const htmlEn = renderToStaticMarkup(
    createElement(ModelEndpointSection, {
      relayStations: [chatStation, audioStation],
      endpoints: [
        {
          id: 'me:v1:1',
          displayName: 'Linked Endpoint',
          protocol: 'anthropic-messages',
          baseUrl: 'https://chat.example.com',
          networkClass: 'public-https',
          authMode: 'anthropic-api-key',
          credentialConfigured: true,
          credentialHint: null,
          credentialRevision: null,
          providerAccountId: 'relay-chat-1',
          revision: 1,
          enabled: true,
          models: [],
          timeouts: {},
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      form: { ...EMPTY_ENDPOINT_FORM, authMode: 'bearer', providerAccountId: 'relay-chat-1' },
      credentialDrafts: {},
      onFormChange: () => {},
      onCredentialChange: () => {},
      onCreate: () => {},
      onAction: async () => {},
      onNoticeKeyChange: () => {},
    }),
  );
  assert.match(htmlEn, /data-model-provider-account-select="true"/);
  assert.match(htmlEn, /Unified Chat/);
  assert.equal(htmlEn.includes('Unified Audio'), false);
  assert.match(htmlEn, /data-model-linked-account="relay-chat-1"/);
  assert.match(htmlEn, /data-model-unlink-btn="me:v1:1"/);
  assert.equal(htmlEn.includes('type="password"'), false);

  setLocale('zh-CN');
  const htmlZh = renderToStaticMarkup(
    createElement(ModelEndpointSection, {
      relayStations: [chatStation],
      endpoints: [],
      form: EMPTY_ENDPOINT_FORM,
      credentialDrafts: {},
      onFormChange: () => {},
      onCredentialChange: () => {},
      onCreate: () => {},
      onAction: async () => {},
      onNoticeKeyChange: () => {},
    }),
  );
  assert.match(htmlZh, /凭据来源/);
});

test('Voice STT and Duplex TTS render audio-scoped account selectors and hide manual keys when linked', () => {
  setLocale('en-US');
  const sttHtml = renderToStaticMarkup(
    createElement(VoiceSettingsPanel, {
      autoLoad: false,
      initialRelayStations: [chatStation, audioStation],
      initialSettings: {
        ...DEFAULT_VOICE_SETTINGS,
        enabled: true,
        backend: 'api',
        providerAccountId: 'relay-audio-1',
      },
      initialDuplexSettings: {
        ...DEFAULT_VOICE_DUPLEX_SETTINGS,
        ttsEnabled: true,
        ttsBackend: 'openai-compatible',
        ttsProviderAccountId: 'relay-audio-1',
      },
    }),
  );
  assert.match(sttHtml, /data-voice-provider-account-select="true"/);
  assert.match(sttHtml, /data-voice-tts-provider-account-select="true"/);
  assert.match(sttHtml, /Unified Audio/);
  assert.equal(sttHtml.includes('Unified Chat'), false);
  assert.equal(sttHtml.includes('type="password"'), false);

  setLocale('zh-CN');
  const duplexManual = renderToStaticMarkup(
    createElement(VoiceDuplexSettingsSection, {
      autoLoad: false,
      initialRelayStations: [audioStation],
      initialSettings: {
        ...DEFAULT_VOICE_DUPLEX_SETTINGS,
        ttsEnabled: true,
        ttsBackend: 'openai-compatible',
        ttsProviderAccountId: null,
      },
    }),
  );
  assert.match(duplexManual, /关联统一账号/);
  assert.match(duplexManual, /type="password"/);
});

test('MeetingSettingsDrawer shows audio-scoped selector for cloud providers and hides it for local-cli', () => {
  setLocale('en-US');
  const cloudHtml = renderToStaticMarkup(
    createElement(MeetingSettingsDrawer, {
      settings: meetingSettingsFixture,
      probeResult: null,
      busy: false,
      relayStations: [chatStation, audioStation],
      onSave: () => {},
      onProbeLocal: () => {},
      onClose: () => {},
    }),
  );
  assert.match(cloudHtml, /data-meeting-provider-account-select="true"/);
  assert.match(cloudHtml, /Unified Audio/);
  assert.equal(cloudHtml.includes('Unified Chat'), false);
  assert.equal(cloudHtml.includes('type="password"'), false);

  setLocale('zh-CN');
  const cliHtml = renderToStaticMarkup(
    createElement(MeetingSettingsDrawer, {
      settings: { ...meetingSettingsFixture, activeProvider: 'local-cli' },
      probeResult: null,
      busy: false,
      relayStations: [audioStation],
      onSave: () => {},
      onProbeLocal: () => {},
      onClose: () => {},
    }),
  );
  assert.equal(cliHtml.includes('data-meeting-provider-account-select'), false);
});

test('RelayQuotaSettings surfaces unlinked usage-read accounts, linked badges, and missing account state', () => {
  setLocale('en-US');
  const htmlEn = renderToStaticMarkup(
    createElement(RelayQuotaSettings, {
      autoLoad: false,
      initialData: {
        monitors: [
          {
            id: 'relay-missing',
            name: 'Orphan Monitor',
            adapter: 'sub2api',
            baseUrl: 'https://gone.example.com',
            refreshIntervalSec: 300,
            enabled: true,
            providerAccountId: 'relay-deleted',
            secretConfigured: false,
            maskedSecret: null,
            createdAt: 1,
            updatedAt: 2,
          },
        ],
        snapshots: [],
        availableAccounts: [
          {
            id: 'relay-usage-1',
            name: 'Primary Usage Relay',
            baseUrl: 'https://usage.example.com',
            maskedApiKey: 'sk-...9999',
            adapter: 'sub2api',
            networkClass: 'public-https',
          },
        ],
      },
    }),
  );
  assert.match(htmlEn, /data-relay-available-accounts="true"/);
  assert.match(htmlEn, /data-link-account-btn="relay-usage-1"/);
  assert.match(htmlEn, /Primary Usage Relay/);
  assert.match(htmlEn, /data-relay-linked-account="relay-deleted"/);
  assert.match(htmlEn, /Linked account missing/);

  setLocale('zh-CN');
  const htmlZh = renderToStaticMarkup(
    createElement(RelayQuotaSettings, {
      autoLoad: false,
      initialData: {
        monitors: [],
        snapshots: [],
        availableAccounts: [
          {
            id: 'relay-usage-1',
            name: '主力额度账号',
            baseUrl: 'https://usage.example.com',
            maskedApiKey: 'sk-...9999',
            adapter: 'sub2api',
            networkClass: 'public-https',
          },
        ],
      },
    }),
  );
  assert.match(htmlZh, /可一键关联的统一账号/);
  assert.match(htmlZh, /关联/);
});
