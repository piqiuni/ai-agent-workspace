import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import { configureHubClient, createHubClient } from '../src/lib/api/core';
import {
  uploadMeetingFileChunked,
  type MeetingDetailPublic,
} from '../src/lib/api/meetings';

import {
  DEFAULT_PINNED_ACTIVITY_IDS,
  MEETINGS_PLUGIN_ID,
  isPluginEnabled,
  loadPluginEnabledPrefs,
  resolveSafeActiveActivity,
  setPluginEnabledPref,
} from '../src/lib/pluginPrefs';
import {
  MEETINGS_PLUGIN_MANIFEST,
  OPTIONAL_BUILTIN_PLUGINS,
} from '../src/lib/pluginContributions';

Object.assign(globalThis, { React });

const {
  BUILT_IN_ACTIVITIES,
  BUILT_IN_ACTIVITY_IDS,
  MEETINGS_ACTIVITY_ID,
  createActivityRegistry,
  isBuiltInActivityId,
  syncMeetingsActivityRegistration,
} = await import('../src/views/shell/activityRegistry');
const { ActivityBar } = await import('../src/views/shell/ActivityBar');
const { ExtensionsSlotView } = await import('../src/views/shell/ExtensionsSlotView');
const { InstalledPluginCard } = await import('../src/views/shell/extensions/InstalledPluginCard');
const { ActivityCanvasHost } = await import('../src/views/shell/ActivityCanvasHost');
const { MeetingsView } = await import('../src/views/meetings/MeetingsView');
const { MeetingRecorderPanel } = await import('../src/views/meetings/MeetingRecorderPanel');
const { MeetingTranscriptPlayer } = await import('../src/views/meetings/MeetingTranscriptPlayer');
const { MeetingAnalysisCard } = await import('../src/views/meetings/MeetingAnalysisCard');

const here = path.dirname(fileURLToPath(import.meta.url));
const cssPath = path.resolve(here, '../src/styles/components/80-meetings.css');
const meetingsCss = fs.readFileSync(cssPath, 'utf8');

function sampleMeeting(overrides: Partial<MeetingDetailPublic> = {}): MeetingDetailPublic {
  return {
    id: 'mtg_sample_1',
    title: 'Weekly Architecture Sync',
    status: 'analyzed',
    sourceKind: 'upload',
    consentAcknowledged: true,
    consentAcknowledgedAt: 1735000000000,
    consentNote: '',
    mimeType: 'audio/wav',
    filename: 'sync.wav',
    audioBytes: 4096,
    audioSha256: 'a'.repeat(64),
    hasAudio: true,
    audioUrl: '/api/meetings/mtg_sample_1/audio',
    durationMs: 65000,
    language: 'en',
    provider: 'deepgram',
    errorCode: null,
    errorMessage: null,
    speakerCount: 2,
    segmentCount: 2,
    hasAnalysis: true,
    createdAt: 1735000000000,
    updatedAt: 1735000000000,
    speakers: [
      { id: 'speaker_0', label: 'Alice', colorIndex: 0 },
      { id: 'speaker_1', label: 'Bob', colorIndex: 1 },
    ],
    segments: [
      {
        id: 'seg_0',
        seq: 0,
        speakerId: 'speaker_0',
        startMs: 0,
        endMs: 30000,
        text: 'We decided to use chunked streaming upload.',
        confidence: 0.95,
      },
      {
        id: 'seg_1',
        seq: 1,
        speakerId: 'speaker_1',
        startMs: 31000,
        endMs: 65000,
        text: 'Action item: follow up on CSP media-src header.',
        confidence: 0.92,
      },
    ],
    analysis: {
      summary: 'Weekly Architecture Sync (01:05, 2 speaker(s), 2 segment(s)).',
      topics: ['chunked', 'streaming'],
      speakerStats: [
        { speakerId: 'speaker_0', label: 'Alice', segmentCount: 1, durationMs: 30000, charCount: 43, sharePercent: 46.9 },
        { speakerId: 'speaker_1', label: 'Bob', segmentCount: 1, durationMs: 34000, charCount: 47, sharePercent: 53.1 },
      ],
      decisions: [
        { id: 'dec_1', text: 'We decided to use chunked streaming upload.', speakerId: 'speaker_0', timestampMs: 0 },
      ],
      actionItems: [
        {
          id: 'act_1',
          title: 'Follow up on CSP media-src header.',
          detail: 'Action item: follow up on CSP media-src header.',
          ownerSpeakerId: 'speaker_1',
          ownerLabel: 'Bob',
          timestampMs: 31000,
          priority: 'high',
        },
      ],
      analyzedAt: 1735000000000,
    },
    activeUpload: null,
    ...overrides,
  };
}

