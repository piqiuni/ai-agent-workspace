import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

import { setLocale, tNow } from '../src/i18n/store';
import {
  automationBridgeEn,
  automationBridgeZh,
} from '../src/i18n/automationBridgeCatalogs';
import {
  AutomationMentionChips,
  buildAutomationMentionCandidates,
  isAutomationMentionToken,
  MAX_PROMPT_AUTOMATION_CHARS,
  parseAutomationMentionToken,
  serializeAutomationContextForPrompt,
  type AutomationContextChip,
} from '../src/components/composer/AutomationMentionChips';
import {
  areMentionsManagedByPalette,
  buildUnifiedMentionEntries,
  ComposerUnifiedMentionPalette,
} from '../src/components/composer/ComposerUnifiedMentionPalette';
import {
  AutomationPolicyPanel,
  DEFAULT_AUTOMATION_POLICY_UI,
} from '../src/views/settings/AutomationPolicyPanel';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '../src');

test('#201 parses and recognizes @browser/@tab/@window/@screen mention tokens', () => {
  assert.equal(isAutomationMentionToken('@browser'), true);
  assert.equal(isAutomationMentionToken('@tab'), true);
  assert.equal(isAutomationMentionToken('@tab:tab-42'), true);
  assert.equal(isAutomationMentionToken('@window:win-1'), true);
  assert.equal(isAutomationMentionToken('@screen:primary'), true);
  assert.equal(isAutomationMentionToken('@files:a'), false);
  assert.equal(isAutomationMentionToken('@browser:'), false);

  assert.deepEqual(parseAutomationMentionToken('@browser'), {
    kind: 'browser',
    targetId: undefined,
    token: '@browser',
  });
  assert.deepEqual(parseAutomationMentionToken('@tab:abc123'), {
    kind: 'tab',
    targetId: 'abc123',
    token: '@tab:abc123',
  });

  const inserted = new Set<string>();
  assert.equal(
    areMentionsManagedByPalette('inspect @browser and @tab:t1 and @window:w1 and @screen', inserted),
    true,
  );
  assert.equal(areMentionsManagedByPalette('inspect @browser and @unknown', inserted), false);
});

test('#201 builds unified mention entries including automation tab across Codex/AGY/Claude', () => {
  setLocale('en-US');
  const candidates = buildAutomationMentionCandidates({
    query: '',
    tabs: [{ id: 'tab-1', title: 'Local Docs', url: 'https://example.com/docs', type: 'page', attached: false }],
    windows: [{ id: 'win-1', title: 'Editor', appName: 'Code', bounds: null, isActive: true }],
    screens: [{ id: 'primary', label: 'Primary', width: 1920, height: 1080, scaleFactor: 1, isPrimary: true }],
    t: (key) => tNow(key),
  });

  const entries = buildUnifiedMentionEntries({
    tab: 'automation',
    query: 'tab',
    files: [{ path: 'src/index.ts', root: '/repo', name: 'index.ts' }],
    skills: [],
    mcpServers: [],
    sessions: [],
    automation: candidates,
  });

  assert.ok(entries.length >= 2);
  assert.ok(entries.every((entry) => entry.kind === 'automation'));
  assert.ok(entries.some((entry) => entry.label === '@tab'));
  assert.ok(entries.some((entry) => entry.label === '@tab:tab-1'));

  const html = renderToStaticMarkup(
    createElement(ComposerUnifiedMentionPalette, {
      tab: 'automation',
      items: entries,
      activeIndex: 0,
      onSelectTab: () => {},
      onChoose: () => {},
    }),
  );
  assert.match(html, /Browser &amp; Desktop/);
  assert.match(html, /data-mention-kind="automation"/);
  assert.match(html, /@tab:tab-1/);
});

