import assert from 'node:assert/strict';
import test from 'node:test';

import {
  api,
  ApiError,
  configureHubClient,
  createHubClient,
  type DevicePairingDescriptor,
} from '../src/lib/api';
import {
  describeDevicePairingView,
  describePairingScope,
  pairingErrorCodeOf,
  pairingIntentError,
  pairingScopeHasEntry,
  togglePairingScopeEntry,
} from '../src/lib/devicePairing';

function descriptor(
  overrides: Partial<DevicePairingDescriptor> = {},
): DevicePairingDescriptor {
  return {
    revision: 'device-pairing-v1',
    readOnly: true,
    state: 'blocked',
    autoAuthorize: false,
    authorization: {
      status: 'not_granted',
      requiresHumanConfirmation: true,
      grantsSession: false,
      grantsHostAccess: false,
    },
    sessionBoundary: {
      currentUserRequired: true,
      sessionCookie: 'ch_session',
      createsSession: false,
      modifiesCookie: false,
    },
    exposure: {
      publicBindCreated: false,
      entrypoint: 'none',
      relay: 'not_configured',
    },
    pending: null,
    blocked: {
      reason: 'no_pending_pairing_intent',
      detail: 'No pairing intent is pending for this user.',
    },
    warnings: [
      'Pairing metadata is not a login. It cannot create a session, set a cookie, or grant Host access.',
    ],
    ...overrides,
  };
}

test('blocked pairing stays explicit and grants nothing', () => {
  const view = describeDevicePairingView(descriptor(), 1_000);

  assert.equal(view.state, 'blocked');
  assert.equal(view.stateLabel, 'Blocked');
  assert.deepEqual(view.rows.map((row) => row.label), [
    'State',
    'Authorization',
    'Session',
    'Entrypoint',
  ]);
  assert.equal(view.rows[0]?.value, 'blocked');
  assert.equal(view.rows[1]?.value, 'not granted; human confirmation required');
  assert.equal(view.rows[1]?.tone, 'warn');
  assert.equal(view.rows[2]?.value, 'current user required; does not create a session');
  assert.equal(view.rows[3]?.value, 'none');
  assert.equal(view.pending, null);
  assert.equal(view.warnings.length, 1);
  assert.match(view.warnings[0] ?? '', /not a login/);
});

test('pending pairing projects the single-use code and deterministic expiry', () => {
  const now = 1_700_000_000_000;
  const view = describeDevicePairingView(
    descriptor({
      state: 'pending_confirmation',
      pending: {
        code: 'pairing-code-for-operator',
        issuedAt: now,
        expiresAt: now + 600_000,
        ttlSeconds: 600,
        singleUse: true,
      },
      blocked: null,
    }),
    now,
  );

  assert.equal(view.stateLabel, 'Pending confirmation');
  assert.equal(view.rows[0]?.value, 'pending_confirmation');
  assert.equal(view.rows[0]?.tone, 'warn');
  assert.equal(view.pending?.code, 'pairing-code-for-operator');
  assert.equal(view.pending?.ttlSeconds, 600);
  assert.equal(view.pending?.expiryLabel, '10 分钟后过期');
  assert.equal(view.rows[1]?.value, 'not granted; human confirmation required');
  assert.equal(view.rows[2]?.value, 'current user required; does not create a session');
});

test('pairing write failures keep conflict and sign-in states visible', () => {
  assert.equal(
    pairingIntentError(409, 'a pairing intent is already pending'),
    'A pairing intent is already pending. Wait for it to expire before creating another.',
  );
  assert.equal(
    pairingIntentError(401, 'unauthenticated'),
    'Not signed in. Sign in again before creating a pairing intent.',
  );
  assert.equal(pairingIntentError(500, 'upstream failed'), 'upstream failed');
  assert.equal(pairingIntentError(503), 'Device pairing request failed (HTTP 503).');
  assert.equal(
    pairingErrorCodeOf(
      new ApiError(400, 'bad scope', null, null, { code: 'pairing_scope_invalid' }),
    ),
    'pairing_scope_invalid',
  );
  assert.equal(pairingErrorCodeOf(new Error('offline')), '');
});

test('scope selection stays explicit and never becomes an all sentinel', () => {
  const host = { type: 'host', id: 'host-a' };
  const provider = { type: 'provider', id: 'codex' };
  let scope = togglePairingScopeEntry([], host);
  scope = togglePairingScopeEntry(scope, provider);
  assert.deepEqual(scope, [host, provider]);
  assert.equal(pairingScopeHasEntry(scope, host), true);
  assert.equal(pairingScopeHasEntry(scope, { type: 'host', id: 'host-b' }), false);
  assert.deepEqual(
    togglePairingScopeEntry(scope, host),
    [provider],
  );
  assert.equal(describePairingScope(scope, [
    {
      id: 'host-a',
      name: 'Studio',
      kind: 'local',
      enabled: true,
      status: 'online',
      lastSeenAt: null,
      serverVersion: null,
      error: null,
    },
  ]), 'host:Studio, provider:codex');
});

test('HubClient reads and creates pairing intents on the existing auth route', async () => {
  const calls: string[] = [];
  let postBody: unknown = null;
  configureHubClient(
    createHubClient({
      fetcher: async (url, init) => {
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${String(url)}`);
        if (method === 'POST') {
          postBody = JSON.parse(String(init?.body));
        }
        const body =
          method === 'POST'
            ? descriptor({
                state: 'pending_confirmation',
                pending: {
                  code: 'created-pairing-code',
                  issuedAt: 2_000,
                  expiresAt: 602_000,
                  ttlSeconds: 600,
                  singleUse: true,
                },
                blocked: null,
              })
            : descriptor();
        return new Response(JSON.stringify(body), {
          status: method === 'POST' ? 201 : 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    }),
  );

  const blocked = await api.devicePairing();
  const requestedScope = [
    { type: 'host', id: 'host-a' },
    { type: 'provider', id: 'codex' },
  ];
  const pending = await api.createDevicePairingIntent(requestedScope);
  assert.deepEqual(calls, [
    'GET /api/auth/device-pairing',
    'POST /api/auth/device-pairing',
  ]);
  assert.deepEqual(postBody, { requestedScope });
  assert.equal(blocked.state, 'blocked');
  assert.equal(pending.state, 'pending_confirmation');
  assert.equal(pending.pending?.code, 'created-pairing-code');
  configureHubClient(createHubClient());
});
