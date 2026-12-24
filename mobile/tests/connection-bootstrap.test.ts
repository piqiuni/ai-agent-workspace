import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createOpaqueKeyHandle,
  hasExactRecordSchema,
  NativeSecurityError,
} from '../src/security/contracts';
import {
  minimalPairingGrants,
  minimalReadOnlyGrants,
  parsePairingBootstrapValue,
  parsePairingPayload,
  selectRelayRoute,
} from '../src/features/connect/bootstrap';
import { InMemoryConnectionMetadataStore } from '../src/features/connect/connectionStore';
import {
  GATEWAY_ID,
  NOW,
  ROUTE_ID,
  validBootstrap,
  validBootstrapJson,
} from './connect-test-helpers';

const SERVER_ONLY = { gatewayHttpPort: undefined } as const;

test('pairing payload accepts the bounded Windows bootstrap shape', () => {
  const parsed = parsePairingPayload(validBootstrapJson(), NOW, SERVER_ONLY);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.value.gateway.id, GATEWAY_ID);
  assert.equal(parsed.value.routes.length, 1);
  assert.equal(selectRelayRoute(parsed.value.routes)?.routeId, ROUTE_ID);
});

test('pairing parser rejects duplicate fields and impossible lifetimes', () => {
  const duplicate = validBootstrapJson().replace(
    '"v":"mobile-pairing-v1"',
    '"v":"mobile-pairing-v1","v":"mobile-pairing-v1"',
  );
  assert.deepEqual(parsePairingPayload(duplicate, NOW, SERVER_ONLY), {
    ok: false,
    error: 'duplicate_key',
  });
  assert.equal(parsePairingBootstrapValue(validBootstrap(NOW), NOW, SERVER_ONLY).ok, true);
  assert.deepEqual(
    parsePairingBootstrapValue(validBootstrap(NOW - 5 * 60_000), NOW, SERVER_ONLY),
    { ok: false, error: 'bootstrap_expired' },
  );
  assert.deepEqual(
    parsePairingBootstrapValue(validBootstrap(NOW + 20 * 60_000), NOW, SERVER_ONLY),
    { ok: false, error: 'bootstrap_ttl_invalid' },
  );
});

test('pairing parser rejects altered identities, SSH downgrade and non-WSS relay origins', () => {
  const bootstrap = validBootstrap();
  const uppercase = {
    ...bootstrap,
    gateway: { ...bootstrap.gateway, keyFingerprint: 'A'.repeat(64) },
  };
  assert.equal(parsePairingBootstrapValue(uppercase, NOW, SERVER_ONLY).ok, false);

  const altered = {
    ...bootstrap,
    gateway: { ...bootstrap.gateway, id: 'gw:v1:99999999-9999-4999-8999-999999999999' },
  };
  assert.equal(parsePairingBootstrapValue(altered, NOW, SERVER_ONLY).ok, false);

  const plaintextRelay = {
    ...bootstrap,
    routes: [{ kind: 'relay' as const, origin: 'ws://relay.example.com', routeId: ROUTE_ID }],
  };
  assert.equal(parsePairingBootstrapValue(plaintextRelay, NOW, SERVER_ONLY).ok, false);
});