test('#201 renders AutomationMentionChips states and serializes bounded prompt context', () => {
  setLocale('en-US');
  const chips: AutomationContextChip[] = [
    {
      token: '@tab:t1',
      kind: 'tab',
      targetId: 't1',
      label: 'Docs Tab',
      summary: 'https://example.com/docs',
      status: 'ready',
      text: 'Title: Docs Tab\n- heading "API Reference"',
      truncated: false,
      errorMessage: null,
    },
    {
      token: '@window:w1',
      kind: 'window',
      targetId: 'w1',
      label: 'Window',
      summary: 'Unavailable',
      status: 'error',
      text: '',
      truncated: false,
      errorMessage: 'desktop_bridge_unavailable',
    },
    {
      token: '@screen',
      kind: 'screen',
      targetId: 'primary',
      label: 'Primary',
      summary: 'Loading',
      status: 'loading',
      text: '',
      truncated: false,
      errorMessage: null,
    },
  ];

  const html = renderToStaticMarkup(
    createElement(AutomationMentionChips, { chips, onRemove: () => {} }),
  );
  assert.match(html, /automation-chip--ready/);
  assert.match(html, /automation-chip--error/);
  assert.match(html, /automation-chip--loading/);
  assert.match(html, /@tab:t1/);
  assert.match(html, /Unavailable/);

  const serialized = serializeAutomationContextForPrompt('Explain this page @tab:t1', chips);
  assert.match(serialized, /<automation-context>/);
  assert.match(serialized, /<context kind="tab" ref="@tab:t1">/);
  assert.match(serialized, /API Reference/);
  assert.doesNotMatch(serialized, /desktop_bridge_unavailable/);
  assert.doesNotMatch(serialized, /kind="screen"/);

  const oversized = serializeAutomationContextForPrompt('hi', [
    {
      ...chips[0]!,
      text: 'A'.repeat(MAX_PROMPT_AUTOMATION_CHARS + 500),
      truncated: false,
    },
  ]);
  assert.match(oversized, /truncated="true"/);
  assert.ok(oversized.length < MAX_PROMPT_AUTOMATION_CHARS + 200);
});

test('#201 AutomationPolicyPanel renders fail-closed controls in en-US and zh-CN', () => {
  setLocale('en-US');
  const enHtml = renderToStaticMarkup(
    createElement(AutomationPolicyPanel, {
      initialPolicy: DEFAULT_AUTOMATION_POLICY_UI,
      initialStatus: {
        cdp: { endpoint: 'http://127.0.0.1:9222', available: false, tabCount: 0, reason: 'cdp_unavailable' },
        desktop: { available: false, backend: 'fallback', platform: 'win32', reason: 'slipwing_not_detected' },
        policy: {
          readOnlyEnabled: true,
          allowScreenshots: true,
          actionsEnabled: false,
          requireApproval: true,
          desktopBridgeMode: 'read-only',
        },
      },
      autoLoad: false,
    }),
  );
  assert.match(enHtml, /data-settings-section="automation-policy"/);
  assert.match(enHtml, /Actions fail-closed/);
  assert.match(enHtml, /data-automation-actions-toggle="true"/);
  assert.match(enHtml, /aria-pressed="false"/);
  assert.match(enHtml, /Read-only fallback/);

  setLocale('zh-CN');
  const zhHtml = renderToStaticMarkup(
    createElement(AutomationPolicyPanel, {
      initialPolicy: DEFAULT_AUTOMATION_POLICY_UI,
      autoLoad: false,
    }),
  );
  assert.match(zhHtml, /动作默认关闭/);
  assert.match(zhHtml, /桌面控制与浏览器 @ 上下文桥接/);
  assert.match(zhHtml, /保存策略/);
  setLocale('en-US');
});

test('#201 automation CSS uses semantic tokens, i18n keys match, and Composer stays <= 640 lines', () => {
  const css = fs.readFileSync(
    path.join(srcRoot, 'styles/components/80-automation-bridge.css'),
    'utf8',
  );
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(css, /\brgba?\s*\(|\bhsla?\s*\(/i);

  assert.deepEqual(
    Object.keys(automationBridgeEn).sort(),
    Object.keys(automationBridgeZh).sort(),
  );

  const composerLines = fs
    .readFileSync(path.join(srcRoot, 'components/Composer.tsx'), 'utf8')
    .replace(/\r\n/g, '\n')
    .trimEnd()
    .split('\n').length;
  assert.ok(composerLines <= 640, `Composer.tsx must stay <= 640 lines (got ${composerLines})`);
});
