import assert from 'node:assert/strict';
import test from 'node:test';
import { configureHubClient, createHubClient } from '../src/lib/api/core';
import {
  clearMediaErrorCache,
  diagnoseImageFailure,
  formatMediaError,
  mediaErrorKeyFor,
} from '../src/lib/mediaError';
import { connectEventStream, type StreamPhase } from '../src/lib/sse';
import { resolveAgyConversationId } from '../src/lib/sessionStream';

const enLabels: Record<string, string> = {
  'console.item.imageError.notFound': 'File not found or moved',
  'console.item.imageError.empty': 'File is empty',
  'console.item.imageError.tooLarge': 'File exceeds size limit',
  'console.item.imageError.permissionDenied': 'Permission denied reading file',
  'console.item.imageError.outsideScope': 'Path is outside allowed workspace scope',
  'console.item.imageError.isDirectory': 'Path is a directory, not an image',
  'console.item.imageError.invalidPath': 'Invalid image path or missing working directory',
  'console.item.imageError.tokenMissing': 'Missing valid media access token',
  'console.item.imageError.unsupported': 'Unsupported media type',
  'console.item.imageError.hostUnavailable': 'Host is disabled or unavailable',
  'console.item.imageError.unreadable': 'Unable to read image through this Host',
  'console.item.imageError.decode': 'Image data could not be decoded',
  'console.item.imageError.external': 'External image failed to load',
  'console.item.imageError.network': 'Network or connection error',
  'console.item.imageError.http': 'Request failed (HTTP {status})',
};

const t = (key: string, params?: Record<string, string | number>) => {
  const template = enLabels[key] ?? key;
  return params?.status !== undefined
    ? template.replace('{status}', String(params.status))
    : template;
};

test('Issue #378: mediaErrorKeyFor maps server codes and HTTP statuses cleanly', () => {
  assert.equal(mediaErrorKeyFor(404, 'media_not_found'), 'console.item.imageError.notFound');
  assert.equal(mediaErrorKeyFor(422, 'media_empty'), 'console.item.imageError.empty');
  assert.equal(mediaErrorKeyFor(413, 'media_too_large'), 'console.item.imageError.tooLarge');
  assert.equal(mediaErrorKeyFor(403, 'media_permission_denied'), 'console.item.imageError.permissionDenied');
  assert.equal(mediaErrorKeyFor(403, 'path_outside_scope'), 'console.item.imageError.outsideScope');
  assert.equal(mediaErrorKeyFor(400, 'media_is_directory'), 'console.item.imageError.isDirectory');
  assert.equal(mediaErrorKeyFor(400, 'invalid_path'), 'console.item.imageError.invalidPath');
  assert.equal(mediaErrorKeyFor(400, 'media_token_required'), 'console.item.imageError.tokenMissing');
  assert.equal(mediaErrorKeyFor(415, 'unsupported_media_type'), 'console.item.imageError.unsupported');
  assert.equal(mediaErrorKeyFor(409, 'host_disabled'), 'console.item.imageError.hostUnavailable');
  assert.equal(mediaErrorKeyFor(502, 'media_unreadable'), 'console.item.imageError.unreadable');
  assert.equal(mediaErrorKeyFor(500, null), 'console.item.imageError.http');
  assert.equal(mediaErrorKeyFor(null, null), 'console.item.imageError.network');
});

test('Issue #378: diagnoseImageFailure caches probes, skips external URLs, and aborts 2xx bodies', async () => {
  clearMediaErrorCache();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let aborted = false;

  try {
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: 'media not found', code: 'media_not_found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const first = await diagnoseImageFailure('/api/hosts/h1/media?media=tok1');
    const second = await diagnoseImageFailure('/api/hosts/h1/media?media=tok1');
    assert.equal(calls, 1, 'diagnosis should be cached per URL');
    assert.equal(first.status, 404);
    assert.equal(second.code, 'media_not_found');
    assert.equal(formatMediaError(first, t), 'File not found or moved (404)');

    const ext = await diagnoseImageFailure('https://cdn.example.com/live-390.png');
    assert.equal(calls, 1, 'external URL should not trigger diagnostic fetch');
    assert.equal(ext.key, 'console.item.imageError.external');

    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    }) as typeof fetch;

    const okDiag = await diagnoseImageFailure('/api/hosts/h1/media?media=tok2');
    assert.equal(okDiag.key, 'console.item.imageError.decode');
    assert.equal(aborted, true, '2xx probe must abort immediately without consuming image bytes');
  } finally {
    globalThis.fetch = originalFetch;
    clearMediaErrorCache();
  }
});

test('Issue #367: connectEventStream surfaces 404 JSON detail and fails fast without retry', async () => {
  const originalWindow = (globalThis as Record<string, unknown>).window;
  let fetchCalls = 0;
  const phases: Array<{ phase: StreamPhase; attempt: number; detail?: string }> = [];

  (globalThis as Record<string, unknown>).window = {
    setTimeout,
    clearTimeout,
  };

  configureHubClient(
    createHubClient({
      fetcher: (async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({ error: 'AGY conversation not found', code: 'not_found' }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    }),
  );

  try {
    await new Promise<void>((resolve) => {
      connectEventStream(
        '/hosts/ssh-1/agy/conversations/abc/stream',
        {
          onEvent: () => {},
          onPhase: (phase, attempt, detail) => {
            phases.push({ phase, attempt, detail });
            if (phase === 'failed' || phase === 'retrying') resolve();
          },
        },
        { maxRetries: 4, retryBaseDelayMs: 5, retryMaxDelayMs: 10 },
      );
    });

    assert.equal(fetchCalls, 1, 'permanent 404 must not retry');
    const last = phases.at(-1);
    assert.equal(last?.phase, 'failed');
    assert.equal(last?.detail, 'Stream HTTP 404: AGY conversation not found');
  } finally {
    configureHubClient(createHubClient());
    if (originalWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = originalWindow;
    }
  }
});

test('Issue #367: resolveAgyConversationId never truncates unprefixed AGY IDs', () => {
  assert.equal(
    resolveAgyConversationId('agy:12345678-abcd', null, 'agy'),
    '12345678-abcd',
  );
  assert.equal(
    resolveAgyConversationId('12345678-abcd', null, 'agy'),
    '12345678-abcd',
  );
  assert.equal(
    resolveAgyConversationId('tab-1', { provider: 'agy', nativeId: 'native-xyz' }, 'agy'),
    'native-xyz',
  );
});
