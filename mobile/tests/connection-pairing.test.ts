import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeSecurityError } from '../src/security/contracts';
import { InMemoryConnectionMetadataStore } from '../src/features/connect/connectionStore';
import {
  PairingCoordinator,
  PairingFlowError,
} from '../src/features/connect/pairingCoordinator';
import { publicPairingView } from '../src/features/connect/types';
import {
  FakeClock,
  FakeNativeSecurityAdapter,
  NOW,
  REQUEST_ID,
  validBootstrapJson,
} from './connect-test-helpers';

async function assertFlowError(
  action: Promise<unknown>,
  code: string,
): Promise<void> {
  await assert.rejects(
    action,
    (error: unknown) => error instanceof PairingFlowError && error.code === code,
  );
}

test('pairing start verifies Windows identity before native enrollment', async () => {
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  const store = new InMemoryConnectionMetadataStore();
  const coordinator = new PairingCoordinator({
    security,
    store,
    platform: 'android',
    gatewayHttpPort: undefined,
    now: clock.now,
  });
  const session = await coordinator.start(validBootstrapJson(NOW));
  assert.equal(security.verifyCalls, 1);
  assert.equal(security.enrollmentCalls, 1);
  const view = publicPairingView(session);
  assert.equal(view.gatewayName, 'Studio PC');
  assert.equal(view.requestId, REQUEST_ID);
  assert.equal(view.hardwareBacked, false);
  assert.equal(view.biometricRequired, false);
  assert.equal(view.keyProtection, 'os-keystore-wrapped-software');
  assert.equal('pairingCode' in view, false);
  assert.equal(JSON.stringify(view).includes(session.bootstrap.pairingCode), false);
  assert.ok(view.requestedGrants.some((grant) => grant.capability === 'models.read'));
  assert.ok(view.requestedGrants.some((grant) => grant.capability === 'models.chat'));
});

test('pairing rejects unknown model capabilities before native enrollment', () => {
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  assert.throws(
    () =>
      new PairingCoordinator({
        security,
        store: new InMemoryConnectionMetadataStore(),
        platform: 'android',
        gatewayHttpPort: undefined,
        now: clock.now,
        requestedGrants: [
          {
            capability: 'models.unknown' as never,
            resource: { kind: 'gateway', id: 'gw:v1:valid' },
            constraints: {},
          },
        ],
      }),
    (error: unknown) =>
      error instanceof PairingFlowError && error.code === 'pairing_request_rejected',
  );
  assert.equal(security.enrollmentCalls, 0);
  assert.equal(security.verifyCalls, 0);
});

test('pairing coordinator enforces the configured HTTP port before native enrollment', async () => {
  const payload = JSON.parse(validBootstrapJson(NOW));
  payload.routes = [{
    kind: 'ssh',
    host: 'studio.example.com',
    port: 22222,
    username: 'sovrel-mobile-test',
    hostKeyFingerprint: `SHA256:${'A'.repeat(43)}`,
    mobileProtocolPort: 19_000,
  }];
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  const coordinator = new PairingCoordinator({
    security,
    store: new InMemoryConnectionMetadataStore(),
    platform: 'android',
    gatewayHttpPort: 19_000,
    now: clock.now,
  });
  await assertFlowError(
    coordinator.start(JSON.stringify(payload)),
    'mobile_protocol_port_conflict',
  );
  assert.equal(security.verifyCalls, 0);
  assert.equal(security.enrollmentCalls, 0);
});

test('wrong gateway fingerprint blocks before identity enrollment', async () => {
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  security.verifyFailure = new NativeSecurityError('gateway_verification_failed');
  const coordinator = new PairingCoordinator({
    security,
    store: new InMemoryConnectionMetadataStore(),
    platform: 'android',
    gatewayHttpPort: undefined,
    now: clock.now,
  });
  await assertFlowError(
    coordinator.start(validBootstrapJson(NOW)),
    'gateway_fingerprint_mismatch',
  );
  assert.equal(security.enrollmentCalls, 0);
  assert.equal(security.identityCalls, 0);
});

test('locally prepared enrollment never masquerades as a submitted approval request', async () => {
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  security.enrollmentTransportState = 'prepared_not_submitted';
  const coordinator = new PairingCoordinator({
    security,
    store: new InMemoryConnectionMetadataStore(),
    platform: 'android',
    gatewayHttpPort: undefined,
    now: clock.now,
  });
  await assertFlowError(
    coordinator.start(validBootstrapJson(NOW)),
    'enrollment_transport_unavailable',
  );
  assert.equal(security.enrollmentCalls, 1);
});

