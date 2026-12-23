import assert from 'node:assert/strict';
import test from 'node:test';
import { SecureConnectionMetadataStore } from '../src/features/connect/connectionStore';
import {
  createDefaultMobileConnectionRuntime,
  createMobileConnectionRuntime,
} from '../src/features/connect/runtime';
import { NativeSecurityError } from '../src/security/contracts';
import type {
  NativeBytePayload,
  SovrelMobileRuntimeNativeBridge,
  SovrelSshRuntimeNativeBridge,
} from '../src/security/nativeRuntimeBridge';
import type { SshRouteDescriptor } from '../src/security/contracts';
import {
  createExpoSecureKeyValueStore,
  type ExpoSecureStoreModule,
  type SecureKeyValueStore,
} from '../src/security/secureKeyValueStore';
import {
  DEVICE_ID,
  FakeClock,
  FakeNativeSecurityAdapter,
  GATEWAY_ID,
} from './connect-test-helpers';
import type { SshRouteDialer } from '../src/features/connect/routeDialer';

class MemorySecureStore implements SecureKeyValueStore {
  readonly values = new Map<string, string>();

  async getItem(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async setItem(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async deleteItem(key: string): Promise<void> {
    this.values.delete(key);
  }
}

function fakeBridge(security: FakeNativeSecurityAdapter): SovrelMobileRuntimeNativeBridge {
  let e2eeHandle = 0;
  const closed = new Set<string>();
  return {
    contractVersion: 1,
    async getCapabilities() {
      return {
        contractVersion: 1,
        hardwareBacked: false,
        biometricRequired: false,
        keyProtection: 'os-keystore-wrapped-software',
        fallbackLabel: 'test-software-keystore-wrapped',
        secureEnrollmentStorage: true,
        secureCredentialStorage: true,
        noiseState: 'native-memory-handle',
        enrollmentTransport: 'relay-mobile-protocol-v1',
        credentialIssuance: 'native-derived',
        wrappingKeySecurityLevel: 'trusted-environment',
      };
    },
    getOrCreateDeviceIdentity: (input) => security.getOrCreateDeviceIdentity(input),
    verifyGatewayIdentity: (input) => security.verifyGatewayIdentity(input),
    beginPairingEnrollment: (input) => security.beginPairingEnrollment(input),
    probePairing: (input) => security.probePairing(input),
    async applyPairingDecision() {},
    async markPairingSubmitted() {},
    async getRelayCredentialStatus() {
      return {
        state: 'missing' as const,
        epoch: 0,
        expiresAt: 0,
        recoveryEpoch: 0,
        recoveryExpiresAt: 0,
      };
    },
    async applyRelayCredentialRefresh() {},
    async relayOpen() {
      return {
        handleId: 'relay:v1:nativerelay0001',
        connectionId: '55555555-5555-4555-8555-555555555555',
        maxFrameBytes: 65_536,
        maxQueuedBytes: 131_072,
      };
    },
    async relaySend() {},
    async relayPoll() {
      return { kind: 'timeout' };
    },
    async relayClose() {},
    async revokeDevice() {},
    async e2eeStartInitiator() {
      e2eeHandle += 1;
      const handle = `e2ee:v1:nativehandle${e2eeHandle.toString().padStart(4, '0')}`;
      return handle;
    },
    async e2eeCreateInitiatorMessage(handleId) {
      assert.equal(closed.has(handleId), false);
      return Uint8Array.of(1, 2, 3);
    },
    async e2eeAcceptResponderMessage(handleId) {
      assert.equal(closed.has(handleId), false);
    },
    async e2eeFinishInitiator(handleId) {
      assert.equal(closed.has(handleId), false);
    },
    async e2eeSeal(handleId, payload: NativeBytePayload) {
      assert.equal(closed.has(handleId), false);
      return payload instanceof Uint8Array ? payload : Uint8Array.from(payload as number[]);
    },
    async e2eeOpen(handleId, ciphertext: NativeBytePayload) {
      assert.equal(closed.has(handleId), false);
      return ciphertext instanceof Uint8Array
        ? ciphertext
        : Uint8Array.from(ciphertext as number[]);
    },
    async e2eeClose(handleId) {
      closed.add(handleId);
    },
  };
}

test('native bridge is bound as the default-capable security and E2EE implementation', async () => {
  const clock = new FakeClock();
  const fake = new FakeNativeSecurityAdapter(clock.now);
  const runtime = createMobileConnectionRuntime({
    nativeBridge: { status: 'available', bridge: fakeBridge(fake) },
    secureStorage: new MemorySecureStore(),
  });

  assert.equal(runtime.nativeState, 'native_bridge_available');
  assert.equal(runtime.metadataPersistence, 'expo-secure-store');
  assert.ok(runtime.store instanceof SecureConnectionMetadataStore);
  const identity = await runtime.security.getOrCreateDeviceIdentity({
    platform: 'android',
    displayLabel: 'Sovrel Mobile',
  });
  assert.equal(identity.hardwareBacked, false);
  assert.equal(identity.biometricRequired, false);
  assert.equal(identity.keyProtection, 'os-keystore-wrapped-software');

  const handshake = await runtime.e2ee.startInitiator({
    keyHandle: identity.keyHandle,
    gatewayX25519PublicKey: new Uint8Array(32).fill(7),
    binding: {
      protocol: 'Noise_IK_25519_ChaChaPoly_BLAKE2s',
      protocolVersion: 1,
      gatewayId: 'gw:v1:00000000-0000-4000-8000-000000000001',
      deviceId: identity.deviceId,
      gatewayKeyEpoch: 1,
      deviceKeyEpoch: identity.publicBundle.keyEpoch,
      capabilitySetDigest: new Uint8Array(32).fill(1),
      route: { kind: 'relay', routeId: 'route-1234567890abcdef' },
      bootstrapDigest: new Uint8Array(32).fill(2),
      connectionNonce: new Uint8Array(32).fill(3),
    },
  });
  assert.deepEqual(await handshake.createInitiatorMessage(), Uint8Array.of(1, 2, 3));
  await handshake.acceptResponderMessage(Uint8Array.of(4, 5, 6));
  const channel = await handshake.finish(new Uint8Array(32).fill(8));
  const sealed = await channel.seal(Uint8Array.of(9, 8, 7));
  assert.deepEqual(sealed, Uint8Array.of(9, 8, 7));
  assert.equal(channel.sendSequence, 1);
  assert.deepEqual(
    await channel.open(Uint8Array.of(6, 5, 4)),
    Uint8Array.of(6, 5, 4),
  );
  assert.equal(channel.receiveSequence, 1);
  await channel.close();
});

test('missing or incompatible native module remains explicit and never falls back to memory', async () => {
  const missing = createMobileConnectionRuntime({
    nativeBridge: { status: 'missing', reason: 'native_module_missing' },
    secureStorage: new MemorySecureStore(),
  });
  assert.equal(missing.nativeState, 'native_module_missing');
  assert.ok(missing.store instanceof SecureConnectionMetadataStore);
  await assert.rejects(
    missing.security.verifyGatewayIdentity({} as never),
    (error: unknown) =>
      error instanceof NativeSecurityError &&
      error.code === 'native_security_unavailable',
  );

  const incompatible = createMobileConnectionRuntime({
    nativeBridge: { status: 'incompatible', reason: 'native_module_incompatible' },
    secureStorage: new MemorySecureStore(),
  });
  assert.equal(incompatible.nativeState, 'native_module_incompatible');
});

test('default runtime resolves through the local native package and stays fail-closed off-device', () => {
  const runtime = createDefaultMobileConnectionRuntime();
  assert.equal(runtime.nativeState, 'native_module_missing');
  assert.equal(runtime.metadataPersistence, 'expo-secure-store');
  assert.ok(runtime.store instanceof SecureConnectionMetadataStore);
  assert.equal(runtime.sshRoute, undefined);
});

test('runtime preserves an injected #409 SSH route dialer without changing native fail-closed state', async () => {
  const ssh: SshRouteDialer = {
    async dial() {
      throw new Error('not used in runtime composition test');
    },
  };
  const runtime = createMobileConnectionRuntime({
    nativeBridge: { status: 'missing', reason: 'native_module_missing' },
    secureStorage: new MemorySecureStore(),
    ssh,
  });
  assert.equal(runtime.sshRoute, ssh);
  assert.equal(runtime.nativeState, 'native_module_missing');
});

test('runtime wires an SSH-capable native bridge into the default route and pairing dialers', async () => {
  const clock = new FakeClock();
  const fake = new FakeNativeSecurityAdapter(clock.now);
  const base = fakeBridge(fake);
  const keyHandle = 'sshkey:v1:11111111-1111-4111-8111-111111111111';
  const routeHandle = 'sshroute:v1:33333333-3333-4333-8333-333333333333';
  const route: SshRouteDescriptor = {
    kind: 'ssh',
    host: 'win-gw.example.test',
    port: 22222,
    username: 'sovrel-mobile-test',
    hostKeyFingerprint: `SHA256:${'C'.repeat(43)}`,
    mobileProtocolPort: 19_443,
  };
  const view = {
    routeHandle,
    keyHandle,
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    routeId: 'a'.repeat(64),
    routeDigest: 'b'.repeat(64),
    hostKeyAlgorithm: 'ssh-ed25519' as const,
    route,
    algorithm: 'ssh-ed25519' as const,
    publicKey: `ssh-ed25519 ${'A'.repeat(68)}`,
    fingerprint: `SHA256:${'B'.repeat(43)}`,
    revision: 1,
    approvalRevision: 2,
    createdAt: 1_700_000_000_000,
  };
  const requests: Array<Record<string, unknown>> = [];
  let closeCalls = 0;
  const bridge: SovrelSshRuntimeNativeBridge = {
    ...base,
    async sshRoutePrepare() {
      return view;
    },
    async sshRouteAuthorize(input) {
      assert.equal(input.gatewayId, GATEWAY_ID);
      assert.equal(input.deviceId, DEVICE_ID);
      assert.equal(input.grantRevision, 2);
      return view;
    },
    async sshRoutesRevoke() {
      throw new Error('not used');
    },
    async sshKeyExport() {
      throw new Error('not used');
    },
    async sshKeyRotate() {
      throw new Error('not used');
    },
    async sshKeyRevoke() {
      throw new Error('not used');
    },
    async sshOpenFixedForward(request) {
      requests.push(request as unknown as Record<string, unknown>);
      return { handleId: 'sshfwd:v1:abcdefgh' };
    },
    async sshPoll() {
      return { kind: 'timeout' };
    },
    async sshSend() {},
    async sshClose() {
      closeCalls += 1;
    },
  };
  const runtime = createMobileConnectionRuntime({
    nativeBridge: { status: 'available', bridge },
    secureStorage: new MemorySecureStore(),
    sshHostKeyAlgorithm: 'ssh-ed25519',
  });
  assert.equal(typeof runtime.ssh?.dial, 'function');
  assert.equal(typeof runtime.sshRoute?.dial, 'function');
  const channel = await runtime.sshRoute!.dial({
    route,
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    grantRevision: 2,
    signal: new AbortController().signal,
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.credentialHandle, keyHandle);
  assert.equal(requests[0]?.routeHandle, routeHandle);
  assert.equal(requests[0]?.purpose, 'gateway');
  assert.deepEqual(requests[0]?.forward, {
    mode: 'direct-tcpip-fixed',
    destinationHost: '127.0.0.1',
    destinationPort: 19_443,
    maxConnections: 4,
  });
  await channel.close();
  assert.ok(closeCalls >= 1);
});

test('Expo SecureStore adapter is lazy, platform-backed, and device-bound', async () => {
  let loads = 0;
  const calls: Array<{ method: string; options?: Record<string, unknown> }> = [];
  const nativeModule: ExpoSecureStoreModule = {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'after-first-unlock-this-device-only',
    async getItemAsync(_key, options) {
      calls.push({ method: 'get', options });
      return 'stored';
    },
    async setItemAsync(_key, _value, options) {
      calls.push({ method: 'set', options });
    },
    async deleteItemAsync(_key, options) {
      calls.push({ method: 'delete', options });
    },
  };
  const store = createExpoSecureKeyValueStore(() => {
    loads += 1;
    return nativeModule;
  });
  assert.equal(loads, 0);
  assert.equal(await store.getItem('metadata'), 'stored');
  await store.setItem('metadata', 'value');
  await store.deleteItem('metadata');
  assert.equal(loads, 1);
  assert.deepEqual(calls.map((call) => call.method), ['get', 'set', 'delete']);
  for (const call of calls) {
    assert.deepEqual(call.options, {
      keychainAccessible: 'after-first-unlock-this-device-only',
      requireAuthentication: false,
      keychainService: 'sovrel.mobile.connection.v1',
    });
  }
});

test('runtime rejects a native bridge whose async capability contract version drifts', async () => {
  const clock = new FakeClock();
  const fake = new FakeNativeSecurityAdapter(clock.now);
  const bridge = {
    ...fakeBridge(fake),
    async getCapabilities() {
      return { contractVersion: 2 };
    },
  };
  const runtime = createMobileConnectionRuntime({
    nativeBridge: { status: 'available', bridge },
    secureStorage: new MemorySecureStore(),
  });
  await assert.rejects(
    runtime.security.getOrCreateDeviceIdentity({
      platform: 'android',
      displayLabel: 'Sovrel Mobile',
    }),
    (error: unknown) =>
      error instanceof NativeSecurityError &&
      error.code === 'native_security_unavailable',
  );
});

test('runtime rejects native capability flags that contradict the fallback label', async () => {
  const clock = new FakeClock();
  const fake = new FakeNativeSecurityAdapter(clock.now);
  const bridge = {
    ...fakeBridge(fake),
    async getCapabilities() {
      return {
        contractVersion: 1,
        hardwareBacked: true,
        biometricRequired: false,
        keyProtection: 'os-keychain-software',
        fallbackLabel: 'contradictory-test-label',
        secureEnrollmentStorage: true,
        secureCredentialStorage: true,
        noiseState: 'native-memory-handle',
        enrollmentTransport: 'relay-mobile-protocol-v1',
        credentialIssuance: 'native-derived',
      };
    },
  };
  const runtime = createMobileConnectionRuntime({
    nativeBridge: { status: 'available', bridge },
    secureStorage: new MemorySecureStore(),
  });
  await assert.rejects(
    runtime.security.getOrCreateDeviceIdentity({
      platform: 'android',
      displayLabel: 'Sovrel Mobile',
    }),
    (error: unknown) =>
      error instanceof NativeSecurityError &&
      error.code === 'native_security_unavailable',
  );
});

test('native identity adapter rejects undeclared credential or token fields', async () => {
  const clock = new FakeClock();
  const fake = new FakeNativeSecurityAdapter(clock.now);
  const base = fakeBridge(fake);
  const runtime = createMobileConnectionRuntime({
    nativeBridge: {
      status: 'available',
      bridge: {
        ...base,
        async getOrCreateDeviceIdentity(input) {
          const forged = {
            ...(await base.getOrCreateDeviceIdentity(input)),
            joinToken: 'must-not-cross-into-metadata',
          };
          return forged;
        },
      },
    },
    secureStorage: new MemorySecureStore(),
  });
  await assert.rejects(
    runtime.security.getOrCreateDeviceIdentity({
      platform: 'android',
      displayLabel: 'Sovrel Mobile',
    }),
    (error: unknown) =>
      error instanceof NativeSecurityError && error.code === 'identity_unavailable',
  );
});

test('native capability gate rejects hardware-backed claims for unknown security levels', async () => {
  const clock = new FakeClock();
  const fake = new FakeNativeSecurityAdapter(clock.now);
  const base = fakeBridge(fake);
  const runtime = createMobileConnectionRuntime({
    nativeBridge: {
      status: 'available',
      bridge: {
        ...base,
        async getCapabilities() {
          return {
            ...(await base.getCapabilities() as Record<string, unknown>),
            wrappingKeySecurityLevel: 'unknown',
            wrappingKeyHardwareBacked: true,
          };
        },
      },
    },
    secureStorage: new MemorySecureStore(),
  });
  await assert.rejects(
    runtime.security.getOrCreateDeviceIdentity({
      platform: 'android',
      displayLabel: 'Sovrel Mobile',
    }),
    (error: unknown) =>
      error instanceof NativeSecurityError &&
      error.code === 'native_security_unavailable',
  );
});

test('native security adapter preserves structured wrong-device revocation errors', async () => {
  const clock = new FakeClock();
  const fake = new FakeNativeSecurityAdapter(clock.now);
  const base = fakeBridge(fake);
  const runtime = createMobileConnectionRuntime({
    nativeBridge: {
      status: 'available',
      bridge: {
        ...base,
        async revokeDevice() {
          throw { code: 'device_identity_mismatch' };
        },
      },
    },
    secureStorage: new MemorySecureStore(),
  });
  await assert.rejects(
    runtime.security.revokeDevice({
      deviceId: 'dev:v1:99999999-9999-4999-8999-999999999999',
    }),
    (error: unknown) =>
      error instanceof NativeSecurityError &&
      error.code === 'device_identity_mismatch',
  );
});
