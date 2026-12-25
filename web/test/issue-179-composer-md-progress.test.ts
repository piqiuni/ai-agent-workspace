import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });
import {
  applyCodeBlockFormat,
  applyInlineFormat,
  applyMarkdownNewline,
  applyTabIndent,
} from '../src/lib/composerMarkdownEdit';
import {
  beginOptimisticSend,
  cancelOptimisticSend,
  markOptimisticSendStreaming,
  resetOptimisticSendStoreForTests,
  resolveOptimisticDisplayState,
  SEND_ACTIVITY_EVENT,
} from '../src/lib/optimisticSend';
import { TranscriptStore } from '../src/lib/transcriptStore';
import { setLocale } from '../src/i18n/store';
import { TranscriptItem } from '../src/components/TranscriptItem';
import { OptimisticProgressBanner } from '../src/components/composer/OptimisticSendCard';
import { ComposerCodeBlockButton } from '../src/components/composer/ComposerMarkdownTools';
import { AgentSpeedPill } from '../src/components/AgentSpeedPill';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('ordered list continuation, renumbering, nested skipping, and empty reset', () => {
  const first = applyMarkdownNewline({
    text: '1. first',
    selectionStart: '1. first'.length,
    selectionEnd: '1. first'.length,
  });
  assert.deepEqual(first, {
    text: '1. first\n2. ',
    selectionStart: '1. first\n2. '.length,
    selectionEnd: '1. first\n2. '.length,
  });

  const multiInput = '1. alpha\n   - nested\n2. beta\n3. gamma';
  const caretAfterAlpha = '1. alpha'.length;
  const renumbered = applyMarkdownNewline({
    text: multiInput,
    selectionStart: caretAfterAlpha,
    selectionEnd: caretAfterAlpha,
  });
  assert.equal(renumbered?.text, '1. alpha\n2. \n   - nested\n3. beta\n4. gamma');
  assert.equal(renumbered?.selectionStart, '1. alpha\n2. '.length);

  const clearedOrdered = applyMarkdownNewline({
    text: '1. alpha\n2. ',
    selectionStart: '1. alpha\n2. '.length,
    selectionEnd: '1. alpha\n2. '.length,
  });
  assert.deepEqual(clearedOrdered, {
    text: '1. alpha\n',
    selectionStart: '1. alpha\n'.length,
    selectionEnd: '1. alpha\n'.length,
  });
});

test('unordered list continuation, empty reset, and lone code fence closure', () => {
  const bullet = applyMarkdownNewline({
    text: '  * item',
    selectionStart: 8,
    selectionEnd: 8,
  });
  assert.deepEqual(bullet, {
    text: '  * item\n  * ',
    selectionStart: 13,
    selectionEnd: 13,
  });

  const clearedBullet = applyMarkdownNewline({
    text: '- ',
    selectionStart: 2,
    selectionEnd: 2,
  });
  assert.deepEqual(clearedBullet, {
    text: '',
    selectionStart: 0,
    selectionEnd: 0,
  });

  const openFence = applyMarkdownNewline({
    text: '```',
    selectionStart: 3,
    selectionEnd: 3,
  });
  assert.deepEqual(openFence, {
    text: '```\n\n```',
    selectionStart: 4,
    selectionEnd: 4,
  });

  // Closing an already-open code block must NOT insert a third fence.
  const closingFence = applyMarkdownNewline({
    text: '```\ncode\n```',
    selectionStart: 12,
    selectionEnd: 12,
  });
  assert.equal(closingFence, null);
});

test('Tab and Shift+Tab indent/outdent single and multi-line selections cleanly', () => {
  const indentedLine = applyTabIndent(
    { text: 'hello world', selectionStart: 6, selectionEnd: 6 },
    false,
  );
  assert.deepEqual(indentedLine, {
    text: '  hello world',
    selectionStart: 8,
    selectionEnd: 8,
  });

  const multiText = 'alpha\nbeta\ngamma';
  const indentedMulti = applyTabIndent(
    { text: multiText, selectionStart: 2, selectionEnd: 14 },
    false,
  );
  assert.equal(indentedMulti.text, '  alpha\n  beta\n  gamma');
  assert.equal(indentedMulti.selectionStart, 4);
  assert.equal(indentedMulti.selectionEnd, 20);

  const outdentedMulti = applyTabIndent(indentedMulti, true);
  assert.equal(outdentedMulti.text, multiText);
  assert.equal(outdentedMulti.selectionStart, 2);
  assert.equal(outdentedMulti.selectionEnd, 14);
});

