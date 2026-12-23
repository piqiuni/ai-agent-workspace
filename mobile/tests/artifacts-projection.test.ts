import assert from 'node:assert/strict';
import test from 'node:test';
import { ArtifactController } from '../src/features/artifacts/artifactController';
import {
  createArtifactFailurePlaceholder,
  markArtifactPreviewFailed,
  projectArtifact,
  projectArtifacts,
} from '../src/features/artifacts/artifactProjection';
import { projectService, projectServices } from '../src/features/artifacts/servicePreview';
import { projectArtifactSnapshot } from '../src/features/artifacts/snapshotProjection';
import type {
  ArtifactGatewayClient,
  ImageArtifactProjection,
  MediaArtifactProjection,
} from '../src/features/artifacts/types';

const ARTIFACT_REF = 'artifact:v1:fixtureResource01';
const SERVICE_REF = 'service:v1:fixtureService01';

function imageRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'artifact-image',
    kind: 'image',
    title: 'Preview.png',
    mimeType: 'image/png',
    byteLength: 1_024,
    resource: ARTIFACT_REF,
    state: 'ready',
    width: 1600,
    height: 900,
    ...overrides,
  };
}

function documentRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'artifact-doc',
    kind: 'document',
    title: 'Notes.md',
    mimeType: 'text/markdown',
    byteLength: 2_048,
    resource: ARTIFACT_REF,
    state: 'ready',
    text: '# Notes\n\nSafe preview.',
    ...overrides,
  };
}

function mediaRaw(
  kind: 'audio' | 'video',
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: `artifact-${kind}`,
    kind,
    title: kind === 'video' ? 'Walkthrough.mp4' : 'Summary.m4a',
    mimeType: kind === 'video' ? 'video/mp4' : 'audio/mp4',
    byteLength: 5_000,
    resource: ARTIFACT_REF,
    state: 'ready',
    durationMs: 12_000,
    ...(kind === 'video' ? { width: 1280, height: 720 } : {}),
    ...overrides,
  };
}

function serviceRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'service-preview',
    label: 'Vite preview',
    hostLabel: 'Studio PC',
    resource: SERVICE_REF,
    state: 'available',
    modes: ['embedded', 'host-browser'],
    embedSecurity: 'isolated-origin',
    originLabel: 'preview-abc.sovrel.example',
    ...overrides,
  };
}

function validSnapshot(sessionId = 'session-1'): Record<string, unknown> {
  return {
    sessionId,
    revision: 2,
    workspaceLabel: 'sovrel-core',
    changes: [],
    artifacts: [imageRaw()],
    services: [serviceRaw()],
    truncated: false,
    omitted: {
      changes: 0,
      artifacts: 0,
      services: 0,
    },
  };
}

class FakeGateway implements ArtifactGatewayClient {
  response: unknown = validSnapshot();
  error: Error | null = null;
  readonly calls: string[] = [];

  async readSnapshot(input: { readonly sessionId: string }): Promise<unknown> {
    this.calls.push(input.sessionId);
    if (this.error) throw this.error;
    return this.response;
  }
}

test('image projection keeps only opaque references and bounded on-demand geometry', () => {
  const image = projectArtifact(imageRaw());
  assert.equal(image.kind, 'image');
  assert.ok(image.kind === 'image');
  assert.equal(image.resource, ARTIFACT_REF);
  assert.equal(image.width, 1600);
  assert.equal(image.height, 900);
  assert.equal(image.aspectRatio, 1.778);
  assert.equal(image.loading, 'on-demand');
  const serialized = JSON.stringify(image);
  assert.equal(serialized.includes('http'), false);
  assert.equal(serialized.includes('file:'), false);

  const clamped = projectArtifact(imageRaw({ width: 10_000, height: 100 }));
  assert.ok(clamped.kind === 'image');
  assert.equal(clamped.aspectRatio, 4);

  const svg = projectArtifact(imageRaw({ mimeType: 'image/svg+xml' }));
  assert.equal(svg.kind, 'failure');
  assert.ok(svg.kind === 'failure');
  assert.equal(svg.reason, 'unsupported');

  const withUrl = projectArtifact(
    imageRaw({ url: 'https://example.org/raw.png?token=secret' }),
  );
  assert.equal(withUrl.kind, 'failure');
  assert.equal(JSON.stringify(withUrl).includes('secret'), false);
  assert.equal(JSON.stringify(withUrl).includes('example.org'), false);

  const tooLarge = projectArtifact(imageRaw({ byteLength: 2_000 }), 0, {
    ...projectRawLimits(),
    maxImageBytes: 1_000,
  });
  assert.ok(tooLarge.kind === 'failure');
  assert.equal(tooLarge.reason, 'too-large');
});

