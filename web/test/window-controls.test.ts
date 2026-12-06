import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement, type MouseEvent, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { setLocale } from '../src/i18n/store';
import {
  configureDesktopBridge,
  createBrowserDesktopBridge,
  createTauriDesktopBridge,
  createTauriWindowController,
  desktopBridge,
  WINDOW_MAXIMIZED_EVENT,
  type DesktopWindowController,
  type InvokeCommand,
  type NativeWindowHandle,
  type WindowEventListen,
} from '../src/lib/desktop';
import { loadCss } from './cssStyles';

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });

const {
  WindowControls,
  WindowControlsView,
  bindWindowMaximizedState,
  getWindowControlLabels,
  toggleWindowMaximizedState,
} = await import('../src/components/WindowControls');

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

function resetBrowserBridge(): void {
  configureDesktopBridge(createBrowserDesktopBridge());
}

test('browser bridge window controls are safe no-ops and <WindowControls /> renders null', async () => {
  resetBrowserBridge();
  setLocale('en-US');

  assert.equal(desktopBridge.hasNativeShell, false);
  assert.equal(await desktopBridge.window.isMaximized(), false);
  await desktopBridge.window.minimize();
  await desktopBridge.window.toggleMaximize();
  await desktopBridge.window.close();
  await desktopBridge.window.startDragging();
  const unlisten = await desktopBridge.window.subscribeMaximized(() => {
    throw new Error('browser no-op subscription must never fire');
  });
  unlisten();

  assert.equal(renderToStaticMarkup(createElement(WindowControls)), '');
  assert.equal(
    renderToStaticMarkup(createElement(WindowControls, { className: 'extra-chrome' })),
    '',
  );
});

test('createTauriWindowController wires minimize, toggleMaximize, close, startDragging, and maximized sync', async () => {
  const calls: string[] = [];
  let maximized = false;
  let eventCallback: ((event: { payload: boolean }) => void) | null = null;
  let resizeCallback: (() => void) | null = null;
  let eventUnlistened = 0;
  let resizeUnlistened = 0;

  const mockWindow: NativeWindowHandle = {
    async minimize() {
      calls.push('minimize');
    },
    async toggleMaximize() {
      calls.push('toggleMaximize');
      maximized = !maximized;
    },
    async close() {
      calls.push('close');
    },
    async isMaximized() {
      calls.push('isMaximized');
      return maximized;
    },
    async startDragging() {
      calls.push('startDragging');
    },
    async onResized(handler) {
      resizeCallback = handler;
      return () => {
        resizeUnlistened += 1;
        resizeCallback = null;
      };
    },
  };

  const mockListen: WindowEventListen = async <T>(
    event: string,
    handler: (incoming: { payload: T }) => void,
  ) => {
    assert.equal(event, WINDOW_MAXIMIZED_EVENT);
    eventCallback = handler as unknown as (incoming: { payload: boolean }) => void;
    return () => {
      eventUnlistened += 1;
      eventCallback = null;
    };
  };

  const controller = createTauriWindowController({
    resolveWindow: async () => mockWindow,
    resolveListen: async () => mockListen,
  });

  const invoke: InvokeCommand = async <T>() => undefined as T;
  configureDesktopBridge(createTauriDesktopBridge(invoke, { window: controller }));

  assert.equal(desktopBridge.hasNativeShell, true);
  assert.equal(await desktopBridge.window.isMaximized(), false);
  await desktopBridge.window.minimize();
  await desktopBridge.window.toggleMaximize();
  assert.equal(await desktopBridge.window.isMaximized(), true);
  await desktopBridge.window.startDragging();
  await desktopBridge.window.close();

  assert.deepEqual(calls, [
    'isMaximized',
    'minimize',
    'toggleMaximize',
    'isMaximized',
    'startDragging',
    'close',
  ]);

  const observed: boolean[] = [];
  const unsubscribe = await desktopBridge.window.subscribeMaximized((next) => {
    observed.push(next);
  });

  // Event-driven transition + duplicate suppression.
  eventCallback?.({ payload: true });
  eventCallback?.({ payload: true });
  assert.deepEqual(observed, [true]);

  // Resize fallback transitions when window restores.
  maximized = false;
  resizeCallback?.();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(observed, [true, false]);

  unsubscribe();
  assert.equal(eventUnlistened, 1);
  assert.equal(resizeUnlistened, 1);

  resetBrowserBridge();
});

