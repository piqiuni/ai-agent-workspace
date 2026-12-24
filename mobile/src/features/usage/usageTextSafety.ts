const SECRET_TEXT =
  /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|master[_-]?key|encryption[_-]?key|client[_-]?key|app[_-]?key|ssh[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|token|password|passwd|passphrase|secret|cookie|cookies|set-cookie|authorization|credential|credentials|clientSecret|apiKey)\s*[:=]|\bBearer\s+\S+|\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{8,}|\bgithub_pat_[A-Za-z0-9_]{8,}|\bAKIA[0-9A-Z]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{8,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b|\bAIza[0-9A-Za-z_-]{16,}|\bgsk_[0-9A-Za-z]{16,}|\bxai-[0-9A-Za-z]{16,}|\b(?:ASIA|ABIA|ACCA)[0-9A-Z]{16}\b|\b(?:glpat-[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{16,}))/i;
// Positive allowlist for free-text display fields. Keep this list and the
// server mobile/usage/projection.ts implementation in lockstep.
const CONTROL_OR_FORMAT = /[\p{C}\p{Zl}\p{Zp}]/u;
const ALLOWED_MOBILE_TEXT = /^[\p{L}\p{M}\p{N} ._+\-,&'()/]*$/u;
const SAFE_PATH_SEGMENT = /^[\p{L}\p{M}\p{N}._+-]+$/u;
const RESERVED_PATH_ROOTS = new Set([
  'actions-runner', 'app', 'applications', 'apps', 'bin', 'boot', 'build', 'builds',
  'code', 'data', 'dev', 'etc', 'github', 'home', 'lib', 'lib32', 'lib64', 'library',
  'media', 'mnt', 'nix', 'opt', 'private', 'proc', 'project', 'projects', 'repo',
  'repos', 'root', 'run', 'sbin', 'sdcard', 'share', 'snap', 'srv', 'storage', 'sys',
  'system', 'tmp', 'user', 'users', 'usr', 'var', 'volumes', 'windows', 'work',
  'workspace', 'workspaces', 'www',
]);
const IPV4_LITERAL =
  /(?:^|[^0-9])(?:(?:0[xX][0-9a-fA-F]+|[0-9]+)\.){3}(?:0[xX][0-9a-fA-F]+|[0-9]+)(?:$|[^0-9])/;

function hasLocalhostLabel(text: string): boolean {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).includes('localhost');
}

function hasUnsafePathStructure(text: string): boolean {
  if (!text.includes('/')) return false;
  if (text.startsWith('/') || text.endsWith('/') || text.includes('//')) return true;
  for (const segment of text.split('/')) {
    if (
      segment.length === 0 ||
      segment.startsWith('.') ||
      !SAFE_PATH_SEGMENT.test(segment) ||
      RESERVED_PATH_ROOTS.has(segment.toLowerCase())
    ) {
      return true;
    }
  }
  return false;
}

export function parseSafeMobileUsageText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  if (CONTROL_OR_FORMAT.test(value)) return null;
  const normalized = value.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (normalized.length === 0 || normalized.length > max) return null;
  if (
    !ALLOWED_MOBILE_TEXT.test(normalized) ||
    /(?:^|\s)\.{1,2}(?:\s|$)/.test(normalized) ||
    SECRET_TEXT.test(normalized) ||
    hasUnsafePathStructure(normalized) ||
    hasLocalhostLabel(normalized) ||
    IPV4_LITERAL.test(normalized)
  ) {
    return null;
  }
  return normalized;
}

export function isUnsafeMobileUsageText(value: string): boolean {
  return parseSafeMobileUsageText(value, 1024) === null;
}
