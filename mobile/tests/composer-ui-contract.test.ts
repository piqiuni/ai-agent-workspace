import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { composerNotices } from '../src/features/composer/composerMessages';
import {
  COMPOSER_KEYBOARD_CONTRACT,
  keyboardBehaviorFor,
  keyboardDismissModeFor,
  resolveComposerGeometry,
} from '../src/features/composer/keyboardContract';
import {
  INITIAL_COMPOSER_STATE,
  type ComposerState,
} from '../src/features/composer/types';
import { copyFor } from '../src/i18n/copy';
import { makeSnapshot } from './composer-test-helpers';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(testDir, '..');

function source(relativePath: string): string {
  return fs.readFileSync(path.join(mobileRoot, relativePath), 'utf8');
}

function lineCount(relativePath: string): number {
  const content = source(relativePath).replace(/\r\n/g, '\n');
  const trimmed = content.endsWith('\n') ? content.slice(0, -1) : content;
  return trimmed.split('\n').length;
}

test('keyboard contract avoids overlap across phone viewports and safe area insets', () => {
  assert.equal(keyboardBehaviorFor('ios'), 'padding');
  assert.equal(keyboardBehaviorFor('android'), 'height');
  assert.equal(keyboardBehaviorFor('web'), undefined);
  assert.equal(keyboardDismissModeFor('ios'), 'interactive');
  assert.equal(keyboardDismissModeFor('android'), 'on-drag');
  assert.deepEqual([...COMPOSER_KEYBOARD_CONTRACT.safeAreaEdges], ['bottom']);
  assert.equal(COMPOSER_KEYBOARD_CONTRACT.keyboardShouldPersistTaps, 'handled');
  assert.ok(COMPOSER_KEYBOARD_CONTRACT.minTouchTarget >= 44);
  assert.ok(COMPOSER_KEYBOARD_CONTRACT.inputMinHeight >= 44);
  assert.ok(COMPOSER_KEYBOARD_CONTRACT.inputMaxHeight <= 160);

  const phones = [
    { name: 'small iOS', viewportHeight: 568, keyboardHeight: 216, composerHeight: 196 },
    { name: 'iPhone SE', viewportHeight: 667, keyboardHeight: 216, composerHeight: 196 },
    { name: 'iPhone Pro', viewportHeight: 852, keyboardHeight: 336, composerHeight: 220 },
    { name: 'Android compact', viewportHeight: 640, keyboardHeight: 280, composerHeight: 200 },
    { name: 'Android tall', viewportHeight: 915, keyboardHeight: 300, composerHeight: 220 },
  ];
  for (const phone of phones) {
    const geometry = resolveComposerGeometry(phone);
    assert.equal(geometry.occluded, false, `${phone.name} composer must remain visible`);
    assert.equal(geometry.clearsKeyboard, true, `${phone.name} must clear the keyboard`);
    assert.ok(
      geometry.transcriptHeight >= 80,
      `${phone.name} keeps space for the transcript`,
    );
    assert.ok(
      geometry.composerBottom <= geometry.keyboardTop,
      `${phone.name} composition sits above the keyboard`,
    );
  }
  const landscape = resolveComposerGeometry({
    viewportHeight: 375,
    keyboardHeight: 216,
    composerHeight: 196,
  });
  assert.equal(landscape.occluded, false);
  assert.equal(landscape.clearsKeyboard, true);
  assert.equal(landscape.compact, true);
  assert.equal(landscape.scrollable, true);
  assert.ok(landscape.transcriptHeight >= COMPOSER_KEYBOARD_CONTRACT.compactTranscriptMinHeight);
  assert.ok(landscape.composerTop >= 0);
  assert.ok(landscape.composerBottom <= landscape.keyboardTop);

  const extreme = resolveComposerGeometry({
    viewportHeight: 300,
    keyboardHeight: 220,
    composerHeight: 240,
  });
  assert.equal(extreme.occluded, true);
  assert.equal(extreme.clearsKeyboard, false);
  assert.equal(extreme.occluded && extreme.clearsKeyboard, false);
  assert.equal(extreme.compact, false);

  const impossible = resolveComposerGeometry({
    viewportHeight: 180,
    keyboardHeight: 160,
    composerHeight: 196,
  });
  assert.equal(impossible.occluded, true);
  assert.equal(impossible.clearsKeyboard, false);
});

test('English and Chinese composer copy catalogs have identical complete keys', () => {
  const english = copyFor('en');
  const chinese = copyFor('zh');
  assert.deepEqual(Object.keys(english).sort(), Object.keys(chinese).sort());
  for (const section of Object.keys(english) as Array<keyof typeof english>) {
    assert.deepEqual(
      Object.keys(english[section]).sort(),
      Object.keys(chinese[section]).sort(),
      `section ${section} keys must match`,
    );
  }
  for (const [key, value] of Object.entries(english.sessionComposer)) {
    assert.ok(value.trim().length > 0, `en ${key}`);
    assert.ok(chinese.sessionComposer[key as keyof typeof chinese.sessionComposer].trim().length > 0, `zh ${key}`);
  }
  assert.equal(english.sessionComposer.operationOutcomeUnknown.includes('not be retried automatically'), true);
  assert.equal(chinese.sessionComposer.operationOutcomeUnknown.includes('不会自动重试'), true);
  assert.equal(/\bretry\b/i.test(english.sessionComposer.operationOutcomeUnknown), false);
  assert.match(english.sessionComposer.offlineDraft, /memory only/i);
  assert.equal(/\bdevice\b|\bpersistent\b/i.test(english.sessionComposer.offlineDraft), false);
  assert.match(chinese.sessionComposer.offlineDraft, /内存/);
  assert.equal(/设备|持久/.test(chinese.sessionComposer.offlineDraft), false);
  assert.match(english.sessionComposer.voiceCancelTranscription, /transcription/i);
  assert.match(chinese.sessionComposer.voiceCancelTranscription, /转写/);
  assert.equal(/interrupt/i.test(english.sessionComposer.cancelNotAllowed), false);
  assert.equal(/打断/.test(chinese.sessionComposer.cancelNotAllowed), false);
});

