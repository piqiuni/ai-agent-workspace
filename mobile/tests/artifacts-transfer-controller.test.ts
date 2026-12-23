import assert from 'node:assert/strict';
import test from 'node:test';
import { ArtifactController } from '../src/features/artifacts/artifactController';
import { projectArtifact } from '../src/features/artifacts/artifactProjection';
import {
  createDownloadIntent,
  createShareIntent,
  safeShareFileName,
} from '../src/features/artifacts/transferIntent';
import type {
  ArtifactGatewayClient,
  DownloadedArtifactReceipt,
  ProjectedArtifact,
} from '../src/features/artifacts/types';

const ARTIFACT_REF = 'artifact:v1:securityFixture01';
const SERVICE_REF = 'service:v1:securityService01';
const LOCAL_HANDLE = 'local:v1:securityDownloadHandle01';
const DIGEST = 'b'.repeat(64);

function image(): ProjectedArtifact {
  return projectArtifact({
    id: 'artifact-image',
    kind: 'image',
    title: 'Preview.png',
    mimeType: 'image/png',
    byteLength: 1_024,
    resource: ARTIFACT_REF,
    state: 'ready',
    width: 1600,
    height: 900,
  });
}

function receipt(overrides: Partial<DownloadedArtifactReceipt> = {}): DownloadedArtifactReceipt {
  return {
    artifactId: 'artifact-image',
    status: 'ready',
    localHandle: LOCAL_HANDLE,
    mimeType: 'image/png',
    byteLength: 1_024,
    sha256: DIGEST,
    ...overrides,
  };
}

test('downloads require user action, stay opaque, and enforce transfer limits', () => {
  const artifact = image();
  assert.equal(createDownloadIntent(artifact, { userInitiated: false }).ok, false);
  const download = createDownloadIntent(artifact, { userInitiated: true });
  assert.equal(download.ok, true);
  if (download.ok && download.intent.kind === 'download-artifact') {
    assert.equal(download.intent.resource, ARTIFACT_REF);
    assert.equal(download.intent.transport, 'gateway-transfer');
    assert.equal(download.intent.openAutomatically, false);
    const serialized = JSON.stringify(download.intent);
    assert.equal(serialized.includes('https://'), false);
    assert.equal(serialized.includes('file:'), false);
    assert.equal(serialized.includes('C:'), false);
  }
  const tooLarge = createDownloadIntent(artifact, {
    userInitiated: true,
    limits: { maxTransferBytes: 512 },
  });
  assert.equal(tooLarge.ok, false);
  if (!tooLarge.ok) assert.equal(tooLarge.reason, 'too_large');
});

test('sharing accepts only a bound verified opaque receipt and sanitizes file names', () => {
  const artifact = image();
  const pending = createShareIntent(
    artifact,
    receipt({ status: 'in-progress', localHandle: null }),
    { userInitiated: true },
  );
  assert.equal(pending.ok, false);
  if (!pending.ok) assert.equal(pending.reason, 'transfer_not_ready');
  for (const bad of [
    receipt({ localHandle: 'C:\\Users\\alice\\Preview.png' }),
    receipt({ byteLength: 999 }),
    receipt({ artifactId: 'artifact-other' }),
    receipt({ sha256: 'not-a-digest' }),
  ]) {
    assert.equal(createShareIntent(artifact, bad, { userInitiated: true }).ok, false);
  }
  const share = createShareIntent(artifact, receipt(), { userInitiated: true });
  assert.equal(share.ok, true);
  if (share.ok && share.intent.kind === 'share-artifact') {
    assert.equal(share.intent.localHandle, LOCAL_HANDLE);
    assert.equal(share.intent.fileName, 'Preview.png');
    assert.equal(share.intent.openAutomatically, false);
    const serialized = JSON.stringify(share.intent);
    assert.equal(serialized.includes('C:'), false);
    assert.equal(serialized.includes('https://'), false);
    assert.equal(serialized.includes('alice'), false);
  }
  assert.equal(safeShareFileName('../../.env', 'image/png'), 'artifact.png');
  assert.equal(
    safeShareFileName('C:\\Users\\alice\\report.pdf', 'application/pdf'),
    'report.pdf',
  );
  assert.equal(safeShareFileName('CON.txt', 'text/plain'), 'artifact.txt');
});

class Gateway implements ArtifactGatewayClient {
  response: unknown = {
    sessionId: 'session-1',
    revision: 1,
    workspaceLabel: 'sovrel-core',
    changes: [],
    artifacts: [
      {
        id: 'artifact-image',
        kind: 'image',
        title: 'Preview.png',
        mimeType: 'image/png',
        byteLength: 1_024,
        resource: ARTIFACT_REF,
        state: 'ready',
        width: 1600,
        height: 900,
      },
    ],
    services: [
      {
        id: 'service-url',
        label: 'Bad service',
        hostLabel: 'Host',
        resource: SERVICE_REF,
        state: 'available',
        modes: ['host-browser'],
        embedSecurity: 'unavailable',
        url: 'https://evil.example/?token=secret',
      },
    ],
    truncated: false,
    omitted: {
      changes: 0,
      artifacts: 0,
      services: 0,
    },
  };
  fail = false;

  async readSnapshot(): Promise<unknown> {
    if (this.fail) throw new Error('offline');
    return this.response;
  }
}

test('controller never turns unsafe URLs into intents and keeps cached previews read-only offline', async () => {
  const gateway = new Gateway();
  const controller = new ArtifactController({ client: gateway });
  await controller.load('session-1');
  assert.equal(controller.getState().phase, 'ready');
  const unsafeService = controller.getState().snapshot?.services[0];
  assert.equal(unsafeService?.resource, null);
  assert.equal(unsafeService?.failure?.code, 'service_invalid');
  const denied = controller.createServiceOpenIntent('service-url', {
    mode: 'host-browser',
    userInitiated: true,
    confirmed: true,
  });
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.reason, 'service_unavailable');
  assert.equal(
    controller.createExternalLinkIntent('javascript:alert(1)', {
      userConfirmed: true,
    }).ok,
    false,
  );
  assert.equal(
    controller.createExternalLinkIntent('https://docs.example.org/', {
      userConfirmed: false,
    }).ok,
    false,
  );
  const confirmed = controller.createExternalLinkIntent('https://docs.example.org/', {
    userConfirmed: true,
  });
  assert.equal(confirmed.ok, true);
  if (confirmed.ok) assert.equal(confirmed.intent.openAutomatically, false);

  gateway.fail = true;
  await controller.refresh();
  assert.equal(controller.getState().phase, 'offline');
  assert.equal(controller.getState().snapshot?.artifacts.length, 1);
  const offline = controller.createDownloadIntent('artifact-image', {
    userInitiated: true,
  });
  assert.equal(offline.ok, false);
  if (!offline.ok) assert.equal(offline.reason, 'offline');
  await controller.dispose();
});
