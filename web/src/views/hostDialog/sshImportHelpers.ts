import type { SshConfigCandidate } from '../../lib/api';
import type { HostSshExtras } from '../../lib/prefs';

export function filterSshCandidates(
  candidates: readonly SshConfigCandidate[],
  query: string,
): SshConfigCandidate[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...candidates];
  return candidates.filter((candidate) => {
    const haystack = [
      candidate.alias,
      ...candidate.aliases,
      candidate.target,
      candidate.hostName ?? '',
      candidate.user ?? '',
      candidate.port ? String(candidate.port) : '',
      candidate.identityFile ?? '',
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(needle);
  });
}

export function selectAllVisibleSshAliases(
  selected: readonly string[],
  visible: readonly SshConfigCandidate[],
): string[] {
  const next = new Set(selected);
  for (const candidate of visible) next.add(candidate.alias);
  return [...next];
}

export function deselectAllVisibleSshAliases(
  selected: readonly string[],
  visible: readonly SshConfigCandidate[],
): string[] {
  const hidden = new Set(visible.map((candidate) => candidate.alias));
  return selected.filter((alias) => !hidden.has(alias));
}

export function invertVisibleSshAliases(
  selected: readonly string[],
  visible: readonly SshConfigCandidate[],
): string[] {
  const next = new Set(selected);
  for (const candidate of visible) {
    if (next.has(candidate.alias)) next.delete(candidate.alias);
    else next.add(candidate.alias);
  }
  return [...next];
}

export function parseSshTarget(target: string): { user: string; hostName: string } {
  const trimmed = target.trim();
  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0) {
    return { user: '', hostName: trimmed };
  }
  return {
    user: trimmed.slice(0, atIndex),
    hostName: trimmed.slice(atIndex + 1),
  };
}

export function composeSshTarget(user: string, hostName: string): string {
  const cleanUser = user.trim();
  const cleanHost = hostName.trim();
  if (!cleanHost) return cleanUser ? `${cleanUser}@` : '';
  return cleanUser ? `${cleanUser}@${cleanHost}` : cleanHost;
}

export function buildSshConfigSnippet({
  alias,
  sshTarget,
  sshPort,
  sshKeyPath,
  sshKnownHostsPath,
  extras,
}: {
  alias: string;
  sshTarget: string;
  sshPort: string;
  sshKeyPath: string;
  sshKnownHostsPath: string;
  extras: HostSshExtras;
}): string {
  const parsed = parseSshTarget(sshTarget);
  const hostAlias = (alias.trim() || parsed.hostName || 'my-host').replace(/\s+/g, '-');
  const lines = [`Host ${hostAlias}`];
  if (parsed.hostName) lines.push(`  HostName ${parsed.hostName}`);
  if (parsed.user) lines.push(`  User ${parsed.user}`);
  if (sshPort.trim()) lines.push(`  Port ${sshPort.trim()}`);
  if (sshKeyPath.trim()) lines.push(`  IdentityFile ${sshKeyPath.trim()}`);
  if (sshKnownHostsPath.trim()) lines.push(`  UserKnownHostsFile ${sshKnownHostsPath.trim()}`);
  if (extras.proxyJump.trim()) lines.push(`  ProxyJump ${extras.proxyJump.trim()}`);
  if (extras.forwardAgent) lines.push('  ForwardAgent yes');
  if (extras.connectTimeout.trim()) lines.push(`  ConnectTimeout ${extras.connectTimeout.trim()}`);
  if (extras.serverAliveInterval.trim()) {
    lines.push(`  ServerAliveInterval ${extras.serverAliveInterval.trim()}`);
  }
  if (extras.strictHostKeyChecking) {
    lines.push(`  StrictHostKeyChecking ${extras.strictHostKeyChecking}`);
  }
  return lines.join('\n');
}