test('inline shortcuts and fenced code block formatting wrap or place cursor cleanly', () => {
  const bold = applyInlineFormat(
    { text: 'say hello', selectionStart: 4, selectionEnd: 9 },
    '**',
  );
  assert.deepEqual(bold, { text: 'say **hello**', selectionStart: 6, selectionEnd: 11 });

  const toggledBold = applyInlineFormat(bold, '**');
  assert.deepEqual(toggledBold, { text: 'say hello', selectionStart: 4, selectionEnd: 9 });

  const emptyItalic = applyInlineFormat({ text: 'a', selectionStart: 1, selectionEnd: 1 }, '*');
  assert.deepEqual(emptyItalic, { text: 'a**', selectionStart: 2, selectionEnd: 2 });

  const emptyCode = applyInlineFormat({ text: '', selectionStart: 0, selectionEnd: 0 }, '`');
  assert.deepEqual(emptyCode, { text: '``', selectionStart: 1, selectionEnd: 1 });

  const blockEmpty = applyCodeBlockFormat({ text: '', selectionStart: 0, selectionEnd: 0 });
  assert.deepEqual(blockEmpty, { text: '```\n\n```', selectionStart: 4, selectionEnd: 4 });

  const blockWrap = applyCodeBlockFormat({
    text: 'const x = 1;',
    selectionStart: 0,
    selectionEnd: 12,
  });
  assert.deepEqual(blockWrap, {
    text: '```\nconst x = 1;\n```',
    selectionStart: 4,
    selectionEnd: 16,
  });
});

test('optimistic send lifecycle avoids blank gap and clears once assistant/terminal arrives', () => {
  resetOptimisticSendStoreForTests();
  const events: boolean[] = [];
  const listener = (ev: Event) => {
    events.push(Boolean((ev as CustomEvent<{ active?: boolean }>).detail?.active));
  };
  if (typeof window !== 'undefined') window.addEventListener(SEND_ACTIVITY_EVENT, listener);

  try {
    const id = beginOptimisticSend({
      hostId: 'h1',
      sessionId: 's1',
      text: 'Please analyze',
      startedAt: Date.now(),
    });
    const store = new TranscriptStore();

    // 1. Before SSE creates the turn: render both optimistic user message + sending spinner.
    const preTurn = resolveOptimisticDisplayState(
      {
        id,
        hostId: 'h1',
        sessionId: 's1',
        text: 'Please analyze',
        startedAt: Date.now(),
        baselineTurnCount: 0,
        baselineTailTurnId: null,
        phase: 'sending',
      },
      store.getStructure(),
      store,
    );
    assert.equal(preTurn?.showUserMessage, true);
    assert.equal(preTurn?.phase, 'sending');

    // 2. SSE creates running turn with only the real user message: keep spinner, hide duplicate user bubble.
    store.applyTurn({
      id: 'turn-1',
      status: 'running',
      startedAt: Date.now(),
      items: [{ id: 'u1', type: 'userMessage', text: 'Please analyze', media: [] }],
    });
    markOptimisticSendStreaming(id);
    const waitingAi = resolveOptimisticDisplayState(
      {
        id,
        hostId: 'h1',
        sessionId: 's1',
        text: 'Please analyze',
        startedAt: Date.now(),
        baselineTurnCount: 0,
        baselineTailTurnId: null,
        phase: 'streaming',
      },
      store.getStructure(),
      store,
    );
    assert.equal(waitingAi?.showUserMessage, false);
    assert.equal(waitingAi?.phase, 'streaming');

    // 3. Assistant response begins streaming: optimistic card clears automatically.
    store.upsertItem('turn-1', { id: 'a1', type: 'agentMessage', text: 'Working on it...', media: [] });
    const handedOver = resolveOptimisticDisplayState(
      {
        id,
        hostId: 'h1',
        sessionId: 's1',
        text: 'Please analyze',
        startedAt: Date.now(),
        baselineTurnCount: 0,
        baselineTailTurnId: null,
        phase: 'streaming',
      },
      store.getStructure(),
      store,
    );
    assert.equal(handedOver, null);

    cancelOptimisticSend(id);
  } finally {
    if (typeof window !== 'undefined') window.removeEventListener(SEND_ACTIVITY_EVENT, listener);
    resetOptimisticSendStoreForTests();
  }
});

