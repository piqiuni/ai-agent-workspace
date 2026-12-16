import assert from 'node:assert/strict';
import test from 'node:test';

import type { Host } from '../src/lib/api';
import {
  buildHostFormInput,
  DEFAULT_CODEX_SSH_TRANSPORT,
  hostFormDraft,
  normalizeCodexSshTransport,
} from '../src/lib/hostForm';

function host(overrides: Partial<Host> = {}): Host {
  return {
    id: 'host-1',
    name: 'Build box',
    kind: 'ssh',
    status: 'disabled',
    lastSeenAt: null,
    error: null,
    serverVersion: null,
    enabled: false,
    ...overrides,
  };
}

test('new SSH Hosts default to proxy without inventing a known hosts path', () => {
  const draft = {
    ...hostFormDraft(null),
    name: 'New remote',
    kind: 'ssh' as const,
    sshTarget: 'ubuntu@fixture.invalid',
  };
  const result = buildHostFormInput(draft);

  assert.equal(result.error, null);
  assert.equal(result.input?.codexSshTransport, DEFAULT_CODEX_SSH_TRANSPORT);
  // Empty optional SSH fields are explicit nulls so a PATCH can clear them.
  assert.equal(result.input?.sshKnownHostsPath, null);
  assert.equal(result.input?.sshKeyPath, null);
  assert.equal(result.input?.sshPort, null);
  assert.equal(normalizeCodexSshTransport(undefined), 'proxy');
  assert.equal(normalizeCodexSshTransport('unexpected'), 'proxy');
});

test('Host Provider switches round-trip and an explicit empty list is preserved', () => {
  const existing = hostFormDraft(
    host({ sshTarget: 'ubuntu@fixture.invalid', providers: ['agy', 'claude-code'] }),
  );
  assert.deepEqual(existing.providers, ['agy', 'claude-code']);
  assert.deepEqual(buildHostFormInput(existing).input?.providers, ['agy', 'claude-code']);

  const cleared = buildHostFormInput({ ...existing, providers: [] });
  assert.deepEqual(cleared.input?.providers, []);

  const ws = buildHostFormInput({
    ...existing,
    name: 'WS box',
    kind: 'ws',
    wsUrl: 'ws://127.0.0.1:8811',
  });
  assert.deepEqual(ws.input?.providers, []);
});

test('editing an SSH Host preserves known hosts and managed transport', () => {
  const draft = hostFormDraft(
    host({
      name: 'Managed box',
      sshTarget: 'ubuntu@fixture.invalid',
      sshPort: 2222,
      sshKeyPath: '/fixture/id_ed25519',
      sshKnownHostsPath: '/fixture/known_hosts',
      codexSshTransport: 'managed-websocket',
    }),
  );
  const result = buildHostFormInput(draft);

  assert.equal(result.error, null);
  assert.equal(result.input?.sshKnownHostsPath, '/fixture/known_hosts');
  assert.equal(result.input?.codexSshTransport, 'managed-websocket');
  assert.equal(result.input?.sshPort, 2222);
});

test('changing an SSH Host to another kind drops SSH-only fields', () => {
  const ssh = hostFormDraft(
    host({
      sshTarget: 'ubuntu@fixture.invalid',
      sshKnownHostsPath: '/fixture/known_hosts',
      codexSshTransport: 'managed-websocket',
    }),
  );
  const result = buildHostFormInput({
    ...ssh,
    kind: 'ws',
    wsUrl: 'ws://127.0.0.1:8811',
  });

  assert.equal(result.error, null);
  assert.equal(result.input?.kind, 'ws');
  assert.equal(result.input?.sshTarget, undefined);
  assert.equal(result.input?.sshKnownHostsPath, undefined);
  assert.equal(result.input?.codexSshTransport, undefined);
  assert.equal(result.input?.sshPort, undefined);
  assert.equal(result.input?.sshKeyPath, undefined);
  assert.equal(Object.hasOwn(result.input ?? {}, 'sshKnownHostsPath'), false);
  assert.equal(Object.hasOwn(result.input ?? {}, 'codexSshTransport'), false);
  assert.equal(Object.hasOwn(result.input ?? {}, 'sshPort'), false);
  assert.equal(Object.hasOwn(result.input ?? {}, 'sshKeyPath'), false);
});

test('non-SSH drafts do not leak SSH fields when built from scratch', () => {
  const local = buildHostFormInput({
    ...hostFormDraft(null),
    name: 'Local fixture',
    kind: 'local',
    sshKnownHostsPath: '/should-not-leak',
    codexSshTransport: 'managed-websocket',
  });

  assert.equal(local.error, null);
  assert.equal(local.input?.sshKnownHostsPath, undefined);
  assert.equal(local.input?.codexSshTransport, undefined);
  assert.equal(local.input?.sshPort, undefined);
  assert.equal(local.input?.sshKeyPath, undefined);
  assert.equal(Object.hasOwn(local.input ?? {}, 'sshKnownHostsPath'), false);
  assert.equal(Object.hasOwn(local.input ?? {}, 'codexSshTransport'), false);
});