function projectRawLimits() {
  return {
    maxDiffFiles: 10,
    maxDiffLinesPerFile: 10,
    maxDiffLinesTotal: 10,
    maxPatchBytesPerFile: 1_024,
    maxPatchBytesTotal: 1_024,
    maxDiffLineCharacters: 200,
    maxArtifacts: 10,
    maxServices: 10,
    maxInlineTextCharacters: 12,
    maxImageBytes: 1_024 * 1_024,
    maxDocumentBytes: 1_024 * 1_024,
    maxMediaBytes: 10 * 1_024 * 1_024,
    maxTransferBytes: 10 * 1_024 * 1_024,
    maxUrlLength: 2_048,
  };
}

test('document projection bounds inline text and isolates PDF viewing', () => {
  const long = documentRaw({
    text: '# Notes\r\n\u001b[31mUnsafe terminal escape\u001b[0m and more text',
  });
  const document = projectArtifact(long, 0, projectRawLimits());
  assert.ok(document.kind === 'document');
  assert.equal(document.presentation, 'markdown');
  assert.equal(document.textTruncated, true);
  assert.ok((document.previewText?.length ?? 0) <= 12);
  assert.equal(document.previewText?.includes('\u001b'), false);

  const flagged = projectArtifact(
    documentRaw({
      id: 'artifact-flagged',
      text: 'short text',
      textTruncated: true,
    }),
    0,
    projectRawLimits(),
  );
  assert.ok(flagged.kind === 'document');
  assert.equal(flagged.previewText, 'short text');
  assert.equal(flagged.textTruncated, true);

  const invalidFlag = projectArtifact(
    documentRaw({
      id: 'artifact-invalid-flag',
      text: 'short text',
      textTruncated: 'yes',
    }),
  );
  assert.ok(invalidFlag.kind === 'failure');
  assert.equal(invalidFlag.detailCode, 'artifact_text_invalid');

  const pdf = projectArtifact(
    documentRaw({
      id: 'artifact-pdf',
      title: 'Report.pdf',
      mimeType: 'application/pdf',
      text: undefined,
    }),
  );
  assert.ok(pdf.kind === 'document');
  assert.equal(pdf.presentation, 'pdf');
  assert.equal(pdf.requiresIsolatedViewer, true);
  assert.equal(pdf.previewText, null);

  const pdfWithInline = projectArtifact(
    documentRaw({
      id: 'artifact-pdf',
      mimeType: 'application/pdf',
      text: '<script>alert(1)</script>',
    }),
  );
  assert.ok(pdfWithInline.kind === 'failure');
  assert.equal(pdfWithInline.detailCode, 'artifact_inline_pdf_text');

  for (const mimeType of ['text/html', 'application/xhtml+xml', 'image/svg+xml']) {
    const unsupported = projectArtifact(documentRaw({ mimeType }));
    assert.ok(unsupported.kind === 'failure');
    assert.equal(unsupported.reason, 'unsupported', mimeType);
  }
});

test('media projection stays on-demand and never autoplays', () => {
  const video = projectArtifact(mediaRaw('video'));
  assert.ok(video.kind === 'media');
  assert.equal(video.mediaKind, 'video');
  assert.equal(video.autoplay, false);
  assert.equal(video.loading, 'on-demand');
  assert.equal(video.aspectRatio, 1.778);
  assert.equal(video.durationMs, 12_000);

  const audio = projectArtifact(mediaRaw('audio'));
  assert.ok(audio.kind === 'media');
  assert.equal(audio.mediaKind, 'audio');
  assert.equal(audio.width, null);
  assert.equal(audio.autoplay, false);
  assert.equal(audio.loading, 'on-demand');

  const mismatch = projectArtifact(
    mediaRaw('audio', { mimeType: 'video/mp4' }),
  );
  assert.ok(mismatch.kind === 'failure');
  assert.equal(mismatch.detailCode, 'artifact_media_mismatch');
});

