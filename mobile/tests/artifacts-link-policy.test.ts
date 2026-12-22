import assert from 'node:assert/strict';
import test from 'node:test';
import { projectArtifact, markArtifactPreviewFailed } from '../src/features/artifacts/artifactProjection';
import {
  createArtifactEmbedIntent,
  createExternalLinkIntent,
  createServiceOpenIntent,
  evaluateExternalLink,
} from '../src/features/artifacts/linkPolicy';
import { projectService } from '../src/features/artifacts/servicePreview';
import type { ProjectedArtifact, ProjectedService } from '../src/features/artifacts/types';

const ARTIFACT_REF = 'artifact:v1:securityFixture01';
const SERVICE_REF = 'service:v1:securityService01';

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

function document(mimeType: string): ProjectedArtifact {
  return projectArtifact({
    id: 'artifact-document',
    kind: 'document',
    title: 'Document.pdf',
    mimeType,
    byteLength: 1_024,
    resource: ARTIFACT_REF,
    state: 'ready',
    ...(mimeType === 'application/pdf' ? {} : { text: 'Safe text.' }),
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

test('external links are explicit HTTPS intents and display text drops query secrets', () => {
  const raw = 'https://docs.example.org/guide/install?tab=mobile#steps';
  const evaluated = evaluateExternalLink(raw);
  assert.equal(evaluated.allowed, true);
  if (!evaluated.allowed) return;
  assert.equal(evaluated.link.url, raw);
  assert.equal(evaluated.link.displayUrl, 'https://docs.example.org/guide/install');
  assert.equal(evaluated.link.openAutomatically, false);
  assert.equal(createExternalLinkIntent(raw, { userConfirmed: false }).ok, false);
  const confirmed = createExternalLinkIntent(raw, { userConfirmed: true });
  assert.equal(confirmed.ok, true);
  if (confirmed.ok) assert.equal(confirmed.intent.openAutomatically, false);
});

test('unsafe schemes, private hosts, credentials, ports, lookalikes and secret queries fail closed', () => {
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
    ['https://localhost/', 'invalid_host'],
    ['https://service.local/', 'invalid_host'],
    ['https://intranet/', 'invalid_host'],
    ['https://docs.example.org/?token=secret-value', 'sensitive_query'],
    ['https://docs.example.org/?apiKey=secret-value', 'sensitive_query'],
    ['https://docs.example.org/\\@evil.example/', 'invalid_url'],
    ['https://docs.example.org/path\nnext', 'control_characters'],
    ['https://docs.example.org/', 'host_not_allowed'],
  ];
  for (const [raw, expected] of cases) {
    const policy =
      raw === 'https://docs.example.org/'
        ? { allowedHosts: ['allowed.example.org'] }
        : undefined;
    const result = evaluateExternalLink(raw, policy);
    assert.equal(result.allowed, false, raw);
    if (!result.allowed) assert.equal(result.reason, expected, raw);
    const intent = createExternalLinkIntent(raw, { userConfirmed: true, policy });
    assert.equal(intent.ok, false, raw);
    assert.equal(JSON.stringify(intent).includes('secret-value'), false);
    assert.equal(JSON.stringify(intent).includes('password'), false);
  }
  const tooLong = evaluateExternalLink(`https://docs.example.org/${'a'.repeat(2_100)}`);
  assert.equal(tooLong.allowed, false);
  if (!tooLong.allowed) assert.equal(tooLong.reason, 'too_long');
  const subdomain = evaluateExternalLink('https://sub.allowed.example.org/docs', {
    allowedHosts: ['allowed.example.org'],
  });
  assert.equal(subdomain.allowed, false);
  if (!subdomain.allowed) assert.equal(subdomain.reason, 'host_not_allowed');
});

test('artifact embedding is user initiated, non-executable, non-autoplay, and blocks failures', () => {
  const ready = image();
  assert.equal(createArtifactEmbedIntent(ready, { userInitiated: false }).ok, false);
  const imageIntent = createArtifactEmbedIntent(ready, { userInitiated: true });
  assert.equal(imageIntent.ok, true);
  if (imageIntent.ok && imageIntent.intent.kind === 'artifact-embed') {
    assert.equal(imageIntent.intent.mode, 'native-image');
    assert.equal(imageIntent.intent.autoplay, false);
    assert.equal(imageIntent.intent.allowJavaScript, false);
    assert.equal(imageIntent.intent.openAutomatically, false);
    assert.equal(JSON.stringify(imageIntent.intent).includes('http'), false);
  }
  const pdfIntent = createArtifactEmbedIntent(document('application/pdf'), {
    userInitiated: true,
  });
  assert.equal(pdfIntent.ok, true);
  if (pdfIntent.ok && pdfIntent.intent.kind === 'artifact-embed') {
    assert.equal(pdfIntent.intent.mode, 'isolated-pdf-viewer');
    assert.equal(pdfIntent.intent.allowJavaScript, false);
  }
  assert.equal(
    createArtifactEmbedIntent(document('text/html'), { userInitiated: true }).ok,
    false,
  );
  const failed = markArtifactPreviewFailed(image(), 'expired');
  assert.equal(createArtifactEmbedIntent(failed, { userInitiated: true }).ok, false);
});

test('service opening uses Gateway references, requires isolation for embedding and rejects raw URLs', () => {
  const ready = service();
  assert.equal(
    createServiceOpenIntent(ready, {
      mode: 'embedded',
      userInitiated: false,
      confirmed: true,
    }).ok,
    false,
  );
  const embedded = createServiceOpenIntent(ready, {
    mode: 'embedded',
    userInitiated: true,
  });
  assert.equal(embedded.ok, true);
  if (embedded.ok && embedded.intent.kind === 'service-open') {
    assert.equal(embedded.intent.resource, SERVICE_REF);
    assert.equal(embedded.intent.transport, 'gateway-resolved');
    assert.equal(embedded.intent.openAutomatically, false);
    assert.equal(JSON.stringify(embedded.intent).includes('https://'), false);
  }
  const blocked = createServiceOpenIntent(
    service({ embedSecurity: 'unavailable' }),
    { mode: 'embedded', userInitiated: true, confirmed: true },
  );
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.reason, 'embed_not_isolated');
  const rawUrl = projectService({
    id: 'service-evil',
    label: 'Evil',
    hostLabel: 'Host',
    resource: SERVICE_REF,
    state: 'available',
    modes: ['host-browser'],
    embedSecurity: 'unavailable',
    url: 'https://evil.example/path?token=secret',
  });
  assert.equal(rawUrl.resource, null);
  assert.equal(rawUrl.originLabel, null);
  const denied = createServiceOpenIntent(rawUrl, {
    mode: 'host-browser',
    userInitiated: true,
    confirmed: true,
  });
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.reason, 'service_unavailable');
});
