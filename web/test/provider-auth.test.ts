import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';

setLocale('en-US');

import type {
  HostProviderAuthMatrix,
  HostProviderAuthProvider,
  ProviderId,
} from '../src/lib/api';
import { providerAuthBadge, providerAuthTargets } from '../src/lib/providerAuth';

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });
const { HostsPanel } = await import('../src/views/settings/HostsPanel');

function row(
  provider: ProviderId,
  options: Partial<HostProviderAuthProvider> = {},
): HostProviderAuthProvider {
  return {
    provider,
    availability: null,
    version: null,
    loginStatus: null,
    cachedAt: null,
    expiresAt: null,
    stale: false,
    errorKind: null,
    ...options,
  };
}

test('badges collapse cached CLI rows into stable states with actionable failures', () => {
  assert.equal(providerAuthBadge(row('codex')).labelKey, 'settings.providerAuth.notChecked');

  const missing = providerAuthBadge(
    row('codex', { availability: 'missing', errorKind: 'cli-missing' }),
  );
  assert.equal(missing.tone, 'error');
  assert.equal(missing.labelKey, 'settings.providerAuth.cliMissing');

  const notExecutable = providerAuthBadge(
    row('codex', { availability: 'missing', errorKind: 'cli-not-executable' }),
  );
  assert.equal(notExecutable.tone, 'error');
  assert.equal(notExecutable.labelKey, 'settings.providerAuth.cliNotExecutable');

  const notConfigured = providerAuthBadge(
    row('claude-code', { availability: 'unsupported', errorKind: 'not-configured' }),
  );
  assert.equal(notConfigured.tone, 'muted');
  assert.equal(notConfigured.labelKey, 'settings.providerAuth.notConfigured');

  const unavailable = providerAuthBadge(
    row('codex', { availability: 'unknown', errorKind: 'timeout' }),
  );
  assert.equal(unavailable.tone, 'warn');
  assert.equal(unavailable.labelKey, 'settings.providerAuth.probeTimeout');

  const authRequired = providerAuthBadge(
    row('codex', { availability: 'unknown', errorKind: 'auth-required' }),
  );
  assert.equal(authRequired.tone, 'warn');
  assert.equal(authRequired.labelKey, 'settings.providerAuth.sshAuthRequired');
  assert.equal(
    authRequired.detailKey,
    'settings.providerAuth.sshAuthRequiredDetail',
  );

  const hostKey = providerAuthBadge(
    row('codex', { availability: 'unknown', errorKind: 'host-key' }),
  );
  assert.equal(hostKey.tone, 'error');
  assert.equal(hostKey.labelKey, 'settings.providerAuth.hostKey');

  const unreachable = providerAuthBadge(
    row('codex', { availability: 'unknown', errorKind: 'unreachable' }),
  );
  assert.equal(unreachable.labelKey, 'settings.providerAuth.unreachable');

  const gatewayFailure = providerAuthBadge(
    row('codex', { availability: 'unknown', errorKind: 'internal' }),
  );
  assert.equal(gatewayFailure.labelKey, 'settings.providerAuth.probeFailed');

  const failed = providerAuthBadge(
    row('codex', { availability: 'unknown', errorKind: 'failed' }),
  );
  assert.equal(failed.labelKey, 'settings.providerAuth.cliCheckFailed');

  // A missing stable kind stays unknown instead of guessing a cause.
  const unknown = providerAuthBadge(row('codex', { availability: 'unknown' }));
  assert.equal(unknown.labelKey, 'settings.providerAuth.unknown');

  const signedIn = providerAuthBadge(
    row('codex', {
      availability: 'available',
      version: '0.172.0',
      loginStatus: 'authenticated',
    }),
  );
  assert.equal(signedIn.tone, 'ok');
  assert.equal(signedIn.labelKey, 'settings.providerAuth.signedIn');

  const notSignedIn = providerAuthBadge(
    row('codex', { availability: 'available', loginStatus: 'unauthenticated' }),
  );
  assert.equal(notSignedIn.tone, 'warn');
  assert.equal(notSignedIn.labelKey, 'settings.providerAuth.notSignedIn');

  // Claude and AGY do not report login state through the bounded probe.
  const unknownLogin = providerAuthBadge(
    row('agy', { availability: 'available', version: '1.0.0' }),
  );
  assert.equal(unknownLogin.tone, 'warn');
  assert.equal(unknownLogin.labelKey, 'settings.providerAuth.loginUnknown');
});