test('clearing optional SSH fields sends explicit nulls', () => {
  const draft = hostFormDraft(
    host({
      sshTarget: 'ubuntu@fixture.invalid',
      sshPort: 2222,
      sshKeyPath: '/fixture/id_ed25519',
      sshKnownHostsPath: '/fixture/known_hosts',
    }),
  );
  const result = buildHostFormInput({
    ...draft,
    sshPort: '',
    sshKeyPath: '   ',
    sshKnownHostsPath: '',
  });

  assert.equal(result.error, null);
  assert.equal(result.input?.sshPort, null);
  assert.equal(result.input?.sshKeyPath, null);
  assert.equal(result.input?.sshKnownHostsPath, null);
});

test('form validation stays ahead of serialization', () => {
  const missingName = buildHostFormInput({
    ...hostFormDraft(null),
    kind: 'ssh',
    sshTarget: 'ubuntu@fixture.invalid',
  });
  assert.equal(missingName.input, null);
  assert.equal(missingName.error, 'Name is required');

  const badPort = buildHostFormInput({
    ...hostFormDraft(host()),
    name: 'Bad port',
    sshTarget: 'ubuntu@fixture.invalid',
    sshPort: '70000',
  });
  assert.equal(badPort.input, null);
  assert.equal(badPort.error, 'SSH port must be between 1 and 65535');
});

test('local Claude binary round-trips and trims, blank clears', () => {
  const draft = hostFormDraft(
    host({ kind: 'local', claudeBin: '/fixture/claude' }),
  );
  assert.equal(draft.claudeBin, '/fixture/claude');

  const unchanged = buildHostFormInput(draft);
  assert.equal(unchanged.error, null);
  assert.equal(unchanged.input?.claudeBin, '/fixture/claude');

  const trimmed = buildHostFormInput({ ...draft, claudeBin: '  /fixture/claude-next  ' });
  assert.equal(trimmed.error, null);
  assert.equal(trimmed.input?.claudeBin, '/fixture/claude-next');

  const cleared = buildHostFormInput({ ...draft, claudeBin: '   ' });
  assert.equal(cleared.error, null);
  assert.equal(cleared.input?.claudeBin, null);
});

test('invalid Claude binary never reaches serialization', () => {
  const draft = hostFormDraft(host({ kind: 'local' }));
  for (const value of ['/fixture/ba\u0000d', `/${'a'.repeat(1024)}`]) {
    const result = buildHostFormInput({ ...draft, claudeBin: value });
    assert.equal(result.input, null);
    assert.equal(result.error, 'Claude binary path is invalid');
  }
});

test('Claude binary is shared by local and SSH, omitted for other Host kinds', () => {
  const draft = {
    ...hostFormDraft(null),
    name: 'Non-local Claude',
    claudeBin: '/fixture/claude',
  };
  const ssh = buildHostFormInput({
    ...draft,
    kind: 'ssh',
    sshTarget: 'ubuntu@fixture.invalid',
  });
  assert.equal(ssh.error, null);
  assert.equal(ssh.input?.claudeBin, '/fixture/claude');

  const ws = buildHostFormInput({
    ...draft,
    kind: 'ws',
    wsUrl: 'ws://127.0.0.1:8811',
  });
  assert.equal(ws.error, null);
  assert.equal(Object.hasOwn(ws.input ?? {}, 'claudeBin'), false);
});

test('AGY binary round-trips and blank clears', () => {
  const draft = hostFormDraft(host({ kind: 'local', agyBin: '/fixture/agy' }));
  assert.equal(draft.agyBin, '/fixture/agy');

  const unchanged = buildHostFormInput(draft);
  assert.equal(unchanged.error, null);
  assert.equal(unchanged.input?.agyBin, '/fixture/agy');

  const trimmed = buildHostFormInput({ ...draft, agyBin: '  /fixture/agy-next  ' });
  assert.equal(trimmed.error, null);
  assert.equal(trimmed.input?.agyBin, '/fixture/agy-next');

  const cleared = buildHostFormInput({ ...draft, agyBin: '   ' });
  assert.equal(cleared.error, null);
  assert.equal(cleared.input?.agyBin, null);
});

test('invalid AGY binary never reaches serialization', () => {
  const draft = hostFormDraft(host({ kind: 'local' }));
  for (const value of ['/fixture/ba\u0000d', `/${'a'.repeat(1024)}`]) {
    const result = buildHostFormInput({ ...draft, agyBin: value });
    assert.equal(result.input, null);
    assert.equal(result.error, 'AGY binary path is invalid');
  }
});
