import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SshDirectClient,
  SshDirectClientError,
  SSH_DIRECT_LOOPBACK_HOST,
  SSH_DIRECT_MAX_CONNECTIONS,
  SSH_DIRECT_POLICY_VERSION,
  SSH_DIRECT_ROUTE_VERSION,
  buildSshDirectNativeRequest as buildNativeRequest,
  normalizeLocalSshGatewayUrl,
  type SshDirectNativeAdapter,
  type SshDirectNativeRequest,
  type SshDirectNativeTunnel,
  type SshDirectPolicy,
} from '../src/transport/ssh';

const FINGERPRINT =
  'SHA256:8WlAcFJJ8fKZfQAL0xk7qLC3o1VnLdZcB4g8xGJuj0A';
const EVIDENCE_DIGEST =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const CREDENTIAL_HANDLE =
  'sshkey:v1:11111111-1111-4111-8111-111111111111';
const ROUTE_HANDLE =
  'sshroute:v1:33333333-3333-4333-8333-333333333333';
const AUTHORIZATION = {
  deviceId: 'dev:v1:22222222-2222-4222-8222-222222222222',
  grantRevision: 3,
};

function validPolicy(): SshDirectPolicy {
  return {
    version: SSH_DIRECT_POLICY_VERSION,
    descriptor: {
      version: SSH_DIRECT_ROUTE_VERSION,
      host: 'win-gw.example.test',
      port: 22222,
      username: 'sovrel-mobile-test',
      hostKeyAlgorithm: 'ssh-ed25519',
      hostKeyFingerprint: FINGERPRINT,
      mobileProtocolPort: 18443,
      forward: {
        mode: 'direct-tcpip-fixed',
        destinationHost: SSH_DIRECT_LOOPBACK_HOST,
        destinationPort: 18443,
        maxConnections: SSH_DIRECT_MAX_CONNECTIONS,
      },
    },
    evidence: {
      version: 'windows-openssh-restrictions-v1',
      opensshVersion: 'OpenSSH_for_Windows_9.5p2, LibreSSL 3.8.2',
      accountKind: 'dedicated-non-admin',
      binding: {
        version: 'ssh-direct-restriction-binding-v1',
        sshEndpointHost: 'win-gw.example.test',
        sshEndpointPort: 22222,
        sshUsername: 'sovrel-mobile-test',
        mobileProtocolPort: 18443,
      },
      evidenceDigest: EVIDENCE_DIGEST,
      verifiedAt: 1_800_000_000_000,
      restrictionsVerified: true,
    },
  };
}

function buildRequest(
  policy: SshDirectPolicy,
  credentialHandle: unknown = CREDENTIAL_HANDLE,
) {
  return buildNativeRequest(policy, credentialHandle, ROUTE_HANDLE, 'gateway');
}

function code(error: unknown): string | null {
  return error instanceof SshDirectClientError ? error.code : null;
}

class FakeAdapter implements SshDirectNativeAdapter {
  readonly requests: SshDirectNativeRequest[] = [];
  closeCalls = 0;
  connectCalls = 0;
  resultUrl: string | null = 'http://127.0.0.1:54321/';
  failConnect = false;
  failClose = false;

  async connectFixedForward(request: Readonly<SshDirectNativeRequest>) {
    this.connectCalls += 1;
    this.requests.push(request);
    if (this.failConnect) throw new Error('raw native failure must not escape');
    const adapter = this;
    return {
      localGatewayUrl: this.resultUrl,
      async close() {
        adapter.closeCalls += 1;
        if (adapter.failClose) throw new Error('raw close failure must not escape');
      },
    } satisfies SshDirectNativeTunnel;
  }
}

