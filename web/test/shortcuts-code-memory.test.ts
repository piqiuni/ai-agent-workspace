import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/settingsCatalogs';

setLocale('en-US');

import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import {
  CODE_THEMES,
  DEFAULT_CODE_DISPLAY,
  loadCodeDisplay,
  setCodeDisplay,
} from '../src/lib/prefs';
import {
  DEFAULT_SHORTCUT_PREFS,
  applyShortcutPreset,
  getShortcutCheatSheet,
  loadShortcutPrefs,
  resolveGlobalShortcut,
  setSendKeyMode,
  shouldSendComposerMessage,
} from '../src/lib/shortcuts';
import {
  DEFAULT_TRANSCRIPT_TURN_WINDOW,
  captureMemoryDiagnostics,
  effectiveTailStart,
  flattenTranscript,
  resolveTurnRevealAnchor,
  stepNewerAnchor,
  stepOlderAnchor,
  transcriptWindowSlice,
} from '../src/lib/transcriptWindow';
import type { TurnView } from '../src/lib/transcriptStore';
import { BUILT_IN_ACTIVITIES } from '../src/views/shell/activityRegistry';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });
const { CommandPalette, filterCommandPaletteItems } = await import(
  '../src/components/CommandPalette'
);
const { CodeDisplaySettingsCard } = await import(
  '../src/views/settings/CodeDisplaySettingsCard'
);
const { ShortcutsSettingsCard } = await import(
  '../src/views/settings/ShortcutsSettingsCard'
);
const { renderMarkdown } = await import('../src/lib/markdown');

function installEnv() {
  const storage = new Map<string, string>();
  const styleProps = new Map<string, string>();
  const dataset: Record<string, string> = {};

  configureDesktopBridge(
    createBrowserDesktopBridge({
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    } as unknown as Window),
  );

  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = {
    documentElement: {
      dataset,
      style: {
        colorScheme: '',
        setProperty: (name: string, value: string) => styleProps.set(name, value),
      },
    },
    getElementsByTagName: () => ({ length: 420 }),
    querySelector: () => null,
  };

  return {
    storage,
    styleProps,
    dataset,
    restore: () => {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
    },
  };
}

