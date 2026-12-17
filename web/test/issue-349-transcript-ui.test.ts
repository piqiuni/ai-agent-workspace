import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { setLocale } from '../src/i18n/store';
import type { Turn } from '../src/lib/api';
import { TranscriptStore } from '../src/lib/transcriptStore';
import { loadCss } from './cssStyles';

setLocale('en-US');
Object.assign(globalThis, { React });

const { MediaGallery } = await import('../src/components/transcript/MediaGallery');
const { TurnSection } = await import('../src/components/transcript/TurnSection');
const { TurnFooterBar } = await import('../src/components/transcript/TurnFooterBar');
const { TranscriptItem } = await import('../src/components/TranscriptItem');

test('full transcript keeps message styles, tool summaries and long metrics inside the pane', async () => {
  const store = new TranscriptStore();
  const model = 'extended-model-'.repeat(6);
  const longPath = `packages/${'demo-section/'.repeat(12)}index.ts`;
  store.reset([{
    id: 'turn-density',
    status: 'completed',
    startedAt: 1_800_000_000_000,
    completedAt: 1_800_000_004_000,
    items: [
      { id: 'question', type: 'userMessage', text: 'Compare the two builds and check the test results.' },
      { id: 'tool', type: 'commandExecution', text: '', raw: {
        command: `npm test -- ${longPath}`, exitCode: 0, cwd: longPath, stdout: 'All tests passed.',
      } },
      { id: 'function', type: 'functionCall', text: '', raw: {
        name: 'exec_command', command: 'npm run build', exitCode: 0, stdout: 'Build succeeded.',
      } },
      { id: 'reply', type: 'agentMessage', raw: { model }, text: [
        '## Verification results',
        'Both builds passed. The second build finished **12 seconds faster**.',
        '',
        '| Build | Result | Duration | Errors | Tests | Coverage |',
        '| --- | --- | ---: | ---: | ---: | ---: |',
        '| Main | Passed | 52s | 0 | 178 | 97.5% |',
        '| Preview | Passed | 40s | 0 | 178 | 97.5% |',
        '',
        '```ts',
        `import { build } from "${longPath}";`,
        '```',
      ].join('\n') },
    ],
  }]);
  const turn = store.getStructure()[0]!;
  const html = renderToStaticMarkup(createElement(TurnSection, {
    turnId: turn.id, turnView: turn, itemIds: turn.itemIds, store,
    showActivity: false, isActivityExpanded: true, isToolsCollapsed: false,
    isEagerMediaTurn: false, fallbackUsage: null, onToggleActivity: () => {}, onToggleTools: () => {},
  }));
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
  try {
    const page = await browser.newPage();
    await page.setContent(`<style>${loadCss('theme.css', 'components.css')}</style>
      <main class="transcript-body">${html}</main>`);
    const tool = page.locator('details.tool-usage');
    await tool.locator('summary').press('Enter', { timeout: 3000 });
    assert.equal(await tool.evaluate(node => node.hasAttribute('open')), true);
    await page.locator('details.command summary').press('Enter', { timeout: 3000 });
    for (const [width, pane] of [[1440, 880], [1440, 330], [820, 690], [390, 390]] as const) {
      await page.setViewportSize({ width, height: 960 });
      await page.locator('main').evaluate((node, px) => { node.style.width = `${px}px`; }, pane);
      for (const style of ['cards', 'bubbles', 'flat']) {
        await page.evaluate(value => { document.documentElement.dataset.messageStyle = value; }, style);
        const sizes = await page.locator('.turn').evaluate(node => {
          const bubble = node.querySelector('.user-message')!;
          const text = node.querySelector('.user-content')!;
          const controls = node.querySelector('.user-message__actions')!;
          const table = node.querySelector('.md-table-wrap')!;
          return {
            overflow: node.scrollWidth - node.clientWidth,
            authorInline: controls.getBoundingClientRect().bottom <= text.getBoundingClientRect().top,
            border: getComputedStyle(bubble).borderLeftWidth,
            left: bubble.getBoundingClientRect().left - node.getBoundingClientRect().left,
            right: node.getBoundingClientRect().right - bubble.getBoundingClientRect().right,
            tableOverflow: table.scrollWidth - table.clientWidth,
            footerHeight: node.querySelector('.turn-footer-meta')!.getBoundingClientRect().height,
            tableSize: parseFloat(getComputedStyle(node.querySelector('.md-table td')!).fontSize),
            bodySize: parseFloat(getComputedStyle(node.querySelector('.agent-message .md')!).fontSize),
          };
        });
        assert.ok(sizes.overflow <= 1, `${pane}px ${style} overflowed by ${sizes.overflow}px`);
        assert.equal(sizes.authorInline, true);
        assert.ok(sizes.right < 1);
        assert.ok(style === 'flat' ? sizes.left < 1 : sizes.left >= 8);
        assert.equal(sizes.border, style === 'flat' ? '2px' : '1px');
        assert.ok(sizes.tableSize >= sizes.bodySize * .9);
        if (pane === 880) assert.ok(sizes.footerHeight <= 36, 'Metrics fit beside the actions');
        if (pane <= 390) assert.ok(sizes.tableOverflow > 0);
        if (process.env.TRANSCRIPT_SCREENSHOTS && style === 'cards') {
          await page.locator('main').screenshot({
            path: path.join(process.env.TRANSCRIPT_SCREENSHOTS, `turn-${pane}.png`),
          });
        }
      }
    }
  } finally {
    await browser.close();
  }
});

