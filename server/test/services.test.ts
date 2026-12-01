import assert from 'node:assert/strict';
import test from 'node:test';
import {
  configureHubClient,
  createHubClient,
  fetchHubStream,
  mediaUrlOf,
} from '../../web/src/lib/api.js';
import {
  configureDesktopBridge,
  createBrowserDesktopBridge,
  desktopBridge,
} from '../../web/src/lib/desktop.js';
import { consumeActivityOpenRequest } from '../../web/src/lib/activityOpen.js';

test('HubClient resolves API paths and applies its configured credentials', async () => {
  let requestedUrl = '';
  let requestedInit: RequestInit | undefined;
  const client = createHubClient({
    baseUrl: 'http://127.0.0.1:8060/api/',
    credentials: 'include',
    fetcher: async (input, init) => {
      requestedUrl = String(input);
      requestedInit = init;
      return new Response('ok');
    },
  });

  const response = await client.fetch('/hosts?limit=5', {
    headers: { Accept: 'application/json' },
  });

  assert.equal(client.baseUrl, 'http://127.0.0.1:8060/api');
  assert.equal(client.url('/hosts'), 'http://127.0.0.1:8060/api/hosts');
  assert.equal(requestedUrl, 'http://127.0.0.1:8060/api/hosts?limit=5');
  assert.equal(requestedInit?.credentials, 'include');
  assert.equal(response.status, 200);
});

test('configured HubClient supplies stream requests and media URLs', async () => {
  const requested: string[] = [];
  const client = createHubClient({
    baseUrl: 'https://gateway.example.test/api',
    credentials: 'include',
    fetcher: async (input) => {
      requested.push(String(input));
      return new Response('event: ready\n\n');
    },
  });

  configureHubClient(client);
  try {
    const response = await fetchHubStream('/hosts/host-1/events');
    assert.equal(response.status, 200);
    assert.equal(
      mediaUrlOf('host-1', 'opaque-token-1'),
      'https://gateway.example.test/api/hosts/host-1/media?media=opaque-token-1',
    );
    assert.deepEqual(requested, ['https://gateway.example.test/api/hosts/host-1/events']);
  } finally {
    configureHubClient(createHubClient());
  }
});

test('browser DesktopBridge delegates storage, clipboard and external links', async () => {
  const values = new Map<string, string>();
  let copiedText = '';
  let openedUrl = '';
  const target = {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
    navigator: { clipboard: { writeText: async (text: string) => { copiedText = text; } } },
    open: (url: string) => { openedUrl = url; return null; },
  } as unknown as Window;

  const bridge = createBrowserDesktopBridge(target);
  bridge.storage.setItem('draft', 'message');
  assert.equal(bridge.storage.getItem('draft'), 'message');
  await bridge.copyText('copy me');
  bridge.openExternal('https://example.test');
  bridge.storage.removeItem('draft');

  assert.equal(copiedText, 'copy me');
  assert.equal(openedUrl, 'https://example.test');
  assert.equal(bridge.storage.getItem('draft'), null);
  assert.equal(await bridge.consumeActivityOpen(), false);
});

test('DesktopBridge routes UI calls through the configured shell implementation', async () => {
  const calls: string[] = [];
  let activityConsumed = false;
  configureDesktopBridge({
    storage: {
      getItem: (key) => `value:${key}`,
      setItem: (key, value) => calls.push(`set:${key}:${value}`),
      removeItem: (key) => calls.push(`remove:${key}`),
    },
    copyText: async (text) => { calls.push(`copy:${text}`); },
    openExternal: (url) => calls.push(`open:${url}`),
    consumeActivityOpen: async () => {
      calls.push('consume:activity');
      activityConsumed = true;
      return true;
    },
    serveActivityOpen: async (handler) => {
      calls.push('serve:activity');
      handler();
      return () => calls.push('unlisten:activity');
    },
  });

  try {
    assert.equal(desktopBridge.storage.getItem('draft'), 'value:draft');
    desktopBridge.storage.setItem('draft', 'hello');
    desktopBridge.storage.removeItem('draft');
    await desktopBridge.copyText('copy me');
    desktopBridge.openExternal('https://example.test');
    assert.equal(await desktopBridge.consumeActivityOpen(), true);
    assert.equal(activityConsumed, true);
    const unlisten = await desktopBridge.serveActivityOpen(() => calls.push('event:activity'));
    unlisten();
    assert.deepEqual(calls, [
      'set:draft:hello',
      'remove:draft',
      'copy:copy me',
      'open:https://example.test',
      'consume:activity',
      'serve:activity',
      'event:activity',
      'unlisten:activity',
    ]);
  } finally {
    configureDesktopBridge(createBrowserDesktopBridge());
  }
});

test('a pre-subscription Activity request is consumed exactly once', async () => {
  let pending = true;
  let opened = 0;
  const source = {
    consumeActivityOpen: async () => {
      const value = pending;
      pending = false;
      return value;
    },
  };

  assert.equal(
    await consumeActivityOpenRequest(source, () => { opened += 1; }),
    true,
  );
  assert.equal(opened, 1);
  assert.equal(
    await consumeActivityOpenRequest(source, () => { opened += 1; }),
    false,
  );
  assert.equal(opened, 1);
});
