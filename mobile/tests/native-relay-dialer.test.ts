import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  NativeRelayOpenResult,
  SovrelMobileRuntimeNativeBridge,
} from '../src/security/nativeRuntimeBridge';
import { createNativeRelayDialer } from '../src/transport/relay/nativeRelayDialer';
import { RelayTransportError } from '../src/transport/relay/relayTransport';
import { ROUTE_ID } from './connect-test-helpers';

type NativeRelayEvent =
  | { readonly kind: 'frame'; readonly bytes: readonly number[] }
  | { readonly kind: 'closed'; readonly code: number; readonly reason: string };

class NativeRelayFixture {
  readonly openInputs: unknown[] = [];
  readonly sends: Array<{ readonly handleId: string; readonly frame: Uint8Array }> = [];
  readonly closes: Array<{ handleId: string; code: number; reason: string }> = [];
  openError: unknown = null;
  openResult: unknown = {
    handleId: 'relay:v1:nativerelay0001',
    connectionId: '55555555-5555-4555-8555-555555555555',
    maxFrameBytes: 65_536,
    maxQueuedBytes: 131_072,
  };
  readonly #events: NativeRelayEvent[] = [];
  readonly #waiters = new Set<(event: NativeRelayEvent) => void>();
  #closed: { code: number; reason: string } | null = null;
  deferredOpen = false;
  #resolveOpen: ((result: NativeRelayOpenResult) => void) | null = null;