test('refresh targets flatten the matrix and can be narrowed to one Host', () => {
  const matrix: HostProviderAuthMatrix = {
    generatedAt: 1,
    groups: [
      {
        hostId: 'host-a',
        name: 'A',
        kind: 'local',
        providers: [row('codex'), row('claude-code')],
      },
      {
        hostId: 'host-b',
        name: 'B',
        kind: 'ssh',
        providers: [row('codex')],
      },
    ],
  };
  assert.deepEqual(providerAuthTargets(matrix), [
    { hostId: 'host-a', provider: 'codex' },
    { hostId: 'host-a', provider: 'claude-code' },
    { hostId: 'host-b', provider: 'codex' },
  ]);
  assert.deepEqual(providerAuthTargets(matrix, ['host-b']), [
    { hostId: 'host-b', provider: 'codex' },
  ]);
  assert.deepEqual(providerAuthTargets(null), []);
});

test('the Environments matrix groups rows by Host and marks stale results', () => {
  const matrix: HostProviderAuthMatrix = {
    generatedAt: 5_000,
    groups: [
      {
        hostId: 'host-local',
        name: 'Workstation',
        kind: 'local',
        providers: [
          row('codex', {
            availability: 'available',
            version: '0.172.0',
            loginStatus: 'authenticated',
            cachedAt: Date.now() - 3_000,
            expiresAt: Date.now() + 60_000,
          }),
          row('claude-code', {
            availability: 'available',
            loginStatus: 'unauthenticated',
            cachedAt: Date.now() - 120_000,
            expiresAt: Date.now() - 60_000,
            stale: true,
          }),
        ],
      },
      {
        hostId: 'host-ssh',
        name: 'Build box',
        kind: 'ssh',
        providers: [row('codex', { availability: 'missing', errorKind: 'cli-missing' })],
      },
    ],
  };
  const markup = renderToStaticMarkup(
    createElement(HostsPanel, {
      snapshot: {
        hostCounts: { online: 0, offline: 0, disabled: 0 },
        displayHosts: [],
        telemetry: {},
        probes: {},
        samplingResources: false,
        probeBusyId: null,
        busy: false,
        providerAuth: matrix,
        providerAuthBusy: false,
        providerAuthError: '',
        agents: [],
        agentToken: null,
        copied: false,
        revokeAgentFor: null,
      },
      actions: {
        sampleResources: () => {},
        onAddHost: () => {},
        onImportSshConfig: () => {},
        probeHost: () => {},
        toggleHost: () => {},
        onEditHost: () => {},
        revokeAgent: () => {},
        createAgent: () => {},
        copyToken: () => {},
        setRevokeAgentFor: () => {},
        setAgentName: () => {},
        setServicesOpen: () => {},
        refreshProviderAuth: () => {},
      },
    }) as never,
  );

  assert.match(markup, /data-settings-section="provider-auth"/);
  assert.match(markup, /Workstation/);
  assert.match(markup, /Build box/);
  assert.match(markup, /data-provider-auth="codex"/);
  assert.match(markup, /data-provider-auth="claude-code"/);
  assert.match(markup, /signed in/);
  assert.match(markup, /not signed in/);
  assert.match(markup, /CLI missing/);
  assert.match(markup, /stale/);
  assert.match(markup, /v0\.172\.0/);
  assert.equal((markup.match(/data-provider-auth-host="host-local"/g) ?? []).length, 2);
  assert.doesNotMatch(markup, /sk-live|auth\.json|\/home\/secret/);
});