test('Issue #349: media attachments render as compact preview tiles, not players', () => {
  const html = renderToStaticMarkup(
    createElement(MediaGallery, {
      media: [
        { kind: 'video', url: '/media/follow.mp4', name: 'follow.mp4', bytes: 2048 },
        { kind: 'image', url: '/media/frame.png', name: 'frame.png', bytes: 1024 },
        { kind: 'file', url: '/media/sheet.pdf', name: 'sheet.pdf', bytes: 4096 },
      ],
      onOpen: () => {},
    }),
  );

  assert.match(html, /class="media-gallery media-gallery--compact"/);
  assert.equal((html.match(/class="media-card /g) ?? []).length, 3);
  assert.match(html, /<video[^>]*class="media-video-preview"/);
  assert.doesNotMatch(html, /<video[^>]*controls/);
  assert.match(html, /data-media-kind="video"/);
  assert.match(html, /data-media-kind="image"/);
  assert.match(html, /data-media-kind="file"/);
  assert.match(html, /Preview in panel/);

  const css = loadCss('components/05-transcript.css');
  assert.match(css, /\.media-gallery--compact\s*\{[^}]*overflow-x:\s*auto/s);
  assert.match(css, /\.media-gallery--compact\s*\{[^}]*max-height:\s*132px/s);
  assert.match(css, /\.media-gallery--compact \.media-card\s*\{[^}]*height:\s*124px/s);
});

test('Issue #349: user and agent messages expose stable role and author markers', () => {
  const store = new TranscriptStore();
  store.reset([
    {
      id: 'turn-role',
      status: 'completed',
      startedAt: 1_800_000_000_000,
      completedAt: 1_800_000_001_000,
      items: [
        { id: 'user-role', type: 'userMessage', text: 'Please inspect this.' },
        { id: 'agent-role', type: 'agentMessage', text: 'The inspection is complete.' },
      ],
    },
  ]);

  const userHtml = renderToStaticMarkup(
    createElement(TranscriptItem, { id: 'user-role', store }),
  );
  const agentHtml = renderToStaticMarkup(
    createElement(TranscriptItem, { id: 'agent-role', store }),
  );

  assert.match(userHtml, /data-message-role="user"/);
  assert.match(userHtml, /class="item-author">You</);
  assert.match(agentHtml, /data-message-role="agent"/);
  assert.match(agentHtml, /class="item-author item-author--agent"/);
  assert.match(agentHtml, /Agent reply/);
  assert.match(agentHtml, /class="agent-message__content"/);
});

test('Issue #349: a window boundary never hides conversational messages in a completed turn', () => {
  const completedAt = new Date(2026, 5, 10, 15, 42, 0).getTime();
  const processItems = Array.from({ length: 24 }, (_, index) => ({
    id: `process-${index}`,
    type: 'reasoning',
    text: `Intermediate step ${index}`,
  }));
  const turn: Turn = {
    id: 'turn-window-split',
    status: 'completed',
    startedAt: completedAt - 31_000,
    completedAt,
    items: [
      { id: 'user-window', type: 'userMessage', text: 'Find the answer.' },
      ...processItems,
      {
        id: 'agent-window',
        type: 'agentMessage',
        text: 'The retained final answer.',
        raw: { completedAt, model: 'gpt-6.2-sol' },
      },
    ],
  };
  const store = new TranscriptStore();
  store.reset([turn]);
  const view = store.getStructure()[0]!;

  const html = renderToStaticMarkup(
    createElement(TurnSection, {
      sessionId: 'session-window',
      turnId: view.id,
      turnView: view,
      itemIds: ['user-window', 'process-0'],
      store,
      showActivity: false,
      isActivityExpanded: false,
      isToolsCollapsed: false,
      isEagerMediaTurn: false,
      fallbackUsage: null,
      onToggleActivity: () => {},
      onToggleTools: () => {},
      onForkTurn: () => {},
    }),
  );

  assert.match(html, /Find the answer\./);
  assert.match(html, /The retained final answer\./);
  assert.doesNotMatch(html, /Intermediate step 0/);
  assert.match(html, /data-turn-process-fold="collapsed"/);
  assert.match(html, /data-turn-model="gpt-6\.2-sol"/);
});

test('Issue #349: footer timestamp carries relative, absolute, clock and full ISO evidence', () => {
  const completedAt = new Date(2026, 5, 10, 15, 42, 0).getTime();
  const store = new TranscriptStore();
  store.reset([
    {
      id: 'turn-time',
      status: 'completed',
      startedAt: completedAt - 31_000,
      completedAt,
      items: [
        { id: 'agent-time', type: 'agentMessage', text: 'Done.', raw: { model: 'gpt-6.2-sol' } },
      ],
    },
  ]);
  const turn = store.getStructure()[0]!;
  const html = renderToStaticMarkup(
    createElement(TurnFooterBar, {
      sessionId: 'session-time',
      turn,
      store,
      onForkTurn: () => {},
    }),
  );

  assert.match(html, /<time[^>]*data-turn-time="15:42"/);
  assert.match(html, /dateTime="2026-06-10T[^"]+\.000Z"/);
  assert.match(html, /title="Wednesday, June 10, 2026/);
  assert.match(html, /turn-footer-meta__absolute/);
  assert.match(html, /data-turn-duration="31\.0s"/);
});

test('Issue #349: compact media and footer slots hold geometry at desktop and narrow widths', async () => {
  const mediaHtml = renderToStaticMarkup(
    createElement(MediaGallery, {
      media: [
        { kind: 'video', url: '/media/one.mp4', name: 'one.mp4' },
        { kind: 'image', url: '/media/two.png', name: 'two.png' },
        { kind: 'image', url: '/media/three.png', name: 'three.png' },
      ],
      onOpen: () => {},
    }),
  );
  const store = new TranscriptStore();
  store.reset([
    {
      id: 'empty-footer',
      status: 'running',
      startedAt: null,
      completedAt: null,
      items: [{ id: 'empty-agent', type: 'agentMessage', text: '' }],
    },
  ]);
  const emptyTurn = store.getStructure()[0]!;
  const emptyFooter = renderToStaticMarkup(
    createElement(TurnFooterBar, { sessionId: 's', turn: emptyTurn, store }),
  );

  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge',
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(
      `<style>${loadCss('theme.css', 'components.css')}</style>
       <main class="transcript-body">
         <section data-fixture="media">${mediaHtml}</section>
         <section data-fixture="footer">${emptyFooter}</section>
       </main>`,
    );
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const media = await page.locator('[data-fixture="media"] .media-gallery').evaluate((node) => {
        const cards = [...node.querySelectorAll('.media-card')].map((card) =>
          card.getBoundingClientRect(),
        );
        return {
          height: node.getBoundingClientRect().height,
          clientWidth: node.clientWidth,
          scrollWidth: node.scrollWidth,
          sameRow: cards.every((card) => Math.abs(card.top - cards[0]!.top) < 1),
          maxCardWidth: Math.max(...cards.map((card) => card.width)),
        };
      });
      assert.ok(media.height <= 132.5, `media rail grew to ${media.height}px at ${width}px`);
      assert.ok(media.maxCardWidth <= 168.5);
      assert.equal(media.sameRow, true);
      if (width === 390) assert.ok(media.scrollWidth >= media.clientWidth);
    }

    const footerHeight = await page
      .locator('[data-fixture="footer"] .turn-footer-meta')
      .evaluate((node) => node.getBoundingClientRect().height);
    assert.ok(footerHeight >= 32 && footerHeight <= 80, `footer flow grew to ${footerHeight}px`);
  } finally {
    await browser.close();
  }
});

