import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createGatewaySshAuthorizedKeyUploader,
  normalizeGatewayHttpOrigin,
} from '../src/transport/ssh/authorizedKeyProvisioning';
import type {
  SshAuthorizedKeyInstallRequest,
  SshAuthorizedKeyRemovalRequest,
} from '../src/transport/ssh/routeCredentials';
import type { SshAuthorizedKeyProofPayload } from '../src/transport/ssh/nativeContracts';
import {
  DEVICE_ID,
  GATEWAY_ID,
  NOW,
  validBootstrap,
} from './connect-test-helpers';

const ROUTE = {
  kind: 'ssh' as const,
  host: 'win-gw.example.test',
  port: 22222,
  username: 'sovrel-mobile-test',
  hostKeyFingerprint: `SHA256:${'A'.repeat(43)}`,
  mobileProtocolPort: 19443,
};
const KEY_FINGERPRINT = `SHA256:${'B'.repeat(43)}`;
const PUBLIC_KEY = `ssh-ed25519 ${'A'.repeat(68)}`;
const PAIRING_REQUEST: SshAuthorizedKeyInstallRequest = {
  gatewayId: GATEWAY_ID,
  deviceId: DEVICE_ID,
  bootstrapDigest: 'c'.repeat(64),
  route: ROUTE,
  routeHandle: 'sshroute:v1:11111111-1111-4111-8111-111111111111',
  keyHandle: 'sshkey:v1:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  publicKey: PUBLIC_KEY,
  keyFingerprint: KEY_FINGERPRINT,
  authorizedKeysLine: `restrict,port-forwarding,permitopen="127.0.0.1:19443" ${PUBLIC_KEY}`,
  authorization: {
    kind: 'pairing-enrollment',
    bootstrap: validBootstrap(NOW),
    devicePublicBundle: {
      version: 'device-public-bundle-v1',
      deviceId: DEVICE_ID,
      ed25519PublicKey: 'A'.repeat(43),
      x25519PublicKey: 'B'.repeat(43),
      signingAlgorithm: 'Ed25519',
      encryptionAlgorithm: 'X25519',
      keyEpoch: 1,
      createdAt: NOW - 1_000,
    },
    requestedGrants: [],
    nonce: 'n'.repeat(43),
    issuedAt: NOW,
    signature: 's'.repeat(86),
    mutationSignature: 'm'.repeat(86),
  },
};

function okResponse(keyFingerprint = KEY_FINGERPRINT): Response {
  return new Response(JSON.stringify({
    ok: true,
    result: {
      keyFingerprint,
      status: 'active',
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

test('default SSH authorized-key uploader sends pairing proof and device-signed mutations', async () => {
  assert.equal(normalizeGatewayHttpOrigin(undefined), undefined);
  assert.equal(normalizeGatewayHttpOrigin('https://gateway.example.test'), 'https://gateway.example.test');
  assert.equal(normalizeGatewayHttpOrigin('http://127.0.0.1:8060'), 'http://127.0.0.1:8060');
  for (const invalid of [
    'http://gateway.example.test',
    'https://user:pass@gateway.example.test',
    'https://gateway.example.test/api',
  ]) {
    assert.throws(() => normalizeGatewayHttpOrigin(invalid), /gateway_http_origin_invalid/u);
  }

  const calls: Array<{ readonly url: string; readonly body: Record<string, unknown> }> = [];
  const signed: SshAuthorizedKeyProofPayload[] = [];
  const uploader = createGatewaySshAuthorizedKeyUploader({
    gatewayHttpOrigin: 'https://gateway.example.test',
    fetchImpl: (async (input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url: String(input), body });
      return okResponse();
    }) as typeof fetch,
    now: () => NOW,
    randomBytes: () => new Uint8Array(32).fill(7),
    signDeviceMutation: async (payload) => {
      signed.push(payload);
      return 'z'.repeat(86);
    },
  });

  await uploader(PAIRING_REQUEST);
  const pairingAuthorization = PAIRING_REQUEST.authorization;
  assert.equal(pairingAuthorization?.kind, 'pairing-enrollment');
  if (!pairingAuthorization || pairingAuthorization.kind !== 'pairing-enrollment') {
    throw new Error('pairing authorization missing');
  }
  assert.equal(calls[0]?.url, 'https://gateway.example.test/api/mobile/ssh/authorized-keys/pairing/upsert');
  assert.deepEqual(calls[0]?.body.bootstrap, pairingAuthorization.bootstrap);
  assert.equal(calls[0]?.body.signature, 's'.repeat(86));
  assert.equal(calls[0]?.body.mutationSignature, 'm'.repeat(86));

  const removal: SshAuthorizedKeyRemovalRequest = {
    gatewayId: PAIRING_REQUEST.gatewayId,
    deviceId: PAIRING_REQUEST.deviceId,
    bootstrapDigest: PAIRING_REQUEST.bootstrapDigest,
    route: PAIRING_REQUEST.route,
    routeHandle: PAIRING_REQUEST.routeHandle,
    keyHandle: PAIRING_REQUEST.keyHandle,
    publicKey: PAIRING_REQUEST.publicKey,
    keyFingerprint: PAIRING_REQUEST.keyFingerprint,
    authorization: PAIRING_REQUEST.authorization,
  };
  await uploader.remove?.(removal);
  assert.equal(calls[1]?.url, 'https://gateway.example.test/api/mobile/ssh/authorized-keys/pairing/remove');
  assert.equal(calls[1]?.body.mutationSignature, 'm'.repeat(86));

  await uploader({
    ...PAIRING_REQUEST,
    routeHandle: 'sshroute:v1:22222222-2222-4222-8222-222222222222',
    keyHandle: 'sshkey:v1:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    authorization: undefined,
  });
  assert.equal(calls[2]?.url, 'https://gateway.example.test/api/mobile/ssh/authorized-keys/device/upsert');
  assert.equal(signed[0]?.action, 'upsert');
  assert.equal(signed[0]?.gatewayId, GATEWAY_ID);
  assert.equal(signed[0]?.deviceId, DEVICE_ID);
  assert.equal(calls[2]?.body.signature, 'z'.repeat(86));
  assert.equal(calls[2]?.body.nonce, signed[0]?.nonce);

  await uploader.remove?.({
    ...removal,
    authorization: undefined,
  });
  assert.equal(calls[3]?.url, 'https://gateway.example.test/api/mobile/ssh/authorized-keys/device/remove');
  assert.equal(signed[1]?.action, 'remove');

  await uploader.cleanup?.({
    ...removal,
    authorization: undefined,
  });
  assert.equal(calls[4]?.url, 'https://gateway.example.test/api/mobile/ssh/authorized-keys/device/cleanup');
  assert.equal(signed[2]?.action, 'remove');
});

test('default SSH authorized-key uploader fails closed on denial and fingerprint drift', async () => {
  const denied = createGatewaySshAuthorizedKeyUploader({
    gatewayHttpOrigin: 'https://gateway.example.test',
    fetchImpl: (async () =>
      new Response(JSON.stringify({ ok: false, code: 'forbidden' }), { status: 403 })) as typeof fetch,
  });
  await assert.rejects(async () => {
    await denied(PAIRING_REQUEST);
  }, /ssh_key_provisioning_failed/u);

  const drifted = createGatewaySshAuthorizedKeyUploader({
    gatewayHttpOrigin: 'https://gateway.example.test',
    fetchImpl: (async () => okResponse(`SHA256:${'C'.repeat(43)}`)) as typeof fetch,
  });
  await assert.rejects(async () => {
    await drifted(PAIRING_REQUEST);
  }, /ssh_key_provisioning_failed/u);
});
