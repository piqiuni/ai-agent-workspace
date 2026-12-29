import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { setLocale } from '../src/i18n/store';
import type { AgySwarmSnapshot, Turn } from '../src/lib/api';
import { renderMarkdown } from '../src/lib/markdown';
import { TranscriptStore } from '../src/lib/transcriptStore';
import { loadCss } from './cssStyles';

setLocale('en-US');
Object.assign(globalThis, { React });

const { TurnSection } = await import('../src/components/transcript/TurnSection');
const { Transcript } = await import('../src/components/Transcript');
const { TurnNavRail } = await import('../src/components/TurnNavRail');
const { SwarmStatusBanner } = await import('../src/components/swarm/SwarmStatusBanner');
const { ActivityShell } = await import('../src/views/shell/ActivityShell');
const { BUILT_IN_ACTIVITIES } = await import('../src/views/shell/activityRegistry');
const { WorkspaceHeader } = await import('../src/components/WorkspaceHeader');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

test('Issue #177 #2: completed turns auto-collapse all intermediate tools and activity before final reply, while live turns stay expanded', () => {
  const store = new TranscriptStore();
  const completedTurn: Turn = {
    id: 'turn-done',
    status: 'completed',
    startedAt: 1_700_000_000_000,
    completedAt: 1_700_000_010_000,
    items: [
      { id: 'u1', type: 'userMessage', text: 'Compare cameras' },
      { id: 'r1', type: 'reasoning', text: 'Inspecting calibration files first.' },
      {
        id: 'c1',
        type: 'commandExecution',
        text: 'python check.py',
        raw: { id: 'c1', type: 'commandExecution', command: 'python check.py', exitCode: 0 },
      },
      {
        id: 'f1',
        type: 'functionCall',
        text: 'read_file',
        tool: {
          type: 'functionCall',
          name: 'read_file',
          namespace: null,
          callId: 'call-1',
          status: 'completed',
          arguments: { Path: '/tmp/report.json' },
          argumentsText: '{"Path":"/tmp/report.json"}',
          command: null,
          cwd: null,
          exitCode: 0,
          durationMs: 12,
          output: 'ok',
          stdout: 'ok',
          stderr: null,
          error: null,
          tools: null,
          truncated: false,
        },
      },
      {
        id: 'fc1',
        type: 'fileChange',
        text: 'updated file',
        raw: { changes: [{ path: 'live_orbbec_3d.py', kind: 'modify' }] },
      },
      { id: 'a1', type: 'agentMessage', text: 'Final calibrated comparison.' },
    ],
  };

  const liveTurn: Turn = {
    id: 'turn-live',
    status: 'running',
    startedAt: 1_700_000_020_000,
    completedAt: null,
    items: [
      { id: 'u2', type: 'userMessage', text: 'Run live probe' },
      { id: 'r2', type: 'reasoning', text: 'Streaming live reasoning...' },
      {
        id: 'f2',
        type: 'functionCall',
        text: 'run_probe',
        tool: {
          type: 'functionCall',
          name: 'run_probe',
          namespace: null,
          callId: 'call-2',
          status: 'running',
          arguments: null,
          argumentsText: null,
          command: null,
          cwd: null,
          exitCode: null,
          durationMs: null,
          output: null,
          stdout: null,
          stderr: null,
          error: null,
          tools: null,
          truncated: false,
        },
      },
    ],
  };

  store.reset([completedTurn, liveTurn]);
  const structure = store.getStructure();

  // Default Transcript state: completed turn collapses all 4 intermediate steps before agentMessage, live turn shows steps
  setLocale('zh-CN');
  const defaultHtml = renderToStaticMarkup(
    createElement(Transcript, {
      sessionId: 'sess-fold',
      structure,
      store,
      approvals: [],
      approvalBusyId: null,
      onApprovalDecision: () => {},
      showActivity: false,
    }),
  );

  assert.match(defaultHtml, /data-turn-process-fold="collapsed"/);
  assert.match(defaultHtml, /已折叠 4 条中间过程（2 次工具调用 · 2 条思考\/活动）/);
  assert.doesNotMatch(defaultHtml, /Inspecting calibration files first/);
  assert.doesNotMatch(defaultHtml, /python check\.py/);
  assert.doesNotMatch(defaultHtml, /live_orbbec_3d\.py/);
  assert.match(defaultHtml, /Final calibrated comparison\./);

  // Unified fold bar is placed AFTER userMessage and BEFORE agentMessage
  const userIdx = defaultHtml.indexOf('Compare cameras');
  const foldIdx = defaultHtml.indexOf('data-turn-process-fold="collapsed"');
  const agentIdx = defaultHtml.indexOf('Final calibrated comparison.');
  assert.ok(userIdx >= 0 && foldIdx > userIdx && agentIdx > foldIdx);

  // Live running turn keeps its reasoning & tool calls visible in real time
  assert.match(defaultHtml, /Streaming live reasoning\.\.\./);
  assert.match(defaultHtml, /run_probe/);

  // Manual expansion (expandedTurns) shows all intermediate items for the completed turn
  setLocale('en-US');
  const expandedHtml = renderToStaticMarkup(
    createElement(TurnSection, {
      sessionId: 'sess-fold',
      turnId: completedTurn.id,
      turnView: structure[0]!,
      itemIds: structure[0]!.itemIds,
      store,
      showActivity: false,
      isActivityExpanded: true,
      isToolsCollapsed: false,
      isEagerMediaTurn: true,
      fallbackUsage: null,
      onToggleActivity: () => {},
      onToggleTools: () => {},
    }),
  );
  assert.match(expandedHtml, /data-turn-process-fold="expanded"/);
  assert.match(expandedHtml, /Expanded 4 intermediate steps \(2 tool calls · 2 thinking\/activity\)/);
  assert.match(expandedHtml, /Inspecting calibration files first/);
  assert.match(expandedHtml, /python check\.py/);
  assert.match(expandedHtml, /read_file/);
  assert.match(expandedHtml, /live_orbbec_3d\.py/);

  // TranscriptStore.applyTurn emits structure when a turn transitions running -> completed with 0 new items
  let structureEmits = 0;
  store.setStructureListener(() => {
    structureEmits += 1;
  });
  store.applyTurn({
    ...liveTurn,
    status: 'completed',
    completedAt: 1_700_000_025_000,
  });
  assert.equal(structureEmits, 1);

  // Completed turn WITHOUT an agentMessage does not hide its items behind the completed-reply fold
  const noReplyTurn: Turn = {
    id: 'turn-noreply',
    status: 'completed',
    startedAt: 1_700_000_030_000,
    completedAt: 1_700_000_031_000,
    items: [
      { id: 'u3', type: 'userMessage', text: 'Only ran a command' },
      {
        id: 'c3',
        type: 'commandExecution',
        text: 'ls',
        raw: { id: 'c3', type: 'commandExecution', command: 'ls', exitCode: 0 },
      },
    ],
  };
  const noReplyStore = new TranscriptStore();
  noReplyStore.reset([noReplyTurn]);
  const noReplyHtml = renderToStaticMarkup(
    createElement(TurnSection, {
      sessionId: 'sess-noreply',
      turnId: noReplyTurn.id,
      turnView: noReplyStore.getStructure()[0]!,
      itemIds: noReplyStore.getStructure()[0]!.itemIds,
      store: noReplyStore,
      showActivity: false,
      isActivityExpanded: false,
      isToolsCollapsed: false,
      isEagerMediaTurn: true,
      fallbackUsage: null,
      onToggleActivity: () => {},
      onToggleTools: () => {},
    }),
  );
  assert.doesNotMatch(noReplyHtml, /data-turn-process-fold/);
  assert.match(noReplyHtml, /ls/);
  setLocale('en-US');
});