function authorizer(results: boolean[]) {
  let index = 0;
  return {
    async isAuthorized() {
      return results[Math.min(index++, results.length - 1)] ?? false;
    },
  };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

test('native request contains an opaque handle and only the fixed loopback target', () => {
  const adapter = new FakeAdapter();
  const request = buildRequest(validPolicy(), CREDENTIAL_HANDLE);
  assert.deepEqual(request.forward, {
    mode: 'direct-tcpip-fixed',
    destinationHost: '127.0.0.1',
    destinationPort: 18443,
    maxConnections: 4,
  });
  assert.equal(request.credentialHandle, CREDENTIAL_HANDLE);
  assert.equal('privateKey' in request, false);
  assert.equal('command' in request, false);
  assert.equal(adapter.connectCalls, 0);
});

test('requires a dynamic dedicated port and rejects the HTTP/UI port', () => {
  for (const mobileProtocolPort of [1023, 8060, 65_536, 22222]) {
    const policy = validPolicy() as unknown as {
      descriptor: {
        mobileProtocolPort: number;
        forward: { destinationPort: number };
      };
    };
    policy.descriptor.mobileProtocolPort = mobileProtocolPort;
    policy.descriptor.forward.destinationPort = mobileProtocolPort;
    assert.throws(
      () => buildRequest(policy as SshDirectPolicy, CREDENTIAL_HANDLE),
      (error) => code(error) === 'ssh_policy_invalid',
    );
  }
});

test('policy evidence must bind the exact SSH endpoint and mobile protocol port', () => {
  const replayed = validPolicy() as unknown as {
    descriptor: {
      mobileProtocolPort: number;
      forward: { destinationPort: number };
    };
  };
  replayed.descriptor.mobileProtocolPort = 20_000;
  replayed.descriptor.forward.destinationPort = 20_000;
  assert.throws(
    () => buildRequest(replayed as SshDirectPolicy, CREDENTIAL_HANDLE),
    (error) => code(error) === 'ssh_policy_invalid',
  );

  const wrongBinding = validPolicy() as unknown as {
    evidence: { binding: { sshEndpointHost: string } };
  };
  wrongBinding.evidence.binding.sshEndpointHost = 'other-gw.example.test';
  assert.throws(
    () => buildRequest(wrongBinding as SshDirectPolicy, CREDENTIAL_HANDLE),
    (error) => code(error) === 'ssh_policy_invalid',
  );
});

test('rejects decoded loopback, link-local and mapped IPv6 SSH hosts', () => {
  const denied = [
    '::',
    '::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '0:0:0:0:0:ffff:7f00:1',
    '::ffff:169.254.169.254',
    '0:0:0:0:0:ffff:a9fe:a9fe',
    '::ffff:255.255.255.255',
    '::127.0.0.1',
    '::169.254.169.254',
  ];
  for (const host of denied) {
    const policy = validPolicy() as unknown as {
      descriptor: { host: string };
    };
    policy.descriptor.host = host;
    assert.throws(
      () => buildRequest(policy as SshDirectPolicy, CREDENTIAL_HANDLE),
      (error) => code(error) === 'ssh_policy_invalid',
      host,
    );
  }
  for (const host of ['2001:4860:4860::8888', '::ffff:8.8.8.8', '8.8.8.8']) {
    const policy = validPolicy() as unknown as {
      descriptor: { host: string };
      evidence: { binding: { sshEndpointHost: string } };
    };
    policy.descriptor.host = host;
    policy.evidence.binding.sshEndpointHost = host;
    assert.equal(
      buildRequest(policy as SshDirectPolicy, CREDENTIAL_HANDLE).endpoint.host,
      host,
    );
  }
});

test('controller connects once, normalizes the local URL and closes idempotently', async () => {
  const adapter = new FakeAdapter();
  const client = new SshDirectClient(adapter, authorizer([true, true]));
  const connection = await client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, AUTHORIZATION);
  assert.equal(connection.state, 'connected');
  assert.equal(connection.localGatewayUrl, 'http://127.0.0.1:54321');
  assert.equal(adapter.connectCalls, 1);
  assert.equal(adapter.closeCalls, 0);
  await connection.close();
  assert.equal(connection.state, 'disconnected');
  assert.equal(connection.localGatewayUrl, null);
  assert.equal(adapter.closeCalls, 1);
  await connection.close();
  assert.equal(adapter.closeCalls, 1);
});

test('rejects PEM/raw secret-looking credential handles before native access', () => {
  for (const value of [
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'sshkey:v1:not-a-uuid',
    CREDENTIAL_HANDLE.toUpperCase(),
  ]) {
    assert.throws(
      () => buildRequest(validPolicy(), value),
      (error) => code(error) === 'ssh_credential_handle_invalid',
    );
  }
});

