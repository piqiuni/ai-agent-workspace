import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fileURLToPath } from 'node:url';
import { setLocale } from '../src/i18n/store';
import { DEFAULT_VOICE_DUPLEX_SETTINGS } from '../src/lib/voiceDuplexStore';
import {
  attachWindowSafetyListeners,
  computeRmsEnergy,
  createInitialVadState,
  createVadStateMachine,
} from '../src/lib/voiceVad';

Object.assign(globalThis, { React });
const { QuickWindowDuplexVoice } = await import(
  '../src/components/composer/QuickWindowDuplexVoice'
);
const { VoiceDuplexSettingsSection } = await import(
  '../src/views/settings/VoiceDuplexSettingsSection'
);

const here = path.dirname(fileURLToPath(import.meta.url));

test('computeRmsEnergy handles silence, constant energy, and non-finite samples', () => {
  assert.equal(computeRmsEnergy([]), 0);
  assert.equal(computeRmsEnergy([0, 0, 0, 0]), 0);
  const rms = computeRmsEnergy([0.5, -0.5, 0.5, -0.5]);
  assert.ok(Math.abs(rms - 0.5) < 1e-6);
  const safeRms = computeRmsEnergy([Number.NaN, 0.4, -0.4, Number.POSITIVE_INFINITY]);
  assert.ok(Number.isFinite(safeRms));
});

test('VAD state machine transitions from speech to silence auto-commit and ignores brief noise', () => {
  const vad = createVadStateMachine({
    threshold: 0.05,
    silenceMs: 600,
    minSpeechMs: 180,
    maxTurnDurationMs: 5_000,
    maxTurnsPerSession: 2,
  });

  assert.equal(vad.getState().status, 'idle');
  assert.equal(vad.getState().micActive, false);

  const started = vad.step({ type: 'start', nowMs: 0 });
  assert.equal(started.state.status, 'listening');
  assert.equal(started.state.micActive, true);
  assert.deepEqual(started.actions, [{ type: 'start_recording' }]);

  // Brief click below minSpeechMs must NOT commit a turn and must discard buffered audio
  vad.step({ type: 'audio_frame', rms: 0.2, nowMs: 60 });
  vad.step({ type: 'audio_frame', rms: 0.01, nowMs: 120 });
  const afterNoise = vad.step({ type: 'audio_frame', rms: 0.01, nowMs: 800 });
  assert.equal(afterNoise.state.status, 'listening');
  assert.equal(afterNoise.state.turnsCommitted, 0);
  assert.deepEqual(afterNoise.actions, [{ type: 'discard_utterance' }]);

  // Real speech followed by silence commits once
  vad.step({ type: 'audio_frame', rms: 0.2, nowMs: 1_000 });
  vad.step({ type: 'audio_frame', rms: 0.2, nowMs: 1_120 });
  vad.step({ type: 'audio_frame', rms: 0.2, nowMs: 1_260 });
  assert.equal(vad.getState().status, 'speech');

  vad.step({ type: 'audio_frame', rms: 0.01, nowMs: 1_500 });
  const committed = vad.step({ type: 'audio_frame', rms: 0.01, nowMs: 1_900 });
  assert.equal(committed.state.status, 'committing');
  assert.equal(committed.state.turnsCommitted, 1);
  assert.deepEqual(committed.actions, [{ type: 'commit_turn', reason: 'silence' }]);

  const resumed = vad.step({ type: 'commit_done', nowMs: 2_000 });
  assert.equal(resumed.state.status, 'listening');
  assert.deepEqual(resumed.actions, [{ type: 'start_recording' }]);

  // Second turn hits maxTurnDurationMs and then maxTurnsPerSession
  vad.step({ type: 'audio_frame', rms: 0.2, nowMs: 2_100 });
  const capped = vad.step({ type: 'audio_frame', rms: 0.2, nowMs: 7_200 });
  assert.deepEqual(capped.actions, [{ type: 'commit_turn', reason: 'max_turn_cap' }]);
  const maxTurnStopped = vad.step({ type: 'commit_done', nowMs: 7_300 });
  assert.equal(maxTurnStopped.state.status, 'stopped');
  assert.equal(maxTurnStopped.state.micActive, false);
  assert.equal(maxTurnStopped.state.stopReason, 'max_turns');
});