test('createTauriWindowController absorbs errors safely when native runtime is unavailable', async () => {
  const controller = createTauriWindowController({
    resolveWindow: async () => {
      throw new Error('no native window');
    },
    resolveListen: async () => {
      throw new Error('no event bus');
    },
  });

  await controller.minimize();
  await controller.toggleMaximize();
  await controller.close();
  await controller.startDragging();
  assert.equal(await controller.isMaximized(), false);
  const cleanup = await controller.subscribeMaximized(() => {});
  cleanup();
});

test('<WindowControls /> renders bilingual zh-CN and en-US labels with drag-region opt-out', () => {
  configureDesktopBridge({
    ...createBrowserDesktopBridge(),
    hasNativeShell: true,
  });

  setLocale('zh-CN');
  const zhMarkup = renderToStaticMarkup(
    createElement(WindowControls, { className: 'header-chrome' }),
  );
  assert.match(zhMarkup, /class="window-controls header-chrome"/);
  assert.match(zhMarkup, /aria-label="窗口控制"/);
  assert.match(zhMarkup, /aria-label="最小化"[^>]*title="最小化"/);
  assert.match(zhMarkup, /aria-label="最大化"[^>]*title="最大化"/);
  assert.match(zhMarkup, /aria-label="关闭（隐藏到托盘）"[^>]*title="关闭（隐藏到托盘）"/);
  assert.equal((zhMarkup.match(/data-tauri-drag-region="false"/g) ?? []).length, 4);

  setLocale('en-US');
  const enMarkup = renderToStaticMarkup(createElement(WindowControls));
  assert.match(enMarkup, /class="window-controls"/);
  assert.match(enMarkup, /aria-label="Window controls"/);
  assert.match(enMarkup, /aria-label="Minimize"[^>]*title="Minimize"/);
  assert.match(enMarkup, /aria-label="Maximize"[^>]*title="Maximize"/);
  assert.match(enMarkup, /aria-label="Close \(hide to tray\)"/);
  assert.match(enMarkup, /data-maximized="false"/);
  assert.match(enMarkup, /aria-pressed="false"/);

  // Maximized state swaps label to Restore in both locales.
  const zhRestored = renderToStaticMarkup(
    createElement(WindowControlsView, {
      locale: 'zh-CN',
      maximized: true,
      onMinimize: () => {},
      onToggleMaximize: () => {},
      onClose: () => {},
    }),
  );
  assert.match(zhRestored, /aria-label="还原窗口"[^>]*title="还原窗口"/);
  assert.match(zhRestored, /aria-pressed="true"/);
  assert.match(zhRestored, /data-maximized="true"/);

  const enRestored = renderToStaticMarkup(
    createElement(WindowControlsView, {
      locale: 'en-US',
      maximized: true,
      onMinimize: () => {},
      onToggleMaximize: () => {},
      onClose: () => {},
    }),
  );
  assert.match(enRestored, /aria-label="Restore window"[^>]*title="Restore window"/);
  assert.deepEqual(getWindowControlLabels('zh-CN').restore, '还原窗口');
  assert.deepEqual(getWindowControlLabels('en-US').restore, 'Restore window');

  resetBrowserBridge();
});

