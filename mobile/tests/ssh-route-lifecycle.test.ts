import assert from 'node:assert/strict';
import test from 'node:test';
import type { SovrelSshRuntimeNativeBridge } from '../src/security/nativeRuntimeBridge';
import type { SshRouteDescriptor } from '../src/security/contracts';
import {
  createNativeSshCredentialManager,
  createNativeSshDirectDialer,
  SSH_DIRECT_MOBILE_PROTOCOL_PORT,
} from '../src/transport/ssh';
import { DEVICE_ID, GATEWAY_ID, NOW } from './connect-test-helpers';

const ROUTE: SshRouteDescriptor = {
  kind: 'ssh',
  host: 'win-gw.example.test',
  port: 22222,
  username: 'sovrel-mobile-test',
  hostKeyFingerprint: `SHA256:${'A'.repeat(43)}`,
  mobileProtocolPort: SSH_DIRECT_MOBILE_PROTOCOL_PORT,
};
const PUBLIC_KEY = `ssh-ed25519 ${'A'.repeat(68)}`;
const PAIRING_HANDLE = 'sshroute:v1:11111111-1111-4111-8111-111111111111';
const APPROVED_HANDLE = 'sshroute:v1:22222222-2222-4222-8222-222222222222';
const ROTATED_HANDLE = 'sshroute:v1:33333333-3333-4333-8333-333333333333';
const KEY_ONE = 'sshkey:v1:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY_TWO = 'sshkey:v1:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DIGEST_PAIRING = '1'.repeat(64);
const DIGEST_APPROVED = '2'.repeat(64);

interface StoredRoute {
  readonly routeHandle: string;
  readonly keyHandle: string;
  readonly digest: string;
  readonly approvalRevision: number;
  readonly revision: number;
}

class LifecycleNativeBridge {
  readonly contractVersion = 1 as const;
  readonly prepared: string[] = [];
  readonly opened: Array<{ readonly handle: string; readonly purpose: string }> = [];
  readonly revokedRoutes = new Set<string>();
  readonly revokedKeys = new Set<string>();
  readonly installed = new Map<
    string,
    { readonly digest: string; readonly keyHandle: string; readonly purpose: string }
  >();
  pending: StoredRoute = {
    routeHandle: PAIRING_HANDLE,
    keyHandle: KEY_ONE,
    digest: DIGEST_PAIRING,
    approvalRevision: 0,
    revision: 1,
  };
  approved: StoredRoute | null = null;

  view(record: StoredRoute) {
    return {
      routeHandle: record.routeHandle,
      keyHandle: record.keyHandle,
      gatewayId: GATEWAY_ID,
      deviceId: DEVICE_ID,
      routeId: 'a'.repeat(64),
      routeDigest: record.digest,
      hostKeyAlgorithm: 'ssh-ed25519' as const,
      route: ROUTE,
      algorithm: 'ssh-ed25519' as const,
      publicKey: PUBLIC_KEY,
      fingerprint: `SHA256:${'B'.repeat(43)}`,
      revision: record.revision,
      approvalRevision: record.approvalRevision,
      createdAt: NOW,
    };
  }

  async sshRoutePrepare() {
    this.prepared.push(this.pending.routeHandle);
    return this.view(this.pending);
  }

  async sshRouteAuthorize(input: { readonly grantRevision: number }) {
    assert.ok(this.approved, 'route must be approved before gateway open');
    assert.equal(this.approved.approvalRevision, input.grantRevision);
    return this.view(this.approved);
  }

  async sshKeyRotate(input: { readonly routeHandle: string }) {
    const record = this.approved ?? this.pending;
    assert.equal(record.routeHandle, input.routeHandle);
    const rotated: StoredRoute = {
      routeHandle: ROTATED_HANDLE,
      keyHandle: KEY_TWO,
      digest: record.digest,
      approvalRevision: record.approvalRevision,
      revision: record.revision + 1,
    };
    this.approved = rotated;
    this.revokedRoutes.add(record.routeHandle);
    this.revokedKeys.add(record.keyHandle);
    return this.view(rotated);
  }

