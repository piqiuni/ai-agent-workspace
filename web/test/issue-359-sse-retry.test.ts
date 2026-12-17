import assert from 'node:assert/strict';
import test from 'node:test';

import { configureHubClient, createHubClient } from '../src/lib/api';
import { connectEventStream, type StreamPhase } from '../src/lib/sse';

const originalWindow = globalThis.window;
Object.assign(globalThis, {
  window: {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  },
});

test.after(() => {
  if (originalWindow) globalThis.window = originalWindow;
});

test('manual retry ignores late responses and trailing frames after close', async () => {
  const old = Promise.withResolvers<Response>();
  let requests = 0;
  configureHubClient(createHubClient({
    fetcher: async () => ++requests === 1 ? old.promise :
      new Response('event: snapshot\ndata: 1\n\nevent: snapshot\ndata: 2\n\n'),
  }));
  const events: unknown[] = [];
  const phases: StreamPhase[] = [];
  const handle = connectEventStream('/fixture/retry', {
    onPhase: phase => phases.push(phase),
    onEvent: (_, data) => { events.push(data); handle.close(); },
  });
  handle.retry();
  await new Promise(resolve => setImmediate(resolve));
  old.resolve(new Response('event: snapshot\ndata: 3\n\n'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(phases, ['connecting', 'connecting', 'live', 'stopped']);
  assert.deepEqual(events, [1]);
});

test('empty HTTP successes do not restart a finite reconnect budget', { timeout: 2500 }, async () => {
  let requests = 0;
  configureHubClient(createHubClient({ fetcher: async () => {
    requests++;
    return new Response('');
  } }));
  const failed = Promise.withResolvers<void>();
  const handle = connectEventStream('/fixture/eof', {
    onPhase: phase => { if (phase === 'failed') failed.resolve(); },
    onEvent: () => {},
  }, { maxRetries: 2, retryBaseDelayMs: 1 });
  try {
    await failed.promise;
    assert.equal(requests, 3);
  } finally {
    handle.close();
  }
});

test('session-style streams stop after a finite retry budget and expose a manual retry', async () => {
  let mode: 'fail' | 'succeed' = 'fail';
  let fetches = 0;
  configureHubClient(
    createHubClient({
      fetcher: async () => {
        fetches += 1;
        if (mode === 'fail') return new Response('', { status: 503 });
        return new Response('event: meta\ndata: {}\n\n', { status: 200 });
      },
    }),
  );

  const phases: Array<{ phase: StreamPhase; attempt: number; detail?: string }> = [];
  let failed: () => void = () => {};
  let live: () => void = () => {};
  const handle = connectEventStream(
    '/fixture/stream',
    {
      onEvent: () => {},
      onPhase: (phase, attempt, detail) => {
        phases.push({ phase, attempt, detail });
        if (phase === 'failed') failed();
        if (phase === 'live') live();
      },
    },
    { maxRetries: 2, retryBaseDelayMs: 1, retryMaxDelayMs: 2 },
  );

  await new Promise<void>((resolve) => {
    failed = resolve;
    setTimeout(() => resolve(), 2_000);
  });
  assert.equal(fetches, 3, 'initial attempt plus two bounded retries');
  assert.equal(phases.some((entry) => entry.phase === 'failed'), true);
  assert.equal(phases.filter((entry) => entry.phase === 'retrying').length, 2);
  assert.equal(
    phases.find((entry) => entry.phase === 'failed')?.attempt,
    2,
  );
  assert.match(
    phases.find((entry) => entry.phase === 'failed')?.detail ?? '',
    /503/,
  );

  mode = 'succeed';
  handle.retry();
  await new Promise<void>((resolve) => {
    live = resolve;
    setTimeout(() => resolve(), 1_000);
  });
  assert.equal(phases.some((entry) => entry.phase === 'live'), true);
  handle.close();
  assert.equal(phases.at(-1)?.phase, 'stopped');
});
