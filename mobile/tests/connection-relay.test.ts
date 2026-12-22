import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RelayWireError,
  decodeRelayAcceptedFrame,
  decodeRelayJoinFrame,
  encodeRelayAcceptedFrame,
  encodeRelayJoinFrame,
} from './relay-wire-fixture';
import { ROUTE_ID } from './connect-test-helpers';
import { relayCloseCodeToError } from '../src/transport/relay/relayTransport';

const PREFIX = Uint8Array.of(0x53, 0x52, 0x4c, 0x31);

test('Relay JOIN wire frame matches the server binary contract', () => {
  const credential = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
  const encoded = encodeRelayJoinFrame('mobile', ROUTE_ID, credential);
  assert.deepEqual([...encoded.subarray(0, 4)], [...PREFIX]);
  assert.equal(encoded[4], 1);
  assert.equal(encoded[5], 2);
  assert.equal(encoded[8], ROUTE_ID.length);
  const decoded = decodeRelayJoinFrame(encoded);
  assert.equal(decoded.role, 'mobile');
  assert.equal(decoded.routeId, ROUTE_ID);
  assert.deepEqual([...decoded.credential], [...credential]);
});

test('Relay Accepted wire frame round-trips limits and rejects trailing bytes', () => {
  const accepted = encodeRelayAcceptedFrame({
    role: 'mobile',
    connectionId: '55555555-5555-4555-8555-555555555555',
    maxFrameBytes: 65_536,
    maxQueuedBytes: 131_072,
  });
  assert.deepEqual(decodeRelayAcceptedFrame(accepted), {
    role: 'mobile',
    connectionId: '55555555-5555-4555-8555-555555555555',
    maxFrameBytes: 65_536,
    maxQueuedBytes: 131_072,
  });
  assert.throws(
    () => decodeRelayAcceptedFrame(Uint8Array.from([...accepted, 0])),
    (error: unknown) => error instanceof RelayWireError && error.code === 'trailing_bytes',
  );
});

test('Relay control-plane unavailability has a distinct retryable close classification', () => {
  assert.equal(relayCloseCodeToError(4011), 'control_unavailable');
  assert.equal(relayCloseCodeToError(4012), 'access_revoked');
  assert.equal(relayCloseCodeToError(4001), 'join_rejected');
});
