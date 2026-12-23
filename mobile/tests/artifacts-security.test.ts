import assert from 'node:assert/strict';
import test from 'node:test';
import { ArtifactController } from '../src/features/artifacts/artifactController';
import {
  markArtifactPreviewFailed,
  projectArtifact,
} from '../src/features/artifacts/artifactProjection';
import {
  createArtifactEmbedIntent,
  createExternalLinkIntent,
  createServiceOpenIntent,
  evaluateExternalLink,
} from '../src/features/artifacts/linkPolicy';
import { projectService } from '../src/features/artifacts/servicePreview';
import {
  createDownloadIntent,
  createShareIntent,
  safeShareFileName,
} from '../src/features/artifacts/transferIntent';
import type {
  ArtifactGatewayClient,
  DownloadedArtifactReceipt,
  ProjectedArtifact,
  ProjectedService,
} from '../src/features/artifacts/types';

const ARTIFACT_REF = 'artifact:v1:securityFixture01';
const SERVICE_REF = 'service:v1:securityService01';
const LOCAL_HANDLE = 'local:v1:securityDownloadHandle01';
const DIGEST = 'b'.repeat(64);

function imageArtifact(overrides: Record<string, unknown> = {}): ProjectedArtifact {
  const projected = projectArtifact({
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
  });
  if (projected.kind === 'failure') throw new Error('expected image projection');
  return projected;
}

function documentArtifact(
  mimeType: string,
  overrides: Record<string, unknown> = {},
): ProjectedArtifact {
  return projectArtifact({
    id: 'artifact-document',
    kind: 'document',
    title: 'Document.pdf',
    mimeType,
    byteLength: 1_024,
    resource: ARTIFACT_REF,
    state: 'ready',
    ...(mimeType === 'application/pdf' ? {} : { text: 'Safe text.' }),
    ...overrides,
  });
}

function videoArtifact(): ProjectedArtifact {
  return projectArtifact({
    id: 'artifact-video',
    kind: 'video',
    title: 'Walkthrough.mp4',
    mimeType: 'video/mp4',
    byteLength: 2_048,
    resource: ARTIFACT_REF,
    state: 'ready',
    durationMs: 4_000,
    width: 1280,
    height: 720,
  });
}

function service(overrides: Record<string, unknown> = {}): ProjectedService {
  return projectService({
    id: 'service-preview',
    label: 'Vite preview',
    hostLabel: 'Studio PC',
    resource: SERVICE_REF,
    state: 'available',
    modes: ['embedded', 'host-browser'],
    embedSecurity: 'isolated-origin',
    originLabel: 'preview-abc.sovrel.example',
    ...overrides,
  });
}

