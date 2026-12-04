import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  configureHubClient,
  createHubClient,
  type DeviceAuditEntry,
  type DeviceRecord,
  type Host,
  type OwnerSecretBundleSummary,
  type ProfileV1,
  type User,
} from '../src/lib/api';
import {
  parseProfileRevisionConflict,
  ProfileRevisionConflictError,
  profilesApi,
} from '../src/lib/api/profiles';
import {
  createBrowserDesktopBridge,
  createTauriDesktopBridge,
  isSecretBundleLoopbackOrigin,
  SECRET_BUNDLE_LOOPBACK_ORIGIN,
} from '../src/lib/desktop';
import {
  buildConflictResubmitPayload,
  buildProfilePayloadFromDraft,
  buildSealUploadPayloadInputs,
  createConflictState,
  draftFromProfile,
  emptyProfileDraft,
  filterSecretBundleAudit,
  resolveConflictReloadRemote,
} from '../src/lib/wp11ProfilesModel';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/wp11SyncCatalogs';

Object.assign(globalThis, { React });
const { NodesProfilesSection } = await import('../src/views/nodes/NodesProfilesSection');
const { NodesSecretBundlesSection } = await import('../src/views/nodes/NodesSecretBundlesSection');

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrcRoot = path.resolve(here, '../src');

const ADMIN_USER: User = { id: 'user-1', username: 'owner', role: 'admin' };
const SAMPLE_HOST: Host = {
  id: 'host-local-1',
  name: 'Dev Workstation',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: 1700000000000,
  error: null,
  serverVersion: '0.1.30',
};

const SAMPLE_PROFILE: ProfileV1 = {
  id: 'profile:v1:11111111-2222-4333-8444-555555555555',
  schemaVersion: 'profile-v1',
  providerId: 'codex',
  displayName: 'Codex Default',
  revision: 2,
  digest: 'ddb231e06a9774c036f006619cefaa01f1ff966b40cc8cb8d0ef21f71c02e771',
  syncable: { defaultModel: 'gpt-5.4', defaultPermission: 'workspace', reasoningEffort: 'medium' },
  reference: {
    cliExecutable: 'codex',
    secretRefs: [{ kind: 'env', name: 'OPENAI_API_KEY' }],
    workspacePaths: ['/workspace/app'],
  },
  unknownFields: [{ field: 'futureToggle', valueType: 'boolean', classification: 'unknown' }],
  pathDeclarations: [{ path: '/workspace/app', status: 'unresolved' }],
  hostBindings: [
    {
      hostId: SAMPLE_HOST.id,
      profileId: 'profile:v1:11111111-2222-4333-8444-555555555555',
      boundRevision: 2,
      boundAt: 1700000001000,
    },
  ],
  createdAt: 1700000000000,
  updatedAt: 1700000002000,
};

const SAMPLE_BUNDLE: OwnerSecretBundleSummary = {
  bundleId: 'sb:v1:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  scopeType: 'profile',
  scopeId: SAMPLE_PROFILE.id,
  currentRevision: 2,
  currentKeyEpoch: 2,
  createdByDeviceId: 'dev:v1:123e4567-e89b-42d3-a456-426614174000',
  senderDeviceId: 'dev:v1:123e4567-e89b-42d3-a456-426614174000',
  senderKeyFingerprint: 'f9662a93f2ce95b1b3489d4a52900a7ffa928bc9fb2ae57a5284e105dd3af602',
  recipientCount: 2,
  aadSha256: 'b69bae766d72a237e0b74f3e704919baa0469d042e34acee77477e8bdacc19a5',
  ciphertextSha256: '33703e3e3a2603b0af552f7f68d77e1253aacda90ce0e672b13de92e35c605b0',
  recipientsDigest: 'bb5d7d270f63a88a9ab23341f469497616164b4c2d7ed2c69f177c962a39980c',
  manifestTranscriptHash: '56bc61ba2c889378b093dd20e8f3b0a4c145b0d7c558dbf0d1f50018be5dc1f0',
  createdAt: 1700000001000,
  updatedAt: 1700000002000,
  recipientDeviceIds: [
    'dev:v1:123e4567-e89b-42d3-a456-426614174000',
    'dev:v1:223e4567-e89b-42d3-a456-426614174001',
  ],
};

