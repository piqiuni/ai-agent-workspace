import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  configureHubClient,
  createHubClient,
  type Host,
  type ProfileV1,
  type User,
} from '../src/lib/api';
import { profilesApi } from '../src/lib/api/profiles';
import {
  buildProfilePayloadFromDraft,
  draftFromProfile,
  emptyProfileDraft,
} from '../src/lib/wp11ProfilesModel';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/wp11SyncCatalogs';

Object.assign(globalThis, { React });
const { NodesProfilesSection } = await import('../src/views/nodes/NodesProfilesSection');
const { ProfileEditorForm } = await import('../src/views/nodes/ProfileEditorForm');

const HOST: Host = {
  id: 'host-local-1',
  name: 'Local Workstation',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: 1700000000000,
  error: null,
  serverVersion: '0.1.70',
};

const PROFILE: ProfileV1 = {
  id: 'profile:v1:11111111-2222-4333-8444-555555555555',
  schemaVersion: 'profile-v1',
  providerId: 'codex',
  displayName: 'Runtime Defaults',
  revision: 3,
  digest: 'a'.repeat(64),
  syncable: {
    defaultModel: 'gpt-5.4',
    defaultMode: 'plan',
    reasoningEffort: 'high',
    defaultPermission: 'workspace',
    systemPrompt: 'Prefer concise changes.',
  },
  reference: { workspacePaths: ['/workspace/app'] },
  unknownFields: [],
  pathDeclarations: [{ path: '/workspace/app', status: 'unresolved' }],
  hostBindings: [
    {
      hostId: HOST.id,
      profileId: 'profile:v1:11111111-2222-4333-8444-555555555555',
      boundRevision: 2,
      boundAt: 1700000001000,
      lastAppliedAt: 1700000002000,
      lastApplyStatus: 'applied',
      lastApplyDigest: 'b'.repeat(64),
      lastApplyError: null,
    },
  ],
  createdAt: 1700000000000,
  updatedAt: 1700000002000,
};

setLocale('en-US');

test('Profile draft carries runtime mode and system prompt into the versioned payload', () => {
  const draft = draftFromProfile(PROFILE);
  assert.equal(draft.defaultMode, 'plan');
  assert.equal(draft.systemPrompt, 'Prefer concise changes.');
  draft.defaultModel = 'gpt-5.5';
  draft.reasoningEffort = 'medium';
  const built = buildProfilePayloadFromDraft(draft);
  assert.equal(built.ok, true);
  if (!built.ok) return;
  assert.equal(built.payload.syncable?.defaultMode, 'plan');
  assert.equal(built.payload.syncable?.systemPrompt, 'Prefer concise changes.');
  assert.equal(built.payload.syncable?.defaultModel, 'gpt-5.5');
});

test('Profile editor exposes typed runtime controls', () => {
  const markup = renderToStaticMarkup(
    React.createElement(ProfileEditorForm, {
      mode: 'edit',
      baselineRevision: 3,
      draft: draftFromProfile(PROFILE),
      saving: false,
      conflict: null,
      onChangeDraft: () => undefined,
      onCancel: () => undefined,
      onSave: () => undefined,
      onReloadRemoteConflict: () => undefined,
      onExplicitConflictResubmit: () => undefined,
    }),
  );
  assert.match(markup, /Provider mode/);
  assert.match(markup, /System prompt/);
  assert.match(markup, /value="plan"/);
});

test('Profile list shows apply/native actions and last apply status', () => {
  const markup = renderToStaticMarkup(
    React.createElement(NodesProfilesSection, {
      hosts: [HOST],
      initialProfiles: [PROFILE],
    }),
  );
  assert.match(markup, /Apply to Host/);
  assert.match(markup, /Native config/);
  assert.match(markup, /last applied/);
  assert.match(markup, /Runtime Defaults/);
});

test('profiles API routes Runtime Profile application and native config operations', async () => {
  const calls: Array<{ url: string; method: string }> = [];
  configureHubClient(
    createHubClient({
      baseUrl: '/api',
      fetcher: async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        calls.push({ url, method });
        if (url.endsWith('/apply')) {
          return new Response(
            JSON.stringify({
              profile: PROFILE,
              binding: PROFILE.hostBindings[0],
              apply: {
                hostId: HOST.id,
                capabilities: {
                  providerId: 'codex',
                  hostId: HOST.id,
                  hostName: HOST.name,
                  hostKind: 'local',
                  providerEnabled: true,
                  runtimeStatus: 'unknown',
                  version: null,
                  fields: [],
                },
                sessionInput: {
                  provider: 'codex',
                  model: 'gpt-5.4',
                  effort: 'high',
                  permission: 'workspace',
                  mode: null,
                  systemPrompt: null,
                  workspaceId: null,
                },
                warnings: [],
              },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/targets')) {
          return new Response(
            JSON.stringify({
              profile: PROFILE,
              targets: [
                {
                  hostId: HOST.id,
                  hostName: HOST.name,
                  hostKind: 'local',
                  bound: true,
                  capabilities: {
                    providerId: 'codex',
                    hostId: HOST.id,
                    hostName: HOST.name,
                    hostKind: 'local',
                    providerEnabled: true,
                    runtimeStatus: 'unknown',
                    version: null,
                    fields: [],
                  },
                  diff: [],
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/preview')) {
          return new Response(
            JSON.stringify({
              provider: 'codex',
              hostId: HOST.id,
              pathLabel: '~/.codex/config.toml',
              revision: { digest: 'c'.repeat(64), size: 10, mtimeMs: 1 },
              nextDigest: 'd'.repeat(64),
              diff: [{ field: 'model', current: 'old', target: 'new', changed: true }],
              unknownFieldCount: 2,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/backups')) {
          return new Response(
            JSON.stringify({ provider: 'codex', hostId: HOST.id, backups: [] }),
            { status: 200 },
          );
        }
        if (url.includes('/cli-config/')) {
          return new Response(
            JSON.stringify({
              provider: 'codex',
              hostId: HOST.id,
              available: true,
              code: null,
              reason: null,
              pathLabel: '~/.codex/config.toml',
              exists: true,
              fields: { model: 'gpt-5.4' },
              unknownFieldCount: 1,
              revision: { digest: 'c'.repeat(64), size: 10, mtimeMs: 1 },
              fieldsSupported: [{ path: 'model', label: 'Model', kind: 'text' }],
              backups: [],
              effectiveAt: 'next-session',
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ profile: PROFILE }), { status: 200 });
      },
    }),
  );

  try {
    assert.equal((await profilesApi.profileTargets(PROFILE.id)).targets.length, 1);
    const applied = await profilesApi.applyProfile(PROFILE.id, HOST.id);
    assert.equal(applied.apply.sessionInput.permission, 'workspace');
    assert.equal(applied.apply.sessionInput.effort, 'high');
    assert.equal((await profilesApi.cliConfig(HOST.id, 'codex')).available, true);
    const preview = await profilesApi.previewCliConfig(HOST.id, 'codex', { model: 'new' });
    assert.equal(preview.diff[0]?.changed, true);
    assert.equal((await profilesApi.cliConfigBackups(HOST.id, 'codex')).backups.length, 0);
    assert.ok(calls.some((entry) => entry.method === 'POST' && entry.url.endsWith('/apply')));
    assert.ok(calls.some((entry) => entry.url.includes('/cli-config/codex/preview')));
  } finally {
    configureHubClient(createHubClient());
  }
});
