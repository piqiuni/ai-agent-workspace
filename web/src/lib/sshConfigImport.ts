import type { HostInput, SshConfigCandidate } from './api';

const SSH_WILDCARD_PATTERN = /[*?[\]!]/;

export function isWildcardSshAlias(alias: string): boolean {
  return SSH_WILDCARD_PATTERN.test(alias);
}

/**
 * The API already drops wildcard Host blocks, but the UI repeats the check so
 * an older Gateway or a malformed response can never auto-select a pattern.
 */
export function importableSshCandidates(
  candidates: readonly SshConfigCandidate[],
): SshConfigCandidate[] {
  return candidates.filter(
    (candidate) =>
      candidate.alias.trim() !== '' &&
      candidate.target.trim() !== '' &&
      !isWildcardSshAlias(candidate.alias),
  );
}

export function defaultSshImportSelection(
  candidates: readonly SshConfigCandidate[],
): string[] {
  return importableSshCandidates(candidates).map((candidate) => candidate.alias);
}

export function toggleSshImportSelection(
  selected: readonly string[],
  alias: string,
): string[] {
  return selected.includes(alias)
    ? selected.filter((entry) => entry !== alias)
    : [...selected, alias];
}

/**
 * The only fields an import is allowed to invent. Providers and known_hosts
 * stay unset so the existing detection and SSH defaults apply.
 */
export function sshHostInputFromCandidate(candidate: SshConfigCandidate): HostInput {
  const input: HostInput = {
    name: candidate.alias,
    kind: 'ssh',
    sshTarget: candidate.target,
  };
  if (candidate.identityFile) input.sshKeyPath = candidate.identityFile;
  if (candidate.port && candidate.port !== 22) input.sshPort = candidate.port;
  return input;
}

export function selectedSshHostInputs(
  candidates: readonly SshConfigCandidate[],
  selected: readonly string[],
): HostInput[] {
  const allowed = new Set(selected);
  return importableSshCandidates(candidates)
    .filter((candidate) => allowed.has(candidate.alias))
    .map(sshHostInputFromCandidate);
}