const SAMPLE_DEVICES: DeviceRecord[] = [
  {
    id: 'dev:v1:223e4567-e89b-42d3-a456-426614174001',
    keyFingerprint: '40214f548ea628c6282c6f34b5f8590c6e81e91dfa38eab0c98560166242c3cd',
    displayLabel: 'Work Laptop',
    status: 'active',
    key: { alg: 'Ed25519', keyEpoch: 1, createdAt: 1700000000000, revokedAt: null },
    grants: [],
  },
  {
    id: 'dev:v1:333e4567-e89b-42d3-a456-426614174002',
    keyFingerprint: '11114f548ea628c6282c6f34b5f8590c6e81e91dfa38eab0c98560166242c3cd',
    displayLabel: 'Lost Phone',
    status: 'revoked',
    key: { alg: 'Ed25519', keyEpoch: 1, createdAt: 1700000000000, revokedAt: 1700000005000 },
    grants: [],
  },
];

const SAMPLE_AUDIT: DeviceAuditEntry[] = [
  {
    id: 'audit-1',
    action: 'secret_bundle_create',
    result: 'created',
    at: 1700000001000,
    deviceId: 'dev:v1:123e4567-e89b-42d3-a456-426614174000',
    requestId: `${SAMPLE_BUNDLE.bundleId}@1`,
    scope: [{ type: 'profile', id: SAMPLE_PROFILE.id }],
  },
  {
    id: 'audit-2',
    action: 'secret_bundle_rekey',
    result: 'rekeyed',
    at: 1700000002000,
    deviceId: 'dev:v1:123e4567-e89b-42d3-a456-426614174000',
    requestId: `${SAMPLE_BUNDLE.bundleId}@2`,
    scope: [{ type: 'profile', id: SAMPLE_PROFILE.id }],
  },
  {
    id: 'audit-3',
    action: 'secret_bundle_fetch',
    result: 'fetched',
    at: 1700000003000,
    deviceId: 'dev:v1:223e4567-e89b-42d3-a456-426614174001',
    requestId: `${SAMPLE_BUNDLE.bundleId}@2`,
    scope: [{ type: 'profile', id: SAMPLE_PROFILE.id }],
  },
  {
    id: 'audit-4',
    action: 'secret_bundle_rejected',
    result: 'rejected',
    at: 1700000004000,
    deviceId: 'dev:v1:333e4567-e89b-42d3-a456-426614174002',
    requestId: `${SAMPLE_BUNDLE.bundleId}@2`,
    scope: [{ type: 'profile', id: SAMPLE_PROFILE.id }],
  },
  {
    id: 'audit-5',
    action: 'revoke',
    result: 'revoked',
    at: 1700000005000,
    deviceId: 'dev:v1:333e4567-e89b-42d3-a456-426614174002',
    requestId: null,
    scope: [{ type: 'profile', id: SAMPLE_PROFILE.id }],
  },
];

