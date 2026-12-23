import type { ScenarioId } from '../../domain/types';
import { projectArtifactSnapshot } from './snapshotProjection';
import type {
  ArtifactGatewayClient,
  ArtifactSnapshot,
  DownloadedArtifactReceipt,
} from './types';

function rawFixture(sessionId: string): Record<string, unknown> {
  return {
    sessionId,
    revision: 7,
    workspaceLabel: 'sovrel-core',
    changes: [
      {
        id: 'diff-inspector-model',
        path: 'mobile/src/features/artifacts/diffModel.ts',
        status: 'modified',
        additions: 1,
        deletions: 1,
        binary: false,
        truncated: false,
        patch: [
          'diff --git a/mobile/src/features/artifacts/diffModel.ts b/mobile/src/features/artifacts/diffModel.ts',
          'index 1111111..2222222 100644',
          '--- a/mobile/src/features/artifacts/diffModel.ts',
          '+++ b/mobile/src/features/artifacts/diffModel.ts',
          '@@ -1,3 +1,3 @@',
          ' export function projectDiff() {',
          '-  return [];',
          '+  return boundedDiff();',
          ' }',
        ].join('\n'),
      },
      {
        id: 'diff-security-tests',
        path: 'mobile/tests/artifacts-security.test.ts',
        status: 'added',
        additions: 2,
        deletions: 0,
        binary: false,
        truncated: false,
        patch: [
          'diff --git a/mobile/tests/artifacts-security.test.ts b/mobile/tests/artifacts-security.test.ts',
          'new file mode 100644',
          '--- /dev/null',
          '+++ b/mobile/tests/artifacts-security.test.ts',
          '@@ -0,0 +1,2 @@',
          '+import assert from "node:assert/strict";',
          '+assert.ok(true);',
        ].join('\n'),
      },
    ],
    artifacts: [
      {
        id: 'artifact-image',
        kind: 'image',
        title: 'Mobile preview.png',
        mimeType: 'image/png',
        byteLength: 1_245_000,
        resource: 'artifact:v1:imgPreviewFixture01',
        state: 'ready',
        width: 1440,
        height: 900,
      },
      {
        id: 'artifact-notes',
        kind: 'document',
        title: 'Artifact notes.md',
        mimeType: 'text/markdown',
        byteLength: 4_096,
        resource: 'artifact:v1:notesPreviewFixture01',
        state: 'ready',
        text: [
          '# Artifact preview',
          '',
          '- Diffs stay inside their own scroll container.',
          '- Media loads only after an explicit action.',
          '- [Gateway guide](https://docs.example.org/preview)',
          '- Unsafe links such as javascript:alert(1) remain inert text.',
        ].join('\n'),
      },
      {
        id: 'artifact-report',
        kind: 'document',
        title: 'Preview report.pdf',
        mimeType: 'application/pdf',
        byteLength: 824_000,
        resource: 'artifact:v1:pdfPreviewFixture01',
        state: 'ready',
      },
      {
        id: 'artifact-video',
        kind: 'video',
        title: 'Walkthrough.mp4',
        mimeType: 'video/mp4',
        byteLength: 12_000_000,
        resource: 'artifact:v1:videoPreviewFixture01',
        state: 'ready',
        durationMs: 42_000,
        width: 1280,
        height: 720,
      },
      {
        id: 'artifact-audio',
        kind: 'audio',
        title: 'Build summary.m4a',
        mimeType: 'audio/mp4',
        byteLength: 2_000_000,
        resource: 'artifact:v1:audioPreviewFixture01',
        state: 'ready',
        durationMs: 18_000,
      },
      {
        id: 'artifact-expired',
        kind: 'image',
        title: 'Expired screenshot.png',
        state: 'expired',
      },
      {
        id: 'artifact-html',
        kind: 'document',
        title: 'Report.html',
        state: 'unsupported',
        failureCode: 'artifact_mime_unsupported',
      },
    ],
    services: [
      {
        id: 'service-preview',
        label: 'Vite preview',
        hostLabel: 'Studio PC',
        resource: 'service:v1:vitePreviewFixture01',
        state: 'available',
        modes: ['embedded', 'host-browser'],
        embedSecurity: 'isolated-origin',
        originLabel: 'preview-abc.sovrel.example',
      },
      {
        id: 'service-admin',
        label: 'Admin console',
        hostLabel: 'Studio PC',
        resource: 'service:v1:adminPreviewFixture01',
        state: 'confirmation-required',
        modes: ['host-browser'],
        embedSecurity: 'unavailable',
        originLabel: 'admin-abc.sovrel.example',
      },
      {
        id: 'service-expired',
        label: 'Old preview',
        hostLabel: 'Build Host',
        resource: 'service:v1:oldPreviewFixture01',
        state: 'expired',
        modes: ['embedded'],
        embedSecurity: 'unavailable',
      },
    ],
    truncated: false,
    omitted: {
      changes: 0,
      artifacts: 0,
      services: 0,
    },
  };
}

const fixture = projectArtifactSnapshot(rawFixture('session-mobile'), undefined, 'session-mobile');
if (!fixture) throw new Error('invalid_artifact_fixture');

export const fixtureArtifactSnapshot: ArtifactSnapshot = fixture;

export const fixtureDownloadReceipts: Readonly<
  Record<string, DownloadedArtifactReceipt>
> = Object.freeze({
  'artifact-image': Object.freeze({
    artifactId: 'artifact-image',
    status: 'ready',
    localHandle: 'local:v1:fixtureImageDownload01',
    mimeType: 'image/png',
    byteLength: 1_245_000,
    sha256: 'a'.repeat(64),
  }),
});

export function createFixtureArtifactGateway(
  scenarioId: ScenarioId,
): ArtifactGatewayClient {
  return {
    readSnapshot({ sessionId }) {
      if (scenarioId === 'loading') {
        return new Promise<unknown>(() => undefined);
      }
      if (scenarioId === 'error') {
        return Promise.reject(new Error('artifacts unavailable'));
      }
      if (scenarioId === 'empty') {
        return Promise.resolve({
          sessionId,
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
        });
      }
      return Promise.resolve(rawFixture(sessionId));
    },
  };
}