function validReceipt(
  overrides: Partial<DownloadedArtifactReceipt> = {},
): DownloadedArtifactReceipt {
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

test('safe HTTPS links require explicit confirmation and hide query details in display text', () => {
  const raw = 'https://docs.example.org/guide/install?tab=mobile#steps';
  const evaluation = evaluateExternalLink(raw);
  assert.equal(evaluation.allowed, true);
  assert.ok(evaluation.allowed);
  assert.equal(evaluation.link.url, raw);
  assert.equal(evaluation.link.displayUrl, 'https://docs.example.org/guide/install');
  assert.equal(evaluation.link.requiresUserConfirmation, true);
  assert.equal(evaluation.link.openAutomatically, false);

  const unconfirmed = createExternalLinkIntent(raw, { userConfirmed: false });
  assert.equal(unconfirmed.ok, false);
  if (!unconfirmed.ok) assert.equal(unconfirmed.reason, 'confirmation_required');

  const confirmed = createExternalLinkIntent(raw, { userConfirmed: true });
  assert.equal(confirmed.ok, true);
  if (confirmed.ok) {
    assert.equal(confirmed.intent.kind, 'external-link');
    assert.equal(confirmed.intent.openAutomatically, false);
  }
});

test('dangerous schemes, credentials, private hosts, secret queries, and lookalikes stay blocked', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['javascript:alert(1)', 'unsafe_scheme'],
    ['data:text/html,<script>alert(1)</script>', 'unsafe_scheme'],
    ['file:///C:/Users/alice/secret.txt', 'unsafe_scheme'],
    ['http://docs.example.org/', 'unsafe_scheme'],
    ['//docs.example.org/path', 'unsafe_scheme'],
    ['https://user:password@docs.example.org/', 'credentials'],
    ['https://docs.example.org:8443/', 'unsupported_port'],
    ['https://127.0.0.1/', 'private_network'],
    ['https://10.0.0.8/', 'private_network'],
    ['https://169.254.169.254/latest/meta-data', 'private_network'],
    ['https://172.16.5.4/', 'private_network'],
    ['https://192.168.1.10/', 'private_network'],
    ['https://[::1]/', 'private_network'],
    ['https://2130706433/', 'private_network'],
    ['https://127.0.0.1.nip.io/', 'private_network'],
    ['https://10.0.0.5.sslip.io/', 'private_network'],
    ['https://localhost/', 'invalid_host'],
    ['https://service.local/', 'invalid_host'],
    ['https://intranet/', 'invalid_host'],
    ['https://docs.example.org/?token=secret-value', 'sensitive_query'],
    ['https://docs.example.org/?apiKey=secret-value', 'sensitive_query'],
    ['https://docs.example.org/?auth=secret-value', 'sensitive_query'],
    ['https://docs.example.org/?key=secret-value', 'sensitive_query'],
    ['https://docs.example.org/\\@evil.example/', 'invalid_url'],
    ['https://docs.example.org/path\nnext', 'control_characters'],
    ['https://docs.example.org/\u202eexe', 'control_characters'],
    ['https://docs.example.org/', 'host_not_allowed'],
  ];

  for (const [raw, expected] of cases) {
    const policy =
      raw === 'https://docs.example.org/'
        ? { allowedHosts: ['allowed.example.org'] }
        : undefined;
    const evaluation = evaluateExternalLink(raw, policy);
    assert.equal(evaluation.allowed, false, raw);
    if (!evaluation.allowed) assert.equal(evaluation.reason, expected, raw);

    const intent = createExternalLinkIntent(raw, {
      userConfirmed: true,
      policy,
    });
    assert.equal(intent.ok, false, raw);
    assert.equal(JSON.stringify(intent).includes('secret-value'), false);
    assert.equal(JSON.stringify(intent).includes('password'), false);
  }

  const tooLong = `https://docs.example.org/${'a'.repeat(2_100)}`;
  const longEvaluation = evaluateExternalLink(tooLong);
  assert.equal(longEvaluation.allowed, false);
  if (!longEvaluation.allowed) assert.equal(longEvaluation.reason, 'too_long');

  const exactAllowed = evaluateExternalLink('https://allowed.example.org/docs', {
    allowedHosts: ['allowed.example.org'],
  });
  assert.equal(exactAllowed.allowed, true);
  const subdomain = evaluateExternalLink('https://sub.allowed.example.org/docs', {
    allowedHosts: ['allowed.example.org'],
  });
  assert.equal(subdomain.allowed, false);
  if (!subdomain.allowed) assert.equal(subdomain.reason, 'host_not_allowed');
});

test('artifact embedding uses native or isolated modes and blocks failure placeholders', () => {
  const image = imageArtifact();
  const unconfirmed = createArtifactEmbedIntent(image, { userInitiated: false });
  assert.equal(unconfirmed.ok, false);
  if (!unconfirmed.ok) assert.equal(unconfirmed.reason, 'confirmation_required');

  const imageIntent = createArtifactEmbedIntent(image, { userInitiated: true });
  assert.equal(imageIntent.ok, true);
  if (imageIntent.ok) {
    assert.equal(imageIntent.intent.kind, 'artifact-embed');
    if (imageIntent.intent.kind === 'artifact-embed') {
      assert.equal(imageIntent.intent.mode, 'native-image');
      assert.equal(imageIntent.intent.resource, ARTIFACT_REF);
      assert.equal(imageIntent.intent.autoplay, false);
      assert.equal(imageIntent.intent.allowJavaScript, false);
      assert.equal(imageIntent.intent.externalLinksRequirePolicy, true);
      assert.equal(imageIntent.intent.openAutomatically, false);
    }
    assert.equal(JSON.stringify(imageIntent.intent).includes('http'), false);
  }

  const markdown = documentArtifact('text/markdown');
  const textIntent = createArtifactEmbedIntent(markdown, { userInitiated: true });
  assert.equal(textIntent.ok, true);
  if (textIntent.ok && textIntent.intent.kind === 'artifact-embed') {
    assert.equal(textIntent.intent.mode, 'native-text');
  }

  const pdf = documentArtifact('application/pdf');
  const pdfIntent = createArtifactEmbedIntent(pdf, { userInitiated: true });
  assert.equal(pdfIntent.ok, true);
  if (pdfIntent.ok && pdfIntent.intent.kind === 'artifact-embed') {
    assert.equal(pdfIntent.intent.mode, 'isolated-pdf-viewer');
    assert.equal(pdfIntent.intent.allowJavaScript, false);
  }

  const videoIntent = createArtifactEmbedIntent(videoArtifact(), {
    userInitiated: true,
  });
  assert.equal(videoIntent.ok, true);
  if (videoIntent.ok && videoIntent.intent.kind === 'artifact-embed') {
    assert.equal(videoIntent.intent.mode, 'native-media');
    assert.equal(videoIntent.intent.autoplay, false);
  }

  const failed = markArtifactPreviewFailed(image, 'expired');
  const failedIntent = createArtifactEmbedIntent(failed, { userInitiated: true });
  assert.equal(failedIntent.ok, false);
  if (!failedIntent.ok) assert.equal(failedIntent.reason, 'artifact_unavailable');

  const html = documentArtifact('text/html');
  const htmlIntent = createArtifactEmbedIntent(html, { userInitiated: true });
  assert.equal(htmlIntent.ok, false);
});

