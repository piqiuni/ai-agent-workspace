import assert from 'node:assert/strict';
import test from 'node:test';
import { api, configureHubClient, createHubClient } from '../src/lib/api';

type Call = {
  path: string;
  method: string;
  headers: Headers;
  body?: BodyInit | null;
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installFetcher(
  handler: (call: Call, index: number) => Response | Promise<Response>,
): { calls: Call[] } {
  const calls: Call[] = [];
  configureHubClient(
    createHubClient({
      baseUrl: '/api',
      fetcher: async (input, init) => {
        const url = new URL(String(input), 'http://localhost');
        const call = {
          path: `${url.pathname}${url.search}`,
          method: (init?.method ?? 'GET').toUpperCase(),
          headers: new Headers(init?.headers),
          body: init?.body,
        };
        calls.push(call);
        return handler(call, calls.length - 1);
      },
    }),
  );
  return { calls };
}

test('refreshes CSRF once and retries a rejected JSON mutation', async () => {
  const { calls } = installFetcher((call) => {
    if (call.path === '/api/projects' && calls.length === 1) {
      return jsonResponse({ error: 'csrf token required', code: 'csrf_token_invalid' }, 403);
    }
    if (call.path === '/api/auth/csrf') return jsonResponse({ token: 'csrf-1' });
    return jsonResponse({ project: { id: 'p1', name: 'Demo' } });
  });

  await api.createProject('Demo');

  assert.deepEqual(calls.map(({ path, method }) => `${method} ${path}`), [
    'POST /api/projects',
    'GET /api/auth/csrf',
    'POST /api/projects',
  ]);
  assert.equal(calls[2]?.headers.get('X-CSRF-Token'), 'csrf-1');
});

test('retries upload after CSRF refresh and does not retry a GET', async () => {
  const { calls } = installFetcher((call) => {
    if (call.path === '/api/hosts' && call.method === 'GET') {
      return jsonResponse({ error: 'forbidden', code: 'csrf_token_invalid' }, 403);
    }
    if (call.path === '/api/auth/csrf') return jsonResponse({ token: 'csrf-2' });
    if (call.path === '/api/hosts/h1/media' && !call.headers.get('X-CSRF-Token')) {
      return jsonResponse({ error: 'csrf token required', code: 'csrf_token_invalid' }, 403);
    }
    if (call.path === '/api/hosts/h1/media') return jsonResponse({ id: 'm1' });
    return jsonResponse({ ok: true });
  });

  await assert.rejects(() => api.hosts(), /forbidden/);
  await api.uploadMedia('h1', {} as File);

  assert.deepEqual(calls.map(({ path, method }) => `${method} ${path}`), [
    'GET /api/hosts',
    'POST /api/hosts/h1/media',
    'GET /api/auth/csrf',
    'POST /api/hosts/h1/media',
  ]);
  assert.equal(calls[3]?.headers.get('X-CSRF-Token'), 'csrf-2');
});

test('reads delegation scheduler projection with bounded policy query', async () => {
  const { calls } = installFetcher(() =>
    jsonResponse({
      revision: 'delegation-schedule-v1',
      computedAt: 1,
      policy: { readOnly: true },
      admission: { limits: { maxParallel: 2, maxPerHost: 1, maxPerWorkspace: 1 } },
      tasks: [],
    }),
  );
  const result = await api.delegationSchedule({
    maxParallel: 2,
    maxPerHost: 1,
    maxPerWorkspace: 1,
  });
  assert.equal(result.revision, 'delegation-schedule-v1');
  assert.equal(calls[0]?.path, '/api/delegations/schedule?maxParallel=2&maxPerHost=1&maxPerWorkspace=1');
  assert.equal(calls[0]?.method, 'GET');
});

test('sends the combined global session search filters', async () => {
  const { calls } = installFetcher(() =>
    jsonResponse({ sessions: [], nextCursor: null, warnings: [] }),
  );

  await api.indexedSessions({
    host: 'host-1',
    project: 'project-1',
    provider: 'claude-code',
    status: 'running',
    search: 'relay',
    archived: 'all',
    limit: 40,
  });

  assert.equal(
    calls[0]?.path,
    '/api/sessions?host=host-1&project=project-1&provider=claude-code&status=running&q=relay&archived=all&limit=40',
  );
  assert.equal(calls[0]?.method, 'GET');
});

test('prepares admitted delegation intents with ids in the body and limits in the query', async () => {
  const { calls } = installFetcher(() =>
    jsonResponse({
      revision: 'subagent-scheduler-v1',
      selected: ['d1'],
      admitted: ['d1'],
      created: [{
        delegationId: 'd1',
        status: 'queued_for_confirmation',
        blockers: [],
        confirmedAt: null,
        canceledAt: null,
        createdAt: 1,
        updatedAt: 1,
      }],
      deferred: [],
    }),
  );
  const result = await api.prepareDelegationScheduleIntents(['d1'], {
    maxParallel: 2,
    maxPerHost: 1,
    maxPerWorkspace: 1,
  });
  assert.deepEqual(result.admitted, ['d1']);
  assert.equal(
    calls[0]?.path,
    '/api/delegations/schedule/dispatch-intents?maxParallel=2&maxPerHost=1&maxPerWorkspace=1',
  );
  assert.equal(calls[0]?.method, 'POST');
  assert.deepEqual(calls[0]?.body, JSON.stringify({ delegationIds: ['d1'] }));
});

test('confirms a batch of queued delegation intents through the scheduler route', async () => {
  const { calls } = installFetcher(() =>
    jsonResponse({
      revision: 'subagent-scheduler-v1',
      dispatchAuthority: 'none',
      intents: [{
        delegationId: 'd1',
        status: 'confirmed',
        confirmedAt: 2,
        canceledAt: null,
      }],
    }),
  );
  const result = await api.confirmDelegationScheduleIntents(['d1']);
  assert.equal(result.dispatchAuthority, 'none');
  assert.deepEqual(calls[0]?.body, JSON.stringify({ delegationIds: ['d1'] }));
  assert.equal(calls[0]?.path, '/api/delegations/schedule/dispatch-intents/confirm');
  assert.equal(calls[0]?.method, 'POST');
});

test('unwraps the blocked memory diff intent and posts an explicit apply', async () => {
  const intent = {
    revision: 'memory-diff-intent-v1',
    workspaceId: 'w1',
    projectId: null,
    hostId: 'h1',
    document: {
      kind: 'project_memory',
      relativePath: 'PROJECT_MEMORY.md',
      scope: 'workspace',
    },
    currentReadable: true,
    currentBytes: 3,
    proposedBytes: 4,
    baseline: { state: 'present', hash: 'a'.repeat(64) },
    proposedHash: 'b'.repeat(64),
    diff: {
      revision: 'memory-diff-v1',
      changed: true,
      beforeBytes: 3,
      afterBytes: 4,
      truncated: false,
      lines: [{ kind: 'removed', text: 'old' }, { kind: 'added', text: 'new!' }],
    },
    apply: 'blocked',
    writeAuthority: 'none',
    automaticWrite: false,
    requiresHumanConfirmation: true,
    reason: 'memory_writes_require_human_confirmation',
    applyEndpoint: {
      method: 'POST',
      path: '/api/workspaces/w1/memory/apply',
      requiresBaselineHash: true,
    },
  };
  const { calls } = installFetcher((call) => {
    if (call.path === '/api/workspaces/w1/memory/diff-intent') {
      return jsonResponse(
        {
          error: 'memory writes require explicit human confirmation; this route only returns a diff intent',
          code: 'memory_write_blocked',
          intent,
        },
        409,
      );
    }
    return jsonResponse({
      revision: 'memory-apply-v1',
      applied: true,
      audit: { newHash: 'b'.repeat(64) },
    });
  });

  const preview = await api.workspaceMemoryDiffIntent('w1', 'PROJECT_MEMORY.md', 'new!');
  assert.equal(preview.apply, 'blocked');
  assert.equal(preview.baseline.hash, 'a'.repeat(64));

  await api.workspaceMemoryApply('w1', {
    document: 'PROJECT_MEMORY.md',
    content: 'new!',
    baselineHash: preview.baseline.hash,
  });
  assert.equal(calls[0]?.method, 'POST');
  assert.equal(calls[0]?.path, '/api/workspaces/w1/memory/diff-intent');
  assert.equal(calls[1]?.path, '/api/workspaces/w1/memory/apply');
  assert.deepEqual(calls[1]?.body, JSON.stringify({
    document: 'PROJECT_MEMORY.md',
    content: 'new!',
    baselineHash: 'a'.repeat(64),
  }));
});

test('a cached token is cleared when the HubClient changes', async () => {
  let first = true;
  installFetcher((call) => {
    if (call.path === '/api/projects' && first) {
      first = false;
      return jsonResponse({ error: 'csrf token required', code: 'csrf_token_invalid' }, 403);
    }
    if (call.path === '/api/auth/csrf') return jsonResponse({ token: 'old-token' });
    return jsonResponse({ project: { id: 'p1', name: 'Demo' } });
  });
  await api.createProject('Demo');

  const second = installFetcher((call) => {
    if (call.path === '/api/projects' && !call.headers.get('X-CSRF-Token')) {
      return jsonResponse({ error: 'csrf token required', code: 'csrf_token_invalid' }, 403);
    }
    if (call.path === '/api/auth/csrf') return jsonResponse({ token: 'new-token' });
    return jsonResponse({ project: { id: 'p2', name: 'Demo 2' } });
  });
  await api.createProject('Demo 2');

  assert.equal(second.calls[0]?.headers.get('X-CSRF-Token'), null);
  assert.equal(second.calls[2]?.headers.get('X-CSRF-Token'), 'new-token');
});

test('an automatic readiness probe reuses the cache with force=false', async () => {
  const { calls } = installFetcher(() =>
    jsonResponse({
      hostId: 'host-1',
      provider: 'codex',
      availability: 'available',
      version: '1.0.0',
      loginStatus: 'authenticated',
      error: null,
      expiresAt: Date.now() + 60_000,
    }),
  );

  await api.probeProvider('host-1', 'codex', { force: false });

  assert.equal(calls[0]?.path, '/api/hosts/host-1/providers/codex/probe');
  assert.equal(calls[0]?.method, 'POST');
  assert.deepEqual(JSON.parse(String(calls[0]?.body)), { force: false });
});

test('an explicit Check again probe keeps the forced default', async () => {
  const { calls } = installFetcher(() =>
    jsonResponse({
      hostId: 'host-1',
      provider: 'codex',
      availability: 'available',
      version: '1.0.0',
      loginStatus: 'authenticated',
      error: null,
      expiresAt: Date.now() + 60_000,
    }),
  );

  await api.probeProvider('host-1', 'codex');

  assert.deepEqual(JSON.parse(String(calls[0]?.body)), { force: true });
});

test('session state mutations stay PATCH requests', async () => {
  const { calls } = installFetcher(() =>
    jsonResponse({
      archived: true,
      archivedBy: [],
      archivedByUnresolved: false,
      lastReadAt: 0,
      identityKey: 'conversation:v1:test',
    }),
  );

  await api.updateSessionState({
    provider: 'codex',
    hostId: 'host-1',
    nativeId: 'thread-1',
    archived: true,
  });

  assert.equal(calls[0]?.path, '/api/sessions/state');
  assert.equal(calls[0]?.method, 'PATCH');
  assert.deepEqual(JSON.parse(String(calls[0]?.body)), {
    provider: 'codex',
    hostId: 'host-1',
    nativeId: 'thread-1',
    archived: true,
  });
});

test('runtime cancellation uses the task-provided delegation and execution IDs', async () => {
  const { calls } = installFetcher(() =>
    jsonResponse({
      execution: {
        executionId: 'execution/2',
        delegationId: 'delegation 1',
        state: 'cancel_requested',
        errorCode: null,
      },
    }),
  );

  await api.cancelDelegationRuntime('delegation 1', 'execution/2');

  assert.equal(
    calls[0]?.path,
    '/api/delegations/delegation%201/runtime/execution%2F2/cancel',
  );
  assert.equal(calls[0]?.method, 'POST');
  assert.equal(String(calls[0]?.body), '{}');
});

test('operation history is a bounded GET for the exact opaque task ID', async () => {
  const { calls } = installFetcher(() =>
    jsonResponse({ taskId: 'task:v1:delegation_run:fixture', operations: [] }),
  );

  await api.taskOperations('task:v1:delegation_run:fixture');

  assert.equal(
    calls[0]?.path,
    '/api/tasks/task%3Av1%3Adelegation_run%3Afixture/operations?limit=20',
  );
  assert.equal(calls[0]?.method, 'GET');
});

test('request rejects unexpected HTML responses with a diagnostic ApiError instead of raw SyntaxError', async () => {
  const { ApiError, fetchCsrfToken } = await import('../src/lib/api/core');

  installFetcher(() => new Response('<!doctype html><html><body>SPA</body></html>', {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  }));

  await assert.rejects(
    () => api.hosts(),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.match(error.message, /Expected JSON from \/hosts/);
      assert.match(error.message, /HTML/);
      assert.match(error.message, /text\/html/i);
      assert.doesNotMatch(error.message, /Unexpected token/);
      return true;
    },
  );

  // Empty 200 text/html is also rejected as HTML rather than silently returning {}.
  installFetcher(() => new Response('', {
    status: 200,
    headers: { 'Content-Type': 'text/html' },
  }));
  await assert.rejects(
    () => api.hosts(),
    (error: unknown) => error instanceof ApiError && /HTML/.test(error.message),
  );

  // Leading <!DOCTYPE html without text/html header is still caught.
  installFetcher(() => new Response('  <!DOCTYPE html><html></html>', {
    status: 200,
    headers: { 'Content-Type': 'text/plain' },
  }));
  await assert.rejects(
    () => api.hosts(),
    (error: unknown) => error instanceof ApiError && /HTML/.test(error.message),
  );

  // fetchCsrfToken also rejects HTML SPA fallback cleanly.
  installFetcher(() => new Response('<!doctype html><html></html>', {
    status: 200,
    headers: { 'Content-Type': 'text/html' },
  }));
  await assert.rejects(
    () => fetchCsrfToken(),
    (error: unknown) => error instanceof ApiError && /\/auth\/csrf/.test(error.message) && /HTML/.test(error.message),
  );
});
