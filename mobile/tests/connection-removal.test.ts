import assert from 'node:assert/strict';
import test from 'node:test';

import {
  cleanupFailedSshRotation,
  forgetApprovedGatewaySelection,
  removeApprovedGatewayServerKeys,
} from '../src/features/connect/connectionRemoval';
import { SshDirectNativeError } from '../src/transport/ssh';
import type {
  SshAuthorizedKeyRemovalRequest,
  SshAuthorizedKeyUploader,
  SshRouteCredentialManager,
} from '../src/transport/ssh/routeCredentials';
import {
  FakeNativeSecurityAdapter,
  NOW,
  approvedRecord,
} from './connect-test-helpers';
import { InMemoryConnectionMetadataStore } from '../src/features/connect/connectionStore';

const ROUTE_ONE = Object.freeze({
  kind: 'ssh' as const,
  host: 'one.example.test',
  port: 22,
  username: 'sovrel-mobile-one',
  hostKeyFingerprint: `SHA256:${'A'.repeat(43)}`,
  mobileProtocolPort: 19_443,
});
const ROUTE_TWO = Object.freeze({
  ...ROUTE_ONE,
  host: 'two.example.test',
  username: 'sovrel-mobile-two',
});

test('gateway removal removes every SSH key server-side and retries failed routes', async () => {
  const base = await approvedRecord(
    new FakeNativeSecurityAdapter(() => NOW),
    new InMemoryConnectionMetadataStore(),
    () => NOW,
  );
  const record = Object.freeze({
    ...base,
    routes: Object.freeze([ROUTE_ONE, ROUTE_TWO]),
  });
  const credentials: SshRouteCredentialManager = {
    async prepare() {
      throw new Error('not used');
    },
    async authorize(input) {
      const index = input.route.host === ROUTE_ONE.host ? '1' : '2';
      return {
        routeHandle: `sshroute:v1:${index.repeat(8)}-${index.repeat(4)}-4${index.repeat(3)}-8${index.repeat(3)}-${index.repeat(12)}`,
        keyHandle: `sshkey:v1:${index.repeat(8)}-${index.repeat(4)}-4${index.repeat(3)}-8${index.repeat(3)}-${index.repeat(12)}`,
        gatewayId: record.gateway.id,
        deviceId: record.deviceId,
        routeId: 'a'.repeat(64),
        routeDigest: 'b'.repeat(64),
        hostKeyAlgorithm: 'ssh-ed25519' as const,
        route: input.route,
        algorithm: 'ssh-ed25519' as const,
        publicKey: `ssh-ed25519 ${'A'.repeat(68)}`,
        fingerprint: `SHA256:${'B'.repeat(43)}`,
        revision: 1,
        approvalRevision: record.grantRevision,
        createdAt: NOW,
      };
    },
    async export() {
      throw new Error('not used');
    },
    async rotate() {
      throw new Error('not used');
    },
    async revoke() {},
    async revokeGateway() {},
  };
  const removals: SshAuthorizedKeyRemovalRequest[] = [];
  let failSecond = true;
  const uploader: SshAuthorizedKeyUploader = Object.assign(
    async () => {},
    {
      async remove(request: SshAuthorizedKeyRemovalRequest) {
        removals.push(request);
        if (request.route === ROUTE_TWO && failSecond) {
          failSecond = false;
          throw new Error('gateway_remove_failed');
        }
      },
    },
  );

  await assert.rejects(
    removeApprovedGatewayServerKeys({
      record,
      sshCredentials: credentials,
      authorizedKeyUploader: uploader,
    }),
    /gateway_remove_failed/u,
  );
  assert.deepEqual(
    removals.map((request) => request.route),
    [ROUTE_ONE, ROUTE_TWO],
  );
  assert.ok(removals.every((request) => !('authorization' in request)));

  await removeApprovedGatewayServerKeys({
    record,
    sshCredentials: credentials,
    authorizedKeyUploader: uploader,
  });
  assert.deepEqual(
    removals.map((request) => request.route),
    [ROUTE_ONE, ROUTE_TWO, ROUTE_ONE, ROUTE_TWO],
  );
});

test('relay-only gateway removal does not require SSH credential removal', async () => {
  const record = await approvedRecord(
    new FakeNativeSecurityAdapter(() => NOW),
    new InMemoryConnectionMetadataStore(),
    () => NOW,
  );
  await removeApprovedGatewayServerKeys({
    record,
    authorizedKeyUploader: async () => {},
  });
});

test('failed rotation cleans only the staged key through the non-revoking path', async () => {
  const cleaned: SshAuthorizedKeyRemovalRequest[] = [];
  let removals = 0;
  const uploader: SshAuthorizedKeyUploader = Object.assign(
    async () => {},
    {
      async remove() {
        removals += 1;
      },
      async cleanup(request: SshAuthorizedKeyRemovalRequest) {
        cleaned.push(request);
      },
    },
  );
  const stagedRequest = {
    gatewayId: 'gw:v1:11111111-1111-4111-8111-111111111111',
    deviceId: 'dev:v1:22222222-2222-4222-8222-222222222222',
    bootstrapDigest: 'a'.repeat(64),
    route: ROUTE_ONE,
    routeHandle: 'sshroute:v1:33333333-3333-4333-8333-333333333333',
    keyHandle: 'sshkey:v1:44444444-4444-4444-8444-444444444444',
    publicKey: `ssh-ed25519 ${'A'.repeat(68)}`,
  };
  await cleanupFailedSshRotation({ authorizedKeyUploader: uploader, stagedRequest });
  assert.equal(removals, 0);
  assert.deepEqual(cleaned, [stagedRequest]);
});

test('forget removes local metadata after native SSH authorization is revoked', async () => {
  const base = await approvedRecord(
    new FakeNativeSecurityAdapter(() => NOW),
    new InMemoryConnectionMetadataStore(),
    () => NOW,
  );
  const record = Object.freeze({
    ...base,
    routes: Object.freeze([ROUTE_ONE]),
  });
  let serverRemovals = 0;
  let localRevocations = 0;
  let metadataRemovals = 0;
  const missing = () => new SshDirectNativeError('ssh_credential_unavailable');
  const credentials: SshRouteCredentialManager = {
    async prepare() { throw missing(); },
    async authorize() { throw missing(); },
    async export() { throw missing(); },
    async rotate() { throw missing(); },
    async revoke() { throw missing(); },
    async revokeGateway() {
      localRevocations += 1;
      throw missing();
    },
  };
  const uploader: SshAuthorizedKeyUploader = Object.assign(
    async () => {},
    {
      async remove() {
        serverRemovals += 1;
      },
    },
  );
  await forgetApprovedGatewaySelection({
    record,
    sshCredentials: credentials,
    authorizedKeyUploader: uploader,
    revokeLocal: () => credentials.revokeGateway({
      gatewayId: record.gateway.id,
      deviceId: record.deviceId,
    }),
    removeMetadata: async () => {
      metadataRemovals += 1;
    },
  });
  assert.equal(serverRemovals, 0);
  assert.equal(localRevocations, 1);
  assert.equal(metadataRemovals, 1);
});
