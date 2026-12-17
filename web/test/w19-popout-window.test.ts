import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale, tNow } from '../src/i18n/store';
import { createBrowserDesktopBridge, createTauriDesktopBridge } from '../src/lib/desktop';
import {
  buildPopoutUrl,
  parsePopoutRequest,
  parsePopoutRoute,
} from '../src/lib/popoutRoute';
import { buildSessionContextMenuItems } from '../src/lib/sessionContextMenu';
import type { SessionSummary } from '../src/lib/api';
import { PopoutRouteErrorView } from '../src/views/PopoutRouteErrorView';

Object.assign(globalThis, { React });

test('#204 parsePopoutRoute & buildPopoutUrl round-trip host and session parameters safely', () => {
  const url = buildPopoutUrl('zgca-host', 'agy:conv-1234');
  assert.equal(url, '/?mode=popout&host=zgca-host&session=agy%3Aconv-1234');
  assert.deepEqual(parsePopoutRoute(url.slice(1)), {
    hostId: 'zgca-host',
    sessionId: 'agy:conv-1234',
  });
  assert.equal(parsePopoutRoute('?quick=1'), null);
  assert.equal(parsePopoutRoute('?mode=popout&host=only'), null);
});

test('#358 popout links report malformed host/session instead of falling through to a blank route', () => {
  assert.deepEqual(parsePopoutRequest('?mode=popout&host=h&session=s'), {
    requested: true,
    route: { hostId: 'h', sessionId: 's' },
    error: null,
  });
  assert.deepEqual(parsePopoutRequest('?mode=popout'), {
    requested: true,
    route: null,
    error: 'missing_host',
  });
  assert.deepEqual(parsePopoutRequest('?mode=popout&host=h'), {
    requested: true,
    route: null,
    error: 'missing_session',
  });
  assert.equal(parsePopoutRequest(`?mode=popout&host=h&session=${'x'.repeat(257)}`).error, 'invalid_session');
  assert.equal(parsePopoutRequest('?mode=popout&host=h%0As&session=s').error, 'invalid_host');
  assert.deepEqual(parsePopoutRequest('?quick=1'), {
    requested: false,
    route: null,
    error: null,
  });
});

test('#358 a malformed popout route renders a retryable error surface', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    React.createElement(PopoutRouteErrorView, { error: 'missing_session' }),
  );
  assert.match(html, /data-testid="popout-route-error"/);
  assert.match(html, /session identifier is missing/);
  assert.match(html, /data-testid="popout-route-retry"/);
  assert.match(html, /Close window/);
});

test('#204 buildSessionContextMenuItems exposes open in new window action and invokes bridge', async () => {
  setLocale('zh-CN');
  let popped: { hostId: string; sessionId: string } | null = null;
  const session: SessionSummary = {
    id: 'codex-1',
    title: 'Multi-GPU telemetry',
    cwd: '/repo',
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: 1_796_700_000_000,
    createdAt: 1_796_699_000_000,
    status: 'idle',
    model: 'gpt-5',
    reasoningEffort: 'medium',
    preview: null,
    liveOwner: null,
    ownership: 'hub-owned',
    rolloutPath: null,
  };
  const items = buildSessionContextMenuItems({
    hostId: 'h1',
    session,
    isUnread: false,
    t: tNow,
    handlers: {
      onOpenSession: () => {},
      onOpenSessionInSplit: () => {},
      onOpenSessionInNewWindow: (hostId, s) => {
        popped = { hostId, sessionId: s.id };
      },
    },
  });
  const popoutItem = items.find((item) => item.id === 'session-open-new-window');
  assert.ok(popoutItem && popoutItem.kind !== 'separator');
  assert.equal(popoutItem.label, '在独立新窗口中打开');
  await popoutItem.onSelect();
  assert.deepEqual(popped, { hostId: 'h1', sessionId: 'codex-1' });

  const openedUrls: string[] = [];
  const browserBridge = createBrowserDesktopBridge({
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    open: (url: string) => {
      openedUrls.push(url);
      return {};
    },
  } as unknown as Window);
  const browserOk = await browserBridge.openSessionWindow?.({
    hostId: 'h1',
    sessionId: 'codex-1',
    title: 'Test',
  });
  assert.equal(browserOk, true);
  assert.equal(openedUrls[0], '/?mode=popout&host=h1&session=codex-1');

  const invoked: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  const tauriBridge = createTauriDesktopBridge(async (cmd, args) => {
    invoked.push({ cmd, args });
    return 'session-0123456789abcdef' as never;
  });
  const tauriOk = await tauriBridge.openSessionWindow?.({
    hostId: 'h1',
    sessionId: 'codex-1',
    title: 'Test',
  });
  assert.equal(tauriOk, true);
  assert.equal(invoked[0]?.cmd, 'open_session_window');
});

test('#204 Tauri capabilities & CSS tokens enforce window scope and zero literal colors', () => {
  const root = path.resolve(import.meta.dirname, '..', '..');
  for (const rel of [
    'src-tauri/capabilities/default.json',
    'src-tauri/capabilities/gateway-remote.json',
  ]) {
    const doc = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')) as {
      windows?: string[];
      permissions?: string[];
    };
    assert.ok(doc.windows?.includes('session-*'), `${rel} missing session-* window scope`);
    assert.equal(doc.permissions?.includes('core:window:allow-destroy'), false);
  }
  const permToml = fs.readFileSync(
    path.join(root, 'src-tauri/permissions/desktop-bridge.toml'),
    'utf8',
  );
  assert.ok(permToml.includes('"open_session_window"'));

  const css = fs.readFileSync(
    path.resolve(import.meta.dirname, '..', 'src', 'styles', 'components', '64-w19-popout.css'),
    'utf8',
  );
  assert.equal(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(css), false);
});