test('Codex shortcuts resolve keymap actions and strictly guard IME and sensitive inputs', () => {
  const env = installEnv();
  try {
    assert.deepEqual(loadShortcutPrefs(), DEFAULT_SHORTCUT_PREFS);

    assert.deepEqual(resolveGlobalShortcut({ key: 'k', ctrlKey: true }), {
      type: 'command-palette',
    });
    assert.deepEqual(resolveGlobalShortcut({ key: 'n', ctrlKey: true }), {
      type: 'new-session',
    });
    assert.deepEqual(resolveGlobalShortcut({ key: 'b', ctrlKey: true }), {
      type: 'toggle-rail',
    });
    assert.deepEqual(resolveGlobalShortcut({ key: '`', code: 'Backquote', ctrlKey: true }), {
      type: 'toggle-terminal',
    });
    assert.deepEqual(resolveGlobalShortcut({ key: 'j', ctrlKey: true }), {
      type: 'toggle-terminal',
    });
    assert.deepEqual(resolveGlobalShortcut({ key: '\\', code: 'Backslash', ctrlKey: true }), {
      type: 'toggle-split',
    });
    assert.deepEqual(resolveGlobalShortcut({ key: '3', ctrlKey: true }, { domainCount: 5 }), {
      type: 'switch-domain',
      index: 2,
    });
    assert.deepEqual(resolveGlobalShortcut({ key: '5', altKey: true }, { domainCount: 5 }), {
      type: 'switch-domain',
      index: 4,
    });
    assert.deepEqual(
      resolveGlobalShortcut({ key: 'Escape' }, { runningTurn: true, modalOpen: false }),
      { type: 'interrupt-turn' },
    );
    assert.equal(
      resolveGlobalShortcut({ key: 'Escape' }, { runningTurn: true, modalOpen: true }),
      null,
    );

    // Chinese IME composition guard
    assert.equal(
      resolveGlobalShortcut({ key: 'k', ctrlKey: true, isComposing: true }),
      null,
    );
    assert.equal(
      resolveGlobalShortcut({ key: 'Escape', keyCode: 229 }, { runningTurn: true }),
      null,
    );
    assert.equal(
      shouldSendComposerMessage({ key: 'Enter', isComposing: true }, 'enter'),
      false,
    );
    assert.equal(
      shouldSendComposerMessage({ key: 'Enter', keyCode: 229 }, 'enter'),
      false,
    );

    // Password / sensitive input guard
    const passwordInput = { tagName: 'INPUT', type: 'password' } as unknown as EventTarget;
    assert.equal(
      resolveGlobalShortcut({ key: 'k', ctrlKey: true, target: passwordInput }),
      null,
    );
    assert.equal(
      resolveGlobalShortcut({ key: 'b', ctrlKey: true, target: passwordInput }),
      null,
    );

    // Send key mode & preset persistence
    assert.equal(shouldSendComposerMessage({ key: 'Enter' }, 'enter'), true);
    assert.equal(shouldSendComposerMessage({ key: 'Enter', shiftKey: true }, 'enter'), false);
    assert.equal(shouldSendComposerMessage({ key: 'Enter' }, 'ctrl-enter'), false);
    assert.equal(shouldSendComposerMessage({ key: 'Enter', ctrlKey: true }, 'ctrl-enter'), true);

    const standard = applyShortcutPreset('standard');
    assert.deepEqual(standard, { preset: 'standard', sendKeyMode: 'ctrl-enter' });
    assert.equal(
      resolveGlobalShortcut({ key: 'n', ctrlKey: true }, { prefs: standard }),
      null,
    );
    assert.deepEqual(
      resolveGlobalShortcut({ key: 'n', ctrlKey: true, shiftKey: true }, { prefs: standard }),
      { type: 'new-session' },
    );

    const customSend = setSendKeyMode('enter');
    assert.equal(customSend.sendKeyMode, 'enter');
    assert.ok(getShortcutCheatSheet(customSend, false).length >= 8);
  } finally {
    env.restore();
  }
});

test('CommandPalette renders actions, 5 domains, and session search filtering', () => {
  const html = renderToStaticMarkup(
    createElement(CommandPalette, {
      open: true,
      onClose: () => {},
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'sessions',
      hosts: [
        {
          id: 'h1',
          name: 'Dev Box',
          kind: 'local',
          status: 'online',
          enabled: true,
          lastSeenAt: 1,
          error: null,
          serverVersion: '1.0',
        },
      ],
      sessionsByHost: new Map([
        [
          'h1',
          [
            {
              id: 's1',
              hostId: 'h1',
              title: 'Refactor WebView2 Memory',
              provider: 'codex',
              status: 'idle',
              cwd: '/repo/sovrel',
              updatedAt: 100,
            },
          ],
        ],
      ]),
      onSelectActivity: () => {},
      onSelectSession: () => {},
      onNewSession: () => {},
      onToggleRail: () => {},
      onOpenTerminal: () => {},
      onToggleSplit: () => {},
      onOpenSettings: () => {},
    }),
  );

  assert.match(html, /data-testid="command-palette"/);
  assert.match(html, /Refactor WebView2 Memory/);
  assert.match(html, /Create new session|New session/);

  const filtered = filterCommandPaletteItems(
    [
      { id: 'a', category: 'action', title: 'Toggle split view', keywords: 'split', run: () => {} },
      { id: 'b', category: 'session', title: 'Fix CSS tokens', keywords: 'css', run: () => {} },
    ],
    'split',
  );
  assert.deepEqual(
    filtered.map((item) => item.id),
    ['a'],
  );
});

