import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';

setLocale('en-US');

import {
  configureDesktopBridge,
  createBrowserDesktopBridge,
  createTauriDesktopBridge,
  desktopBridge,
  type GatewayStatus,
  type InvokeCommand,
} from '../src/lib/desktop';
import {
  describeDiagnostics,
  logsDirectory,
  QUIT_APP_CONFIRMATION,
} from '../src/lib/diagnostics';

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });
const { SettingsDrawer } = await import('../src/views/SettingsDrawer');

const readyStatus: GatewayStatus = {
  phase: 'ready',
  message: null,
  logPath: 'C:\\Users\\tester\\AppData\\logs\\gateway.log',
  baseUrl: 'http://127.0.0.1:8060',
  managed: true,
  version: '0.1.22',
  productVersion: '0.1.22',
};

test('native desktop bridge maps diagnostics commands without extra arguments', async () => {
  const calls: { command: string; args?: Record<string, unknown> }[] = [];
  const invoke: InvokeCommand = async <T>(
    command: string,
    args?: Record<string, unknown>,
  ): Promise<T> => {
    calls.push({ command, args });
    if (command === 'gateway_status') return readyStatus as T;
    if (command === 'quit_app') return undefined as T;
    if (command === 'open_logs_dir') {
      return {
        ok: true,
        path: 'C:\\Users\\tester\\AppData\\logs',
        error: null,
      } as T;
    }
    throw new Error(`unexpected command ${command}`);
  };

  const bridge = createTauriDesktopBridge(invoke);
  assert.equal(bridge.hasNativeShell, true);
  assert.equal((await bridge.gatewayStatus())?.version, '0.1.22');
  assert.equal(await bridge.quitApp(), true);
  assert.deepEqual(await bridge.openLogsDir(), {
    ok: true,
    path: 'C:\\Users\\tester\\AppData\\logs',
    error: null,
  });
  assert.deepEqual(
    calls.map((call) => call.command),
    ['gateway_status', 'quit_app', 'open_logs_dir'],
  );
  assert.equal(calls[2]?.args, undefined, 'open_logs_dir must not accept a path');
});

test('browser bridge never fakes native quit or log commands', async () => {
  configureDesktopBridge(createBrowserDesktopBridge());
  assert.equal(desktopBridge.hasNativeShell, false);
  assert.equal(await desktopBridge.quitApp(), false);
  assert.equal(await desktopBridge.openLogsDir(), null);
  assert.equal(await desktopBridge.gatewayStatus(), null);
});

test('diagnostics rows expose app, Gateway, base URL, and log directory', () => {
  const view = describeDiagnostics(readyStatus, true);
  assert.deepEqual(view.rows, [
    { label: 'App', value: '0.1.22' },
    { label: 'Gateway', value: 'ready \u00b7 0.1.22' },
    { label: 'URL', value: 'http://127.0.0.1:8060' },
    { label: 'Logs', value: 'C:\\Users\\tester\\AppData\\logs' },
  ]);
  assert.equal(view.canRestartGateway, true);
  assert.equal(view.canOpenLogs, true);
  assert.equal(view.canQuitApp, true);

  const browser = describeDiagnostics(readyStatus, false);
  assert.equal(browser.canRestartGateway, false);
  assert.equal(browser.canOpenLogs, false);
  assert.equal(browser.canQuitApp, false);

  assert.equal(
    logsDirectory('/home/tester/.local/share/ai-agent-workspace/logs/gateway.log'),
    '/home/tester/.local/share/ai-agent-workspace/logs',
  );
  assert.equal(logsDirectory('gateway.log'), '');
  assert.match(QUIT_APP_CONFIRMATION, /Gateway will stop/);
});

test('diagnostics rows surface Quick Compose shortcut registration and conflicts', () => {
  const registered = describeDiagnostics(
    {
      ...readyStatus,
      quickComposeShortcut: {
        shortcut: 'Ctrl+Shift+Space',
        registered: true,
        error: null,
      },
    },
    true,
  );
  assert.deepEqual(registered.rows[registered.rows.length - 1], {
    label: 'Quick Compose shortcut',
    value: 'Ctrl+Shift+Space \u00b7 registered',
  });

  const conflict = describeDiagnostics(
    {
      ...readyStatus,
      quickComposeShortcut: {
        shortcut: 'Ctrl+Shift+Space',
        registered: false,
        error: 'HotKey already registered by IME',
      },
    },
    true,
  );
  assert.deepEqual(conflict.rows[conflict.rows.length - 1], {
    label: 'Quick Compose shortcut',
    value:
      'Ctrl+Shift+Space \u00b7 unavailable (may conflict with IME or another app) (HotKey already registered by IME)',
    tone: 'warn',
  });
});

test('settings render native diagnostics actions before confirmation', () => {
  configureDesktopBridge({
    ...createBrowserDesktopBridge(),
    hasNativeShell: true,
  });
  const markup = renderToStaticMarkup(
    createElement(SettingsDrawer, {
      user: { id: 'user-1', username: 'tester', role: 'admin' },
      hosts: [],
      logicalProjects: [],
      onLogicalProjectsChange: () => {},
      onSetHostEnabled: async () => {
        throw new Error('not used by static render');
      },
      onAddHost: () => {},
      onEditHost: () => {},
      onClose: () => {},
      onAttentionMutedChange: () => {},
      onSignedOut: () => {},
      onNewSession: () => {},
      onDelegateTask: () => {},
      initialGroup: 'diagnostics',
    }),
  );

  assert.match(markup, /Diagnostics/);
  assert.match(markup, /Restart Gateway/);
  assert.match(markup, /Open logs/);
  assert.match(markup, /Quit app/);
  assert.doesNotMatch(markup, /Quit and stop Gateway/);
  assert.doesNotMatch(markup, /Native app commands are unavailable/);
});

test('settings render an unsupported state instead of native buttons in a browser', () => {
  configureDesktopBridge(createBrowserDesktopBridge());
  const markup = renderToStaticMarkup(
    createElement(SettingsDrawer, {
      user: { id: 'user-1', username: 'tester', role: 'admin' },
      hosts: [],
      logicalProjects: [],
      onLogicalProjectsChange: () => {},
      onSetHostEnabled: async () => {
        throw new Error('not used by static render');
      },
      onAddHost: () => {},
      onEditHost: () => {},
      onClose: () => {},
      onAttentionMutedChange: () => {},
      onSignedOut: () => {},
      onNewSession: () => {},
      onDelegateTask: () => {},
      initialGroup: 'diagnostics',
    }),
  );

  assert.match(markup, /Native app commands are unavailable/);
  assert.doesNotMatch(markup, /Restart Gateway/);
  assert.doesNotMatch(markup, /Open logs/);
  assert.doesNotMatch(markup, />Quit app</);
});
