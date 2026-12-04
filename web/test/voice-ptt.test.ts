import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

import { setLocale } from '../src/i18n/store';
import {
  combineVoicePreview,
  createInitialVoicePttState,
  createVoicePttController,
  isVoicePttSupported,
  mergeVoiceTranscriptIntoDraft,
  reduceVoicePttState,
  type SpeechRecognitionErrorEventLike,
  type SpeechRecognitionEventLike,
  type SpeechRecognitionHost,
  type SpeechRecognitionInstance,
  type VoicePttState,
} from '../src/lib/voicePtt';
import {
  ComposerVoiceBanner,
  ComposerVoiceTrigger,
} from '../src/components/composer/ComposerVoicePtt';

const here = path.dirname(fileURLToPath(import.meta.url));

class MockSpeechRecognition implements SpeechRecognitionInstance {
  static instances: MockSpeechRecognition[] = [];
  static throwOnConstruct: Error | null = null;
  static throwOnStart: Error | null = null;
  static throwOnStop: Error | null = null;

  continuous = false;
  interimResults = false;
  maxAlternatives = 1;
  lang = '';
  onresult: ((event: SpeechRecognitionEventLike) => void) | null = null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null = null;
  onend: (() => void) | null = null;

  started = 0;
  stopped = 0;
  aborted = 0;

  constructor() {
    if (MockSpeechRecognition.throwOnConstruct) {
      throw MockSpeechRecognition.throwOnConstruct;
    }
    MockSpeechRecognition.instances.push(this);
  }

  start(): void {
    this.started += 1;
    if (MockSpeechRecognition.throwOnStart) {
      throw MockSpeechRecognition.throwOnStart;
    }
  }

  stop(): void {
    this.stopped += 1;
    if (MockSpeechRecognition.throwOnStop) {
      throw MockSpeechRecognition.throwOnStop;
    }
  }

  abort(): void {
    this.aborted += 1;
  }

  emitResults(entries: Array<{ transcript: string; isFinal: boolean }>): void {
    const results = entries.map((entry) => ({
      isFinal: entry.isFinal,
      length: 1,
      0: { transcript: entry.transcript },
    }));
    this.onresult?.({
      results: Object.assign(results, { length: results.length }),
    });
  }

  emitError(error: string, message?: string): void {
    this.onerror?.({ error, message });
  }

  emitEnd(): void {
    this.onend?.();
  }
}

function resetMocks(): void {
  MockSpeechRecognition.instances = [];
  MockSpeechRecognition.throwOnConstruct = null;
  MockSpeechRecognition.throwOnStart = null;
  MockSpeechRecognition.throwOnStop = null;
}

test('default PTT state is idle (never always-listening) and hold/release commits to draft only', () => {
  resetMocks();
  const host: SpeechRecognitionHost = { SpeechRecognition: MockSpeechRecognition };
  assert.equal(isVoicePttSupported(host), true);

  const statuses: string[] = [];
  const drafts: string[] = [];
  let composerDraft = 'Existing note';

  const controller = createVoicePttController({
    lang: 'en-US',
    target: host,
    onStateChange: (next) => statuses.push(next.status),
    onCommitDraft: (transcript) => {
      drafts.push(transcript);
      composerDraft = mergeVoiceTranscriptIntoDraft(composerDraft, transcript);
    },
  });

  // Never auto-starts on creation.
  assert.equal(controller.getState().status, 'idle');
  assert.equal(MockSpeechRecognition.instances.length, 0);

  // Hold starts listening.
  assert.equal(controller.start(), true);
  assert.equal(controller.getState().status, 'listening');
  assert.equal(MockSpeechRecognition.instances.length, 1);
  const recognition = MockSpeechRecognition.instances[0]!;
  assert.equal(recognition.lang, 'en-US');
  assert.equal(recognition.interimResults, true);
  assert.equal(recognition.started, 1);

  // Interim and final recognition results stay in preview until release.
  recognition.emitResults([{ transcript: 'check the', isFinal: false }]);
  assert.equal(controller.getState().interimTranscript, 'check the');
  assert.equal(drafts.length, 0);

  recognition.emitResults([
    { transcript: 'check the', isFinal: true },
    { transcript: 'build logs', isFinal: false },
  ]);
  assert.equal(combineVoicePreview(controller.getState()), 'check the build logs');
  assert.equal(drafts.length, 0);

  // Release transitions to processing and calls stop(); onend commits to draft.
  controller.stop();
  assert.equal(controller.getState().status, 'processing');
  assert.equal(recognition.stopped, 1);
  assert.equal(drafts.length, 0);

  recognition.emitResults([{ transcript: 'check the build logs', isFinal: true }]);
  recognition.emitEnd();

  assert.equal(controller.getState().status, 'idle');
  assert.deepEqual(drafts, ['check the build logs']);
  assert.equal(composerDraft, 'Existing note check the build logs');
  const transitions = statuses.filter((status, index) => status !== statuses[index - 1]);
  assert.deepEqual(transitions, ['listening', 'processing', 'idle']);
});

