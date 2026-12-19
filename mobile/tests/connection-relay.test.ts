import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RelayWireError,
  decodeRelayAcceptedFrame,
  decodeRelayJoinFrame,
  encodeRelayAcceptedFrame,
  encodeRelayJoinFrame,
} from '../src/transport/relay/relayWire';
import {
  RelayTransportError,
  createRelayDialer,
  type RelaySocketConnection,
  type RelaySocketFactory,
} from '../src/transport/relay/relayTransport';
import { ROUTE_ID } from './connect-test-helpers';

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

class ContractSocket implements RelaySocketConnection {
  readonly #messages = new Set<(data: ArrayBuffer | Uint8Array) => void>();
  readonly #closes = new Set<(event: { code: number; reason: string }) => void>();
  readonly sent: Uint8Array[] = [];
  acceptedRole: 'mobile' | 'gateway' = 'mobile';
  closed = false;

  send(data: Uint8Array): void {
    const copy = Uint8Array.from(data);
    this.sent.push(copy);
    if (this.sent.length === 1) {
      const join = decodeRelayJoinFrame(copy);
      assert.equal(join.role, 'mobile');
      assert.equal(join.routeId, ROUTE_ID);
      const accepted = encodeRelayAcceptedFrame({
        role: this.acceptedRole,
        connectionId: '55555555-5555-4555-8555-555555555555',
        maxFrameBytes: 65_536,
        maxQueuedBytes: 131_072,
      });
      queueMicrotask(() => {
        for (const listener of [...this.#messages]) listener(Uint8Array.from(accepted));
      });
    }
  }

  close(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of [...this.#closes]) listener({ code, reason });
  }

  onMessage(listener: (data: ArrayBuffer | Uint8Array) => void): () => void {
    this.#messages.add(listener);
    return () => this.#messages.delete(listener);
  }

  onClose(listener: (event: { code: number; reason: string }) => void): () => void {
    this.#closes.add(listener);
    return () => this.#closes.delete(listener);
  }

  emit(frame: Uint8Array): void {
    for (const listener of [...this.#messages]) listener(frame);
  }
}

function factoryFor(socket: ContractSocket): RelaySocketFactory {
  return {
    async open() {
      return socket;
    },
  };
}

test('Relay dialer sends JOIN, validates Accepted and then forwards opaque frames', async () => {
  const socket = new ContractSocket();
  const dialer = createRelayDialer(factoryFor(socket));
  const credential = Uint8Array.from({ length: 24 }, (_, index) => index + 1);
  const channel = await dialer.dial({
    origin: 'wss://relay.example.com',
    routeId: ROUTE_ID,
    joinCredential: credential,
  });
  assert.equal(channel.accepted.role, 'mobile');
  assert.equal(credential.every((byte) => byte === 0), true);

  const received: Uint8Array[] = [];
  channel.onFrame((frame) => received.push(frame));
  await channel.send(Uint8Array.of(0xaa, 0xbb));
  assert.deepEqual([...socket.sent.at(-1)!], [0xaa, 0xbb]);
  socket.emit(Uint8Array.of(0xcc, 0xdd));
  assert.deepEqual(received.map((frame) => [...frame]), [[0xcc, 0xdd]]);
});

test('wrong Accepted role fails closed with a protocol error', async () => {
  const socket = new ContractSocket();
  socket.acceptedRole = 'gateway';
  const dialer = createRelayDialer(factoryFor(socket));
  await assert.rejects(
    dialer.dial({
      origin: 'wss://relay.example.com',
      routeId: ROUTE_ID,
      joinCredential: Uint8Array.from({ length: 16 }, () => 1),
    }),
    (error: unknown) => error instanceof RelayTransportError && error.code === 'protocol_error',
  );
  assert.equal(socket.closed, true);
});