test('user message Copy/Edit buttons, optimistic spinner banner, and generating speed pill render cleanly', () => {
  setLocale('zh-CN');
  const store = new TranscriptStore();
  store.applyTurn({
    id: 'turn-user-1',
    status: 'completed',
    items: [{ id: 'item-u1', type: 'userMessage', text: 'Copy or edit me', media: [] }],
  });

  const userHtml = renderToStaticMarkup(
    createElement(TranscriptItem, { id: 'item-u1', store }),
  );
  assert.match(userHtml, /data-testid="user-msg-copy"/);
  assert.match(userHtml, /data-testid="user-msg-edit"/);

  const progressHtml = renderToStaticMarkup(
    createElement(OptimisticProgressBanner, { phase: 'sending', startedAt: Date.now() }),
  );
  assert.match(progressHtml, /data-testid="optimistic-send-progress"/);
  assert.match(progressHtml, /正在发送/);
  assert.match(progressHtml, /0s/);

  const generatingPillHtml = renderToStaticMarkup(
    createElement(AgentSpeedPill, {
      autoLoad: false,
      initialSpeed: {
        generatedAt: Date.now(),
        activeConcurrency: 1,
        currentTps: 0,
        peakTps60s: 0,
        avgTps60s: 0,
        outputTokens60s: 0,
        totalTokens60s: 0,
        slowdownDetected: false,
        slowdownReason: null,
        sparkline: [],
        byHost: [],
        activeSessions: [],
      },
    }),
  );
  assert.match(generatingPillHtml, /data-speed-active="true"/);
  assert.match(generatingPillHtml, /1 并发 · 思考\/执行中/);

  const codeBtnHtml = renderToStaticMarkup(
    createElement(ComposerCodeBlockButton, { onClick: () => {} }),
  );
  assert.match(codeBtnHtml, /data-testid="composer-insert-codeblock"/);
  assert.match(codeBtnHtml, /aria-label="插入代码块"/);
  assert.match(codeBtnHtml, /title="插入代码块（Ctrl\+Shift\+C）"/);
  assert.match(codeBtnHtml, /<svg\b/);
  assert.doesNotMatch(codeBtnHtml, /&lt;\/&gt;|<\/>/);
});

test('Composer stays <= 640 lines, composerMarkdownEdit <= 260 lines, and CSS contains zero literal colors', () => {
  const composerLines = fs
    .readFileSync(path.join(repoRoot, 'web', 'src', 'components', 'Composer.tsx'), 'utf8')
    .split('\n').length;
  assert.ok(composerLines <= 640, `Composer.tsx must be <= 640 lines (got ${composerLines})`);

  const mdLines = fs
    .readFileSync(path.join(repoRoot, 'web', 'src', 'lib', 'composerMarkdownEdit.ts'), 'utf8')
    .split('\n').length;
  assert.ok(mdLines <= 260, `composerMarkdownEdit.ts must be <= 260 lines (got ${mdLines})`);

  const css = fs.readFileSync(
    path.join(repoRoot, 'web', 'src', 'styles', 'components', '57-composer-md-progress.css'),
    'utf8',
  );
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false);
  assert.equal(/(?:rgba?|hsla?)\s*\(/i.test(css), false);
  assert.equal(/transition\s*:[^;]*(?:color|background|border)/i.test(css), false);
});
