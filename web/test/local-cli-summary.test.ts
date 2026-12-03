import assert from 'node:assert/strict';
import test from 'node:test';
import { setLocale } from '../src/i18n/store';

setLocale('en-US');

import type { Host, ProviderId, ProviderProbe } from '../src/lib/api';
import {
  describeLocalCliRows,
  enabledLocalHost,
  probeLocalClis,
} from '../src/lib/diagnostics';

const localHost: Host = {
  id: 'host-local',
  name: 'This computer',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: null,
  serverVersion: null,
  error: null,
};

const sshHost: Host = {
  id: 'host-ssh',
  name: 'Dev box',
  kind: 'ssh',
  sshTarget: 'dev@example.test',
  enabled: true,
  status: 'online',
  lastSeenAt: null,
  serverVersion: null,
  error: null,
};

const disabledLocalHost: Host = {
  ...localHost,
  id: 'host-local-disabled',
  name: 'Disabled computer',
  enabled: false,
};

function probe(
  provider: ProviderId,
  availability: ProviderProbe['availability'],
  loginStatus: ProviderProbe['loginStatus'] = null,
  version: string | null = null,
  error: string | null = null,
): ProviderProbe {
  return {
    provider,
    availability,
    version,
    loginStatus,
    probedAt: 1,
    expiresAt: 2,
    error,
  };
}

test('only an enabled Local Host supplies the local CLI summary', () => {
  assert.equal(enabledLocalHost([sshHost]), null);
  assert.equal(enabledLocalHost([disabledLocalHost, sshHost]), null);
  assert.equal(enabledLocalHost([sshHost, localHost])?.id, 'host-local');
  assert.deepEqual(describeLocalCliRows(null, {}), []);
});

test('missing CLIs point at install and Host settings without blocking', () => {
  const [codex] = describeLocalCliRows(localHost, {
    codex: probe('codex', 'missing'),
  });
  assert.ok(codex);
  assert.equal(codex.availability, 'missing');
  assert.equal(codex.loginStatus, 'missing');
  assert.equal(codex.tone, 'error');
  assert.equal(codex.headline, 'missing');
  assert.match(codex.detail, /Install the Codex CLI/);
  assert.match(codex.detail, /Host settings/);
});

test('an available CLI shows version and login state', () => {
  const [codex] = describeLocalCliRows(localHost, {
    codex: probe('codex', 'available', 'authenticated', '0.171.2'),
  });
  assert.ok(codex);
  assert.equal(codex.availability, 'available');
  assert.equal(codex.version, '0.171.2');
  assert.equal(codex.loginStatus, 'authenticated');
  assert.equal(codex.tone, 'ok');
  assert.match(codex.headline, /available/);
  assert.match(codex.headline, /v0\.171\.2/);
  assert.match(codex.headline, /signed in/);
  assert.match(codex.detail, /Signed in/);
  assert.match(codex.detail, /API key/);
  assert.doesNotMatch(codex.detail, /sk-/);
});

test('unauthenticated CLIs name their login command', () => {
  const [codex] = describeLocalCliRows(localHost, {
    codex: probe('codex', 'available', 'unauthenticated', '0.171.2'),
  });
  assert.ok(codex);
  assert.equal(codex.loginStatus, 'unauthenticated');
  assert.equal(codex.tone, 'warn');
  assert.match(codex.detail, /codex login/);

  const claude = describeLocalCliRows(localHost, {
    'claude-code': probe('claude-code', 'available', 'unauthenticated', '2.0.1'),
  }).find((row) => row.provider === 'claude-code');
  assert.ok(claude);
  assert.match(claude.detail, /`claude`/);
});

test('unknown login state asks for another check', () => {
  const [codex] = describeLocalCliRows(localHost, {
    codex: probe('codex', 'available', null, '0.171.2'),
  });
  assert.ok(codex);
  assert.equal(codex.loginStatus, 'unknown');
  assert.equal(codex.tone, 'warn');
  assert.match(codex.headline, /login unknown/);
  assert.match(codex.detail, /Check again/);

  const claude = describeLocalCliRows(localHost, {
    'claude-code': probe('claude-code', 'available', null, '2.0.1'),
  }).find((row) => row.provider === 'claude-code');
  assert.ok(claude);
  assert.equal(claude.loginStatus, 'unknown');
  assert.match(claude.detail, /Check again/);
});

test('an unconfigured CLI points at the Host settings entry', () => {
  const rows = describeLocalCliRows(localHost, {
    agy: probe('agy', 'unsupported'),
  });
  const agy = rows.find((row) => row.provider === 'agy');
  assert.ok(agy);
  assert.equal(agy.availability, 'unsupported');
  assert.equal(agy.tone, 'muted');
  assert.equal(agy.headline, 'not configured');
  assert.match(agy.detail, /CODEX_HUB_AGY_BIN/);
});

test('raw probe errors are never copied into the summary', () => {
  const [codex] = describeLocalCliRows(localHost, {
    codex: probe(
      'codex',
      'unknown',
      null,
      null,
      'stderr: API key sk-live-secret',
    ),
  });
  assert.ok(codex);
  assert.doesNotMatch(codex.detail, /stderr|sk-live|API key/i);
  assert.match(codex.detail, /Check again/);
});

test('automatic reads reuse the cache and Check again forces a refresh', async () => {
  const calls: { provider: ProviderId; force: boolean }[] = [];
  const fakeProbe = async (
    _hostId: string,
    provider: ProviderId,
    options: { force?: boolean },
  ): Promise<ProviderProbe> => {
    calls.push({ provider, force: options.force ?? true });
    return probe(provider, 'available', 'authenticated', '1.0.0');
  };

  const automatic = await probeLocalClis('host-local', fakeProbe, { force: false });
  assert.deepEqual(
    calls.map((call) => call.provider).sort(),
    ['agy', 'claude-code', 'codex'],
  );
  assert.equal(calls.every((call) => call.force === false), true);
  assert.deepEqual(automatic.failed, []);

  calls.length = 0;
  await probeLocalClis('host-local', fakeProbe, { force: true });
  assert.equal(calls.every((call) => call.force === true), true);
});

test('one failed CLI keeps the other rows available', async () => {
  const fakeProbe = async (
    _hostId: string,
    provider: ProviderId,
  ): Promise<ProviderProbe> => {
    if (provider === 'agy') throw new Error('probe failed');
    return probe(provider, 'available', 'authenticated', '1.0.0');
  };
  const outcome = await probeLocalClis('host-local', fakeProbe, { force: false });
  assert.deepEqual(outcome.failed, ['agy']);
  assert.equal(outcome.probes.codex?.availability, 'available');
  assert.equal(outcome.probes['claude-code']?.availability, 'available');

  const rows = describeLocalCliRows(localHost, outcome.probes, {
    failed: outcome.failed,
  });
  const agy = rows.find((row) => row.provider === 'agy');
  assert.ok(agy);
  assert.equal(agy.headline, 'unknown');
  assert.match(agy.detail, /Check again/);
});

