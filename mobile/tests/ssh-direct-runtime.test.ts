import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  MAX_NOISE_MESSAGE_BYTES,
  MAX_NOISE_OUTER_FRAME_BYTES,
} from '@sovrel/p2p-transport';

import { encodeMobileNoisePreamble } from '../src/transport/mobileNoisePreamble';
import {
  createDefaultSshRouteDialer,
  createNativeSshDirectAdapter,
  createNativeSshCredentialManager,
  createNativeSshDirectDialer,
  createSshDirectDialer,
  createSshE2eeRouteBinding,
  createGatewayApprovedSshDirectPolicy,
  createSshRouteDialer,
  configureDefaultSshRouteDialer,
  SshDirectClient,
  SshDirectClientError,
  SshDirectFramedChannel,
  SshDirectNativeError,
  SSH_DIRECT_LOOPBACK_HOST,
  SSH_DIRECT_MAX_CONNECTIONS,
  SSH_DIRECT_MOBILE_PROTOCOL_PORT,
  SSH_DIRECT_POLICY_VERSION,
  SSH_DIRECT_ROUTE_VERSION,
  buildSshDirectNativeRequest as buildNativeRequest,
  type NativeSshPollResult,
  type SshDirectChannel,
  type SshDirectNativeBridge,
  type SshDirectNativeByteStream,
  type SshDirectNativeAdapter,
  type SshDirectNativeRequest,
  type SshDirectHostKeyAlgorithm,
  type SshDirectNativeTunnel,
  type SshDirectPolicy,
  type SshRouteCredentialManager,
  type SshAuthorizedKeyInstallRequest,
  type SshAuthorizedKeyRemovalRequest,
  formatSshAuthorizedKeysLine,
  validateSshCredentialPublicView,
} from '../src/transport/ssh';
import type { SovrelSshRuntimeNativeBridge } from '../src/security/nativeRuntimeBridge';
import type {
  DevicePublicBundle,
  SshRouteDescriptor,
} from '../src/security/contracts';
import { createPairingEnrollmentTransport } from '../src/features/connect/pairingEnrollmentTransport';
import { InMemoryConnectionMetadataStore } from '../src/features/connect/connectionStore';
import {
  PairingCoordinator,
  PairingFlowError,
} from '../src/features/connect/pairingCoordinator';
import {
  DEVICE_ID,
  FakeE2eeFactory,
  FakeNativeSecurityAdapter,
  FakeProtocolFactory,
  FakeRelayDialer,
  GATEWAY_ID,
  NOW,
  REQUEST_ID,
  validBootstrap,
} from './connect-test-helpers';

const FINGERPRINT = `SHA256:${'A'.repeat(43)}`;
const CREDENTIAL_HANDLE = 'sshkey:v1:11111111-1111-4111-8111-111111111111';
const ROUTE_HANDLE = 'sshroute:v1:33333333-3333-4333-8333-333333333333';
const ROUTE: SshRouteDescriptor = {
  kind: 'ssh',
  host: 'win-gw.example.test',
  port: 22222,
  username: 'sovrel-mobile-test',
  hostKeyFingerprint: FINGERPRINT,
  mobileProtocolPort: SSH_DIRECT_MOBILE_PROTOCOL_PORT,
};
const TEST_PUBLIC_KEY = `ssh-ed25519 ${'A'.repeat(68)}`;

function credentialView(
  approvalRevision = 0,
  hostKeyAlgorithm: SshDirectHostKeyAlgorithm = 'ssh-ed25519',
) {
  return {
    routeHandle: ROUTE_HANDLE,
    keyHandle: CREDENTIAL_HANDLE,
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    routeId: 'a'.repeat(64),
    routeDigest: 'b'.repeat(64),
    hostKeyAlgorithm,
    route: ROUTE,
    algorithm: 'ssh-ed25519' as const,
    publicKey: TEST_PUBLIC_KEY,
    fingerprint: `SHA256:${'B'.repeat(43)}`,
    revision: 1,
    approvalRevision,
    createdAt: NOW,
  };
}

