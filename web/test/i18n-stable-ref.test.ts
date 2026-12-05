import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Translator } from '../src/i18n/store';

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

Object.assign(globalThis, { React, localStorage: new MemoryStorage() });

const {
  getLocale,
  registerCatalogMessages,
  setLocale,
  subscribeLocale,
  useT,
} = await import('../src/i18n/store');
const { NodesRemoteView } = await import('../src/views/nodes/NodesRemoteView');

function captureTranslator(): Translator {
  let captured: Translator | null = null;
  function Probe() {
    captured = useT();
    return createElement('span', null, captured.locale);
  }
  renderToStaticMarkup(createElement(Probe));
  assert.ok(captured, 'expected useT() to return a Translator');
  return captured;
}

test('useT returns reference-stable Translator and t function per locale', () => {
  setLocale('zh-CN');
  const first = captureTranslator();
  const second = captureTranslator();
  assert.equal(first.locale, 'zh-CN');
  assert.equal(first, second, 'repeated renders must reuse the exact Translator object');
  assert.equal(first.t, second.t, 'repeated renders must reuse the exact t function');

  setLocale('en-US');
  const enFirst = captureTranslator();
  const enSecond = captureTranslator();
  assert.equal(enFirst.locale, 'en-US');
  assert.notEqual(enFirst, first);
  assert.notEqual(enFirst.t, first.t);
  assert.equal(enFirst, enSecond);
  assert.equal(enFirst.t, enSecond.t);

  setLocale('zh-CN');
  const backToZh = captureTranslator();
  assert.equal(backToZh, first, 'switching back reuses cached zh-CN Translator');
  assert.equal(backToZh.t, first.t);
});

test('registerCatalogMessages notifies only on new or changed keys without drifting useT reference', () => {
  setLocale('zh-CN');
  const before = captureTranslator();
  let notifications = 0;
  const unsubscribe = subscribeLocale(() => {
    notifications += 1;
  });

  try {
    // Re-registering an existing identical key must not trigger subscribers.
    registerCatalogMessages('zh-CN', { 'common.action.save': '保存' });
    assert.equal(notifications, 0);

    // Registering a brand-new key notifies once so lazy copy renders, while
    // keeping the Translator and t function references strictly identical.
    const dynamicKey = 'test.lazy.stableRefKey' as never;
    registerCatalogMessages('zh-CN', { [dynamicKey]: '动态文案' });
    assert.equal(notifications, 1);

    const after = captureTranslator();
    assert.equal(after, before);
    assert.equal(after.t, before.t);
    assert.equal(after.t(dynamicKey), '动态文案');

    // Re-registering the same new key again is a no-op.
    registerCatalogMessages('zh-CN', { [dynamicKey]: '动态文案' });
    assert.equal(notifications, 1);

    // Registering for the non-active locale updates its catalog silently.
    registerCatalogMessages('en-US', { [dynamicKey]: 'Dynamic copy' });
    assert.equal(notifications, 1);
    assert.equal(getLocale(), 'zh-CN');
  } finally {
    unsubscribe();
  }
});

test('NodesRemoteView renders quick Open Terminal button only for enabled online hosts', () => {
  setLocale('zh-CN');
  const html = renderToStaticMarkup(
    createElement(NodesRemoteView, {
      user: { id: 'u1', username: 'admin', role: 'admin' },
      hosts: [
        {
          id: 'h-online',
          name: 'Local Workstation',
          kind: 'local',
          status: 'online',
          enabled: true,
          lastSeenAt: Date.now(),
          error: null,
          serverVersion: '0.172.0',
        },
        {
          id: 'h-offline',
          name: 'Offline Box',
          kind: 'ssh',
          status: 'offline',
          enabled: true,
          lastSeenAt: null,
          error: 'unreachable',
          serverVersion: null,
        },
        {
          id: 'h-disabled',
          name: 'Disabled Box',
          kind: 'ssh',
          status: 'online',
          enabled: false,
          lastSeenAt: null,
          error: null,
          serverVersion: null,
        },
      ],
      services: [],
      onAddHost: () => {},
      onImportSshConfig: () => {},
      onEditHost: () => {},
      onSetHostEnabled: async (host) => host,
      onOpenHostTerminal: () => {},
      onOpenServiceTab: () => {},
      onOpenServices: () => {},
      onOpenSettings: () => {},
    }),
  );

  assert.match(html, /data-host-open-terminal="h-online"/);
  assert.match(html, /打开终端/);
  assert.doesNotMatch(html, /data-host-open-terminal="h-offline"/);
  assert.doesNotMatch(html, /data-host-open-terminal="h-disabled"/);
});
