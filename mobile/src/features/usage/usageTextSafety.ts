const SECRET_TEXT =
  /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|master[_-]?key|encryption[_-]?key|client[_-]?key|app[_-]?key|ssh[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|token|password|passwd|passphrase|secret|cookie|cookies|set-cookie|authorization|credential|credentials|clientSecret|apiKey)\s*[:=]|\bBearer\s+\S+|\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{8,}|\bgithub_pat_[A-Za-z0-9_]{8,}|\bAKIA[0-9A-Z]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{8,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b)/i;
const DANGEROUS_SCHEME =
  /\b(?:mailto|file|data|javascript|blob|ftp|ftps|sftp|ssh|git\+ssh|http|https|ws|wss|tel|urn):/i;
const ANY_SCHEME_URL = /\b[A-Za-z][A-Za-z0-9+.-]*:\/\//i;
const PROTOCOL_RELATIVE = /\/\/[A-Za-z0-9._~%-]+/;
const AT_SIGN = /[@＠]/u;
const POSIX_ROOTS =
  'actions-runner|app|applications|apps|bin|boot|build|builds|code|data|dev|etc|github|home|lib|lib32|lib64|library|media|mnt|nix|opt|private|proc|project|projects|repo|repos|root|run|sbin|sdcard|share|snap|srv|storage|sys|system|tmp|users|usr|var|volumes|work|workspace|workspaces|www';
const POSIX_ABSOLUTE = new RegExp(`/(?:${POSIX_ROOTS})(?:[\\\\/]|$)`, 'i');
const WINDOWS_DRIVE = /\b[A-Za-z]:[\\/]/;
const WINDOWS_ROOT_RELATIVE = new RegExp(
  `\\\\+(?:${POSIX_ROOTS})(?:[\\\\/]|$)`,
  'i',
);
const DOUBLE_BACKSLASH = /\\\\/;
const TILDE_PATH = /~[A-Za-z0-9._-]*[\\/]/;
const CONTROL_OR_FORMAT = /[\p{C}\p{Zl}\p{Zp}]/u;

export function isUnsafeMobileUsageText(value: string): boolean {
  for (const text of [value, value.normalize('NFKC')]) {
    if (
      CONTROL_OR_FORMAT.test(text) ||
      SECRET_TEXT.test(text) ||
      DANGEROUS_SCHEME.test(text) ||
      ANY_SCHEME_URL.test(text) ||
      PROTOCOL_RELATIVE.test(text) ||
      AT_SIGN.test(text) ||
      POSIX_ABSOLUTE.test(text) ||
      WINDOWS_DRIVE.test(text) ||
      WINDOWS_ROOT_RELATIVE.test(text) ||
      DOUBLE_BACKSLASH.test(text) ||
      TILDE_PATH.test(text)
    ) {
      return true;
    }
  }
  return false;
}