function realEd25519PublicKey(): string {
  const { publicKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const raw = spki.subarray(spki.length - 32);
  const sshString = (value: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(value.length, 0);
    return Buffer.concat([length, value]);
  };
  const blob = Buffer.concat([
    sshString(Buffer.from('ssh-ed25519', 'ascii')),
    sshString(raw),
  ]);
  return `ssh-ed25519 ${blob.toString('base64')}`;
}

function fakeSshCredentials(approvalRevision = 0): SshRouteCredentialManager {
  const view = credentialView(approvalRevision);
  const line = formatSshAuthorizedKeysLine(ROUTE, view.publicKey);
  return {
    async prepare() {
      return { view, authorizedKeysLine: line };
    },
    async authorize() {
      return view;
    },
    async export() {
      return view;
    },
    async rotate() {
      return view;
    },
    async revoke() {},
    async revokeGateway() {},
    async signAuthorizedKeyMutation() {
      return 'm'.repeat(86);
    },
  };
}

function validPolicy(): SshDirectPolicy {
  return {
    version: SSH_DIRECT_POLICY_VERSION,
    descriptor: {
      version: SSH_DIRECT_ROUTE_VERSION,
      host: ROUTE.host,
      port: ROUTE.port,
      username: ROUTE.username,
      hostKeyAlgorithm: 'ssh-ed25519',
      hostKeyFingerprint: ROUTE.hostKeyFingerprint,
      mobileProtocolPort: ROUTE.mobileProtocolPort,
      forward: {
        mode: 'direct-tcpip-fixed',
        destinationHost: SSH_DIRECT_LOOPBACK_HOST,
        destinationPort: ROUTE.mobileProtocolPort,
        maxConnections: SSH_DIRECT_MAX_CONNECTIONS,
      },
    },
    evidence: {
      version: 'windows-openssh-restrictions-v1',
      opensshVersion: 'OpenSSH_for_Windows_9.5p2, LibreSSL 3.8.2',
      accountKind: 'dedicated-non-admin',
      binding: {
        version: 'ssh-direct-restriction-binding-v1',
        sshEndpointHost: ROUTE.host,
        sshEndpointPort: ROUTE.port,
        sshUsername: ROUTE.username,
        mobileProtocolPort: ROUTE.mobileProtocolPort,
      },
      evidenceDigest: 'a'.repeat(64),
      verifiedAt: NOW,
      restrictionsVerified: true,
    },
  };
}

function buildRequest(policy: SshDirectPolicy) {
  return buildNativeRequest(policy, CREDENTIAL_HANDLE, ROUTE_HANDLE, 'gateway');
}

function deviceBundle(): DevicePublicBundle {
  return {
    version: 'device-public-bundle-v1',
    deviceId: DEVICE_ID,
    ed25519PublicKey: 'A'.repeat(43),
    x25519PublicKey: 'B'.repeat(43),
    signingAlgorithm: 'Ed25519',
    encryptionAlgorithm: 'X25519',
    keyEpoch: 3,
    createdAt: NOW - 1_000,
  };
}

class FakeByteStream implements SshDirectNativeByteStream {
  readonly written: Uint8Array[] = [];
  readonly #data = new Set<(chunk: Uint8Array) => void>();
  readonly #close = new Set<(event: { readonly code: string }) => void>();
  closeCalls = 0;
  closeFailure: unknown = null;
  #closed = false;

  async write(bytes: Uint8Array): Promise<void> {
    this.written.push(Uint8Array.from(bytes));
  }

  onData(listener: (chunk: Uint8Array) => void): () => void {
    this.#data.add(listener);
    return () => this.#data.delete(listener);
  }

  onClose(listener: (event: { readonly code: string }) => void): () => void {
    this.#close.add(listener);
    if (this.#closed) listener({ code: 'closed' });
    return () => this.#close.delete(listener);
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    if (this.closeFailure) throw this.closeFailure;
    if (this.#closed) return;
    this.#closed = true;
    for (const listener of [...this.#close]) listener({ code: 'closed' });
  }

  emit(chunk: Uint8Array): void {
    for (const listener of [...this.#data]) listener(Uint8Array.from(chunk));
  }

  remoteClose(code: string): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const listener of [...this.#close]) listener({ code });
  }
}

class FakeBridge implements SshDirectNativeBridge {
  readonly contractVersion = 1 as const;
  readonly requests: SshDirectNativeRequest[] = [];
  readonly sent: Uint8Array[] = [];
  closeCalls = 0;
  poll: NativeSshPollResult[] = [];
  openFailure: unknown = null;
  closeFailure: unknown = null;
  localGatewayUrl: string | null = null;

  async sshOpenFixedForward(request: Readonly<SshDirectNativeRequest>) {
    this.requests.push(request);
    if (this.openFailure) throw this.openFailure;
    return { handleId: 'sshfwd:v1:abcdefgh', localGatewayUrl: this.localGatewayUrl };
  }

  async sshPoll(): Promise<NativeSshPollResult> {
    return this.poll.shift() ?? { kind: 'timeout' };
  }

  async sshSend(_handleId: string, frame: unknown): Promise<void> {
    this.sent.push(Uint8Array.from(frame as ArrayLike<number>));
  }

  async sshClose(): Promise<void> {
    this.closeCalls += 1;
    if (this.closeFailure) throw this.closeFailure;
  }
}

class QuarantineAdapter implements SshDirectNativeAdapter {
  connectCalls = 0;
  closeCalls = 0;
  closeFailuresRemaining = 0;
  localGatewayUrl: string | null = null;
  streamMode: 'present' | 'missing' | 'throws' = 'present';
  pendingConnect = false;
  resolvePendingConnect:
    | ((tunnel: SshDirectNativeTunnel) => void)
    | undefined;

  async connectFixedForward(): Promise<SshDirectNativeTunnel> {
    this.connectCalls += 1;
    if (this.pendingConnect) {
      return new Promise((resolve) => {
        this.resolvePendingConnect = resolve;
      });
    }
    return this.makeTunnel();
  }

  resolvePendingTunnel(): void {
    const resolve = this.resolvePendingConnect;
    this.resolvePendingConnect = undefined;
    resolve?.(this.makeTunnel());
  }

  private makeTunnel(): SshDirectNativeTunnel {
    const adapter = this;
    const streamMode = this.streamMode;
    return {
      localGatewayUrl: this.localGatewayUrl,
      ...(streamMode === 'missing'
        ? {}
        : {
            async openMobileProtocolStream(): Promise<SshDirectNativeByteStream> {
              if (streamMode === 'throws') throw new Error('stream open failed');
              return new FakeByteStream();
            },
          }),
      async close(): Promise<void> {
        adapter.closeCalls += 1;
        if (adapter.closeFailuresRemaining > 0) {
          adapter.closeFailuresRemaining -= 1;
          throw new Error('close failed');
        }
      },
    };
  }
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

test('native SSH bridge enforces fixed loopback target and maps host-key failures', async () => {
  const bridge = new FakeBridge();
  const adapter = createNativeSshDirectAdapter(bridge);
  const request = buildRequest(validPolicy());
  assert.equal(request.forward.destinationHost, '127.0.0.1');
  assert.equal(request.forward.destinationPort, 19443);
  assert.equal('exec' in adapter, false);
  assert.equal('forwardLocal' in adapter, false);

  const tunnel = await adapter.connectFixedForward(request);
  assert.equal(tunnel.localGatewayUrl, null);
  assert.equal(bridge.requests[0], request);
  const stream = await tunnel.openMobileProtocolStream!();
  bridge.poll.push({ kind: 'data', bytes: [0, 0, 0, 1, 7] });
  const chunks: Uint8Array[] = [];
  const stopped = stream.onData((chunk) => chunks.push(chunk));
  await waitFor(() => chunks.length === 1, 'native stream chunk');
  assert.deepEqual([...chunks[0]!], [0, 0, 0, 1, 7]);
  stopped();
  await stream.write(Uint8Array.of(9, 8, 7));
  assert.deepEqual([...bridge.sent[0]!], [9, 8, 7]);
  await tunnel.close();
  assert.ok(bridge.closeCalls >= 1);

  const rejectingBridge = new FakeBridge();
  rejectingBridge.openFailure = { code: 'ssh_host_key_mismatch' };
  const rejectingAdapter = createNativeSshDirectAdapter(rejectingBridge);
  await assert.rejects(
    rejectingAdapter.connectFixedForward(request),
    (error: unknown) =>
      error instanceof SshDirectNativeError && error.code === 'ssh_host_key_mismatch',
  );
  const client = new SshDirectClient(rejectingAdapter, {
    async isAuthorized() {
      return true;
    },
  });
  await assert.rejects(
    client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, {
      deviceId: DEVICE_ID,
      grantRevision: 1,
    }),
    (error: unknown) =>
      error instanceof SshDirectClientError && error.code === 'ssh_host_key_mismatch',
  );
  assert.equal(createDefaultSshRouteDialer(), undefined);
});

test('iOS and Android native e2ee bridges forward the full SSH route binding', () => {
  const android = readFileSync(
    new URL(
      '../modules/sovrel-mobile-security/android/src/main/java/com/sovrel/mobile/security/SovrelMobileSecurityModule.kt',
      import.meta.url,
    ),
    'utf8',
  );
  const ios = readFileSync(
    new URL(
      '../modules/sovrel-mobile-security/ios/SovrelMobileSecurityModule.swift',
      import.meta.url,
    ),
    'utf8',
  );
  assert.match(
    android,
    /\.put\("kind", "ssh"\)[\s\S]{0,600}\.put\("host", route\["host"\]\)[\s\S]{0,300}\.put\("port", route\["port"\]\)[\s\S]{0,300}\.put\("username", route\["username"\]\)[\s\S]{0,300}\.put\("hostKeyFingerprint", route\["hostKeyFingerprint"\]\)[\s\S]{0,300}\.put\("mobileProtocolPort", route\["mobileProtocolPort"\]\)/,
  );
  assert.match(
    ios,
    /"kind": "ssh",[\s\S]{0,400}"host": route\["host"\][\s\S]{0,200}"port": route\["port"\][\s\S]{0,200}"username": route\["username"\][\s\S]{0,250}"hostKeyFingerprint": route\["hostKeyFingerprint"\][\s\S]{0,200}"mobileProtocolPort": route\["mobileProtocolPort"\]/,
  );
});

test('native SSH bridge rejects malformed requests before calling the bridge', async () => {
  const bridge = new FakeBridge();
  const adapter = createNativeSshDirectAdapter(bridge);
  const request = buildRequest(validPolicy());
  const malformed: unknown[] = [
    { ...request, credentialHandle: '-----BEGIN OPENSSH PRIVATE KEY-----' },
    { ...request, policyVersion: 'ssh-direct-policy-v0' },
    { ...request, endpoint: { ...request.endpoint, host: '127.0.0.1' } },
    { ...request, endpoint: { ...request.endpoint, port: 8060 } },
    {
      ...request,
      endpoint: { ...request.endpoint, username: 'Administrator' },
    },
    {
      ...request,
      hostKey: { ...request.hostKey, algorithm: 'ssh-dss' },
    },
    {
      ...request,
      hostKey: { ...request.hostKey, fingerprint: 'MD5:aa:bb:cc' },
    },
    {
      ...request,
      forward: { ...request.forward, destinationHost: '127.0.0.2' },
    },
    {
      ...request,
      forward: { ...request.forward, destinationPort: 8060 },
    },
    {
      ...request,
      forward: { ...request.forward, destinationPort: request.endpoint.port },
    },
    {
      ...request,
      forward: { ...request.forward, maxConnections: 5 },
    },
    { ...request, connectTimeoutMs: 9999 },
  ];
  for (const candidate of malformed) {
    await assert.rejects(
      adapter.connectFixedForward(candidate as SshDirectNativeRequest),
      (error: unknown) =>
        error instanceof SshDirectNativeError &&
        error.code === 'ssh_native_connect_failed',
    );
  }
  assert.equal(bridge.requests.length, 0);
});

test('gateway-approved SSH policy binds the exact route and gateway without exposing private key material', () => {
  const policy = createGatewayApprovedSshDirectPolicy(
    ROUTE,
    GATEWAY_ID,
    'ssh-ed25519',
  );
  assert.equal(policy.evidence.version, 'gateway-ssh-direct-route-v1');
  if (policy.evidence.version !== 'gateway-ssh-direct-route-v1') {
    throw new Error('gateway evidence expected');
  }
  assert.equal(policy.evidence.gatewayId, GATEWAY_ID);
  assert.equal(policy.descriptor.hostKeyAlgorithm, 'ssh-ed25519');
  assert.deepEqual(policy.descriptor.forward, {
    mode: 'direct-tcpip-fixed',
    destinationHost: '127.0.0.1',
    destinationPort: ROUTE.mobileProtocolPort,
    maxConnections: SSH_DIRECT_MAX_CONNECTIONS,
  });
  assert.throws(
    () =>
      createGatewayApprovedSshDirectPolicy(
        { ...ROUTE, host: '127.0.0.1' },
        GATEWAY_ID,
        'ssh-ed25519',
      ),
    (error: unknown) =>
      error instanceof SshDirectClientError && error.code === 'ssh_policy_invalid',
  );
  assert.throws(
    () => createGatewayApprovedSshDirectPolicy(ROUTE, 'gw:v1:not-a-uuid', 'ssh-ed25519'),
    (error: unknown) =>
      error instanceof SshDirectClientError && error.code === 'ssh_policy_invalid',
  );
});

test('native SSH credential views require bounded public-only metadata', () => {
  const view = validateSshCredentialPublicView(credentialView(2), DEVICE_ID);
  assert.equal(view.keyHandle, CREDENTIAL_HANDLE);
  assert.equal('privateSeed' in view, false);
  assert.throws(
    () =>
      validateSshCredentialPublicView(
        {
          ...view,
          privateSeed: 'must-not-cross-the-native-boundary',
        },
        DEVICE_ID,
      ),
    (error: unknown) =>
      error instanceof SshDirectNativeError && error.code === 'ssh_credential_unavailable',
  );
});

test('SSH authorized-key routes require an exact lowercase sovrel-mobile prefix', () => {
  for (const username of [
    'SOVREL-mobile-test',
    'Sovrel-mobile-test',
    'sovrel-Mobile-test',
  ]) {
    assert.throws(
      () =>
        formatSshAuthorizedKeysLine(
          { ...ROUTE, username },
          TEST_PUBLIC_KEY,
        ),
      (error: unknown) =>
        error instanceof SshDirectNativeError &&
        error.code === 'ssh_credential_unavailable',
    );
  }
});

test('every supported host key algorithm is an explicit approved-route binding', () => {
  for (const algorithm of [
    'ssh-ed25519',
    'ecdsa-sha2-nistp256',
    'ecdsa-sha2-nistp384',
    'rsa-sha2-512',
    'rsa-sha2-256',
  ] as const) {
    const policy = createGatewayApprovedSshDirectPolicy(ROUTE, GATEWAY_ID, algorithm);
    assert.equal(policy.descriptor.hostKeyAlgorithm, algorithm);
    const view = validateSshCredentialPublicView(
      credentialView(2, algorithm),
      DEVICE_ID,
    );
    assert.equal(view.hostKeyAlgorithm, algorithm);
  }
  assert.throws(
    () =>
      validateSshCredentialPublicView(
        { ...credentialView(2), hostKeyAlgorithm: 'rsa-sha1' },
        DEVICE_ID,
      ),
    (error: unknown) =>
      error instanceof SshDirectNativeError &&
      error.code === 'ssh_credential_unavailable',
  );
});

test('native SSH dialer rejects a host key algorithm mismatch from approval state', async () => {
  const bridge = {
    contractVersion: 1 as const,
    async sshRouteAuthorize() {
      return credentialView(2, 'rsa-sha2-256');
    },
    async sshOpenFixedForward() {
      throw new Error('must not open after a pin mismatch');
    },
    async sshPoll() {
      return { kind: 'timeout' as const };
    },
    async sshSend() {},
    async sshClose() {},
  } as unknown as SovrelSshRuntimeNativeBridge;
  const dialer = createNativeSshDirectDialer(bridge, {
    hostKeyAlgorithm: 'ssh-ed25519',
  });
  await assert.rejects(
    dialer.dial({
      route: ROUTE,
      gatewayId: GATEWAY_ID,
      deviceId: DEVICE_ID,
      grantRevision: 2,
      pairing: false,
      signal: new AbortController().signal,
    }),
    (error: unknown) =>
      error instanceof SshDirectClientError && error.code === 'ssh_policy_invalid',
  );
});

test('SSH-only pairing writes a real restrictive authorized_keys line before enrollment', async () => {
  const publicKey = realEd25519PublicKey();
  const view = {
    ...credentialView(0),
    publicKey,
  };
  const line = formatSshAuthorizedKeysLine(ROUTE, publicKey);
  const credentials: SshRouteCredentialManager = {
    async prepare() {
      return { view, authorizedKeysLine: line };
    },
    async authorize() {
      return view;
    },
    async export() {
      return view;
    },
    async rotate() {
      return view;
    },
    async revoke() {},
    async revokeGateway() {},
    async signAuthorizedKeyMutation() {
      return 'm'.repeat(86);
    },
  };
  const security = new FakeNativeSecurityAdapter(() => NOW);
  security.enrollmentTransportState = 'prepared_not_submitted';
  const store = new InMemoryConnectionMetadataStore();
  const directory = mkdtempSync(join(tmpdir(), 'sovrel-ssh-authorized-'));
  const file = join(directory, 'authorized_keys');
  let submitCalls = 0;
  try {
    const coordinator = new PairingCoordinator({
      security,
      store,
      platform: 'android',
      gatewayHttpPort: undefined,
      now: () => NOW,
      sshCredentials: credentials,
      uploadSshAuthorizedKey(request) {
        writeFileSync(file, `${request.authorizedKeysLine}\n`, { mode: 0o600 });
      },
      enrollmentTransport: {
        async submit() {
          submitCalls += 1;
          assert.equal(readFileSync(file, 'utf8').trim(), line);
          assert.match(line, /^restrict,port-forwarding,permitopen="127\.0\.0\.1:19443" ssh-ed25519 /u);
        },
        async fetchDecision() {
          return null;
        },
      },
    });
    await coordinator.start(
      JSON.stringify({ ...validBootstrap(NOW), routes: [ROUTE] }),
    );
    assert.equal(submitCalls, 1);

    const blocked = new PairingCoordinator({
      security,
      store,
      platform: 'android',
      gatewayHttpPort: undefined,
      now: () => NOW,
      sshCredentials: credentials,
      enrollmentTransport: {
        async submit() {
          throw new Error('must not dial without an authorized-key upload');
        },
        async fetchDecision() {
          return null;
        },
      },
    });
    await assert.rejects(
      blocked.start(JSON.stringify({ ...validBootstrap(NOW), routes: [ROUTE] })),
      (error: unknown) =>
        error instanceof PairingFlowError &&
        error.code === 'ssh_key_provisioning_required',
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('SSH pairing provisioning failure removes the authorized key and revokes the prepared credential', async () => {
  const view = credentialView(0);
  let uploads = 0;
  let removals = 0;
  let revokes = 0;
  const credentials: SshRouteCredentialManager = {
    async prepare() {
      return {
        view,
        authorizedKeysLine: formatSshAuthorizedKeysLine(ROUTE, view.publicKey),
      };
    },
    async authorize() { return view; },
    async export() { return view; },
    async rotate() { return view; },
    async revoke() { revokes += 1; },
    async revokeGateway() {},
    async signAuthorizedKeyMutation() {
      return 'm'.repeat(86);
    },
  };
  const uploader = Object.assign(
    async () => {
      uploads += 1;
    },
    {
      async remove() {
        removals += 1;
      },
    },
  );
  const security = new FakeNativeSecurityAdapter(() => NOW);
  security.enrollmentTransportState = 'prepared_not_submitted';
  const coordinator = new PairingCoordinator({
    security,
    store: new InMemoryConnectionMetadataStore(),
    platform: 'android',
    gatewayHttpPort: undefined,
    now: () => NOW,
    sshCredentials: credentials,
    uploadSshAuthorizedKey: uploader,
    enrollmentTransport: {
      async submit() {
        throw new Error('relay down');
      },
      async fetchDecision() {
        return null;
      },
    },
  });
  await assert.rejects(
    coordinator.start(JSON.stringify({ ...validBootstrap(NOW), routes: [ROUTE] })),
    (error: unknown) =>
      error instanceof PairingFlowError && error.code === 'enrollment_transport_failed',
  );
  assert.equal(uploads, 1);
  assert.equal(removals, 1);
  assert.equal(revokes, 1);
});

test('native credential manager requires an explicit host key algorithm', () => {
  assert.throws(
    () =>
      createNativeSshCredentialManager(
        {} as never,
        {} as never,
      ),
    /ssh_host_key_algorithm_required/u,
  );
});

test('native and framed close failures propagate and degrade the SSH client', async () => {
  const bridge = new FakeBridge();
  const adapter = createNativeSshDirectAdapter(bridge);
  const request = buildRequest(validPolicy());

  const tunnel = await adapter.connectFixedForward(request);
  bridge.closeFailure = new Error('bridge close failed');
  await assert.rejects(tunnel.close(), /bridge close failed/);
  assert.equal(bridge.closeCalls, 1);

  const streamBridge = new FakeBridge();
  const streamAdapter = createNativeSshDirectAdapter(streamBridge);
  const streamTunnel = await streamAdapter.connectFixedForward(request);
  const stream = await streamTunnel.openMobileProtocolStream!();
  const streamCloseEvents: string[] = [];
  stream.onClose((event) => streamCloseEvents.push(event.code));
  streamBridge.closeFailure = new Error('stream close failed');
  await assert.rejects(stream.close(), /stream close failed/);
  assert.equal(streamBridge.closeCalls, 1);
  assert.deepEqual(streamCloseEvents, ['closed']);

  const failingStream = new FakeByteStream();
  failingStream.closeFailure = new Error('stream cleanup failed');
  let tunnelCloseCalls = 0;
  const channel = new SshDirectFramedChannel({
    stream: failingStream,
    closeTunnel: async () => {
      tunnelCloseCalls += 1;
      throw new Error('tunnel cleanup failed');
    },
    route: ROUTE,
  });
  const closeEvents: Array<{ readonly code: number; readonly reason: string }> = [];
  channel.onClose((event) => closeEvents.push(event));
  await assert.rejects(
    channel.close(),
    (error: unknown) =>
      error instanceof SshDirectClientError &&
      error.code === 'ssh_tunnel_close_failed',
  );
  assert.equal(failingStream.closeCalls, 1);
  assert.equal(tunnelCloseCalls, 1);
  assert.deepEqual(closeEvents, [{ code: 1000, reason: 'closed' }]);

  const degradedBridge = new FakeBridge();
  const client = new SshDirectClient(createNativeSshDirectAdapter(degradedBridge), {
    async isAuthorized() {
      return true;
    },
  });
  const connection = await client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, {
    deviceId: DEVICE_ID,
    grantRevision: 1,
  });
  await connection.openMobileProtocolStream!();
  degradedBridge.closeFailure = new Error('bridge close failed');
  await assert.rejects(
    connection.close(),
    (error: unknown) =>
      error instanceof SshDirectClientError &&
      error.code === 'ssh_tunnel_close_failed',
  );
  assert.equal(connection.state, 'degraded');
  assert.equal(client.getState(), 'degraded');
});

test('SSH framed channel retries failed cleanup and caches only successful close', async () => {
  const stream = new FakeByteStream();
  stream.closeFailure = new Error('stream cleanup failed');
  let tunnelCloseCalls = 0;
  let tunnelFailure = true;
  const channel = new SshDirectFramedChannel({
    stream,
    closeTunnel: async () => {
      tunnelCloseCalls += 1;
      if (tunnelFailure) throw new Error('tunnel cleanup failed');
    },
    route: ROUTE,
  });
  const closeEvents: Array<{ readonly code: number; readonly reason: string }> = [];
  channel.onClose((event) => closeEvents.push(event));

  const first = channel.close();
  const concurrent = channel.close();
  await assert.rejects(first, /tunnel_close_failed/u);
  await assert.rejects(concurrent, /tunnel_close_failed/u);
  assert.equal(stream.closeCalls, 1);
  assert.equal(tunnelCloseCalls, 1);
  await assert.rejects(
    channel.send(Uint8Array.of(0)),
    (error: unknown) =>
      error instanceof SshDirectClientError && error.code === 'ssh_session_revoked',
  );

  stream.closeFailure = null;
  tunnelFailure = false;
  await channel.close();
  assert.equal(stream.closeCalls, 2);
  assert.equal(tunnelCloseCalls, 2);
  await channel.close();
  assert.equal(stream.closeCalls, 2);
  assert.equal(tunnelCloseCalls, 2);
  assert.deepEqual(closeEvents, [{ code: 1000, reason: 'closed' }]);
});

test('native bridge keeps an invalid-URL handle and surfaces its close failure', async () => {
  const bridge = new FakeBridge();
  bridge.localGatewayUrl = 'http://0.0.0.0:54321';
  bridge.closeFailure = new Error('invalid URL close failed');
  const client = new SshDirectClient(createNativeSshDirectAdapter(bridge), {
    async isAuthorized() {
      return true;
    },
  });
  await assert.rejects(
    client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, {
      deviceId: DEVICE_ID,
      grantRevision: 1,
    }),
    (error: unknown) =>
      error instanceof SshDirectClientError &&
      error.code === 'ssh_tunnel_close_failed',
  );
  assert.equal(bridge.closeCalls, 1);
  assert.equal(client.getState(), 'degraded');
  await assert.rejects(
    client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, {
      deviceId: DEVICE_ID,
      grantRevision: 1,
    }),
    (error: unknown) =>
      error instanceof SshDirectClientError &&
      error.code === 'ssh_tunnel_close_failed',
  );
  assert.equal(bridge.requests.length, 1);

  const gracefulBridge = new FakeBridge();
  gracefulBridge.localGatewayUrl = 'http://0.0.0.0:54321';
  const gracefulClient = new SshDirectClient(
    createNativeSshDirectAdapter(gracefulBridge),
    {
      async isAuthorized() {
        return true;
      },
    },
  );
  await assert.rejects(
    gracefulClient.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, {
      deviceId: DEVICE_ID,
      grantRevision: 1,
    }),
    (error: unknown) =>
      error instanceof SshDirectClientError &&
      error.code === 'ssh_tunnel_url_invalid',
  );
  assert.equal(gracefulBridge.closeCalls, 1);
  assert.equal(gracefulClient.getState(), 'blocked');
});

test('native tunnel retries sshClose after a failure and clears the retained handle', async () => {
  const bridge = new FakeBridge();
  const client = new SshDirectClient(createNativeSshDirectAdapter(bridge), {
    async isAuthorized() {
      return true;
    },
  });
  const connection = await client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, {
    deviceId: DEVICE_ID,
    grantRevision: 1,
  });
  bridge.closeFailure = new Error('first native close failed');
  await assert.rejects(
    connection.close(),
    (error: unknown) =>
      error instanceof SshDirectClientError &&
      error.code === 'ssh_tunnel_close_failed',
  );
  assert.equal(bridge.closeCalls, 1);
  assert.equal(connection.state, 'degraded');
  bridge.closeFailure = null;
  await connection.close();
  assert.equal(bridge.closeCalls, 2);
  assert.equal(connection.state, 'disconnected');
});

test('createSshDirectDialer propagates abort and stream-open cleanup failures', async () => {
  const routeInput = {
    route: ROUTE,
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    grantRevision: 2,
    pairing: false,
  };

  let streamOpenResolve:
    | ((stream: SshDirectNativeByteStream) => void)
    | undefined;
  let abortCloseCalls = 0;
  const abortController = new AbortController();
  const abortDialer = createSshDirectDialer({
    adapter: {
      async connectFixedForward() {
        return {
          localGatewayUrl: null,
          openMobileProtocolStream() {
            return new Promise((resolve) => {
              streamOpenResolve = resolve;
            });
          },
          async close() {
            abortCloseCalls += 1;
            throw new Error('abort close failed');
          },
        };
      },
    },
    resolveDial: () => ({ policy: validPolicy(), routeHandle: ROUTE_HANDLE, credentialHandle: CREDENTIAL_HANDLE }),
  });
  const abortedDial = abortDialer.dial({
    ...routeInput,
    signal: abortController.signal,
  });
  await waitFor(() => streamOpenResolve !== undefined, 'pending stream open');
  abortController.abort();
  await assert.rejects(
    abortedDial,
    (error: unknown) =>
      error instanceof SshDirectClientError &&
      error.code === 'ssh_tunnel_close_failed',
  );
  assert.equal(abortCloseCalls, 1);

  let streamFailureCloseCalls = 0;
  const failingStreamDialer = createSshDirectDialer({
    adapter: {
      async connectFixedForward() {
        return {
          localGatewayUrl: null,
          async openMobileProtocolStream(): Promise<SshDirectNativeByteStream> {
            throw new Error('stream open failed');
          },
          async close() {
            streamFailureCloseCalls += 1;
            throw new Error('stream-close failed');
          },
        };
      },
    },
    resolveDial: () => ({ policy: validPolicy(), routeHandle: ROUTE_HANDLE, credentialHandle: CREDENTIAL_HANDLE }),
  });
  await assert.rejects(
    failingStreamDialer.dial({
      ...routeInput,
      signal: new AbortController().signal,
    }),
    (error: unknown) =>
      error instanceof SshDirectClientError &&
      error.code === 'ssh_tunnel_close_failed',
  );
  assert.equal(streamFailureCloseCalls, 1);

  let missingStreamCloseCalls = 0;
  const missingStreamDialer = createSshDirectDialer({
    adapter: {
      async connectFixedForward() {
        return {
          localGatewayUrl: null,
          async close() {
            missingStreamCloseCalls += 1;
            throw new Error('missing-stream close failed');
          },
        };
      },
    },
    resolveDial: () => ({ policy: validPolicy(), routeHandle: ROUTE_HANDLE, credentialHandle: CREDENTIAL_HANDLE }),
  });
  await assert.rejects(
    missingStreamDialer.dial({
      ...routeInput,
      signal: new AbortController().signal,
    }),
    (error: unknown) =>
      error instanceof SshDirectClientError &&
      error.code === 'ssh_tunnel_close_failed',
  );
  assert.equal(missingStreamCloseCalls, 1);
});

test('createSshDirectDialer quarantines unproven cleanup and retries close before reconnecting', async () => {
  const modes = ['invalid-url', 'missing-stream', 'failed-stream'] as const;
  for (const mode of modes) {
    const adapter = new QuarantineAdapter();
    adapter.closeFailuresRemaining = 2;
    if (mode === 'invalid-url') {
      adapter.localGatewayUrl = 'http://0.0.0.0:54321';
    } else if (mode === 'missing-stream') {
      adapter.localGatewayUrl = null;
      adapter.streamMode = 'missing';
    } else {
      adapter.localGatewayUrl = null;
      adapter.streamMode = 'throws';
    }
    const dialer = createSshDirectDialer({
      adapter,
      resolveDial: () => ({ policy: validPolicy(), routeHandle: ROUTE_HANDLE, credentialHandle: CREDENTIAL_HANDLE }),
    });
    const input = {
      route: ROUTE,
      gatewayId: GATEWAY_ID,
      deviceId: DEVICE_ID,
      grantRevision: 2,
      pairing: false,
      signal: new AbortController().signal,
    };
    await assert.rejects(
      dialer.dial(input),
      (error: unknown) =>
        error instanceof SshDirectClientError &&
        error.code === 'ssh_tunnel_close_failed',
      mode,
    );
    assert.equal(adapter.connectCalls, 1, mode);
    assert.equal(adapter.closeCalls, 1, mode);
    await assert.rejects(
      dialer.dial(input),
      (error: unknown) =>
        error instanceof SshDirectClientError &&
        error.code === 'ssh_tunnel_close_failed',
      mode,
    );
    assert.equal(adapter.connectCalls, 1, mode);
    assert.equal(adapter.closeCalls, 2, mode);

    adapter.localGatewayUrl = null;
    adapter.streamMode = 'present';
    await dialer.close!();
    assert.equal(adapter.closeCalls, 3, mode);
    const channel = await dialer.dial(input);
    assert.equal(adapter.connectCalls, 2, mode);
    await channel.close();
    assert.equal(adapter.closeCalls, 4, mode);
  }
});

test('createSshDirectDialer abort waits for pending connect cleanup and retries the retained handle', async () => {
  const adapter = new QuarantineAdapter();
  adapter.pendingConnect = true;
  adapter.closeFailuresRemaining = 2;
  const dialer = createSshDirectDialer({
    adapter,
    resolveDial: () => ({ policy: validPolicy(), routeHandle: ROUTE_HANDLE, credentialHandle: CREDENTIAL_HANDLE }),
  });
  const abortController = new AbortController();
  let settled = false;
  const dialing = dialer.dial({
    route: ROUTE,
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    grantRevision: 2,
    pairing: false,
    signal: abortController.signal,
  });
  void dialing.finally(() => {
    settled = true;
  }).catch(() => {});
  await waitFor(() => adapter.resolvePendingConnect !== undefined, 'pending connect');
  abortController.abort();
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false, 'abort must wait for pending native connect cleanup');
  adapter.resolvePendingTunnel();
  await assert.rejects(
    dialing,
    (error: unknown) =>
      error instanceof SshDirectClientError &&
      error.code === 'ssh_tunnel_close_failed',
  );
  assert.equal(adapter.connectCalls, 1);
  assert.equal(adapter.closeCalls, 1);

  const retryInput = {
    route: ROUTE,
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    grantRevision: 2,
    pairing: false,
    signal: new AbortController().signal,
  };
  await assert.rejects(
    dialer.dial(retryInput),
    (error: unknown) =>
      error instanceof SshDirectClientError &&
      error.code === 'ssh_tunnel_close_failed',
  );
  assert.equal(adapter.connectCalls, 1);
  assert.equal(adapter.closeCalls, 2);

  adapter.pendingConnect = false;
  adapter.streamMode = 'present';
  await dialer.close!();
  assert.equal(adapter.closeCalls, 3);
  const channel = await dialer.dial(retryInput);
  assert.equal(adapter.connectCalls, 2);
  await channel.close();
  assert.equal(adapter.closeCalls, 4);
});

test('SSH channel rewrites the Noise preamble with full route identity and normalizes revocation', async () => {
  assert.deepEqual(createSshE2eeRouteBinding(ROUTE), {
    kind: 'ssh',
    host: ROUTE.host,
    port: ROUTE.port,
    username: ROUTE.username,
    hostKeyFingerprint: ROUTE.hostKeyFingerprint,
    mobileProtocolPort: ROUTE.mobileProtocolPort,
  });
  assert.throws(() =>
    createSshE2eeRouteBinding({ ...ROUTE, mobileProtocolPort: 8060 }),
  );
  const stream = new FakeByteStream();
  const channel = new SshDirectFramedChannel({
    stream,
    closeTunnel: async () => {},
    route: ROUTE,
  });
  const binding = {
    protocol: 'Noise_IK_25519_ChaChaPoly_BLAKE2s' as const,
    protocolVersion: 1 as const,
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    gatewayKeyEpoch: 7,
    deviceKeyEpoch: 3,
    capabilitySetDigest: new Uint8Array(32).fill(1),
    route: {
      kind: 'ssh' as const,
      host: ROUTE.host,
      port: ROUTE.port,
      username: ROUTE.username,
      hostKeyFingerprint: ROUTE.hostKeyFingerprint,
      mobileProtocolPort: ROUTE.mobileProtocolPort,
    },
    bootstrapDigest: new Uint8Array(32).fill(2),
    connectionNonce: new Uint8Array(32).fill(3),
  };
  await channel.send(encodeMobileNoisePreamble(binding, deviceBundle()));
  const sent = stream.written[0]!;
  assert.equal(Buffer.from(sent.subarray(0, 4)).toString('ascii'), 'SGP1');
  const body = JSON.parse(Buffer.from(sent.subarray(8)).toString('utf8')) as {
    route: Record<string, unknown>;
  };
  assert.deepEqual(body.route, {
    kind: 'ssh',
    host: ROUTE.host,
    port: ROUTE.port,
    username: ROUTE.username,
    hostKeyFingerprint: ROUTE.hostKeyFingerprint,
    mobileProtocolPort: ROUTE.mobileProtocolPort,
  });

  const frames: Uint8Array[] = [];
  channel.onFrame((frame) => frames.push(frame));
  stream.emit(Uint8Array.of(0, 0, 0, 2, 0xaa, 0xbb));
  assert.deepEqual([...frames[0]!], [0, 0, 0, 2, 0xaa, 0xbb]);
  const closes: Array<{ readonly code: number; readonly reason: string }> = [];
  channel.onClose((event) => closes.push(event));
  stream.remoteClose('device_revoked');
  await waitFor(() => closes.length === 1, 'SSH revoke close');
  assert.deepEqual(closes[0], { code: 4012, reason: 'authorization_revoked' });
  assert.equal(stream.closeCalls, 1);
});

test('SSH framed channel accepts 65,539-byte outer frames and rejects 65,540 bytes', async () => {
  const stream = new FakeByteStream();
  const channel = new SshDirectFramedChannel({
    stream,
    closeTunnel: async () => {},
  });
  const frames: Uint8Array[] = [];
  channel.onFrame((frame) => frames.push(frame));

  const maxFrame = new Uint8Array(MAX_NOISE_OUTER_FRAME_BYTES);
  new DataView(maxFrame.buffer).setUint32(0, MAX_NOISE_MESSAGE_BYTES, false);
  stream.emit(maxFrame);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]?.byteLength, MAX_NOISE_OUTER_FRAME_BYTES);

  await channel.send(maxFrame);
  assert.equal(stream.written.at(-1)?.byteLength, MAX_NOISE_OUTER_FRAME_BYTES);

  const overFrame = new Uint8Array(MAX_NOISE_OUTER_FRAME_BYTES + 1);
  new DataView(overFrame.buffer).setUint32(0, MAX_NOISE_MESSAGE_BYTES + 1, false);
  const writtenBefore = stream.written.length;
  await assert.rejects(
    channel.send(overFrame),
    (error: unknown) =>
      error instanceof SshDirectClientError && error.code === 'ssh_forward_rejected',
  );
  assert.equal(stream.written.length, writtenBefore);

  const closes: Array<{ readonly code: number; readonly reason: string }> = [];
  channel.onClose((event) => closes.push(event));
  stream.emit(overFrame);
  await waitFor(() => closes.length === 1, 'SSH over-limit frame close');
  assert.deepEqual(closes[0], { code: 1002, reason: 'frame_invalid' });
});

test('routeDialer factory exports the #447 hook shape and normalizes channel closure', async () => {
  const bridge = new FakeBridge();
  const adapter = createNativeSshDirectAdapter(bridge);
  const dialer = createSshRouteDialer({
    adapter,
    resolveDial: () => ({ policy: validPolicy(), routeHandle: ROUTE_HANDLE, credentialHandle: CREDENTIAL_HANDLE }),
  });
  configureDefaultSshRouteDialer(() => dialer);
  try {
    const defaultDialer = createDefaultSshRouteDialer();
    assert.ok(defaultDialer);
    const channel = await defaultDialer.dial({
      route: ROUTE,
      gatewayId: GATEWAY_ID,
      deviceId: DEVICE_ID,
      grantRevision: 2,
      signal: new AbortController().signal,
    });
    assert.equal(bridge.requests[0]?.endpoint.host, ROUTE.host);
    assert.equal(bridge.requests[0]?.forward.destinationPort, 19443);
    const closes: Array<{ readonly code: number; readonly reason: string }> = [];
    channel.onClose((event) => closes.push(event));
    bridge.poll.push({ kind: 'closed', code: 'authorization_revoked' });
    await waitFor(() => closes.length === 1, 'normalized route close');
    assert.deepEqual(closes[0], { code: 4012, reason: 'authorization_revoked' });
    await channel.close();
    assert.equal(typeof createSshDirectDialer, 'function');
  } finally {
    configureDefaultSshRouteDialer(null);
  }
});

test('pairing enrollment uses an SSH-only bootstrap without a Relay route', async () => {
  const base = validBootstrap(NOW);
  const bootstrap = {
    ...base,
    routes: [ROUTE],
  };
  const security = new FakeNativeSecurityAdapter(() => NOW);
  security.enrollmentTransportState = 'prepared_not_submitted';
  const store = new InMemoryConnectionMetadataStore();
  const uploaded: SshAuthorizedKeyInstallRequest[] = [];
  const coordinator = new PairingCoordinator({
    security,
    store,
    platform: 'android',
    gatewayHttpPort: undefined,
    now: () => NOW,
    sshCredentials: fakeSshCredentials(0),
    uploadSshAuthorizedKey(request) {
      uploaded.push(request);
    },
    enrollmentTransport: {
      async submit() {},
      async fetchDecision() {
        return null;
      },
    },
  });
  const session = await coordinator.start(JSON.stringify(bootstrap));
  assert.equal(uploaded.length, 1);
  assert.equal(
    uploaded[0]?.authorizedKeysLine,
    formatSshAuthorizedKeysLine(ROUTE, TEST_PUBLIC_KEY),
  );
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
        },
        signature: 's'.repeat(86),
      };
    }
    throw new Error(`unexpected method ${request.method}`);
  };
  const sshInputs: Array<Record<string, unknown>> = [];
  const sshChannel: SshDirectChannel = {
    async send(frame) {
      if (frame[0] === 0x42) return;
      if (frame[0] === 0x01 && frame[1] === 0x02) queueMicrotask(() => emit(0x42));
      if (frame[0] === 0xa5 && frame.at(-1) === 0x01) {
        queueMicrotask(() => emit(0xa5, 0x80));
      }
    },
    onFrame(listener) {
      frameListeners.add(listener);
      return () => frameListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    async close() {
      for (const listener of [...closeListeners]) listener({ code: 1000, reason: 'closed' });
      frameListeners.clear();
      closeListeners.clear();
    },
  };
  const frameListeners = new Set<(frame: Uint8Array) => void>();
  const closeListeners = new Set<(event: { code: number; reason: string }) => void>();
  const emit = (...bytes: number[]) => {
    for (const listener of [...frameListeners]) listener(Uint8Array.from(bytes));
  };
  const transport = createPairingEnrollmentTransport({
    relay,
    ssh: {
      async dial(input) {
        sshInputs.push({ ...input });
        return sshChannel;
      },
    },
    e2ee,
    protocol,
    platform: 'android',
  });
  await transport.submit(session);
  const decision = await transport.fetchDecision(session);
  assert.equal(decision?.decision.status, 'approved');
  assert.equal(relay.dialCalls, 0);
  assert.equal(sshInputs.length, 2);
  assert.equal(sshInputs[0]?.gatewayId, GATEWAY_ID);
  assert.deepEqual(sshInputs[0]?.route, ROUTE);
  assert.deepEqual(e2ee.bindings[0]?.route, ROUTE);
  assert.deepEqual(
    protocol.requests.map((request) => request.method),
    ['pairing.enroll', 'pairing.status'],
  );
});

