import type { HostProviderAuthMatrix, ProviderId } from '../../src/lib/api';

export function authMatrix(at = Date.now()): HostProviderAuthMatrix {
  const row = (provider: ProviderId, version: string) => ({
    provider,
    availability: 'available' as const,
    version,
    loginStatus: 'authenticated' as const,
    cachedAt: at - 5_000,
    expiresAt: at + 600_000,
    stale: false,
    errorKind: null,
  });
  return {
    generatedAt: at,
    groups: [
      {
        hostId: 'win',
        name: 'win',
        kind: 'local',
        providers: [
          row('codex', '0.172.0'),
          row('agy', '1.6.0'),
          row('claude-code', '2.1.138'),
        ],
      },
      {
        hostId: 'remote',
        name: 'remote',
        kind: 'ssh',
        providers: [
          row('codex', '0.172.0'),
          row('agy', '1.6.0'),
          row('claude-code', '2.1.138'),
        ],
      },
    ],
  };
}

export function failureAuthMatrix(at = Date.now()): HostProviderAuthMatrix {
  const matrix = authMatrix(at);
  const remote = matrix.groups.find((group) => group.hostId === 'remote')!;
  remote.providers = remote.providers.map((row) =>
    row.provider === 'claude-code'
      ? { ...row, availability: 'missing', version: null, loginStatus: null, errorKind: 'cli-missing' }
      : row.provider === 'agy'
        ? { ...row, availability: 'unsupported', version: null, loginStatus: null, errorKind: 'not-configured' }
        : row,
  );
  return matrix;
}