test('policy or local listener drift fails closed and closes the tunnel', async () => {
  const tampered = validPolicy();
  (
    tampered as unknown as {
      descriptor: { forward: { destinationPort: number } };
    }
  ).descriptor.forward.destinationPort = 8061;
  assert.throws(
    () => buildRequest(tampered, CREDENTIAL_HANDLE),
    (error) => code(error) === 'ssh_policy_invalid',
  );

  for (const resultUrl of [
    'https://127.0.0.1:54321',
    'http://0.0.0.0:54321',
    'http://localhost:54321',
    'http://user@127.0.0.1:54321',
    'http://127.0.0.1:54321/path',
    'http://127.0.0.1:8060',
  ]) {
    const adapter = new FakeAdapter();
    adapter.resultUrl = resultUrl;
    const client = new SshDirectClient(adapter, authorizer([true, true]));
    await assert.rejects(
      client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, AUTHORIZATION),
      (error) => code(error) === 'ssh_tunnel_url_invalid',
    );
    assert.equal(adapter.closeCalls, 1);
    assert.equal(client.getState(), 'blocked');
  }
  assert.equal(normalizeLocalSshGatewayUrl('http://127.0.0.1:50000'), 'http://127.0.0.1:50000');
});

test('grant is checked before and after attach; revocation closes and blocks reconnect', async () => {
  const adapter = new FakeAdapter();
  const client = new SshDirectClient(adapter, authorizer([true, false]));
  await assert.rejects(
    client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, AUTHORIZATION),
    (error) => code(error) === 'ssh_authorization_revoked',
  );
  assert.equal(adapter.connectCalls, 1);
  assert.equal(adapter.closeCalls, 1);
  assert.equal(client.getState(), 'revoked');
  await assert.rejects(
    client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, AUTHORIZATION),
    (error) => code(error) === 'ssh_session_revoked',
  );
  assert.equal(adapter.connectCalls, 1);
});

test('connect cleanup failures degrade the client and retain the native handle for every rejection path', async () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly resultUrl: string | null;
    readonly authorization: boolean[];
  }> = [
    {
      name: 'authorization revoke after attach',
      resultUrl: 'http://127.0.0.1:54321',
      authorization: [true, false],
    },
    {
      name: 'invalid local URL',
      resultUrl: 'http://0.0.0.0:54321',
      authorization: [true, true],
    },
    {
      name: 'missing mobile protocol stream',
      resultUrl: null,
      authorization: [true, true],
    },
  ];
  for (const candidate of cases) {
    const adapter = new FakeAdapter();
    adapter.failClose = true;
    adapter.resultUrl = candidate.resultUrl;
    const client = new SshDirectClient(adapter, authorizer(candidate.authorization));
    await assert.rejects(
      client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, AUTHORIZATION),
      (error) => code(error) === 'ssh_tunnel_close_failed',
      candidate.name,
    );
    assert.equal(adapter.closeCalls, 1, candidate.name);
    assert.equal(client.getState(), 'degraded', candidate.name);
    await assert.rejects(
      client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, AUTHORIZATION),
      (error) => code(error) === 'ssh_tunnel_close_failed',
      candidate.name,
    );
    assert.equal(adapter.connectCalls, 1, candidate.name);
  }
});

test('revocation during the second authorization check cannot attach a late tunnel', async () => {
  const adapter = new FakeAdapter();
  adapter.failClose = true;
  let checks = 0;
  let client: SshDirectClient;
  let revoking: Promise<void> | null = null;
  client = new SshDirectClient(adapter, {
    async isAuthorized() {
      checks += 1;
      if (checks === 2) {
        revoking = client.revoke();
        void revoking.catch(() => {});
      }
      return true;
    },
  });
  const connectResult = assert.rejects(
    client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, AUTHORIZATION),
    (error) => code(error) === 'ssh_tunnel_close_failed',
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(revoking, 'second authorization check must trigger revocation');
  const revokeResult = assert.rejects(
    revoking,
    (error) => code(error) === 'ssh_tunnel_close_failed',
  );
  await Promise.all([connectResult, revokeResult]);
  assert.equal(checks, 2);
  assert.equal(adapter.closeCalls, 1);
  assert.equal(client.getState(), 'degraded');
  await assert.rejects(
    client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, AUTHORIZATION),
    (error) => code(error) === 'ssh_tunnel_close_failed',
  );
  assert.equal(adapter.connectCalls, 1);
});