test('composer notices keep failure and unknown states visible without offering automatic retry', () => {
  const copy = copyFor('en');
  const base: ComposerState = {
    ...INITIAL_COMPOSER_STATE,
    phase: 'ready',
    snapshot: makeSnapshot({ sessionState: 'idle' }),
    draft: 'kept draft',
  };
  const rejected = composerNotices(copy, {
    ...base,
    operation: {
      kind: 'send',
      operationId: 'op-rejected',
      state: 'rejected',
      errorCode: 'send_rejected',
    },
  });
  assert.equal(
    rejected.some((notice) => notice.text === copy.sessionComposer.sendRejected),
    true,
  );
  assert.equal(
    rejected.some((notice) => /retry/i.test(notice.text) && !/will not be retried/i.test(notice.text)),
    false,
  );

  const unknown = composerNotices(copy, {
    ...base,
    operation: {
      kind: 'send',
      operationId: 'op-unknown',
      state: 'outcome_unknown',
      errorCode: 'operation_outcome_unknown',
    },
    unknownOperationIds: ['op-unknown'],
    errorCode: 'operation_outcome_unknown',
  });
  assert.equal(
    unknown.some((notice) => notice.text === copy.sessionComposer.operationOutcomeUnknown),
    true,
  );
  assert.equal(
    unknown.some((notice) => notice.text.toLowerCase().startsWith('retry')),
    false,
  );

  const offline = composerNotices(copy, {
    ...base,
    phase: 'offline',
    errorCode: 'offline_no_queue',
  });
  assert.equal(
    offline.some((notice) => notice.text === copy.sessionComposer.offlineDraft),
    true,
  );
  assert.equal(offline.length, 1);

  const invalidDraft = composerNotices(copy, {
    ...base,
    errorCode: 'draft_invalid',
  });
  assert.equal(
    invalidDraft.some((notice) => notice.text === copy.sessionComposer.draftInvalid),
    true,
  );
});

test('composer UI wiring enforces keyboard avoidance, safe area, and composer controller usage', () => {
  const frame = source('src/features/composer/ComposerKeyboardFrame.tsx');
  const panel = source('src/features/composer/ComposerPanel.tsx');
  const session = source('app/session/[sessionId].tsx');
  const common = source('src/components/common.tsx');

  assert.match(frame, /<KeyboardAvoidingView/);
  assert.match(frame, /behavior=\{keyboardBehaviorFor\(Platform\.OS\)\}/);
  assert.match(frame, /keyboardVerticalOffset=\{COMPOSER_KEYBOARD_CONTRACT\.keyboardVerticalOffset\}/);
  assert.match(frame, /\{children\}/);
  assert.match(frame, /\{composer\}/);

  assert.match(panel, /edges=\{COMPOSER_KEYBOARD_CONTRACT\.safeAreaEdges\}/);
  assert.match(panel, /minHeight: COMPOSER_KEYBOARD_CONTRACT\.inputMinHeight/);
  assert.match(panel, /maxHeight: COMPOSER_KEYBOARD_CONTRACT\.inputMaxHeight/);
  assert.match(panel, /<ComposerOptionsSheet/);
  assert.match(panel, /<ComposerAttachmentSheet/);
  assert.match(panel, /onOpenNewTask/);
  assert.match(panel, /<ScrollView/);
  assert.match(panel, /COMPOSER_KEYBOARD_CONTRACT\.compactViewportHeight/);
  assert.match(panel, /disabled=\{state\.phase !== 'ready' \|\| state\.refreshing\}/);
  assert.match(panel, /controller\?\.requestRefresh\(\)/);
  assert.match(panel, /copy\.sessionComposer\.reconnect/);
  assert.match(panel, /copy\.sessionComposer\.retry/);
  assert.match(panel, /copy\.sessionComposer\.voiceCancelTranscription/);
  assert.match(panel, /<Modal/);
  assert.match(panel, /accessibilityViewIsModal/);
  assert.match(panel, /AccessibilityInfo\.setAccessibilityFocus/);
  assert.match(panel, /styles\.confirmBox[\s\S]*?backgroundColor:\s*palette\.surfaceRaised/);
  assert.doesNotMatch(panel, /backgroundColor:\s*palette\.warningSoft/);
  assert.match(common, /accessibilityRole="alert"/);
  assert.match(common, /accessibilityLiveRegion=/);

  assert.match(session, /<ComposerKeyboardFrame/);
  assert.match(session, /<ComposerPanel/);
  assert.match(
    session,
    /keyboardShouldPersistTaps=\{COMPOSER_KEYBOARD_CONTRACT\.keyboardShouldPersistTaps\}/,
  );
  assert.match(session, /keyboardDismissMode=\{keyboardDismissModeFor\(Platform\.OS\)\}/);
});

test('composer source files stay under the 800-line limit', () => {
  const composerDir = path.join(mobileRoot, 'src', 'features', 'composer');
  const files = fs
    .readdirSync(composerDir)
    .filter((name) => /\.(tsx?|mjs)$/.test(name))
    .map((name) => `src/features/composer/${name}`);
  files.push('app/session/[sessionId].tsx');
  for (const file of files) {
    assert.ok(lineCount(file) <= 800, `${file} is ${lineCount(file)} lines`);
  }
});