  readonly bridge = {
    relayOpen: async (input: unknown): Promise<NativeRelayOpenResult> => {
      this.openInputs.push(input);
      if (this.openError) throw this.openError;
      if (this.deferredOpen) {
        return new Promise((resolve) => {
          this.#resolveOpen = resolve;
        });
      }
      return this.openResult as NativeRelayOpenResult;
    },
    relaySend: async (handleId: string, frame: Uint8Array): Promise<void> => {
      this.sends.push({ handleId, frame: Uint8Array.from(frame) });
    },
    relayPoll: (handleId: string, timeoutMs: number): Promise<NativeRelayEvent> => {
      void handleId;
      void timeoutMs;
      const queued = this.#events.shift();
      if (queued) return Promise.resolve(queued);
      if (this.#closed) {
        return Promise.resolve({ kind: 'closed', ...this.#closed });
      }
      return new Promise((resolve) => this.#waiters.add(resolve));
    },
    relayClose: async (handleId: string, code: number, reason: string): Promise<void> => {
      this.closes.push({ handleId, code, reason });
      this.#closed = { code, reason };
      for (const waiter of [...this.#waiters]) {
        waiter({ kind: 'closed', code, reason });
      }
      this.#waiters.clear();
    },
  } as unknown as SovrelMobileRuntimeNativeBridge;

  emit(frame: readonly number[]): void {
    const event: NativeRelayEvent = { kind: 'frame', bytes: frame };
    const waiter = this.#waiters.values().next().value as
      | ((event: NativeRelayEvent) => void)
      | undefined;
    if (waiter) {
      this.#waiters.delete(waiter);
      waiter(event);
    } else {
      this.#events.push(event);
    }
  }

  resolveDeferredOpen(): void {
    const resolve = this.#resolveOpen;
    this.#resolveOpen = null;
    resolve?.(this.openResult as NativeRelayOpenResult);
  }
}

test('native Relay dialer owns dialing and forwards only opaque frames', async () => {
  const fixture = new NativeRelayFixture();
  const channel = await createNativeRelayDialer(fixture.bridge).dial({
    origin: 'wss://relay.example.com',
    routeId: ROUTE_ID,
    deviceId: 'dev:v1:44444444-4444-4444-8444-444444444444',
    joinTimeoutMs: 5_000,
  });
  assert.deepEqual(fixture.openInputs, [
    {
      origin: 'wss://relay.example.com',
      routeId: ROUTE_ID,
      deviceId: 'dev:v1:44444444-4444-4444-8444-444444444444',
      joinTimeoutMs: 5_000,
    },
  ]);
  assert.equal('joinCredential' in (fixture.openInputs[0] as object), false);
  assert.equal(channel.accepted.role, 'mobile');
  assert.equal(channel.accepted.connectionId, '55555555-5555-4555-8555-555555555555');

  const received: Uint8Array[] = [];
  const closed: Array<{ code: number; reason: string }> = [];
  channel.onFrame((frame) => received.push(frame));
  channel.onClose((event) => closed.push(event));
  fixture.emit([0xaa, 0xbb]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(received.map((frame) => [...frame]), [[0xaa, 0xbb]]);

  await channel.send(Uint8Array.of(0xcc, 0xdd));
  assert.deepEqual(fixture.sends, [
    { handleId: 'relay:v1:nativerelay0001', frame: Uint8Array.of(0xcc, 0xdd) },
  ]);
  await assert.rejects(
    channel.send(new Uint8Array(65_537)),
    (error: unknown) =>
      error instanceof RelayTransportError && error.code === 'message_too_large',
  );
  await channel.close(1000, 'complete');
  assert.deepEqual(fixture.closes, [
    { handleId: 'relay:v1:nativerelay0001', code: 1000, reason: 'complete' },
  ]);
  assert.deepEqual(closed, [{ code: 1000, reason: 'complete' }]);
});

test('native Relay dialer maps native failures and rejects malformed open results', async () => {
  const denied = new NativeRelayFixture();
  denied.openError = { code: 'route_not_found' };
  await assert.rejects(
    createNativeRelayDialer(denied.bridge).dial({
      origin: 'wss://relay.example.com',
      routeId: ROUTE_ID,
      deviceId: 'dev:v1:44444444-4444-4444-8444-444444444444',
    }),
    (error: unknown) =>
      error instanceof RelayTransportError && error.code === 'route_not_found',
  );

  const missingCredential = new NativeRelayFixture();
  missingCredential.openError = { code: 'relay_credential_unavailable' };
  await assert.rejects(
    createNativeRelayDialer(missingCredential.bridge).dial({
      origin: 'wss://relay.example.com',
      routeId: ROUTE_ID,
      deviceId: 'dev:v1:44444444-4444-4444-8444-444444444444',
    }),
    (error: unknown) =>
      error instanceof RelayTransportError && error.code === 'join_rejected',
  );

  const malformed = new NativeRelayFixture();
  malformed.openResult = {
    handleId: 'relay:v1:nativerelay0001',
    connectionId: '55555555-5555-4555-8555-555555555555',
    maxFrameBytes: 65_536,
    maxQueuedBytes: 131_072,
    credential: 'must-not-cross-js',
  };
  await assert.rejects(
    createNativeRelayDialer(malformed.bridge).dial({
      origin: 'wss://relay.example.com',
      routeId: ROUTE_ID,
      deviceId: 'dev:v1:44444444-4444-4444-8444-444444444444',
    }),
    (error: unknown) =>
      error instanceof RelayTransportError && error.code === 'protocol_error',
  );
});

test('native Relay dialer force-closes a late channel after abort', async () => {
  const fixture = new NativeRelayFixture();
  fixture.deferredOpen = true;
  const abort = new AbortController();
  const pending = createNativeRelayDialer(fixture.bridge).dial({
    origin: 'wss://relay.example.com',
    routeId: ROUTE_ID,
    deviceId: 'dev:v1:44444444-4444-4444-8444-444444444444',
    signal: abort.signal,
  });
  await Promise.resolve();
  abort.abort();
  await assert.rejects(
    pending,
    (error: unknown) =>
      error instanceof RelayTransportError && error.code === 'transport_offline',
  );
  fixture.resolveDeferredOpen();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(fixture.closes, [
    { handleId: 'relay:v1:nativerelay0001', code: 1011, reason: 'dial_aborted' },
  ]);
});

test('native Relay dialer budgets pre-listener frames by bytes, not frame count', async () => {
  const fixture = new NativeRelayFixture();
  fixture.openResult = {
    handleId: 'relay:v1:nativerelay0001',
    connectionId: '55555555-5555-4555-8555-555555555555',
    maxFrameBytes: 4_096,
    maxQueuedBytes: 20,
  };
  const channel = await createNativeRelayDialer(fixture.bridge).dial({
    origin: 'wss://relay.example.com',
    routeId: ROUTE_ID,
    deviceId: 'dev:v1:44444444-4444-4444-8444-444444444444',
  });
  for (let index = 0; index < 18; index += 1) {
    fixture.emit([index]);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const received: Uint8Array[] = [];
  channel.onFrame((frame) => received.push(frame));
  assert.equal(received.length, 18);

  const overflow = new NativeRelayFixture();
  overflow.openResult = fixture.openResult;
  const overflowChannel = await createNativeRelayDialer(overflow.bridge).dial({
    origin: 'wss://relay.example.com',
    routeId: ROUTE_ID,
    deviceId: 'dev:v1:44444444-4444-4444-8444-444444444444',
  });
  const closed: Array<{ code: number; reason: string }> = [];
  overflowChannel.onClose((event) => closed.push(event));
  overflow.emit(new Array(10).fill(1));
  await new Promise((resolve) => setTimeout(resolve, 0));
  overflow.emit(new Array(10).fill(2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  overflow.emit([3]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(closed, [{ code: 4008, reason: 'slow_consumer' }]);
  assert.equal(
    overflow.closes.some((entry) => entry.code === 4008 && entry.reason === 'slow_consumer'),
    true,
  );
});