test('explicit failures and post-load failures preserve safe placeholder geometry', () => {
  const expired = projectArtifact({
    id: 'artifact-expired',
    kind: 'image',
    title: 'Expired.png',
    state: 'expired',
  });
  assert.ok(expired.kind === 'failure');
  assert.equal(expired.reason, 'expired');
  assert.equal(expired.previousKind, 'image');

  const denied = projectArtifact({
    id: 'artifact-denied',
    kind: 'document',
    title: 'Secret.pdf',
    state: 'permission-denied',
    failureCode: 'policy_denied',
  });
  assert.ok(denied.kind === 'failure');
  assert.equal(denied.reason, 'permission-denied');
  assert.equal(denied.detailCode, 'policy_denied');

  const image = projectArtifact(imageRaw()) as ImageArtifactProjection;
  const failedImage = markArtifactPreviewFailed(image, 'load-failed');
  assert.equal(failedImage.reason, 'failed');
  assert.equal(failedImage.previousKind, 'image');
  assert.equal(failedImage.reservedAspectRatio, image.aspectRatio);
  assert.equal(JSON.stringify(failedImage).includes(ARTIFACT_REF), false);

  const video = projectArtifact(mediaRaw('video')) as MediaArtifactProjection;
  const failedVideo = markArtifactPreviewFailed(video, 'permission-denied');
  assert.equal(failedVideo.reason, 'permission-denied');
  assert.equal(failedVideo.previousKind, 'media');
  assert.equal(failedVideo.reservedAspectRatio, video.aspectRatio);

  const sanitized = createArtifactFailurePlaceholder({
    id: '../unsafe',
    title: 'bad\u001btitle',
    reason: 'invalid',
    detailCode: '../unsafe',
  });
  assert.equal(sanitized.id, 'artifact-failure');
  assert.equal(sanitized.title, null);
  assert.equal(sanitized.detailCode, 'artifact_failure');
});

test('artifact and service snapshots fail closed on duplicate IDs and unexpected URL fields', () => {
  const duplicates = projectArtifacts([imageRaw(), imageRaw({ title: 'Duplicate.png' })]);
  assert.equal(duplicates.artifacts.length, 2);
  const duplicate = duplicates.artifacts[1];
  assert.ok(duplicate?.kind === 'failure');
  assert.equal(duplicate.detailCode, 'artifact_duplicate_id');

  const service = projectService(serviceRaw());
  assert.equal(service.state, 'available');
  assert.equal(service.resource, SERVICE_REF);
  assert.equal(service.originLabel, 'preview-abc.sovrel.example');
  assert.equal(JSON.stringify(service).includes('https://'), false);

  const withUrl = projectService(
    serviceRaw({ url: 'https://evil.example/path?token=secret' }),
  );
  assert.equal(withUrl.state, 'unavailable');
  assert.equal(withUrl.resource, null);
  assert.equal(JSON.stringify(withUrl).includes('evil.example'), false);

  const withUrlOrigin = projectService(
    serviceRaw({ originLabel: 'https://evil.example/path' }),
  );
  assert.equal(withUrlOrigin.failure?.code, 'service_origin_invalid');
  assert.equal(JSON.stringify(withUrlOrigin).includes('evil.example'), false);

  const duplicateServices = projectServices([serviceRaw(), serviceRaw()]).services;
  assert.equal(duplicateServices[1]?.failure?.code, 'service_duplicate_id');

  const expired = projectService(serviceRaw({ state: 'expired' }));
  assert.equal(expired.state, 'expired');
  assert.equal(expired.resource, null);
  assert.equal(expired.failure?.reason, 'expired');
});

test('snapshot validation projects bounded content and rejects invalid top-level contracts', () => {
  const snapshot = projectArtifactSnapshot(validSnapshot(), {
    maxArtifacts: 1,
    maxServices: 1,
  });
  assert.ok(snapshot);
  assert.equal(snapshot.sessionId, 'session-1');
  assert.equal(snapshot.artifacts.length, 1);
  assert.equal(snapshot.services.length, 1);
  assert.equal(snapshot.truncated, false);

  assert.equal(projectArtifactSnapshot({ ...validSnapshot(), sessionId: '' }), null);
  assert.equal(projectArtifactSnapshot({ ...validSnapshot(), revision: 0 }), null);
  assert.equal(projectArtifactSnapshot({ ...validSnapshot(), changes: null }), null);
  assert.equal(projectArtifactSnapshot(validSnapshot('other'), undefined, 'session-1'), null);
  assert.equal(projectArtifactSnapshot({ ...validSnapshot(), token: 'secret' }), null);
});