test('profilesApi routes, bindings, secret bundle metadata, and 409 conflict typing', async () => {
  const calls: Array<{ url: string; method: string }> = [];
  const conflictPayload = {
    error: 'profile revision conflict: explicit resolution required',
    code: 'profile_revision_conflict',
    conflict: {
      profileId: SAMPLE_PROFILE.id,
      expectedRevision: 1,
      currentRevision: 2,
      currentDigest: SAMPLE_PROFILE.digest,
      incomingDigest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      resolution: 'explicit_user_choice_required',
    },
  };

  configureHubClient(
    createHubClient({
      baseUrl: '/api',
      fetcher: async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        calls.push({ url, method });
        if (method === 'PUT' && url.includes('/profiles/')) {
          return new Response(JSON.stringify(conflictPayload), { status: 409 });
        }
        if (url.startsWith('/api/secret-bundles?')) {
          return new Response(JSON.stringify({ bundles: [SAMPLE_BUNDLE] }), { status: 200 });
        }
        if (url.startsWith('/api/secret-bundles/')) {
          return new Response(
            JSON.stringify({
              bundle: {
                ...SAMPLE_BUNDLE,
                recipients: [
                  {
                    recipientDeviceId: SAMPLE_DEVICES[0]!.id,
                    recipientKeyEpoch: 1,
                    wrapAlg: 'X25519-HKDF-SHA256-AES-256-GCM',
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (method === 'POST' && url.endsWith('/bindings')) {
          return new Response(
            JSON.stringify({ binding: SAMPLE_PROFILE.hostBindings[0], profile: SAMPLE_PROFILE }),
            { status: 201 },
          );
        }
        if (method === 'DELETE' && url.includes('/bindings/')) {
          return new Response(
            JSON.stringify({
              unbound: true,
              profileId: SAMPLE_PROFILE.id,
              hostId: SAMPLE_HOST.id,
              profile: { ...SAMPLE_PROFILE, hostBindings: [] },
            }),
            { status: 200 },
          );
        }
        if (method === 'DELETE') {
          return new Response(JSON.stringify({ deleted: true, profileId: SAMPLE_PROFILE.id }), {
            status: 200,
          });
        }
        if (method === 'POST') {
          return new Response(JSON.stringify({ profile: SAMPLE_PROFILE }), { status: 201 });
        }
        if (url === '/api/profiles') {
          return new Response(JSON.stringify({ profiles: [SAMPLE_PROFILE] }), { status: 200 });
        }
        return new Response(JSON.stringify({ profile: SAMPLE_PROFILE }), { status: 200 });
      },
    }),
  );

  try {
    assert.equal((await profilesApi.profiles()).profiles.length, 1);
    assert.equal((await profilesApi.profile(SAMPLE_PROFILE.id)).profile.id, SAMPLE_PROFILE.id);
    assert.equal(
      (await profilesApi.createProfile({ providerId: 'codex', displayName: 'Codex Default' }))
        .profile.revision,
      2,
    );

    await assert.rejects(
      () =>
        profilesApi.updateProfile(SAMPLE_PROFILE.id, {
          providerId: 'codex',
          displayName: 'Codex Local Draft',
          expectedRevision: 1,
        }),
      (cause: unknown) => {
        assert.ok(cause instanceof ProfileRevisionConflictError);
        assert.equal(cause.status, 409);
        assert.equal(cause.conflict.expectedRevision, 1);
        assert.equal(cause.conflict.currentRevision, 2);
        assert.equal(cause.conflict.resolution, 'explicit_user_choice_required');
        assert.deepEqual(parseProfileRevisionConflict(cause), cause.conflict);
        return true;
      },
    );

    assert.equal(
      (await profilesApi.bindProfileHost(SAMPLE_PROFILE.id, SAMPLE_HOST.id)).binding.hostId,
      SAMPLE_HOST.id,
    );
    assert.equal(
      (await profilesApi.unbindProfileHost(SAMPLE_PROFILE.id, SAMPLE_HOST.id)).unbound,
      true,
    );
    assert.equal((await profilesApi.deleteProfile(SAMPLE_PROFILE.id)).deleted, true);

    const bundles = await profilesApi.secretBundles({
      scopeType: 'profile',
      scopeId: SAMPLE_PROFILE.id,
    });
    assert.equal(bundles.bundles[0]?.bundleId, SAMPLE_BUNDLE.bundleId);
    const detail = await profilesApi.secretBundle(SAMPLE_BUNDLE.bundleId);
    assert.equal(detail.bundle.recipients.length, 1);
    assert.equal('ciphertext' in detail.bundle, false);
    assert.equal('wrappedKey' in detail.bundle, false);
    assert.ok(calls.some((call) => call.url.includes('scopeType=profile')));
  } finally {
    configureHubClient(createHubClient());
  }
});

test('ProfileV1 draft serializer and 409 conflict state machine enforce explicit user choices', () => {
  const draft = draftFromProfile(SAMPLE_PROFILE);
  draft.displayName = 'Codex Local Edit';
  draft.defaultModel = 'gpt-5.5';
  draft.secretRefsText = 'env:OPENAI_API_KEY\nkeychain:ANTHROPIC_KEY';

  const built = buildProfilePayloadFromDraft(draft, SAMPLE_PROFILE.unknownFields);
  assert.equal(built.ok, true);
  if (!built.ok) return;
  assert.equal(built.payload.syncable?.defaultModel, 'gpt-5.5');
  assert.deepEqual(built.payload.reference?.secretRefs, [
    { kind: 'env', name: 'OPENAI_API_KEY' },
    { kind: 'keychain', name: 'ANTHROPIC_KEY' },
  ]);
  assert.equal('apiKey' in built.payload, false);
  assert.equal('authJson' in built.payload, false);

  const badRef = buildProfilePayloadFromDraft({
    ...emptyProfileDraft(),
    displayName: 'Bad Ref',
    secretRefsText: 'raw:sk-123456',
  });
  assert.equal(badRef.ok, false);
  if (!badRef.ok) assert.equal(badRef.errorKind, 'secretRef');

  const conflictState = createConflictState(
    {
      profileId: SAMPLE_PROFILE.id,
      expectedRevision: 1,
      currentRevision: 2,
      currentDigest: SAMPLE_PROFILE.digest,
      incomingDigest: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      resolution: 'explicit_user_choice_required',
    },
    draft,
    SAMPLE_PROFILE,
  );
  assert.ok(conflictState.diffs.some((row) => row.field === 'displayName'));
  assert.ok(conflictState.diffs.some((row) => row.field === 'syncable.defaultModel'));

  const reloaded = resolveConflictReloadRemote(conflictState);
  assert.ok(reloaded);
  assert.equal(reloaded.conflict, null);
  assert.equal(reloaded.draft.displayName, SAMPLE_PROFILE.displayName);

  const resubmit = buildConflictResubmitPayload(conflictState);
  assert.equal(resubmit.ok, true);
  if (!resubmit.ok) return;
  assert.equal(resubmit.input.expectedRevision, 2);
  assert.equal(resubmit.input.expectedDigest, SAMPLE_PROFILE.digest);
});

test('desktopBridge secretBundle enforces native loopback degradation without uncaught throws', async () => {
  assert.equal(isSecretBundleLoopbackOrigin(SECRET_BUNDLE_LOOPBACK_ORIGIN), true);
  assert.equal(isSecretBundleLoopbackOrigin('http://localhost:5173'), false);
  assert.equal(isSecretBundleLoopbackOrigin('https://hub.example.com'), false);

  const browser = createBrowserDesktopBridge();
  assert.equal(browser.secretBundle?.isSupported(), false);
  const sealArgs = {
    mode: 'create' as const,
    scopeType: 'profile' as const,
    scopeId: SAMPLE_PROFILE.id,
    entries: [{ name: 'OPENAI_API_KEY', kind: 'api_key', value: 'ephemeral' }],
    recipients: [
      {
        recipientDeviceId: SAMPLE_DEVICES[0]!.id,
        recipientKeyEpoch: 1,
        recipientX25519PublicKey: 'y4xvBDGcX-Tgcfd3-106_5OIHx-KLSusCVFZ-L75Sn0',
      },
    ],
  };
  assert.equal((await browser.secretBundle!.sealUpload(sealArgs)).status, 'unsupported');
  assert.equal(
    (await browser.secretBundle!.fetchUnseal({ bundleId: SAMPLE_BUNDLE.bundleId })).status,
    'unsupported',
  );

  let invokedRemote = false;
  const remoteTauri = createTauriDesktopBridge(
    async () => {
      invokedRemote = true;
      throw new Error('must not be called');
    },
    { origin: 'https://remote.example.com' },
  );
  assert.equal(remoteTauri.secretBundle?.isSupported(), false);
  assert.equal(
    (await remoteTauri.secretBundle!.fetchUnseal({ bundleId: SAMPLE_BUNDLE.bundleId })).status,
    'unsupported',
  );
  assert.equal(invokedRemote, false);

  const invoked: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const loopbackTauri = createTauriDesktopBridge(
    async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
      invoked.push({ command, args });
      if (command === 'secret_bundle_fetch_unseal') {
        return {
          bundleId: SAMPLE_BUNDLE.bundleId,
          scopeType: 'profile',
          scopeId: SAMPLE_PROFILE.id,
          revision: 2,
          keyEpoch: 2,
          senderDeviceId: SAMPLE_BUNDLE.senderDeviceId,
          senderKeyFingerprint: SAMPLE_BUNDLE.senderKeyFingerprint,
          manifestTranscriptHash: SAMPLE_BUNDLE.manifestTranscriptHash,
          keysOnly: true,
          entrySummaries: [{ name: 'OPENAI_API_KEY', kind: 'api_key', valueLength: 16 }],
        } as T;
      }
      throw { code: 'user_cancelled' };
    },
    { origin: SECRET_BUNDLE_LOOPBACK_ORIGIN },
  );

  assert.equal(loopbackTauri.secretBundle?.isSupported(), true);
  assert.equal(
    (await loopbackTauri.secretBundle!.fetchUnseal({ bundleId: SAMPLE_BUNDLE.bundleId })).status,
    'ok',
  );
  assert.equal(invoked[0]?.command, 'secret_bundle_fetch_unseal');
  assert.equal((invoked[0]?.args?.input as { keysOnly?: boolean })?.keysOnly, true);
  assert.deepEqual(await loopbackTauri.secretBundle!.sealUpload(sealArgs), {
    status: 'error',
    code: 'user_cancelled',
  });

  const revokedAttempt = buildSealUploadPayloadInputs({
    entryName: 'OPENAI_API_KEY',
    entryKind: 'api_key',
    entryValue: 'secret',
    recipientDevice: SAMPLE_DEVICES[1],
    recipientX25519PublicKey: 'y4xvBDGcX-Tgcfd3-106_5OIHx-KLSusCVFZ-L75Sn0',
  });
  assert.equal(revokedAttempt.ok, false);
});

test('NodesProfilesSection renders independent ProfileV1, unresolved paths, unknown diagnostics, and 409 conflict UI', () => {
  const localDraft = draftFromProfile(SAMPLE_PROFILE);
  localDraft.displayName = 'Codex Conflicting Draft';
  const conflict = createConflictState(
    {
      profileId: SAMPLE_PROFILE.id,
      expectedRevision: 1,
      currentRevision: 2,
      currentDigest: SAMPLE_PROFILE.digest,
      incomingDigest: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      resolution: 'explicit_user_choice_required',
    },
    localDraft,
    SAMPLE_PROFILE,
  );

  for (const locale of ['zh-CN', 'en-US'] as const) {
    setLocale(locale);
    const markup = renderToStaticMarkup(
      createElement(NodesProfilesSection, {
        hosts: [SAMPLE_HOST],
        initialProfiles: [SAMPLE_PROFILE],
        initialConflict: conflict,
      }),
    );
    assert.match(markup, /profile:v1:11111111-2222-4333-8444-555555555555/);
    assert.match(markup, /rev 2/);
    assert.match(markup, /ddb231e0…02e771/);
    assert.match(markup, /Dev Workstation/);
    assert.match(markup, /unresolved/);
    assert.match(markup, /futureToggle/);
    assert.match(markup, /wp11-profile-conflict/);
    assert.match(markup, /Codex Conflicting Draft/);
    assert.doesNotMatch(markup, /⟦/);
  }
  setLocale('zh-CN');
});

test('NodesSecretBundlesSection enforces revocation semantics, loopback gating, redacted audit, and zero plaintext/ciphertext echo', () => {
  assert.equal(filterSecretBundleAudit(SAMPLE_AUDIT, true).length, 4);
  assert.equal(filterSecretBundleAudit(SAMPLE_AUDIT, false).length, 5);

  for (const locale of ['zh-CN', 'en-US'] as const) {
    setLocale(locale);
    const markup = renderToStaticMarkup(
      createElement(NodesSecretBundlesSection, {
        user: ADMIN_USER,
        hosts: [SAMPLE_HOST],
        profiles: [SAMPLE_PROFILE],
        initialBundles: [SAMPLE_BUNDLE],
        initialDevices: SAMPLE_DEVICES,
        initialAudit: SAMPLE_AUDIT,
        loopbackSupported: false,
      }),
    );

    assert.match(markup, /sb:v1:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/);
    assert.match(markup, /rev 2 · epoch 2/);
    assert.match(markup, /wp11-secret-policy/);
    assert.match(markup, /wp11-disabled-panel/);
    assert.match(markup, /disabled=""/);
    assert.match(markup, /wp11-secret-audit/);
    assert.match(markup, /Rekey/);

    if (locale === 'zh-CN') {
      assert.match(markup, /默认不自动同步/);
      assert.match(markup, /无法擦除该设备已下载的本地密文或已解密副本/);
    } else {
      assert.match(markup, /No automatic sync by default/);
      assert.match(markup, /cannot erase ciphertext or decrypted copies already downloaded locally/);
    }

    assert.doesNotMatch(markup, /sk-test-vector/i);
    assert.doesNotMatch(markup, /wrappedCek/i);
    assert.doesNotMatch(markup, /payloadNonce/i);
    assert.doesNotMatch(markup, /manifestSignature/i);
    assert.doesNotMatch(markup, /⟦/);
  }
  setLocale('zh-CN');
});

test('WP11 CSS uses zero color literals, defined dual-theme tokens, and stays within file line limits', () => {
  const themeCss = fs.readFileSync(path.join(webSrcRoot, 'styles/theme.css'), 'utf8');
  const wp11Css = fs.readFileSync(path.join(webSrcRoot, 'styles/components/34-wp11-sync.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const lightBlock = themeCss.match(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const extractDefs = (block: string) =>
    new Set([...block.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]));
  const darkVars = extractDefs(darkBlock);
  const lightVars = extractDefs(lightBlock);

  const clean = wp11Css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, '34-wp11-sync.css must not use hex literals');
  assert.equal(
    /\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean),
    false,
    '34-wp11-sync.css must not use rgb/hsl literals',
  );

  const usedVars = [...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1]))];
  const structuralRootTokens = new Set(['--radius', '--radius-sm', '--mono-font']);
  assert.deepEqual(
    usedVars.filter((name) => !darkVars.has(name)),
    [],
    'all WP11 CSS variables must exist in dark :root',
  );
  assert.deepEqual(
    usedVars.filter((name) => !structuralRootTokens.has(name) && !lightVars.has(name)),
    [],
    'all WP11 color/surface CSS variables must exist in light theme',
  );

  const lineBudgets: Array<[string, number]> = [
    ['views/nodes/NodesProfilesSection.tsx', 550],
    ['views/nodes/ProfileEditorForm.tsx', 550],
    ['views/nodes/NodesSecretBundlesSection.tsx', 550],
    ['views/nodes/SecretBundleSealForm.tsx', 550],
    ['lib/wp11ProfilesModel.ts', 450],
    ['lib/api/profiles.ts', 250],
    ['lib/api/types/profiles.ts', 250],
    ['lib/desktop.ts', 800],
    ['styles/components/34-wp11-sync.css', 300],
  ];
  for (const [rel, maxLines] of lineBudgets) {
    const lines = fs.readFileSync(path.join(webSrcRoot, rel), 'utf8').split(/\r?\n/).length;
    assert.ok(lines <= maxLines, `${rel} exceeded ${maxLines} lines (got ${lines})`);
  }
  const testLines = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split(/\r?\n/).length;
  assert.ok(testLines <= 600, `wp11-profiles-ui.test.ts must stay <= 600 lines (got ${testLines})`);
});