test('VS Code code display preferences persist all fields, sync :root tokens, and render live preview', () => {
  const env = installEnv();
  try {
    assert.equal(CODE_THEMES.length, 5);
    const updated = setCodeDisplay({
      font: 'custom',
      customFont: '"Maple Mono"; color: red;',
      size: 22,
      lineHeight: 1.9,
      tabSize: 8,
      wrap: true,
      ligatures: false,
      lineNumbers: true,
      whitespace: 'all',
      diffViewMode: 'split',
      codeTheme: 'one-dark',
    });

    assert.equal(updated.font, 'custom');
    assert.equal(updated.size, 22);
    assert.equal(updated.lineHeight, 1.9);
    assert.equal(updated.tabSize, 8);
    assert.equal(updated.ligatures, false);
    assert.equal(updated.lineNumbers, true);
    assert.equal(updated.whitespace, 'all');
    assert.equal(updated.diffViewMode, 'split');
    assert.equal(updated.codeTheme, 'one-dark');
    assert.deepEqual(loadCodeDisplay(), updated);

    assert.doesNotMatch(env.styleProps.get('--mono-font') ?? '', /[;{}]/);
    assert.equal(env.styleProps.get('--fs-code'), '22px');
    assert.equal(env.styleProps.get('--code-tab-size'), '8');
    assert.equal(env.styleProps.get('--code-ligatures'), 'none');
    assert.equal(env.dataset.codeLigatures, 'off');
    assert.equal(env.dataset.codeLineNumbers, 'on');
    assert.equal(env.dataset.codeWhitespace, 'all');
    assert.equal(env.dataset.diffViewMode, 'split');
    assert.equal(env.dataset.codeTheme, 'one-dark');

    const cardHtml = renderToStaticMarkup(
      createElement(CodeDisplaySettingsCard, {
        codeDisplay: updated,
        onChange: () => {},
      }),
    );
    for (const themeId of CODE_THEMES) {
      assert.match(cardHtml, new RegExp(`data-code-theme-option="${themeId}"`));
    }
    assert.match(cardHtml, /TypeScript/);
    assert.match(cardHtml, /Python/);
    assert.match(cardHtml, /Diff/);
    assert.match(cardHtml, /code-tok-kw/);
    assert.match(cardHtml, /code-ws-marker/);

    const shortcutsHtml = renderToStaticMarkup(createElement(ShortcutsSettingsCard));
    assert.match(shortcutsHtml, /data-shortcut-preset="codex"/);
    assert.match(shortcutsHtml, /data-send-key-mode="enter"/);

    const mdHtml = renderToStaticMarkup(
      createElement('div', null, renderMarkdown('```ts\nconst x = 42;\n```')),
    );
    assert.match(mdHtml, /md-fence/);
    assert.match(mdHtml, /code-line/);
    assert.match(mdHtml, /code-tok-kw/);
  } finally {
    env.restore();
  }
});