test('controller keeps cached snapshots read-only offline and never clears them on refresh errors', async () => {
  const gateway = new FakeGateway();
  const controller = new ArtifactController({ client: gateway });
  await controller.load('session-1');
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().snapshot?.artifacts.length, 1);
  assert.equal(controller.getState().selectedFileId, null);
  assert.equal(controller.getState().selectedArtifactId, 'artifact-image');

  controller.markOffline();
  assert.equal(controller.getState().phase, 'offline');
  const offlineDownload = controller.createDownloadIntent('artifact-image', {
    userInitiated: true,
  });
  assert.equal(offlineDownload.ok, false);
  if (!offlineDownload.ok) assert.equal(offlineDownload.reason, 'offline');
  assert.equal(controller.getState().snapshot?.artifacts.length, 1);

  gateway.error = new Error('network down');
  await controller.refresh();
  assert.equal(controller.getState().phase, 'offline');
  assert.equal(controller.getState().errorCode, 'artifacts_unavailable');
  assert.equal(controller.getState().snapshot?.artifacts.length, 1);
  await controller.dispose();
  assert.equal(controller.getState().phase, 'disposed');
});

test('controller reports empty, invalid, and wrong-session snapshots honestly', async () => {
  const gateway = new FakeGateway();
  gateway.response = {
    sessionId: 'session-1',
    revision: 1,
    workspaceLabel: 'sovrel-core',
    changes: [],
    artifacts: [],
    services: [],
    truncated: false,
    omitted: {
      changes: 0,
      artifacts: 0,
      services: 0,
    },
  };
  const empty = new ArtifactController({ client: gateway });
  await empty.load('session-1');
  assert.equal(empty.getState().phase, 'empty');
  await empty.dispose();

  gateway.response = { ...validSnapshot(), url: 'https://example.org' };
  const invalid = new ArtifactController({ client: gateway });
  await invalid.load('session-1');
  assert.equal(invalid.getState().phase, 'error');
  assert.equal(invalid.getState().errorCode, 'artifacts_invalid');
  await invalid.dispose();

  gateway.response = validSnapshot('another-session');
  const wrongSession = new ArtifactController({ client: gateway });
  await wrongSession.load('session-1');
  assert.equal(wrongSession.getState().phase, 'error');
  assert.equal(wrongSession.getState().errorCode, 'artifacts_invalid');
  await wrongSession.dispose();
});

test('explicit service failures are projected before resource requirements', () => {
  for (const [state, reason] of [
    ['permission-denied', 'permission-denied'],
    ['expired', 'expired'],
    ['unavailable', 'unavailable'],
  ] as const) {
    const service = projectService({
      id: `service-${state}`,
      label: 'Preview',
      hostLabel: 'Studio PC',
      state,
    });
    assert.equal(service.state, state);
    assert.equal(service.resource, null);
    assert.equal(service.failure?.reason, reason);
    assert.notEqual(service.failure?.code, 'service_invalid');
  }
  const missingResource = projectService({
    id: 'service-missing-resource',
    label: 'Preview',
    hostLabel: 'Studio PC',
    state: 'available',
    modes: ['host-browser'],
    embedSecurity: 'unavailable',
  });
  assert.equal(missingResource.state, 'unavailable');
  assert.equal(missingResource.resource, null);
  assert.equal(missingResource.failure?.code, 'service_invalid');
});

test('server truncation and omission metadata remain explicit through mobile projection', () => {
  const snapshot = projectArtifactSnapshot({
    ...validSnapshot(),
    artifacts: [imageRaw({ id: 'first' }), imageRaw({ id: 'second' })],
    truncated: true,
    omitted: { changes: 5, artifacts: 2, services: 1 },
  }, { maxArtifacts: 1 });
  assert.ok(snapshot);
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.omittedChanges, 5);
  assert.equal(snapshot.omittedArtifacts, 3);
  assert.equal(snapshot.omittedServices, 1);
  assert.equal(snapshot.artifacts.length, 1);
});

test('controller clears cached artifacts and intents after permission, revocation and unsupported failures', async () => {
  const gateway = new FakeGateway();
  const controller = new ArtifactController({ client: gateway });
  for (const code of [
    'permission-denied',
    'forbidden',
    'revoked',
    'authorization_revoked',
    'unsupported-capability',
    'unsupported-method',
  ]) {
    gateway.error = null;
    await controller.load('session-1');
    assert.ok(controller.getState().snapshot);
    gateway.error = Object.assign(new Error(code), { code });
    await controller.refresh();
    const state = controller.getState();
    assert.equal(state.phase, 'error', code);
    assert.equal(state.snapshot, null, code);
    assert.equal(state.selectedFileId, null, code);
    assert.equal(state.selectedArtifactId, null, code);
    assert.equal(
      controller.createDownloadIntent('artifact-image', { userInitiated: true }).ok,
      false,
    );
    assert.equal(
      controller.createServiceOpenIntent('service-preview', {
        mode: 'host-browser',
        userInitiated: true,
        confirmed: true,
      }).ok,
      false,
    );
  }
  await controller.dispose();
});
