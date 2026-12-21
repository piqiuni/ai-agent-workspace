import assert from 'node:assert/strict';
import test from 'node:test';
import { InMemoryConnectionMetadataStore } from '../src/features/connect/connectionStore';
import { PairingCoordinator } from '../src/features/connect/pairingCoordinator';
import { createRelayPairingEnrollmentTransport } from '../src/features/connect/pairingEnrollmentTransport';
import { ProtocolAdapterError } from '../src/transport/e2eeContracts';
import {
  DEVICE_ID,
  FakeClock,
  FakeE2eeFactory,
  FakeNativeSecurityAdapter,
  FakeProtocolFactory,
  FakeRelayDialer,
  GATEWAY_ID,
  NOW,
  REQUEST_ID,
  ROUTE_ID,
  validBootstrapJson,
} from './connect-test-helpers';

const EMPTY_CAPABILITY_SET_DIGEST =
  '7475358da9af9dd287db905d461c4665faac5267188781f7ffd0b7d8b187a154';

async function preparedSession() {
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
      async submit() {},
      async fetchDecision() {
        return null;
      },
    },
  });
  return coordinator.start(validBootstrapJson(NOW));
}

test('pairing enrollment submits and retrieves a signed decision through Relay and mobile protocol', async () => {
  const session = await preparedSession();
  const relay = new FakeRelayDialer();
  const e2ee = new FakeE2eeFactory();
  const protocol = new FakeProtocolFactory();
  protocol.requestHandler = (request) => {
    if (request.method === 'pairing.enroll') {
      return {
        state: 'accepted',
        resultRef: { kind: 'mobile-pairing-request', id: REQUEST_ID },
      };
    }
    if (request.method === 'pairing.status') {
      return {
        status: 'approved',
        decision: {
          status: 'approved',
          requestId: REQUEST_ID,
          gatewayId: GATEWAY_ID,
          deviceId: DEVICE_ID,
          bootstrapDigest: session.receipt.bootstrapDigest,
        },
        signature: 's'.repeat(86),
      };
    }
    throw new Error(`unexpected method ${request.method}`);
  };
  const transport = createRelayPairingEnrollmentTransport({
    relay,
    e2ee,
    protocol,
    platform: 'android',
  });

  await transport.submit(session);
  assert.equal(relay.dialInputs.length, 1);
  assert.deepEqual(relay.dialInputs[0], {
    origin: 'wss://relay.example.com',
    routeId: ROUTE_ID,
    deviceId: DEVICE_ID,
    joinTimeoutMs: 8_000,
  });
  assert.equal('joinCredential' in (relay.dialInputs[0] as object), false);
  assert.equal(e2ee.bindings.length, 1);
  assert.equal(e2ee.bindings[0]?.gatewayId, GATEWAY_ID);
  assert.equal(e2ee.bindings[0]?.deviceId, DEVICE_ID);
  assert.deepEqual(e2ee.bindings[0]?.route, { kind: 'relay', routeId: ROUTE_ID });
  assert.equal(e2ee.bindings[0]?.capabilitySetDigest.byteLength, 32);
  assert.equal(
    Buffer.from(e2ee.bindings[0]!.capabilitySetDigest).toString('hex'),
    EMPTY_CAPABILITY_SET_DIGEST,
  );
  assert.equal(
    Buffer.from(e2ee.bindings[0]!.bootstrapDigest).toString('hex'),
    session.receipt.bootstrapDigest,
  );
  assert.equal(
    e2ee.bindings[0]!.connectionNonce.some((byte) => byte !== 0),
    true,
  );
  assert.deepEqual(protocol.createsWith, [
    {
      gatewayId: GATEWAY_ID,
      deviceId: DEVICE_ID,
      approvedGrants: [],
      platform: 'android',
    },
  ]);
  assert.deepEqual(protocol.requests[0], {
    method: 'pairing.enroll',
    params: {
      requestId: REQUEST_ID,
      bootstrap: session.bootstrap,
      devicePublicBundle: session.identity.publicBundle,
      platform: 'android',
      displayLabel: session.identity.displayLabel,
      requestedGrants: session.requestedGrants,
      nonce: session.receipt.nonce,
      issuedAt: session.receipt.submittedAt,
      signature: session.receipt.enrollmentSignature,
    },
    options: { operationId: '33333333-3333-4333-8333-333333333333' },
  });

  const signed = await transport.fetchDecision(session);
  assert.equal(signed?.decision.status, 'approved');
  assert.equal(signed?.decision.requestId, REQUEST_ID);
  assert.equal(signed?.signature, 's'.repeat(86));
  assert.equal(Object.isFrozen(signed?.decision), true);
  assert.equal(protocol.requests[1]?.method, 'pairing.status');
  assert.deepEqual(protocol.requests[1]?.params, {
    requestId: REQUEST_ID,
    deviceId: DEVICE_ID,
    gatewayId: GATEWAY_ID,
    bootstrap: session.bootstrap,
  });
});

test('pairing enrollment rejects mismatched receipts and malformed signed decisions', async () => {
  const session = await preparedSession();
  const relay = new FakeRelayDialer();
  const e2ee = new FakeE2eeFactory();
  const protocol = new FakeProtocolFactory();
  protocol.requestHandler = (request) => {
    if (request.method === 'pairing.enroll') {
      return {
        state: 'accepted',
        resultRef: { kind: 'mobile-pairing-request', id: `mpr:v1:${'9'.repeat(8)}-9999-4999-8999-999999999999` },
      };
    }
    return {
      status: 'denied',
      decision: {
        status: 'denied',
        requestId: REQUEST_ID,
        gatewayId: GATEWAY_ID,
        deviceId: DEVICE_ID,
      },
      signature: 'not-a-signature',
    };
  };
  const transport = createRelayPairingEnrollmentTransport({
    relay,
    e2ee,
    protocol,
    platform: 'android',
  });
  await assert.rejects(
    transport.submit(session),
    (error: unknown) =>
      error instanceof ProtocolAdapterError &&
      error.code === 'protocol_auth_rejected',
  );
  await assert.rejects(
    transport.fetchDecision(session),
    (error: unknown) =>
      error instanceof ProtocolAdapterError && error.code === 'protocol_failed',
  );
});