test('WindowControlsView buttons invoke callbacks and block double-click bubbling', () => {
  const clicked: string[] = [];
  const tree = WindowControlsView({
    locale: 'en-US',
    maximized: false,
    onMinimize: () => clicked.push('minimize'),
    onToggleMaximize: () => clicked.push('maximize'),
    onClose: () => clicked.push('close'),
  });

  const buttons = (tree.props as { children: ReactElement[] }).children;
  assert.equal(buttons.length, 3);

  let stoppedCount = 0;
  let mouseDownStoppedCount = 0;
  const fakeEvent = {
    stopPropagation() {
      stoppedCount += 1;
    },
  } as unknown as MouseEvent<HTMLButtonElement>;
  const fakeMouseDown = {
    stopPropagation() {
      mouseDownStoppedCount += 1;
    },
  } as unknown as MouseEvent<HTMLButtonElement>;

  for (const button of buttons) {
    const props = button.props as {
      'data-tauri-drag-region': string;
      onMouseDown: (event: MouseEvent<HTMLButtonElement>) => void;
      onClick: () => void;
      onDoubleClick: (event: MouseEvent<HTMLButtonElement>) => void;
    };
    assert.equal(props['data-tauri-drag-region'], 'false');
    props.onMouseDown(fakeMouseDown);
    props.onClick();
    props.onDoubleClick(fakeEvent);
  }

  assert.deepEqual(clicked, ['minimize', 'maximize', 'close']);
  assert.equal(stoppedCount, 3);
  assert.equal(mouseDownStoppedCount, 3);
});

test('createTauriDesktopBridge.openExternal invokes open_external_url for http/https and falls back on error', async () => {
  const invoked: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const fallbackOpened: string[] = [];
  let shouldReject = false;

  const invoke: InvokeCommand = async <T>(command: string, args?: Record<string, unknown>) => {
    invoked.push({ command, args });
    if (shouldReject) {
      throw new Error('invoke rejected');
    }
    return undefined as T;
  };

  const mockBrowserWindow = {
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    navigator: { clipboard: { writeText: async () => {} } },
    open: (url: string) => {
      fallbackOpened.push(url);
      return null;
    },
  } as unknown as Window;

  const bridge = createTauriDesktopBridge(invoke, { browserWindow: mockBrowserWindow });
  bridge.openExternal('http://127.0.0.1:3000/');
  bridge.openExternal('https://example.com/path?a=1');
  bridge.openExternal('javascript:alert(1)');
  bridge.openExternal('file:///C:/Windows/win.ini');
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.deepEqual(invoked, [
    { command: 'open_external_url', args: { url: 'http://127.0.0.1:3000/' } },
    { command: 'open_external_url', args: { url: 'https://example.com/path?a=1' } },
  ]);
  assert.deepEqual(fallbackOpened, []);

  shouldReject = true;
  bridge.openExternal('http://127.0.0.1:8060/svc/demo/');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(fallbackOpened, ['http://127.0.0.1:8060/svc/demo/']);
});

test('bindWindowMaximizedState and toggleWindowMaximizedState keep maximized state synchronized', async () => {
  let maximized = true;
  let listener: ((next: boolean) => void) | null = null;
  let unsubscribed = false;

  const controller: DesktopWindowController = {
    async minimize() {},
    async toggleMaximize() {
      maximized = !maximized;
    },
    async close() {},
    async isMaximized() {
      return maximized;
    },
    async subscribeMaximized(handler) {
      listener = handler;
      return () => {
        unsubscribed = true;
        listener = null;
      };
    },
    async startDragging() {},
  };

  const states: boolean[] = [];
  const dispose = bindWindowMaximizedState(controller, (next) => states.push(next));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(states, [true]);

  const toggled = await toggleWindowMaximizedState(controller, (next) => states.push(next));
  assert.equal(toggled, false);
  assert.deepEqual(states, [true, false]);

  listener?.(true);
  assert.deepEqual(states, [true, false, true]);

  dispose();
  assert.equal(unsubscribed, true);
  listener?.(false);
  assert.deepEqual(states, [true, false, true]);
});

