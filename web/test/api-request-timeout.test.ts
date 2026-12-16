import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ApiError,
  configureHubClient,
  createHubClient,
  requestWithTimeout,
} from '../src/lib/api/core';

test('requestWithTimeout aborts a stalled Hub request and returns a clear error', async () => {
  configureHubClient(
    createHubClient({
      fetcher: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        }),
    }),
  );

  await assert.rejects(
    requestWithTimeout('/hosts/local/sessions/stalled', {}, 25),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 504);
      assert.match(error.message, /timed out/);
      return true;
    },
  );
  configureHubClient(createHubClient());
});