test('authorized service opening is opaque, mode-checked, isolated for embedding, and confirmation-gated', () => {
  const ready = service();
  const unconfirmed = createServiceOpenIntent(ready, {
    mode: 'embedded',
    userInitiated: false,
    confirmed: true,
  });
  assert.equal(unconfirmed.ok, false);
  if (!unconfirmed.ok) assert.equal(unconfirmed.reason, 'confirmation_required');

  const embedded = createServiceOpenIntent(ready, {
    mode: 'embedded',
    userInitiated: true,
    confirmed: false,
  });
  assert.equal(embedded.ok, true);
  if (embedded.ok) {
    assert.equal(embedded.intent.kind, 'service-open');
    if (embedded.intent.kind === 'service-open') {
      assert.equal(embedded.intent.resource, SERVICE_REF);
      assert.equal(embedded.intent.mode, 'embedded');
      assert.equal(embedded.intent.embedSecurity, 'isolated-origin');
      assert.equal(embedded.intent.transport, 'gateway-resolved');
      assert.equal(embedded.intent.openAutomatically, false);
    }
    assert.equal(JSON.stringify(embedded.intent).includes('https://'), false);
  }

  const host = createServiceOpenIntent(ready, {
    mode: 'host-browser',
    userInitiated: true,
  });
  assert.equal(host.ok, true);
  if (host.ok && host.intent.kind === 'service-open') {
    assert.equal(host.intent.mode, 'host-browser');
    assert.equal(host.intent.embedSecurity, null);
    assert.equal(host.intent.transport, 'gateway-resolved');
  }

  const blockedEmbed = createServiceOpenIntent(
    service({ embedSecurity: 'unavailable' }),
    { mode: 'embedded', userInitiated: true, confirmed: true },
  );
  assert.equal(blockedEmbed.ok, false);
  if (!blockedEmbed.ok) assert.equal(blockedEmbed.reason, 'embed_not_isolated');

  const modeUnavailable = createServiceOpenIntent(
    service({ modes: ['host-browser'], embedSecurity: 'unavailable' }),
    { mode: 'embedded', userInitiated: true, confirmed: true },
  );
  assert.equal(modeUnavailable.ok, false);
  if (!modeUnavailable.ok) assert.equal(modeUnavailable.reason, 'mode_unavailable');

  const needsConfirmation = service({
    state: 'confirmation-required',
    modes: ['embedded'],
  });
  const stillUnconfirmed = createServiceOpenIntent(needsConfirmation, {
    mode: 'embedded',
    userInitiated: true,
    confirmed: false,
  });
  assert.equal(stillUnconfirmed.ok, false);
  if (!stillUnconfirmed.ok) {
    assert.equal(stillUnconfirmed.reason, 'confirmation_required');
  }
  const confirmed = createServiceOpenIntent(needsConfirmation, {
    mode: 'embedded',
    userInitiated: true,
    confirmed: true,
  });
  assert.equal(confirmed.ok, true);

  for (const [state, expected] of [
    ['expired', 'service_expired'],
    ['permission-denied', 'permission_denied'],
    ['unavailable', 'service_unavailable'],
  ] as const) {
    const result = createServiceOpenIntent(service({ state }), {
      mode: 'host-browser',
      userInitiated: true,
      confirmed: true,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, expected);
  }

  const rawUrlService = projectService({
    id: 'service-evil',
    label: 'Evil',
    hostLabel: 'Host',
    resource: SERVICE_REF,
    state: 'available',
    modes: ['host-browser'],
    embedSecurity: 'unavailable',
    url: 'https://evil.example/path?token=secret',
  });
  const rawUrlResult = createServiceOpenIntent(rawUrlService, {
    mode: 'host-browser',
    userInitiated: true,
    confirmed: true,
  });
  assert.equal(rawUrlResult.ok, false);
  if (!rawUrlResult.ok) assert.equal(rawUrlResult.reason, 'service_unavailable');
});

test('download and share intents stay opaque and require explicit user action plus a verified receipt', () => {
  const image = imageArtifact();
  const unconfirmed = createDownloadIntent(image, { userInitiated: false });
  assert.equal(unconfirmed.ok, false);
  if (!unconfirmed.ok) assert.equal(unconfirmed.reason, 'confirmation_required');

  const download = createDownloadIntent(image, { userInitiated: true });
  assert.equal(download.ok, true);
  if (download.ok) {
    assert.equal(download.intent.kind, 'download-artifact');
    if (download.intent.kind === 'download-artifact') {
      assert.equal(download.intent.resource, ARTIFACT_REF);
      assert.equal(download.intent.transport, 'gateway-transfer');
      assert.equal(download.intent.openAutomatically, false);
    }
    const serialized = JSON.stringify(download.intent);
    assert.equal(serialized.includes('https://'), false);
    assert.equal(serialized.includes('file:'), false);
    assert.equal(serialized.includes('C:'), false);
  }

  const tooLarge = createDownloadIntent(image, {
    userInitiated: true,
    limits: { maxTransferBytes: 512 },
  });
  assert.equal(tooLarge.ok, false);
  if (!tooLarge.ok) assert.equal(tooLarge.reason, 'too_large');

  const pendingShare = createShareIntent(
    image,
    validReceipt({ status: 'in-progress', localHandle: null }),
    { userInitiated: true },
  );
  assert.equal(pendingShare.ok, false);
  if (!pendingShare.ok) assert.equal(pendingShare.reason, 'transfer_not_ready');

  const pathHandle = createShareIntent(
    image,
    validReceipt({ localHandle: 'C:\\Users\\alice\\Preview.png' }),
    { userInitiated: true },
  );
  assert.equal(pathHandle.ok, false);
  if (!pathHandle.ok) assert.equal(pathHandle.reason, 'invalid_receipt');

  const mismatchedSize = createShareIntent(
    image,
    validReceipt({ byteLength: 999 }),
    { userInitiated: true },
  );
  assert.equal(mismatchedSize.ok, false);
  if (!mismatchedSize.ok) assert.equal(mismatchedSize.reason, 'transfer_mismatch');

  const mismatchedId = createShareIntent(
    image,
    validReceipt({ artifactId: 'artifact-other' }),
    { userInitiated: true },
  );
  assert.equal(mismatchedId.ok, false);
  if (!mismatchedId.ok) assert.equal(mismatchedId.reason, 'transfer_mismatch');

  const badDigest = createShareIntent(
    image,
    validReceipt({ sha256: 'not-a-digest' }),
    { userInitiated: true },
  );
  assert.equal(badDigest.ok, false);
  if (!badDigest.ok) assert.equal(badDigest.reason, 'invalid_receipt');

  const share = createShareIntent(image, validReceipt(), {
    userInitiated: true,
  });
  assert.equal(share.ok, true);
  if (share.ok) {
    assert.equal(share.intent.kind, 'share-artifact');
    if (share.intent.kind === 'share-artifact') {
      assert.equal(share.intent.localHandle, LOCAL_HANDLE);
      assert.equal(share.intent.fileName, 'Preview.png');
      assert.equal(share.intent.openAutomatically, false);
    }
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

class SecurityGateway implements ArtifactGatewayClient {
  async readSnapshot(): Promise<unknown> {
    return {
      sessionId: 'session-1',
      revision: 1,
      workspaceLabel: 'sovrel-core',
      changes: [],
      artifacts: [],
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
  }
}

test('controller never converts projected unsafe URLs into openable service intents', async () => {
  const controller = new ArtifactController({ client: new SecurityGateway() });
  await controller.load('session-1');
  assert.equal(controller.getState().phase, 'ready');
  const projected = controller.getState().snapshot?.services[0];
  assert.equal(projected?.resource, null);
  assert.equal(projected?.failure?.code, 'service_invalid');
  const result = controller.createServiceOpenIntent('service-url', {
    mode: 'host-browser',
    userInitiated: true,
    confirmed: true,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'service_unavailable');

  const blockedLink = controller.createExternalLinkIntent('javascript:alert(1)', {
    userConfirmed: true,
  });
  assert.equal(blockedLink.ok, false);
  if (!blockedLink.ok) assert.equal(blockedLink.reason, 'unsafe_scheme');

  const unconfirmedLink = controller.createExternalLinkIntent(
    'https://docs.example.org/',
    { userConfirmed: false },
  );
  assert.equal(unconfirmedLink.ok, false);
  if (!unconfirmedLink.ok) assert.equal(unconfirmedLink.reason, 'confirmation_required');

  const confirmedLink = controller.createExternalLinkIntent(
    'https://docs.example.org/',
    { userConfirmed: true },
  );
  assert.equal(confirmedLink.ok, true);
  if (confirmedLink.ok) assert.equal(confirmedLink.intent.openAutomatically, false);
  await controller.dispose();
});