test('short utterance with only interim transcript still lands in draft on release', () => {
  resetMocks();
  const host: SpeechRecognitionHost = { webkitSpeechRecognition: MockSpeechRecognition };
  const committed: string[] = [];
  const controller = createVoicePttController({
    lang: 'zh-CN',
    target: host,
    onCommitDraft: (text) => committed.push(text),
  });

  assert.equal(controller.start(), true);
  const recognition = MockSpeechRecognition.instances[0]!;
  recognition.emitResults([{ transcript: '帮我检查测试', isFinal: false }]);
  controller.stop();
  recognition.emitEnd();

  assert.deepEqual(committed, ['帮我检查测试']);
  assert.equal(controller.getState().status, 'idle');
});

test('abort immediately cancels capture, discards partial transcript, and ignores late events', () => {
  resetMocks();
  const host: SpeechRecognitionHost = { SpeechRecognition: MockSpeechRecognition };
  const committed: string[] = [];
  const controller = createVoicePttController({
    target: host,
    onCommitDraft: (text) => committed.push(text),
  });

  assert.equal(controller.start(), true);
  const recognition = MockSpeechRecognition.instances[0]!;
  recognition.emitResults([{ transcript: 'do not insert this', isFinal: true }]);

  controller.abort();
  assert.equal(recognition.aborted, 1);
  assert.equal(controller.getState().status, 'idle');
  assert.equal(controller.getState().finalTranscript, '');
  assert.equal(controller.getState().interimTranscript, '');

  // Late engine callbacks after abort must never leak into draft.
  recognition.emitResults([{ transcript: 'late text', isFinal: true }]);
  recognition.emitError('aborted');
  recognition.emitEnd();

  assert.deepEqual(committed, []);
  assert.equal(controller.getState().status, 'idle');
});

test('missing SpeechRecognition API degrades cleanly to unsupported with zero uncaught errors', () => {
  const emptyHost: SpeechRecognitionHost = {};
  assert.equal(isVoicePttSupported(emptyHost), false);
  assert.equal(isVoicePttSupported(null), false);

  const states: VoicePttState[] = [];
  const controller = createVoicePttController({
    target: emptyHost,
    onStateChange: (next) => states.push(next),
  });

  assert.equal(controller.isSupported(), false);
  assert.equal(controller.getState().status, 'idle');
  assert.equal(controller.start(), false);
  assert.equal(controller.getState().status, 'unsupported');
  assert.equal(controller.getState().errorCode, 'unsupported');
  assert.equal(states.at(-1)?.status, 'unsupported');

  controller.resetError();
  assert.equal(controller.getState().status, 'idle');
  assert.equal(controller.getState().errorCode, null);
});

test('permission denied and runtime recognition errors degrade structurally without throwing', () => {
  resetMocks();
  const host: SpeechRecognitionHost = { SpeechRecognition: MockSpeechRecognition };
  const committed: string[] = [];
  const controller = createVoicePttController({
    target: host,
    onCommitDraft: (text) => committed.push(text),
  });

  // Case 1: browser emits not-allowed
  assert.equal(controller.start(), true);
  let recognition = MockSpeechRecognition.instances.at(-1)!;
  recognition.emitError('not-allowed', 'User denied microphone');
  recognition.emitEnd();
  assert.equal(controller.getState().status, 'permission_denied');
  assert.equal(controller.getState().errorCode, 'permission_denied');
  assert.deepEqual(committed, []);

  // Case 2: audio-capture error -> no_microphone
  assert.equal(controller.start(), true);
  recognition = MockSpeechRecognition.instances.at(-1)!;
  recognition.emitError('audio-capture');
  assert.equal(controller.getState().status, 'error');
  assert.equal(controller.getState().errorCode, 'no_microphone');

  // Case 3: start() throws NotAllowedError
  const deniedErr = new Error('Permission denied');
  deniedErr.name = 'NotAllowedError';
  MockSpeechRecognition.throwOnStart = deniedErr;
  assert.equal(controller.start(), false);
  assert.equal(controller.getState().status, 'permission_denied');
  assert.equal(controller.getState().errorCode, 'permission_denied');

  // Case 4: constructor throws
  MockSpeechRecognition.throwOnStart = null;
  MockSpeechRecognition.throwOnConstruct = new Error('WebView2 unavailable');
  assert.equal(controller.start(), false);
  assert.equal(controller.getState().status, 'error');
  assert.equal(controller.getState().errorCode, 'start_failed');
});