test('meetings is an optional default-OFF extension plugin with dynamic Activity Bar registration', () => {
  assert.equal(BUILT_IN_ACTIVITY_IDS.includes('meetings' as never), false);
  assert.equal(isBuiltInActivityId('meetings'), false);
  assert.equal(DEFAULT_PINNED_ACTIVITY_IDS.includes('meetings'), false);
  assert.equal(OPTIONAL_BUILTIN_PLUGINS.some((p) => p.id === MEETINGS_PLUGIN_ID), true);

  // Default OFF and safe fallback to sessions when disabled.
  assert.equal(isPluginEnabled({}, MEETINGS_PLUGIN_ID), false);
  assert.equal(isPluginEnabled({ meetings: false }, MEETINGS_PLUGIN_ID), false);
  assert.equal(isPluginEnabled({ meetings: true }, MEETINGS_PLUGIN_ID), true);
  assert.equal(resolveSafeActiveActivity('meetings', {}), 'sessions');
  assert.equal(resolveSafeActiveActivity('meetings', { meetings: false }), 'sessions');
  assert.equal(resolveSafeActiveActivity('meetings', { meetings: true }), 'meetings');

  // Default ActivityBar hides meetings when plugin is off / unpinned.
  setLocale('en-US');
  const defaultBarHtml = renderToStaticMarkup(
    createElement(ActivityBar, {
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'sessions',
      onSelectActivity: () => {},
      attentionCount: 0,
      inboxLabel: 'Approval inbox',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.doesNotMatch(defaultBarHtml, /data-activity-id="meetings"/);

  // Optional ActivityRegistry registration toggles cleanly via syncMeetingsActivityRegistration.
  const registry = createActivityRegistry();
  assert.equal(registry.get(MEETINGS_ACTIVITY_ID), undefined);
  assert.equal(syncMeetingsActivityRegistration(false, true, registry), false);
  assert.equal(registry.get(MEETINGS_ACTIVITY_ID), undefined);
  assert.equal(syncMeetingsActivityRegistration(true, false, registry), false);
  assert.equal(registry.get(MEETINGS_ACTIVITY_ID), undefined);
  assert.equal(syncMeetingsActivityRegistration(true, true, registry), true);
  assert.equal(registry.get(MEETINGS_ACTIVITY_ID)?.builtIn, false);

  const pinnedBarHtml = renderToStaticMarkup(
    createElement(ActivityBar, {
      activities: registry.list(),
      pinnedIds: [...DEFAULT_PINNED_ACTIVITY_IDS, MEETINGS_ACTIVITY_ID],
      activeActivity: 'meetings',
      onSelectActivity: () => {},
      attentionCount: 0,
      inboxLabel: 'Approval inbox',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(pinnedBarHtml, /data-activity-id="meetings"[^>]*aria-current="page"/);

  // Disabling immediately unregisters meetings from ActivityRegistry.
  assert.equal(syncMeetingsActivityRegistration(false, false, registry), false);
  assert.equal(registry.get(MEETINGS_ACTIVITY_ID), undefined);

  // ExtensionsSlotView renders Meetings optional plugin card default OFF (no Open / Pin / Uninstall).
  const offExtHtml = renderToStaticMarkup(
    createElement(ExtensionsSlotView, {
      activities: BUILT_IN_ACTIVITIES,
      onSelectActivity: () => {},
      user: { id: 'u-meetings-off', username: 'alice', role: 'member' },
      initialDiscovery: {
        schemaVersion: 'sovrel-plugin-v2',
        plugins: [],
        diagnostics: [],
        scannedAt: 1_700_000_000_000,
      },
      autoLoad: false,
    }),
  );
  assert.match(offExtHtml, /data-testid="optional-builtin-plugins"/);
  assert.match(offExtHtml, /data-plugin-id="meetings"[^>]*data-plugin-enabled="false"/);
  assert.doesNotMatch(offExtHtml, /data-plugin-quick-action="open-meetings"/);
  assert.doesNotMatch(offExtHtml, /data-plugin-pin-activity="meetings"/);
  assert.doesNotMatch(offExtHtml, /data-plugin-uninstall="meetings"/);

  // Enabled card exposes Open Meetings and optional Pin/Unpin to Activity Bar toggle.
  const enabledUnpinnedHtml = renderToStaticMarkup(
    createElement(InstalledPluginCard, {
      plugin: MEETINGS_PLUGIN_MANIFEST,
      enabled: true,
      expanded: false,
      isConfirmingUninstall: false,
      isBusyUninstall: false,
      isBuiltInOptional: true,
      showActivityPinToggle: true,
      pinnedToActivityBar: false,
      onToggleEnabled: () => {},
      onToggleExpanded: () => {},
      onTogglePinToActivityBar: () => {},
      onRequestUninstall: () => {},
      onCancelUninstall: () => {},
      onConfirmUninstall: () => {},
      onRunQuickAction: () => {},
    }),
  );
  assert.match(enabledUnpinnedHtml, /data-plugin-quick-action="open-meetings"/);
  assert.match(enabledUnpinnedHtml, /data-plugin-pin-activity="meetings"[^>]*aria-pressed="false"/);
  assert.match(enabledUnpinnedHtml, /Pin to Activity Bar/);

  setLocale('zh-CN');
  const enabledPinnedZhHtml = renderToStaticMarkup(
    createElement(InstalledPluginCard, {
      plugin: MEETINGS_PLUGIN_MANIFEST,
      enabled: true,
      expanded: false,
      isConfirmingUninstall: false,
      isBusyUninstall: false,
      isBuiltInOptional: true,
      showActivityPinToggle: true,
      pinnedToActivityBar: true,
      onToggleEnabled: () => {},
      onToggleExpanded: () => {},
      onTogglePinToActivityBar: () => {},
      onRequestUninstall: () => {},
      onCancelUninstall: () => {},
      onConfirmUninstall: () => {},
      onRunQuickAction: () => {},
    }),
  );
  assert.match(enabledPinnedZhHtml, /打开会议纪要/);
  assert.match(enabledPinnedZhHtml, /data-plugin-pin-activity="meetings"[^>]*aria-pressed="true"/);
  assert.match(enabledPinnedZhHtml, /取消挂载左侧栏/);
  assert.match(enabledPinnedZhHtml, /已挂载左侧栏/);

  // ActivityCanvasHost refuses to render MeetingsView when plugin is disabled.
  const disabledCanvasHtml = renderToStaticMarkup(
    createElement(ActivityCanvasHost, {
      activeActivity: 'meetings',
      activities: BUILT_IN_ACTIVITIES,
      activeRegistration: null,
      dialogs: {} as never,
      user: { id: 'u-meetings-off', username: 'alice', role: 'member' },
      hosts: [],
      services: [],
      onSelectActivity: () => {},
      onOpenSession: () => {},
      onOpenInbox: () => {},
      onOpenWorkerInspector: () => {},
      onOpenSettings: () => {},
      onSetHostEnabled: async (h) => h,
      onOpenServiceTab: () => {},
    }),
  );
  assert.equal(disabledCanvasHtml, '');

  // Persisted plugin prefs round-trip cleanly.
  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  };
  assert.equal(isPluginEnabled(loadPluginEnabledPrefs('u-m', storage), MEETINGS_PLUGIN_ID), false);
  setPluginEnabledPref('u-m', MEETINGS_PLUGIN_ID, true, storage);
  assert.equal(isPluginEnabled(loadPluginEnabledPrefs('u-m', storage), MEETINGS_PLUGIN_ID), true);
  setLocale('en-US');
});

test('80-meetings.css uses zero hex/rgb/hsl literals and uses --fs-* font tokens', () => {
  const withoutComments = meetingsCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(withoutComments), false);
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(withoutComments), false);
  assert.equal(/font-size:\s*\d+(?:\.\d+)?px\b/.test(withoutComments), false);
});

test('MeetingRecorderPanel gates upload and mic recording on compliance consent and shows active REC badge', () => {
  setLocale('en-US');
  const unconsentedHtml = renderToStaticMarkup(
    createElement(MeetingRecorderPanel, {
      meeting: sampleMeeting({ consentAcknowledged: false, consentAcknowledgedAt: null }),
      busy: false,
      uploadProgress: null,
      onAcknowledgeConsent: () => {},
      onUploadFile: () => {},
      onCancelUpload: () => {},
      onUploadRecordedBlob: () => {},
      onTranscribe: () => {},
    }),
  );
  assert.match(unconsentedHtml, /data-meeting-consent-banner="true"/);
  assert.match(unconsentedHtml, /data-meeting-upload-btn="true"[^>]*disabled=""|disabled=""[^>]*data-meeting-upload-btn="true"/);
  assert.match(unconsentedHtml, /data-meeting-start-mic="true"[^>]*disabled=""|disabled=""[^>]*data-meeting-start-mic="true"/);

  setLocale('zh-CN');
  const recordingHtml = renderToStaticMarkup(
    createElement(MeetingRecorderPanel, {
      meeting: sampleMeeting({ consentAcknowledged: true }),
      busy: false,
      uploadProgress: null,
      recordingActive: true,
      recordingElapsedSec: 75,
      onAcknowledgeConsent: () => {},
      onUploadFile: () => {},
      onCancelUpload: () => {},
      onUploadRecordedBlob: () => {},
      onTranscribe: () => {},
    }),
  );
  assert.match(recordingHtml, /data-meeting-recording="active"/);
  assert.match(recordingHtml, /01:15/);
  assert.match(recordingHtml, /录音中/);
  setLocale('en-US');
});

test('MeetingTranscriptPlayer renders same-origin audio player, timestamp segments, and speaker rename editors', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    createElement(MeetingTranscriptPlayer, {
      meeting: sampleMeeting(),
      busy: false,
      onRenameSpeaker: () => {},
    }),
  );
  assert.match(html, /<audio[^>]*controls=""[^>]*src="\/api\/meetings\/mtg_sample_1\/audio"/);
  assert.match(html, /data-meeting-speaker-input="speaker_0"/);
  assert.match(html, /data-meeting-speaker-input="speaker_1"/);
  assert.match(html, /00:31/);
  assert.match(html, /We decided to use chunked streaming upload/);
});

test('MeetingAnalysisCard renders summary, decisions, action items, Markdown export, and explicit Promote-to-Plan confirmation dialog', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    createElement(MeetingAnalysisCard, {
      meeting: sampleMeeting(),
      busy: false,
      initialConfirmActionId: 'act_1',
      onAnalyze: () => {},
      onExportMarkdown: () => {},
      onCopyMarkdown: () => {},
      onPromoteToPlan: () => {},
    }),
  );
  assert.match(html, /Executive Summary/);
  assert.match(html, /Decisions \(1\)/);
  assert.match(html, /Action Items \(1\)/);
  assert.match(html, /data-meeting-export-md="true"/);
  assert.match(html, /data-meeting-promote-dialog="true"/);
  assert.match(html, /data-meeting-promote-confirm="true"/);
  assert.match(html, /Nothing is created automatically until you confirm/);
});