test('native failure maps to one stable error and is never retried automatically', async () => {
  const adapter = new FakeAdapter();
  adapter.failConnect = true;
  const client = new SshDirectClient(adapter, authorizer([true]));
  await assert.rejects(
    client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, AUTHORIZATION),
    (error) => code(error) === 'ssh_native_connect_failed',
  );
  assert.equal(adapter.connectCalls, 1);
  assert.equal(client.getState(), 'blocked');
});

test('authorization refresh revokes an attached session and close failure is surfaced', async () => {
  const adapter = new FakeAdapter();
  const client = new SshDirectClient(adapter, authorizer([true, true, false]));
  const connection = await client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, AUTHORIZATION);
  assert.equal(await connection.refreshAuthorization(), false);
  assert.equal(connection.state, 'revoked');
  assert.equal(adapter.closeCalls, 1);

  const brokenAdapter = new FakeAdapter();
  brokenAdapter.failClose = true;
  const brokenClient = new SshDirectClient(brokenAdapter, authorizer([true, true]));
  const brokenConnection = await brokenClient.connect(
    validPolicy(),
    ROUTE_HANDLE,
    CREDENTIAL_HANDLE,
    AUTHORIZATION,
  );
  await assert.rejects(
    brokenConnection.close(),
    (error) => code(error) === 'ssh_tunnel_close_failed',
  );
  assert.equal(brokenConnection.state, 'degraded');
});

test('revocation during a pending native connect closes the late tunnel', async () => {
  let resolveConnect:
    | ((tunnel: SshDirectNativeTunnel) => void)
    | undefined;
  let closeCalls = 0;
  const adapter: SshDirectNativeAdapter = {
    connectFixedForward() {
      return new Promise((resolve) => {
        resolveConnect = resolve;
      });
    },
  };
  const client = new SshDirectClient(adapter, authorizer([true]));
  const pending = client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, AUTHORIZATION);
  await waitFor(() => resolveConnect !== undefined, 'pending native connect');
  const revoking = client.revoke();
  resolveConnect?.({
    localGatewayUrl: 'http://127.0.0.1:54322',
    async close() {
      closeCalls += 1;
    },
  });
  await revoking;
  await assert.rejects(
    pending,
    (error) => code(error) === 'ssh_authorization_revoked',
  );
  assert.equal(closeCalls, 1);
  assert.equal(client.getState(), 'revoked');
});

test('failed late-tunnel cleanup after revocation keeps the handle and blocks retry', async () => {
  let resolveConnect:
    | ((tunnel: SshDirectNativeTunnel) => void)
    | undefined;
  let connectCalls = 0;
  let closeCalls = 0;
  const adapter: SshDirectNativeAdapter = {
    connectFixedForward() {
      connectCalls += 1;
      return new Promise((resolve) => {
        resolveConnect = resolve;
      });
    },
  };
  const client = new SshDirectClient(adapter, authorizer([true]));
  const pending = client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, AUTHORIZATION);
  await waitFor(() => resolveConnect !== undefined, 'pending native connect');
  const revoking = client.revoke();
  resolveConnect?.({
    localGatewayUrl: 'http://127.0.0.1:54322',
    async close() {
      closeCalls += 1;
      if (closeCalls === 1) throw new Error('late close failed');
    },
  });
  await Promise.all([
    assert.rejects(
      pending,
      (error) => code(error) === 'ssh_tunnel_close_failed',
    ),
    assert.rejects(
      revoking,
      (error) => code(error) === 'ssh_tunnel_close_failed',
    ),
  ]);
  assert.equal(closeCalls, 1);
  assert.equal(client.getState(), 'degraded');
  await client.close();
  assert.equal(closeCalls, 2);
  assert.equal(client.getState(), 'revoked');
  await assert.rejects(
    client.connect(validPolicy(), ROUTE_HANDLE, CREDENTIAL_HANDLE, AUTHORIZATION),
    (error) => code(error) === 'ssh_session_revoked',
  );
  assert.equal(connectCalls, 1);
});