test('coordinator submits prepared enrollment and applies the Gateway-signed decision', async () => {
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  const store = new InMemoryConnectionMetadataStore();
  security.enrollmentTransportState = 'prepared_not_submitted';
  let submitCalls = 0;
  let fetchCalls = 0;
  const coordinator = new PairingCoordinator({
    security,
    store,
    platform: 'android',
    gatewayHttpPort: undefined,
    now: clock.now,
    enrollmentTransport: {
      async submit(session) {
        submitCalls += 1;
        assert.equal(session.identity.deviceId, 'dev:v1:44444444-4444-4444-8444-444444444444');
        assert.equal(session.receipt.transportState, 'prepared_not_submitted');
      },
      async fetchDecision(session) {
        fetchCalls += 1;
        return {
          decision: {
            status: 'approved',
            requestId: session.receipt.requestId,
            approvedGrants: session.requestedGrants,
            approvedRoutes: session.bootstrap.routes,
            grantRevision: 1,
            capabilitySetDigest: 'd'.repeat(64),
            issuedAt: NOW + 100,
          },
          signature: 's'.repeat(86),
        };
      },
    },
  });
  const session = await coordinator.start(validBootstrapJson(NOW));
  assert.equal(submitCalls, 1);
  assert.equal(security.submittedCalls, 1);
  assert.equal(session.receipt.transportState, 'submitted');

  const outcome = await coordinator.probe(session);
  assert.equal(fetchCalls, 1);
  assert.equal(security.decisionCalls, 1);
  assert.equal(outcome.status, 'approved');
  assert.equal((await store.list()).length, 1);
});

test('coordinator keeps prepared state fail-closed when enrollment submission fails', async () => {
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  security.enrollmentTransportState = 'prepared_not_submitted';
  const coordinator = new PairingCoordinator({
    security,
    store: new InMemoryConnectionMetadataStore(),
    platform: 'android',
    gatewayHttpPort: undefined,
    now: clock.now,
    enrollmentTransport: {
      async submit() {
        throw new Error('relay_offline');
      },
      async fetchDecision() {
        return null;
      },
    },
  });
  await assertFlowError(
    coordinator.start(validBootstrapJson(NOW)),
    'enrollment_transport_failed',
  );
  assert.equal(security.submittedCalls, 0);
  assert.equal(security.enrollmentTransportState, 'prepared_not_submitted');
});

test('approved pairing stores safe metadata without pairing code or JOIN secret', async () => {
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  const store = new InMemoryConnectionMetadataStore();
  const coordinator = new PairingCoordinator({
    security,
    store,
    platform: 'android',
    gatewayHttpPort: undefined,
    now: clock.now,
  });
  const session = await coordinator.start(validBootstrapJson(NOW));
  security.probeResult = {
    requestId: REQUEST_ID,
    status: 'pending_owner_confirmation',
  };
  assert.equal((await coordinator.probe(session)).status, 'pending');

  security.probeResult = {
    requestId: REQUEST_ID,
    status: 'approved',
    approvedGrants: session.requestedGrants,
    approvedRoutes: session.bootstrap.routes,
    grantRevision: 1,
    capabilitySetDigest: 'd'.repeat(64),
    decidedAt: NOW + 100,
  };
  const outcome = await coordinator.probe(session);
  assert.equal(outcome.status, 'approved');
  const stored = await store.list();
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.recordId, outcome.record.recordId);
  assert.equal(JSON.stringify(stored).includes(session.bootstrap.pairingCode), false);
  assert.equal('keyHandle' in stored[0]!, false);
});

test('approval cannot broaden constraints or remove the sole Relay route', async () => {
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  const store = new InMemoryConnectionMetadataStore();
  const coordinator = new PairingCoordinator({
    security,
    store,
    platform: 'android',
    gatewayHttpPort: undefined,
    now: clock.now,
  });
  const session = await coordinator.start(validBootstrapJson(NOW));
  security.probeResult = {
    requestId: REQUEST_ID,
    status: 'approved',
    approvedGrants: session.requestedGrants.map(
      (grant) => ({ capability: grant.capability, resource: grant.resource }),
    ),
    approvedRoutes: session.bootstrap.routes,
    grantRevision: 1,
    capabilitySetDigest: 'd'.repeat(64),
  };
  await assertFlowError(coordinator.probe(session), 'pairing_invalid_response');
  assert.equal((await store.list()).length, 0);

  security.probeResult = {
    requestId: REQUEST_ID,
    status: 'approved',
    approvedGrants: session.requestedGrants,
    approvedRoutes: [],
    grantRevision: 1,
    capabilitySetDigest: 'd'.repeat(64),
  };
  await assertFlowError(coordinator.probe(session), 'relay_route_unavailable');
  assert.equal((await store.list()).length, 0);
});

test('denied, expired, and revoked states never persist; revocation clears native identity', async () => {
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  const store = new InMemoryConnectionMetadataStore();
  const coordinator = new PairingCoordinator({
    security,
    store,
    platform: 'android',
    gatewayHttpPort: undefined,
    now: clock.now,
  });
  const session = await coordinator.start(validBootstrapJson(NOW));
  security.probeResult = { requestId: REQUEST_ID, status: 'denied' };
  await assertFlowError(coordinator.probe(session), 'pairing_denied');
  security.probeResult = { requestId: REQUEST_ID, status: 'expired' };
  await assertFlowError(coordinator.probe(session), 'pairing_expired');
  security.probeResult = { requestId: REQUEST_ID, status: 'revoked' };
  await assertFlowError(coordinator.probe(session), 'pairing_revoked');
  assert.equal(security.revokeCalls, 1);
  assert.equal((await store.list()).length, 0);
});