test('MeetingsView renders full workspace in en-US and zh-CN with Vault exclusion pill and hard delete button', () => {
  const sample = sampleMeeting();
  setLocale('en-US');
  const enHtml = renderToStaticMarkup(
    createElement(MeetingsView, {
      autoLoad: false,
      initialMeetings: [sample],
      initialSelected: sample,
    }),
  );
  assert.match(enHtml, /Excluded from Vault/);
  assert.match(enHtml, /data-meeting-delete-btn="true"/);
  assert.match(enHtml, /Weekly Architecture Sync/);

  setLocale('zh-CN');
  const zhHtml = renderToStaticMarkup(
    createElement(MeetingsView, {
      autoLoad: false,
      initialMeetings: [sample],
      initialSelected: sample,
    }),
  );
  assert.match(zhHtml, /不进 Vault 备份/);
  assert.match(zhHtml, /一键硬删除/);
  setLocale('en-US');
});

test('uploadMeetingFileChunked slices payloads into ordered octet-stream chunks with X-Chunk-Sha256', async () => {
  const requests: Array<{ url: string; method: string; contentType: string | null; sha: string | null; size: number }> = [];
  const fakeClient = createHubClient({
    baseUrl: '/api',
    fetcher: async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      let size = 0;
      if (init?.body instanceof Blob) size = init.body.size;
      requests.push({
        url,
        method,
        contentType: headers.get('content-type'),
        sha: headers.get('x-chunk-sha256'),
        size,
      });
      if (url.endsWith('/upload/init')) {
        return new Response(
          JSON.stringify({
            upload: {
              uploadId: 'upl_1',
              meetingId: 'mtg_1',
              filename: 'demo.wav',
              mimeType: 'audio/wav',
              totalBytes: 10,
              chunkSizeBytes: 4,
              totalChunks: 3,
              bytesReceived: 0,
              receivedChunks: [],
              missingChunks: [0, 1, 2],
              status: 'active',
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/chunks/')) {
        return new Response(
          JSON.stringify({
            upload: {
              uploadId: 'upl_1',
              meetingId: 'mtg_1',
              filename: 'demo.wav',
              mimeType: 'audio/wav',
              totalBytes: 10,
              chunkSizeBytes: 4,
              totalChunks: 3,
              bytesReceived: 4,
              receivedChunks: [],
              missingChunks: [],
              status: 'active',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ meeting: sampleMeeting({ id: 'mtg_1' }) }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  configureHubClient(fakeClient);
  try {
    const blob = new Blob([new Uint8Array(10)], { type: 'audio/wav' });
    const progressEvents: number[] = [];
    const result = await uploadMeetingFileChunked('mtg_1', blob, {
      filename: 'demo.wav',
      mimeType: 'audio/wav',
      chunkSizeBytes: 4,
      onProgress: (p) => progressEvents.push(p.chunksDone),
    });
    assert.equal(result.id, 'mtg_1');
    assert.equal(requests.length, 5);
    assert.equal(requests[0]?.url, '/api/meetings/mtg_1/upload/init');
    assert.equal(requests[1]?.url, '/api/meetings/mtg_1/upload/upl_1/chunks/0');
    assert.equal(requests[1]?.contentType, 'application/octet-stream');
    assert.equal(requests[1]?.size, 4);
    assert.match(requests[1]?.sha ?? '', /^[0-9a-f]{64}$/);
    assert.equal(requests[3]?.url, '/api/meetings/mtg_1/upload/upl_1/chunks/2');
    assert.equal(requests[3]?.size, 2);
    assert.equal(requests[4]?.url, '/api/meetings/mtg_1/upload/upl_1/complete');
    assert.deepEqual(progressEvents, [1, 2, 3]);
  } finally {
    configureHubClient(createHubClient());
  }
});