test('SSH pairing routes carry a dedicated mobile protocol listener port', () => {
  const bootstrap = validBootstrap();
  const route = {
    kind: 'ssh' as const,
    host: 'studio.example.com',
    port: 22222,
    username: 'sovrel-mobile-test',
    hostKeyFingerprint: `SHA256:${'A'.repeat(43)}`,
    mobileProtocolPort: 18443,
  };
  const accepted = parsePairingBootstrapValue(
    { ...bootstrap, routes: [route] },
    NOW,
    SERVER_ONLY,
  );
  assert.equal(accepted.ok, true);
  if (accepted.ok) {
    assert.equal(accepted.value.routes[0]?.kind, 'ssh');
    if (accepted.value.routes[0]?.kind === 'ssh') {
      assert.equal(accepted.value.routes[0].mobileProtocolPort, 18443);
    }
  }
  assert.equal(
    parsePairingBootstrapValue(
      { ...bootstrap, routes: [{ ...route, username: 'sovrel-other' }] },
      NOW,
      SERVER_ONLY,
    ).ok,
    false,
  );

  for (const mobileProtocolPort of [1023, 8060, 22222, 65_536]) {
    assert.equal(
      parsePairingBootstrapValue(
        {
          ...bootstrap,
          routes: [{ ...route, mobileProtocolPort }],
        },
        NOW,
        SERVER_ONLY,
      ).ok,
      false,
    );
  }

  assert.deepEqual(
    parsePairingBootstrapValue(
      {
        ...bootstrap,
        routes: [{ ...route, mobileProtocolPort: 19_000 }],
      },
      NOW,
      { gatewayHttpPort: 19_000 },
    ),
    { ok: false, error: 'mobile_protocol_port_conflict' },
  );

  const legacyRoute = { ...route } as Record<string, unknown>;
  delete legacyRoute.mobileProtocolPort;
  assert.deepEqual(
    parsePairingBootstrapValue(
      { ...bootstrap, routes: [legacyRoute] },
      NOW,
      SERVER_ONLY,
    ),
    { ok: false, error: 'legacy_ssh_route_upgrade_required' },
  );
});

test('read-only grants are explicit, scoped and contain no wildcard', () => {
  const grants = minimalReadOnlyGrants(GATEWAY_ID);
  assert.ok(grants.length > 0);
  assert.ok(grants.every((grant) => grant.resource.kind === 'gateway'));
  assert.ok(grants.every((grant) => grant.resource.id === GATEWAY_ID));
  assert.ok(grants.every((grant) => grant.constraints?.readOnly === true));
  assert.equal(grants.some((grant) => grant.capability.includes('*')), false);
  assert.equal(grants.some((grant) => grant.capability === 'sessions.create'), false);
});

test('default pairing grants request models.read plus models.chat with valid constraints', () => {
  const readOnly = minimalReadOnlyGrants(GATEWAY_ID);
  const grants = minimalPairingGrants(GATEWAY_ID);
  assert.ok(grants.every((grant) => grant.resource.kind === 'gateway'));
  assert.ok(grants.every((grant) => grant.resource.id === GATEWAY_ID));
  assert.equal(grants.some((grant) => grant.capability === 'sessions.create'), false);
  assert.equal(
    readOnly.find((grant) => grant.capability === 'models.read')?.constraints?.readOnly,
    true,
  );
  const modelChat = grants.filter((grant) => grant.capability === 'models.chat');
  assert.equal(modelChat.length, 1);
  assert.equal(modelChat[0]?.constraints?.readOnly, undefined);
  assert.equal(
    grants.some(
      (grant) =>
        grant.capability !== 'models.read' &&
        grant.capability !== 'models.chat' &&
        grant.capability.startsWith('model'),
    ),
    false,
  );
});

test('opaque handles and persisted records reject secret-like material', () => {
  assert.equal(createOpaqueKeyHandle('keyh:v1:abcdefghijkl').kind, 'opaque-key-handle');
  assert.throws(
    () => createOpaqueKeyHandle('-----BEGIN PRIVATE KEY-----'),
    (error: unknown) =>
      error instanceof NativeSecurityError && error.code === 'invalid_opaque_handle',
  );
  assert.equal(
    hasExactRecordSchema(
      { gateway: { id: GATEWAY_ID }, routeId: ROUTE_ID },
      ['gateway', 'routeId'],
    ),
    true,
  );
  assert.equal(
    hasExactRecordSchema(
      { gateway: { id: GATEWAY_ID }, privateKey: 'blocked' },
      ['gateway', 'routeId'],
    ),
    false,
  );
  const store = new InMemoryConnectionMetadataStore();
  assert.ok(store instanceof InMemoryConnectionMetadataStore);
});