  async sshOpenFixedForward(request: {
    readonly routeHandle: string;
    readonly credentialHandle: string;
    readonly purpose: string;
  }) {
    const record = this.approved?.routeHandle === request.routeHandle
      ? this.approved
      : this.pending;
    if (
      this.revokedRoutes.has(request.routeHandle) ||
      this.revokedKeys.has(request.credentialHandle)
    ) {
      throw new Error('ssh_credential_unavailable');
    }
    const installed = this.installed.get(request.routeHandle);
    if (installed && (
      installed.digest !== record.digest ||
      installed.keyHandle !== request.credentialHandle ||
      installed.purpose !== request.purpose
    )) {
      throw new Error('ssh_policy_invalid');
    }
    this.installed.set(request.routeHandle, {
      digest: record.digest,
      keyHandle: request.credentialHandle,
      purpose: request.purpose,
    });
    this.opened.push({ handle: request.routeHandle, purpose: request.purpose });
    return { handleId: 'sshfwd:v1:abcdefgh' };
  }

  async sshPoll() {
    return { kind: 'timeout' as const };
  }
  async sshSend() {}
  async sshClose() {}
  async sshKeyExport() {
    return this.view(this.approved ?? this.pending);
  }
  async sshKeyRevoke() {}
  async sshRoutesRevoke() {}
}

test('one process pairing open -> approval -> gateway open -> rotate -> gateway open uses fresh immutable route handles', async () => {
  const bridge = new LifecycleNativeBridge();
  const native = bridge as unknown as SovrelSshRuntimeNativeBridge;
  const dialer = createNativeSshDirectDialer(native, { hostKeyAlgorithm: 'ssh-ed25519' });
  const credentials = createNativeSshCredentialManager(native, {
    hostKeyAlgorithm: 'ssh-ed25519',
  });
  const pairing = await credentials.prepare({
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    bootstrapDigest: 'c'.repeat(64),
    route: ROUTE,
  });
  assert.equal(pairing.view.routeHandle, PAIRING_HANDLE);
  const pairingChannel = await dialer.dial({
    route: ROUTE,
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    bootstrapDigest: 'c'.repeat(64),
    grantRevision: 0,
    pairing: true,
    signal: new AbortController().signal,
  });
  await pairingChannel.close();

  // Approval rewrites the native record under a fresh immutable handle.
  bridge.revokedRoutes.add(PAIRING_HANDLE);
  bridge.approved = {
    routeHandle: APPROVED_HANDLE,
    keyHandle: KEY_ONE,
    digest: DIGEST_APPROVED,
    approvalRevision: 2,
    revision: 1,
  };
  const gatewayChannel = await dialer.dial({
    route: ROUTE,
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    grantRevision: 2,
    pairing: false,
    signal: new AbortController().signal,
  });
  await gatewayChannel.close();
  assert.deepEqual(
    bridge.opened.map((entry) => entry.handle),
    [PAIRING_HANDLE, APPROVED_HANDLE],
  );

  const rotated = await credentials.rotate({
    deviceId: DEVICE_ID,
    routeHandle: APPROVED_HANDLE,
  });
  assert.equal(rotated.routeHandle, ROTATED_HANDLE);
  assert.equal(rotated.keyHandle, KEY_TWO);
  const rotatedChannel = await dialer.dial({
    route: ROUTE,
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    grantRevision: 2,
    pairing: false,
    signal: new AbortController().signal,
  });
  await rotatedChannel.close();
  assert.equal(bridge.opened[2]?.handle, ROTATED_HANDLE);

  // The retired pairing/approved handles and old key can never be reinstalled.
  await assert.rejects(
    bridge.sshOpenFixedForward({
      routeHandle: APPROVED_HANDLE,
      credentialHandle: KEY_ONE,
      purpose: 'gateway',
    }),
    /ssh_credential_unavailable/u,
  );
});