test('VAD barge-in cancels TTS after consecutive loud frames and ignores single spike', () => {
  const vad = createVadStateMachine({
    threshold: 0.05,
    bargeInEnabled: true,
    bargeInThresholdMultiplier: 1.5,
    bargeInFrames: 2,
  });

  vad.step({ type: 'start', nowMs: 0 });
  vad.step({ type: 'tts_start', nowMs: 100 });
  assert.equal(vad.getState().status, 'speaking');
  assert.equal(vad.getState().ttsActive, true);

  // First loud frame waits for confirmation frame
  const spike1 = vad.step({ type: 'audio_frame', rms: 0.12, nowMs: 160 });
  assert.equal(spike1.state.status, 'speaking');
  assert.deepEqual(spike1.actions, []);

  // Quiet frame resets consecutive barge-in counter
  vad.step({ type: 'audio_frame', rms: 0.01, nowMs: 220 });
  assert.equal(vad.getState().consecutiveBargeInFrames, 0);

  // Two consecutive loud frames trigger barge-in cancel
  vad.step({ type: 'audio_frame', rms: 0.12, nowMs: 280 });
  const barge = vad.step({ type: 'audio_frame', rms: 0.15, nowMs: 340 });
  assert.equal(barge.state.status, 'speech');
  assert.equal(barge.state.ttsActive, false);
  assert.deepEqual(barge.actions, [
    { type: 'cancel_tts', reason: 'barge_in' },
    { type: 'start_recording' },
  ]);

  // Manual barge-in cancels TTS immediately
  vad.step({ type: 'tts_start', nowMs: 400 });
  const manual = vad.step({ type: 'barge_in', nowMs: 450 });
  assert.equal(manual.state.status, 'listening');
  assert.deepEqual(manual.actions, [
    { type: 'cancel_tts', reason: 'manual_barge_in' },
    { type: 'start_recording' },
  ]);
});

test('VAD enforces idle timeout, max session cap, and focus-loss/hidden auto-stop', () => {
  const vad = createVadStateMachine({
    idleAutoStopMs: 10_000,
    maxSessionDurationMs: 25_000,
  });

  vad.step({ type: 'start', nowMs: 0 });
  const idleStop = vad.step({ type: 'tick', nowMs: 10_500 });
  assert.equal(idleStop.state.status, 'stopped');
  assert.equal(idleStop.state.micActive, false);
  assert.equal(idleStop.state.stopReason, 'idle_timeout');

  // Re-arm and hit focus-loss blur while TTS is speaking
  vad.step({ type: 'start', nowMs: 20_000 });
  vad.step({ type: 'tts_start', nowMs: 21_000 });
  const blurStop = vad.step({ type: 'stop', reason: 'blur', nowMs: 22_000 });
  assert.equal(blurStop.state.status, 'stopped');
  assert.equal(blurStop.state.micActive, false);
  assert.equal(blurStop.state.ttsActive, false);
  assert.equal(blurStop.state.stopReason, 'blur');
  assert.deepEqual(blurStop.actions, [
    { type: 'cancel_tts', reason: 'stop' },
    { type: 'stop_mic', reason: 'blur' },
  ]);

  // attachWindowSafetyListeners triggers blur/hidden/pagehide cleanly
  const winListeners = new Map<string, () => void>();
  const docListeners = new Map<string, () => void>();
  const reasons: string[] = [];
  const docMock = {
    hidden: false,
    visibilityState: 'visible',
    addEventListener: (type: string, fn: () => void) => docListeners.set(type, fn),
    removeEventListener: (type: string) => docListeners.delete(type),
  };
  const winMock = {
    addEventListener: (type: string, fn: () => void) => winListeners.set(type, fn),
    removeEventListener: (type: string) => winListeners.delete(type),
  };
  const detach = attachWindowSafetyListeners(winMock, docMock, (r) => reasons.push(r));
  winListeners.get('blur')?.();
  docMock.hidden = true;
  docListeners.get('visibilitychange')?.();
  winListeners.get('pagehide')?.();
  assert.deepEqual(reasons, ['blur', 'hidden', 'pagehide']);
  detach();
  assert.equal(winListeners.size, 0);
  assert.equal(docListeners.size, 0);
});

