import assert from 'node:assert/strict';
import test from 'node:test';

import type { SshConfigCandidate } from '../src/lib/api';
import {
  defaultSshImportSelection,
  importableSshCandidates,
  selectedSshHostInputs,
  sshHostInputFromCandidate,
  toggleSshImportSelection,
} from '../src/lib/sshConfigImport';

function candidate(overrides: Partial<SshConfigCandidate> = {}): SshConfigCandidate {
  return {
    alias: 'web',
    aliases: ['web'],
    target: 'deploy@10.0.0.5',
    hostName: '10.0.0.5',
    user: 'deploy',
    port: 2222,
    identityFile: '/fixture/id_ed25519',
    ...overrides,
  };
}

test('SSH import defaults to plain aliases and never selects wildcard patterns', () => {
  const candidates = [
    candidate(),
    candidate({ alias: '*', target: 'wild.example', aliases: ['*'] }),
    candidate({ alias: 'db', target: 'db.internal', port: 22, identityFile: null }),
  ];

  assert.deepEqual(defaultSshImportSelection(candidates), ['web', 'db']);
  assert.deepEqual(
    importableSshCandidates(candidates).map((entry) => entry.alias),
    ['web', 'db'],
  );
});

test('selection can be toggled explicitly and maps only the chosen aliases', () => {
  const candidates = [
    candidate(),
    candidate({ alias: 'db', target: 'db.internal', port: 22, identityFile: null }),
  ];
  let selected = defaultSshImportSelection(candidates);
  selected = toggleSshImportSelection(selected, 'web');
  assert.deepEqual(selected, ['db']);
  selected = toggleSshImportSelection(selected, 'web');
  assert.deepEqual(selected, ['db', 'web']);

  assert.deepEqual(selectedSshHostInputs(candidates, ['web']), [
    {
      name: 'web',
      kind: 'ssh',
      sshTarget: 'deploy@10.0.0.5',
      sshKeyPath: '/fixture/id_ed25519',
      sshPort: 2222,
    },
  ]);
});

test('imported HostInput omits default port, absent key and guessed fields', () => {
  const input = sshHostInputFromCandidate(
    candidate({
      alias: 'db',
      target: 'db.internal',
      port: 22,
      identityFile: null,
    }),
  );

  assert.deepEqual(input, {
    name: 'db',
    kind: 'ssh',
    sshTarget: 'db.internal',
  });
  assert.equal('sshPort' in input, false);
  assert.equal('sshKeyPath' in input, false);
  assert.equal('sshKnownHostsPath' in input, false);
  assert.equal('providers' in input, false);
  assert.equal('enabled' in input, false);
});