test('30-window-chrome.css uses only theme CSS variables and Tauri config keeps invariants', () => {
  const chromeCss = fs.readFileSync(
    path.join(repoRoot, 'web', 'src', 'styles', 'components', '30-window-chrome.css'),
    'utf8',
  );
  assert.doesNotMatch(chromeCss, /#[0-9a-fA-F]{3,8}\b/, 'no hex color literals allowed');
  assert.doesNotMatch(chromeCss, /\brgba?\s*\(/i, 'no rgb/rgba color literals allowed');
  assert.match(
    chromeCss,
    /\.window-controls__button--close:hover[\s\S]*background:\s*var\(--danger\)/,
    'close button hover must use var(--danger)',
  );

  const tauriConf = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'src-tauri', 'tauri.conf.json'), 'utf8'),
  );
  assert.equal(tauriConf.productName, 'Sovrel');
  assert.equal(tauriConf.identifier, 'com.piqiuni.aiagentworkspace');
  assert.equal(
    tauriConf.bundle?.windows?.wix?.upgradeCode,
    '2718213F-6992-5E66-8172-10B33FFA5E34',
  );
  assert.equal(tauriConf.bundle?.windows?.nsis?.installMode, 'perMachine');
  assert.equal(tauriConf.app?.windows?.[0]?.decorations, false);
  assert.equal(tauriConf.app?.windows?.[0]?.shadow, true);

  for (const capabilityFile of ['default.json', 'gateway-remote.json']) {
    const capabilities = JSON.parse(
      fs.readFileSync(
        path.join(repoRoot, 'src-tauri', 'capabilities', capabilityFile),
        'utf8',
      ),
    );
    const permissions: string[] = capabilities.permissions ?? [];
    for (const required of [
      'core:window:allow-minimize',
      'core:window:allow-maximize',
      'core:window:allow-unmaximize',
      'core:window:allow-toggle-maximize',
      'core:window:allow-internal-toggle-maximize',
      'core:window:allow-close',
      'core:window:allow-is-maximized',
      'core:window:allow-start-dragging',
      'allow-desktop-bridge',
    ]) {
      assert.ok(
        permissions.includes(required),
        `${capabilityFile} missing required permission ${required}`,
      );
    }
    assert.equal(
      permissions.includes('core:window:allow-destroy'),
      false,
      `${capabilityFile}: close button must never bypass CloseRequested tray hiding via destroy`,
    );
  }

  const desktopBridgeToml = fs.readFileSync(
    path.join(repoRoot, 'src-tauri', 'permissions', 'desktop-bridge.toml'),
    'utf8',
  );
  assert.match(
    desktopBridgeToml,
    /"open_external_url"/,
    'desktop-bridge.toml must allow open_external_url',
  );
});

test('30-window-chrome.css renders cleanly in dark and light themes without overflow', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
  } catch {
    context.skip('Chromium/Edge is unavailable for window chrome visual check');
    return;
  }

  try {
    configureDesktopBridge({
      ...createBrowserDesktopBridge(),
      hasNativeShell: true,
    });
    setLocale('en-US');

    const styles = [
      loadCss('theme.css', 'components.css'),
      fs.readFileSync(
        path.join(repoRoot, 'web', 'src', 'styles', 'components', '30-window-chrome.css'),
        'utf8',
      ),
    ].join('\n');

    const markup = `
      <header class="workspace-header" data-tauri-drag-region>
        <div class="workspace-header__title" data-tauri-drag-region>
          <span class="workspace-header__name">Sovrel</span>
        </div>
        <div class="workspace-header__actions">
          ${renderToStaticMarkup(createElement(WindowControls))}
        </div>
      </header>`;

    const page = await browser.newPage({ viewport: { width: 1024, height: 120 } });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    for (const theme of ['dark', 'light'] as const) {
      await page.setContent(`<style>${styles}</style>${markup}`);
      await page.evaluate((nextTheme) => {
        document.documentElement.dataset.theme = nextTheme;
        document.documentElement.style.colorScheme = nextTheme;
      }, theme);

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      assert.equal(overflow, false, `${theme} header must not overflow horizontally`);

      const closeBtn = page.locator('.window-controls__button--close');
      assert.equal(await closeBtn.count(), 1);
      await closeBtn.hover();
      const { hoverBg, dangerBg } = await closeBtn.evaluate((el) => {
        const probe = document.createElement('div');
        probe.style.backgroundColor = 'var(--danger)';
        document.body.appendChild(probe);
        const expected = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return {
          hoverBg: getComputedStyle(el).backgroundColor,
          dangerBg: expected,
        };
      });
      assert.equal(hoverBg, dangerBg, `${theme} close hover background must match var(--danger)`);
    }
    await page.close();
  } finally {
    resetBrowserBridge();
    await browser.close();
  }
});