test('QuickWindowDuplexVoice & VoiceDuplexSettingsSection default OFF and show no-auto-approve notice', () => {
  assert.equal(DEFAULT_VOICE_DUPLEX_SETTINGS.enabled, false);
  assert.equal(DEFAULT_VOICE_DUPLEX_SETTINGS.autoSendEnabled, false);
  assert.equal(DEFAULT_VOICE_DUPLEX_SETTINGS.ttsEnabled, false);
  assert.equal(DEFAULT_VOICE_DUPLEX_SETTINGS.voiceAutoApproveAllowed, false);

  const hidden = renderToStaticMarkup(
    createElement(QuickWindowDuplexVoice, {
      settings: DEFAULT_VOICE_DUPLEX_SETTINGS,
      vadState: createInitialVadState(),
      disabled: false,
      onToggle: () => {},
      onInterruptTts: () => {},
    }),
  );
  assert.equal(hidden, '');

  setLocale('en-US');
  const speakingHtml = renderToStaticMarkup(
    createElement(QuickWindowDuplexVoice, {
      settings: { ...DEFAULT_VOICE_DUPLEX_SETTINGS, enabled: true, ttsEnabled: true },
      vadState: {
        ...createInitialVadState(),
        status: 'speaking',
        micActive: true,
        ttsActive: true,
        turnsCommitted: 2,
      },
      disabled: false,
      onToggle: () => {},
      onInterruptTts: () => {},
    }),
  );
  assert.match(speakingHtml, /data-duplex-status="speaking"/);
  assert.match(speakingHtml, /data-duplex-auto-approve="false"/);
  assert.match(speakingHtml, /data-duplex-interrupt="true"/);
  assert.match(speakingHtml, /data-duplex-no-auto-approve="true"/);
  assert.match(speakingHtml, /2\/30 turns/);

  const blurStoppedHtml = renderToStaticMarkup(
    createElement(QuickWindowDuplexVoice, {
      settings: { ...DEFAULT_VOICE_DUPLEX_SETTINGS, enabled: true },
      vadState: {
        ...createInitialVadState(),
        status: 'stopped',
        micActive: false,
        stopReason: 'blur',
      },
      disabled: false,
      onToggle: () => {},
      onInterruptTts: () => {},
    }),
  );
  assert.match(blurStoppedHtml, /data-duplex-stop-reason="blur"/);

  // Stop button stays enabled while micActive even if disabled=true
  const activeWhileDisabledHtml = renderToStaticMarkup(
    createElement(QuickWindowDuplexVoice, {
      settings: { ...DEFAULT_VOICE_DUPLEX_SETTINGS, enabled: true },
      vadState: {
        ...createInitialVadState(),
        status: 'listening',
        micActive: true,
      },
      disabled: true,
      onToggle: () => {},
      onInterruptTts: () => {},
    }),
  );
  const toggleBtnMatch = activeWhileDisabledHtml.match(/<button[^>]*data-duplex-toggle="true"[^>]*>/);
  assert.ok(toggleBtnMatch, 'toggle button should render');
  assert.equal(/\bdisabled\b/.test(toggleBtnMatch[0]!), false, 'stop button must stay clickable while micActive');

  setLocale('zh-CN');
  const settingsHtml = renderToStaticMarkup(
    createElement(VoiceDuplexSettingsSection, {
      autoLoad: false,
      initialSettings: {
        ...DEFAULT_VOICE_DUPLEX_SETTINGS,
        ttsBackend: 'openai-compatible',
        ttsApiKeyConfigured: true,
        ttsApiKeyHint: '••••4321',
      },
    }),
  );
  assert.match(settingsHtml, /data-settings-section="voice-duplex"/);
  assert.match(settingsHtml, /data-voice-duplex-toggle="true"/);
  assert.match(settingsHtml, /data-duplex-no-auto-approve="true"/);
  assert.match(settingsHtml, /••••4321/);
  assert.match(settingsHtml, /AES-256-GCM/);
});

test('QuickComposeView stays <= 800 lines, keeps duplex alive during sending, and voice CSS stays token-compliant', () => {
  const qwSrc = fs.readFileSync(path.resolve(here, '../src/views/QuickComposeView.tsx'), 'utf8');
  assert.ok(qwSrc.split(/\r?\n/).length <= 800);
  const duplexCall = qwSrc.match(/useQuickWindowDuplexVoice\(\{[\s\S]*?\}\);/);
  assert.ok(duplexCall, 'QuickComposeView should wire useQuickWindowDuplexVoice');
  assert.equal(/activeTab\.sending/.test(duplexCall[0]!), false, 'duplex disabled must not depend on activeTab.sending');

  const cssPath = path.resolve(here, '../src/styles/components/70-w20-voice-settings.css');
  const raw = fs.readFileSync(cssPath, 'utf8');
  assert.ok(raw.split(/\r?\n/).length <= 800);
  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, 'no hex literals');
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, 'no rgb/hsl literals');
});