test('Issue #177 #7: inlineText recursively renders nested code inside bold/italic and preserves Markdown tables', () => {
  const source = [
    '对比结果如下：',
    '| 相机 / 模式 | 分辨率与格式 | 实测 FOV | 对齐说明 |',
    '| --- | :---: | ---: | --- |',
    '| **345Lg (`Wide default`)** | **`1280×720@15 MJPG`** | **136.78° H × 70.67° V** | *`k1..k6`* 去畸变 (`a \\| b` & `x | y`) |',
    '| **335L (`Default`)** | **`640×400`** | `93.12°` | ***`both`*** |',
    '### 结论',
  ].join('\n');

  const html = renderToStaticMarkup(createElement('div', null, renderMarkdown(source)));

  // Nested inline code inside <strong> and <em> renders as <code> without raw backticks
  assert.match(html, /<strong>345Lg \(<code class="md-code">Wide default<\/code>\)<\/strong>/);
  assert.match(html, /<strong><code class="md-code">1280×720@15 MJPG<\/code><\/strong>/);
  assert.match(html, /<strong>136\.78° H × 70\.67° V<\/strong>/);
  assert.match(html, /<em><code class="md-code">k1\.\.k6<\/code><\/em>/);
  assert.match(html, /<strong><em><code class="md-code">both<\/code><\/em><\/strong>/);
  assert.doesNotMatch(html, /`/);

  // Table immediately after paragraph renders as proper <table>, not merged into <p>
  assert.match(html, /<p>对比结果如下：<\/p>/);
  assert.match(html, /<div class="md-table-wrap"><table class="md-table">/);
  assert.match(html, /<th style="text-align:center">分辨率与格式<\/th>/);
  assert.match(html, /<th style="text-align:right">实测 FOV<\/th>/);
  assert.match(html, /<code class="md-code">x \| y<\/code>/);
  assert.match(html, /<div class="md-heading md-h3">结论<\/div>/);

  // Multiple bold-code spans on the same line do not greedily merge across text
  const multiHtml = renderToStaticMarkup(
    createElement('div', null, renderMarkdown('Compare **`alpha`** and **`beta`** safely.')),
  );
  assert.match(
    multiHtml,
    /Compare <strong><code class="md-code">alpha<\/code><\/strong> and <strong><code class="md-code">beta<\/code><\/strong> safely\./,
  );

  // Recursion depth bound <= 3 stops safely without crashing on deeper nesting
  const deepHtml = renderToStaticMarkup(
    createElement('div', null, renderMarkdown('***`deep`*** **a *b **c** d* e**')),
  );
  assert.ok(deepHtml.includes('<code class="md-code">deep</code>'));

  // Indented code fences inside lists & backtick-wrapped local file links render cleanly
  const listFenceMd = [
    '- Step 1:',
    '  ```bash',
    '  echo ok',
    '  ```',
    '- See [`demo.py`](file:///C:/repo/demo.py)',
  ].join('\n');
  const listFenceHtml = renderToStaticMarkup(createElement('div', null, renderMarkdown(listFenceMd)));
  assert.match(listFenceHtml, /class="md-fence" data-code-lang="bash"/);
  assert.match(listFenceHtml, /class="md-file-pill__label">demo\.py<\/span>/);
  assert.doesNotMatch(listFenceHtml, /`/);
});

test('Issue #177 #4 & #6: CSS contracts (no inner 100dvh, Paseo markdown, slim TurnNavRail, centered 880px SwarmStatusBanner)', () => {
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]),
  );

  // Verify inner stage containers no longer hardcode 100dvh
  const railCss = fs.readFileSync(path.join(stylesDir, 'components/04-rail.css'), 'utf8');
  const artifactsCss = fs.readFileSync(path.join(stylesDir, 'components/07-artifacts.css'), 'utf8');
  const settingsShellCss = fs.readFileSync(path.join(stylesDir, 'components/09-settings-shell.css'), 'utf8');
  const checkpointsCss = fs.readFileSync(path.join(stylesDir, 'components/51-checkpoints.css'), 'utf8');
  const consoleBlock = themeCss.match(/\.console\s*\{[^}]*\}/)?.[0] ?? '';
  const workbenchBlock = themeCss.match(/\.workbench\s*\{[^}]*\}/)?.[0] ?? '';
  assert.doesNotMatch(consoleBlock, /100dvh/);
  assert.doesNotMatch(workbenchBlock, /100dvh/);
  assert.doesNotMatch(railCss, /100dvh/);
  assert.doesNotMatch(artifactsCss, /100dvh/);
  assert.doesNotMatch(settingsShellCss, /100dvh/);
  assert.doesNotMatch(checkpointsCss, /100dvh/);

  // Verify SwarmStatusBanner width/margin contract and TurnNavRail hairline sizing
  const swarmCss = fs.readFileSync(path.join(stylesDir, 'components/15-agy-swarm.css'), 'utf8');
  assert.match(swarmCss, /\.swarm-banner\s*\{[^}]*width:\s*100%/);
  assert.match(swarmCss, /\.swarm-banner\s*\{[^}]*max-width:\s*var\(--chat-track-max-width/);
  assert.match(swarmCss, /\.swarm-banner\s*\{[^}]*margin:\s*0 auto 8px/);
  assert.match(swarmCss, /\.swarm-banner\s*\{[^}]*box-sizing:\s*border-box/);

  const turnRailCss = fs.readFileSync(path.join(stylesDir, 'components/44-turn-nav-rail.css'), 'utf8');
  assert.match(turnRailCss, /left:\s*6px/);
  assert.match(turnRailCss, /max-height:\s*2px/);
  assert.match(turnRailCss, /max-width:\s*8px/);
  assert.match(turnRailCss, /max-width:\s*14px/);

  // Verify Markdown Paseo polish (no border on .md-code, overflow-x: auto + max-width: 100% on .md-table-wrap)
  const mdCss = fs.readFileSync(path.join(stylesDir, 'components/10-markdown.css'), 'utf8');
  assert.match(mdCss, /\.md-code\s*\{[^}]*border:\s*0/);
  assert.match(mdCss, /\.md-table-wrap\s*\{[^}]*max-width:\s*100%/);
  assert.match(mdCss, /\.md-table-wrap\s*\{[^}]*overflow-x:\s*auto/);

  // Zero literal colors and zero static color transitions on modified rules
  for (const rel of [
    'components/04-rail.css',
    'components/05-transcript.css',
    'components/07-artifacts.css',
    'components/09-settings-shell.css',
    'components/10-markdown.css',
    'components/15-agy-swarm.css',
    'components/31-activity-shell.css',
    'components/44-turn-nav-rail.css',
    'components/51-checkpoints.css',
  ]) {
    const raw = fs.readFileSync(path.join(stylesDir, rel), 'utf8');
    const lines = raw.split(/\r?\n/).length;
    assert.ok(lines <= 800, `${rel} must stay <= 800 lines (got ${lines})`);
    const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, `${rel}: no hex colors`);
    assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, `${rel}: no rgb/hsl colors`);
    if (rel !== 'components/15-agy-swarm.css' && rel !== 'components/31-activity-shell.css') {
      for (const ruleMatch of clean.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
        const selector = ruleMatch[1] ?? '';
        const body = ruleMatch[2] ?? '';
        if (/transition\s*:[^;]*(?:background|color|border-color)/i.test(body)) {
          assert.match(
            selector,
            /:(?:hover|focus|focus-visible|active)\b/,
            `${rel}: color/background/border-color transition must be scoped to interactive states (found on "${selector.trim()}")`,
          );
        }
      }
    }
    const usedVars = [...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1]))];
    const undefinedVars = usedVars.filter(
      (name) =>
        !name.startsWith('--rail-width') &&
        !name.startsWith('--artifact-width') &&
        !name.startsWith('--mobile-') &&
        !name.startsWith('--code-') &&
        !definedVars.has(name),
    );
    assert.deepEqual(undefinedVars, [], `${rel}: undefined CSS variables`);
  }
});

test('Issue #177 #4 & #6 Playwright geometry: no 40px bottom clipping at 720p/800p/900p/390px and SwarmStatusBanner aligns to composer', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
  } catch {
    context.skip('Chromium/Edge is unavailable for layout geometry verification');
    return;
  }

  try {
    setLocale('zh-CN');
    const styles = loadCss('theme.css', 'components.css', 'components/31-activity-shell.css', 'components/15-agy-swarm.css');

    const snapshot: AgySwarmSnapshot = {
      conversationId: 'coord-177',
      summary: {
        hasSwarm: true,
        title: 'Wave 17',
        activeCount: 1,
        waitingCount: 0,
        stoppedCount: 0,
        killedCount: 0,
        totalMembers: 1,
        boardHeadSeq: 625,
        planDone: 2,
        planTotal: 5,
        updatedAt: 1_700_000_000_000,
      },
      members: [
        {
          name: 'w17-layout-md-fold',
          role: 'worker',
          state: 'working',
          model: 'gemini-3.1',
          workspaceMode: 'share',
          briefPreview: null,
          lastSeq: 621,
          lastActiveAt: 1_700_000_000_000,
        },
      ],
      board: {
        headSeq: 625,
        sinceSeq: 620,
        hasMore: false,
        messages: [],
      },
      plan: {
        title: 'Wave 17',
        steps: [],
        summaryMarkdown: '',
        updatedAt: 1_700_000_000_000,
      },
      capturedAt: 1_700_000_000_000,
      source: 'local',
    };

    const navStore = new TranscriptStore();
    navStore.reset([
      {
        id: 't1',
        status: 'completed',
        startedAt: 1,
        completedAt: 2,
        items: [{ id: 'u1', type: 'userMessage', text: 'First question' }],
      },
      {
        id: 't2',
        status: 'completed',
        startedAt: 3,
        completedAt: 4,
        items: [{ id: 'u2', type: 'userMessage', text: 'Second question' }],
      },
    ]);

    const bannerNode = createElement(SwarmStatusBanner, {
      snapshot,
      summary: snapshot.summary,
      sessionStatus: 'running',
      onOpenInspector: () => {},
    });

    const html = renderToStaticMarkup(
      createElement(ActivityShell, {
        activities: BUILT_IN_ACTIVITIES,
        activeActivity: 'sessions',
        onSelectActivity: () => {},
        attentionCount: 0,
        inboxLabel: 'Approval inbox',
        onOpenInbox: () => {},
        onOpenSettings: () => {},
        sessionsSurface: createElement(
          'div',
          { className: 'console' },
          createElement('aside', { className: 'rail' }, createElement('div', { className: 'rail-top' }, 'Sessions')),
          createElement('div', { className: 'pane-splitter pane-splitter--rail' }),
          createElement(
            'main',
            { className: 'workbench' },
            createElement(WorkspaceHeader, {
              title: 'Workspace',
              railCollapsed: false,
              onToggleRail: () => {},
              inspector: 'changes',
              inspectorOpen: true,
              onInspector: () => {},
            }),
            createElement(
              'div',
              { className: 'transcript-frame' },
              createElement(TurnNavRail, {
                structure: navStore.getStructure(),
                store: navStore,
                activeTurnId: 't2',
                revealed: true,
                onJumpToTurn: () => {},
              }),
              createElement(
                'div',
                { className: 'transcript-scroll' },
                createElement('div', { className: 'transcript-body' }, 'Transcript content'),
              ),
            ),
            bannerNode,
            createElement(
              'div',
              { className: 'composer-zone' },
              createElement(
                'div',
                { className: 'composer-track' },
                createElement(
                  'div',
                  { className: 'composer' },
                  createElement('textarea', { className: 'composer-input', 'aria-label': 'Message' }),
                  createElement(
                    'div',
                    { className: 'composer-tools' },
                    createElement('button', { type: 'button', className: 'composer-chip' }, 'AGY'),
                    createElement(
                      'div',
                      { className: 'composer-actions' },
                      createElement('button', { type: 'button', className: 'icon-button icon-button--accent' }, 'Send'),
                    ),
                  ),
                ),
              ),
            ),
          ),
          createElement('aside', { className: 'artifact-panel' }, createElement('div', { className: 'artifact-head' }, 'Changes')),
        ),
      }),
    );

    for (const viewport of [
      { width: 1280, height: 720 },
      { width: 1280, height: 800 },
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      const page = await browser.newPage({ viewport });
      await page.setContent(`<style>${styles}</style>${html}`);
      const metrics = await page.evaluate(() => {
        const composerZone = document.querySelector('.composer-zone')!.getBoundingClientRect();
        const sendBtn = document.querySelector('.composer-actions .icon-button--accent')!.getBoundingClientRect();
        const chipBtn = document.querySelector('.composer-chip')!.getBoundingClientRect();
        const composer = document.querySelector('.composer')!.getBoundingClientRect();
        const banner = document.querySelector('.swarm-banner')!.getBoundingClientRect();
        const consoleEl = document.querySelector('.console')!.getBoundingClientRect();
        const mobileBar = document.querySelector('.mobile-tab-bar');
        const mobileVisible = mobileBar && getComputedStyle(mobileBar).display !== 'none';
        const bottomLimit = mobileVisible ? mobileBar.getBoundingClientRect().top : window.innerHeight;
        const tickBoxes = Array.from(document.querySelectorAll('.turn-nav-rail__tick')).map((el) => {
          const r = el.getBoundingClientRect();
          return { width: r.width, height: r.height, right: r.right };
        });
        return {
          innerHeight: window.innerHeight,
          overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
          consoleHeight: Math.round(consoleEl.height),
          composerZoneBottom: composerZone.bottom,
          sendBtnBottom: sendBtn.bottom,
          chipBtnBottom: chipBtn.bottom,
          bottomLimit,
          composerWidth: composer.width,
          composerLeft: composer.left,
          bannerWidth: banner.width,
          bannerLeft: banner.left,
          tickBoxes,
        };
      });

      assert.equal(metrics.overflowX, false, `${viewport.width}x${viewport.height}: zero horizontal overflow`);
      assert.ok(
        metrics.composerZoneBottom <= metrics.bottomLimit + 0.5,
        `${viewport.width}x${viewport.height}: composerZone bottom (${metrics.composerZoneBottom}) <= limit (${metrics.bottomLimit})`,
      );
      assert.ok(
        metrics.sendBtnBottom <= metrics.bottomLimit + 0.5,
        `${viewport.width}x${viewport.height}: send button bottom (${metrics.sendBtnBottom}) <= limit (${metrics.bottomLimit})`,
      );
      assert.ok(
        metrics.chipBtnBottom <= metrics.bottomLimit + 0.5,
        `${viewport.width}x${viewport.height}: composer chip bottom (${metrics.chipBtnBottom}) <= limit (${metrics.bottomLimit})`,
      );
      if (viewport.width >= 768) {
        assert.equal(
          metrics.consoleHeight,
          viewport.height - 40,
          `${viewport.width}x${viewport.height}: .console fits exact stage height (${viewport.height - 40})`,
        );
      }
      if (viewport.width > 1080) {
        assert.equal(metrics.tickBoxes.length, 2);
        for (const tick of metrics.tickBoxes) {
          assert.ok(tick.height <= 2.1, `TurnNavRail tick height <= 2px (got ${tick.height})`);
          assert.ok(
            tick.width >= 8 && tick.width <= 14.1,
            `TurnNavRail tick width in [8, 14]px (got ${tick.width})`,
          );
        }
      }
      assert.ok(
        Math.abs(metrics.bannerWidth - metrics.composerWidth) <= 2,
        `${viewport.width}x${viewport.height}: bannerWidth (${metrics.bannerWidth}) aligns with composerWidth (${metrics.composerWidth})`,
      );
      assert.ok(
        Math.abs(metrics.bannerLeft - metrics.composerLeft) <= 2,
        `${viewport.width}x${viewport.height}: bannerLeft (${metrics.bannerLeft}) aligns with composerLeft (${metrics.composerLeft})`,
      );

      await page.close();
    }
  } finally {
    await browser.close();
  }
});