test('long 200-turn transcript is bounded to 40 turns while 5-turn heavy transcript keeps 160 rows', () => {
  const env = installEnv();
  try {
    const manyTurns: TurnView[] = Array.from({ length: 200 }, (_, i) => ({
      id: `turn-${i}`,
      status: 'completed',
      startedAt: i,
      completedAt: i,
      itemIds: [`u-${i}`, `a-${i}`],
    }));
    const manyRows = flattenTranscript(manyTurns);
    const bounded = transcriptWindowSlice(manyRows, 160, null, DEFAULT_TRANSCRIPT_TURN_WINDOW);
    assert.equal(bounded.totalTurns, 200);
    assert.equal(bounded.hiddenOlderTurns, 160);
    assert.equal(bounded.rows.length, 80); // 40 turns * 2 items
    assert.equal(bounded.rows[0]?.turnId, 'turn-160');

    const anchor = resolveTurnRevealAnchor(manyRows, 'turn-10', 160, DEFAULT_TRANSCRIPT_TURN_WINDOW);
    assert.ok(anchor !== null && anchor <= 20);
    const slice10 = transcriptWindowSlice(manyRows, 160, anchor, DEFAULT_TRANSCRIPT_TURN_WINDOW);
    assert.equal(slice10.rows.some((r) => r.turnId === 'turn-10'), true);

    // Regression: 200x2 searching turn-140 must land inside the rendered window (not tail t-160..t-199)
    assert.equal(effectiveTailStart(manyRows, 160, DEFAULT_TRANSCRIPT_TURN_WINDOW), 320);
    const anchor140 = resolveTurnRevealAnchor(
      manyRows,
      'turn-140',
      160,
      DEFAULT_TRANSCRIPT_TURN_WINDOW,
    );
    assert.ok(anchor140 !== null && anchor140 <= 280);
    const slice140 = transcriptWindowSlice(manyRows, 160, anchor140, DEFAULT_TRANSCRIPT_TURN_WINDOW);
    assert.equal(slice140.rows.some((r) => r.turnId === 'turn-140'), true);

    // Regression: 200x2 loadNewer from anchor=160 (t-80..t-119) must NOT skip t-120..t-159
    const at160 = transcriptWindowSlice(manyRows, 160, 160, DEFAULT_TRANSCRIPT_TURN_WINDOW);
    const newerFrom160 = stepNewerAnchor(
      manyRows,
      at160,
      80,
      160,
      DEFAULT_TRANSCRIPT_TURN_WINDOW,
    );
    assert.notEqual(newerFrom160, null);
    const sliceNewer = transcriptWindowSlice(
      manyRows,
      160,
      newerFrom160,
      DEFAULT_TRANSCRIPT_TURN_WINDOW,
    );
    assert.equal(sliceNewer.rows.some((r) => r.turnId === 'turn-120'), true);

    // Regression: 100x1 (total=100 < pageSize=160, maxTurns=40) must reach ALL turns t-0..t-99 incl. t-40..t-59
    const turns100: TurnView[] = Array.from({ length: 100 }, (_, i) => ({
      id: `t-${i}`,
      status: 'completed',
      startedAt: i,
      completedAt: i,
      itemIds: [`m-${i}`],
    }));
    const rows100 = flattenTranscript(turns100);
    assert.equal(effectiveTailStart(rows100, 160, DEFAULT_TRANSCRIPT_TURN_WINDOW), 60);
    const visited = new Set<string>();
    let curAnchor: number | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const s = transcriptWindowSlice(rows100, 160, curAnchor, DEFAULT_TRANSCRIPT_TURN_WINDOW);
      for (const row of s.rows) visited.add(row.turnId);
      if (s.start === 0) break;
      curAnchor = stepOlderAnchor(s, 80);
    }
    assert.equal(visited.size, 100, 'all 100 turns including t-40..t-59 must be reachable');
    const anchor50 = resolveTurnRevealAnchor(rows100, 't-50', 160, DEFAULT_TRANSCRIPT_TURN_WINDOW);
    assert.notEqual(anchor50, null);
    const slice50 = transcriptWindowSlice(rows100, 160, anchor50, DEFAULT_TRANSCRIPT_TURN_WINDOW);
    assert.equal(slice50.rows.some((r) => r.turnId === 't-50'), true);

    // 5 turns * 300 items = 1500 rows (smoke:long-transcript shape) stays at 160 rows
    const heavyTurns: TurnView[] = Array.from({ length: 5 }, (_, t) => ({
      id: `heavy-${t}`,
      status: 'completed',
      startedAt: t,
      completedAt: t,
      itemIds: Array.from({ length: 300 }, (_, j) => `item-${t}-${j}`),
    }));
    const heavySlice = transcriptWindowSlice(
      flattenTranscript(heavyTurns),
      160,
      null,
      DEFAULT_TRANSCRIPT_TURN_WINDOW,
    );
    assert.equal(heavySlice.rows.length, 160);
    assert.equal(heavySlice.hiddenOlderTurns, 4);

    const diag = captureMemoryDiagnostics();
    assert.equal(diag.domNodes, 420);
  } finally {
    env.restore();
  }
});

test('code-themes.css loads all 5 themes and modified component CSS stays free of blur and literal colors', () => {
  const theme = loadCss('theme.css');
  for (const themeId of CODE_THEMES) {
    assert.match(theme, new RegExp(`:root\\[data-code-theme="${themeId}"\\]`));
  }

  for (const rel of [
    'components/10-markdown.css',
    'components/23-polish.css',
    'components/31-activity-shell.css',
  ]) {
    const css = loadCss(rel).replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(/i, `${rel} must contain zero color literals`);
    assert.doesNotMatch(
      css,
      /backdrop-filter\s*:\s*blur\(/i,
      `${rel} must not use GPU-heavy backdrop-filter blur`,
    );
  }
});