test('expired pairing cleans server/local SSH keys and a new bootstrap uses fresh handles', async () => {
  let now = NOW;
  let prepareCount = 0;
  let enrollmentCount = 0;
  let revokes = 0;
  const signedPayloads: Array<Record<string, unknown>> = [];
  const prepare = async (input: {
    readonly route: SshRouteDescriptor;
  }) => {
    prepareCount += 1;
    const view = {
      ...credentialView(0),
      route: input.route,
      routeHandle:
        prepareCount === 1
          ? ROUTE_HANDLE
          : 'sshroute:v1:22222222-2222-4222-8222-222222222222',
      keyHandle:
        prepareCount === 1
          ? CREDENTIAL_HANDLE
          : 'sshkey:v1:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    };
    return {
      view,
      authorizedKeysLine: formatSshAuthorizedKeysLine(input.route, view.publicKey),
    };
  };
  const credentials: SshRouteCredentialManager = {
    prepare,
    async authorize() { return (await prepare({ route: ROUTE })).view; },
    async export() { return (await prepare({ route: ROUTE })).view; },
    async rotate() { return (await prepare({ route: ROUTE })).view; },
    async revoke() { revokes += 1; },
    async revokeGateway() {},
    async signAuthorizedKeyMutation(payload) {
      signedPayloads.push(payload as unknown as Record<string, unknown>);
      return 'm'.repeat(86);
    },
  };
  const uploads: SshAuthorizedKeyInstallRequest[] = [];
  const removals: SshAuthorizedKeyRemovalRequest[] = [];
  const uploader = Object.assign(
    async (request: SshAuthorizedKeyInstallRequest) => { uploads.push(request); },
    {
      async remove(request: SshAuthorizedKeyRemovalRequest) { removals.push(request); },
    },
  );
  const security = new FakeNativeSecurityAdapter(() => now);
  security.enrollmentTransportState = 'prepared_not_submitted';
  const originalBegin = security.beginPairingEnrollment.bind(security);
  security.beginPairingEnrollment = async (input) => {
    enrollmentCount += 1;
    const receipt = await originalBegin(input);
    return {
      ...receipt,
      requestId:
        enrollmentCount === 1
          ? REQUEST_ID
          : 'mpr:v1:66666666-6666-4666-8666-666666666666',
      bootstrapDigest: (enrollmentCount === 1 ? 'c' : 'd').repeat(64),
    };
  };
  const coordinator = new PairingCoordinator({
    security,
    store: new InMemoryConnectionMetadataStore(),
    platform: 'android',
    gatewayHttpPort: undefined,
    now: () => now,
    sshCredentials: credentials,
    uploadSshAuthorizedKey: uploader,
    enrollmentTransport: {
      async submit() {},
      async fetchDecision() { return null; },
    },
  });
  const first = await coordinator.start(
    JSON.stringify({ ...validBootstrap(NOW), routes: [ROUTE] }),
  );
  const firstUpload = uploads[0];
  assert.equal(firstUpload?.authorization?.kind, 'pairing-enrollment');
  if (firstUpload?.authorization?.kind === 'pairing-enrollment') {
    assert.equal(firstUpload.authorization.mutationSignature, 'm'.repeat(86));
  }
  assert.equal(signedPayloads[0]?.action, 'upsert');
  assert.equal(signedPayloads[0]?.keyHandle, CREDENTIAL_HANDLE);

  now += 5 * 60_000 + 1;
  await assert.rejects(
    coordinator.probe(first),
    (error: unknown) =>
      error instanceof PairingFlowError && error.code === 'pairing_expired',
  );
  assert.equal(uploads.length, 1);
  assert.equal(removals.length, 1);
  assert.equal(signedPayloads[1]?.action, 'remove');
  assert.equal(revokes, 1);

  const second = await coordinator.start(
    JSON.stringify({
      ...validBootstrap(now),
      pairingCode: 'C'.repeat(32),
      routes: [ROUTE],
    }),
  );
  assert.equal(uploads.length, 2);
  assert.equal(
    uploads[1]?.routeHandle,
    'sshroute:v1:22222222-2222-4222-8222-222222222222',
  );
  assert.equal(uploads[1]?.keyHandle, 'sshkey:v1:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  assert.notEqual(second.receipt.bootstrapDigest, first.receipt.bootstrapDigest);
  await coordinator.cancel(second);
  assert.equal(removals.length, 2);
  assert.equal(revokes, 2);
  assert.deepEqual(
    signedPayloads.map((payload) => payload.action),
    ['upsert', 'remove', 'upsert', 'remove'],
  );
});