test('mergeVoiceTranscriptIntoDraft handles English, CJK, whitespace, and punctuation cleanly', () => {
  assert.equal(mergeVoiceTranscriptIntoDraft('', 'hello world'), 'hello world');
  assert.equal(mergeVoiceTranscriptIntoDraft('hello', 'world'), 'hello world');
  assert.equal(mergeVoiceTranscriptIntoDraft('hello ', 'world'), 'hello world');
  assert.equal(mergeVoiceTranscriptIntoDraft('hello', ', world'), 'hello, world');
  assert.equal(mergeVoiceTranscriptIntoDraft('你好', '世界'), '你好世界');
  assert.equal(mergeVoiceTranscriptIntoDraft('已有草稿', '   '), '已有草稿');

  // Pure reducer sanity for unsupported start and reset_error
  const unsupportedInit = createInitialVoicePttState(false);
  const afterStart = reduceVoicePttState(unsupportedInit, { type: 'start' });
  assert.equal(afterStart.status, 'unsupported');
  assert.equal(reduceVoicePttState(afterStart, { type: 'reset_error' }).status, 'idle');
});

test('ComposerVoiceTrigger and ComposerVoiceBanner render localized states cleanly', () => {
  setLocale('zh-CN');
  const listeningState: VoicePttState = {
    status: 'listening',
    supported: true,
    interimTranscript: '测试草稿',
    finalTranscript: '',
    errorCode: null,
    errorDetail: null,
    cancelled: false,
  };
  const bannerZh = renderToStaticMarkup(
    createElement(ComposerVoiceBanner, {
      state: listeningState,
      onAbort: () => {},
      onDismissError: () => {},
    }),
  );
  assert.match(bannerZh, /composer-voice-banner--listening/);
  assert.match(bannerZh, /正在聆听/);
  assert.match(bannerZh, /测试草稿/);
  assert.match(bannerZh, /取消语音输入/);

  setLocale('en-US');
  const deniedState: VoicePttState = {
    status: 'permission_denied',
    supported: true,
    interimTranscript: '',
    finalTranscript: '',
    errorCode: 'permission_denied',
    errorDetail: null,
    cancelled: false,
  };
  const bannerEn = renderToStaticMarkup(
    createElement(ComposerVoiceBanner, {
      state: deniedState,
      onAbort: () => {},
      onDismissError: () => {},
    }),
  );
  assert.match(bannerEn, /composer-voice-banner--degraded/);
  assert.match(bannerEn, /data-voice-status="permission_denied"/);
  assert.match(bannerEn, /permission was denied/i);

  const triggerUnsupported = renderToStaticMarkup(
    createElement(ComposerVoiceTrigger, {
      state: createInitialVoicePttState(false),
      disabled: false,
      onStart: () => false,
      onStop: () => {},
      onAbort: () => {},
    }),
  );
  assert.match(triggerUnsupported, /composer-voice-trigger--unsupported/);
  assert.match(triggerUnsupported, /data-voice-supported="false"/);
});

test('36-voice-ptt.css uses zero color literals, only defined theme.css tokens, and lazy import guard', () => {
  const stylesRoot = path.resolve(here, '../src/styles');
  const themeCss = fs.readFileSync(path.join(stylesRoot, 'theme.css'), 'utf8');
  const voiceCssPath = path.join(stylesRoot, 'components/36-voice-ptt.css');
  const voiceCss = fs.readFileSync(voiceCssPath, 'utf8');

  const lineCount = voiceCss.split(/\r?\n/).length;
  assert.ok(lineCount <= 800, `36-voice-ptt.css must be <= 800 lines (got ${lineCount})`);

  const clean = voiceCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, '36-voice-ptt.css must have zero #hex literals');
  assert.equal(
    /\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean),
    false,
    '36-voice-ptt.css must have zero rgb()/rgba()/hsl()/hsla() literals',
  );

  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const extractDefs = (block: string) =>
    new Set([...block.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]));
  const rootVars = extractDefs(darkBlock);

  const usedVars = [
    ...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1])),
  ];
  assert.ok(usedVars.length > 0, '36-voice-ptt.css should style via theme.css variables');
  for (const token of usedVars) {
    assert.ok(rootVars.has(token), `theme.css :root must define ${token}`);
  }

  const componentSrc = fs.readFileSync(
    path.resolve(here, '../src/components/composer/ComposerVoicePtt.tsx'),
    'utf8',
  );
  assert.match(componentSrc, /import\.meta[\s\S]*\.env/);
  assert.match(componentSrc, /36-voice-ptt\.css/);
});
