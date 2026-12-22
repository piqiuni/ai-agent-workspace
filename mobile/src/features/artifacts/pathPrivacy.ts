const MAX_RELATIVE_PATH_CHARACTERS = 512;
const MAX_SEGMENTS = 32;
const MAX_SEGMENT_CHARACTERS = 160;

const ANSI_PATTERN = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g;
const UNSAFE_CONTROL = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const WINDOWS_FORBIDDEN_SEGMENT = /[:*?"<>|]/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const SENSITIVE_SEGMENT = /^(?:\.ssh|\.aws|\.gnupg|\.config|\.env(?:\..*)?|\.(?:bash|zsh)_history|\.git-credentials|\.npmrc|\.netrc|\.pgpass|\.my\.cnf|id_(?:rsa|dsa|ecdsa|ed25519)|credentials(?:\.[a-z0-9]+)?|secrets?\.(?:json|ya?ml|txt)|known_hosts|.*\.(?:pem|key|p12|pfx|kdbx|ovpn))$/i;
const ENCODED_PATH_MARKER = /%(?:2e|2f|5c)/i;
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const METADATA_PATH_DELIMITER = /[\s"'`=()[\]{},;:<>?!#|]+/;
const POSIX_ABSOLUTE_PATH_ROOT_LIST = [
  'app',
  'applications',
  'bin',
  'boot',
  'data',
  'dev',
  'etc',
  'home',
  'lib',
  'lib32',
  'lib64',
  'libx32',
  'library',
  'media',
  'mnt',
  'nix',
  'opt',
  'private',
  'proc',
  'projects',
  'root',
  'run',
  'sbin',
  'snap',
  'srv',
  'sys',
  'system',
  'tmp',
  'usr',
  'users',
  'var',
  'volumes',
  'workspace',
  'workspaces',
];
const POSIX_ABSOLUTE_PATH_ROOTS = POSIX_ABSOLUTE_PATH_ROOT_LIST.join('|');
const POSIX_ABSOLUTE_PATH_ROOT_SET = new Set(POSIX_ABSOLUTE_PATH_ROOT_LIST);
const POSIX_ABSOLUTE_PATH_MARKER = new RegExp(
  String.raw`(?:^|[\s"'=(:\[{,;])(?:[ab]//|/+(?:${POSIX_ABSOLUTE_PATH_ROOTS})/)`,
  'i',
);
const POSIX_ABSOLUTE_ROOT_MARKER = new RegExp(
  String.raw`(?:^|[\s"'=(:\[{,;])/+(?:${POSIX_ABSOLUTE_PATH_ROOTS})(?=$|[\s"',;)\]}])`,
  'i',
);
const LITERAL_DEV_NULL_REFERENCE =
  /(^|[\s"'=(:\[{,;])\/dev\/null(?=$|[\s"',;)\]}])/g;

type RelativeArtifactPathClassification =
  | { readonly kind: 'valid'; readonly path: string }
  | { readonly kind: 'sensitive' }
  | { readonly kind: 'invalid' };

export interface ProjectedArtifactPath {
  readonly displayPath: string;
  readonly relativePath: string | null;
  readonly redacted: boolean;
  readonly invalid: boolean;
}

export function stripHiddenControlSequences(value: string): string {
  return value.replace(ANSI_PATTERN, '').replace(CONTROL_PATTERN, '');
}

function isSensitiveSegment(segment: string): boolean {
  return SENSITIVE_SEGMENT.test(segment);
}

function isAbsoluteLike(value: string): boolean {
  return (
    /^[A-Za-z]:/.test(value) ||
    /^[\\/]/.test(value) ||
    /^~(?:[\\/]|$)/.test(value) ||
    URI_SCHEME.test(value)
  );
}

function stripNonFileUrls(value: string): string {
  return value.replace(
    /\b[A-Za-z][A-Za-z0-9+.-]+:\/\/[^\s"'<>]+/g,
    (candidate) => (/^file:\/\//i.test(candidate) ? candidate : ' '),
  );
}

function validateRelativeSegments(segments: readonly string[]): string | null {
  if (segments.length < 1 || segments.length > MAX_SEGMENTS) return null;
  for (const segment of segments) {
    if (
      segment.length < 1 ||
      segment.length > MAX_SEGMENT_CHARACTERS ||
      segment !== segment.trim() ||
      segment === '.' ||
      segment === '..' ||
      segment.endsWith('.') ||
      segment.endsWith(' ') ||
      WINDOWS_FORBIDDEN_SEGMENT.test(segment) ||
      WINDOWS_RESERVED_NAME.test(segment)
    ) {
      return null;
    }
  }
  const normalized = segments.join('/');
  return normalized.length <= MAX_RELATIVE_PATH_CHARACTERS ? normalized : null;
}

function classifyRelativeArtifactPath(
  value: unknown,
): RelativeArtifactPathClassification {
  if (typeof value !== 'string' || value.length < 1 || value.length > 4_096) {
    return { kind: 'invalid' };
  }
  if (
    value !== value.trim() ||
    UNSAFE_CONTROL.test(value) ||
    ENCODED_PATH_MARKER.test(value)
  ) {
    return { kind: 'invalid' };
  }
  const clean = stripHiddenControlSequences(value);
  if (!clean || isAbsoluteLike(clean)) return { kind: 'invalid' };
  const normalized = clean.replace(/\\/g, '/');
  if (
    normalized.startsWith('/') ||
    normalized.endsWith('/') ||
    normalized.includes('//')
  ) {
    return { kind: 'invalid' };
  }
  const segments = normalized.split('/');
  const relativePath = validateRelativeSegments(segments);
  if (!relativePath) return { kind: 'invalid' };
  if (segments.some(isSensitiveSegment)) return { kind: 'sensitive' };
  return { kind: 'valid', path: relativePath };
}

export function sanitizeRelativeArtifactPath(value: unknown): string | null {
  const classified = classifyRelativeArtifactPath(value);
  return classified.kind === 'valid' ? classified.path : null;
}

function maskAbsolutePath(value: string): string {
  let clean = stripHiddenControlSequences(value);
  if (!clean || ENCODED_PATH_MARKER.test(clean)) return '[hidden path]';

  let pathPart = /^\\\\[?.]\\/.test(clean) ? clean.slice(4) : clean;
  const hadUncPrefix =
    !URI_SCHEME.test(pathPart) &&
    (/^\\\\/.test(pathPart) || /^\/\//.test(pathPart));
  if (URI_SCHEME.test(pathPart) && !/^[A-Za-z]:/.test(pathPart)) {
    try {
      pathPart = new URL(pathPart).pathname;
    } catch {
      pathPart = pathPart.replace(URI_SCHEME, '');
    }
  }

  let parts = pathPart
    .split(/[?#]/, 1)[0]!
    .replace(/\\/g, '/')
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => !/^[A-Za-z]:$/.test(part) && part !== '.' && part !== '..');

  if (hadUncPrefix && parts.length >= 2) parts = parts.slice(2);

  const homeIndex = parts.findIndex((part) =>
    /^(?:users|home|documents and settings)$/i.test(part),
  );
  const strippedHomePrefix = homeIndex >= 0 && homeIndex + 1 < parts.length;
  if (strippedHomePrefix) {
    parts = parts.slice(homeIndex + 2);
  } else {
    if (parts[0] === '~') parts = parts.slice(1);
    if (
      parts.length > 0 &&
      POSIX_ABSOLUTE_PATH_ROOT_SET.has(parts[0]!.toLowerCase())
    ) {
      parts = parts.slice(1);
    }
  }

  parts = parts.map((part) => stripHiddenControlSequences(part)).filter(Boolean);
  if (parts.length === 0) return '[hidden path]';
  if (parts.some(isSensitiveSegment)) return '[redacted path]';

  const tail = parts.slice(-2).map((part) =>
    part.length > 80 ? `${part.slice(0, 77)}...` : part,
  );
  return `.../${tail.join('/')}`;
}

export function projectArtifactPath(value: unknown): ProjectedArtifactPath {
  const relative = classifyRelativeArtifactPath(value);
  if (relative.kind === 'valid') {
    return Object.freeze({
      displayPath: relative.path,
      relativePath: relative.path,
      redacted: false,
      invalid: false,
    });
  }
  if (relative.kind === 'sensitive') {
    return Object.freeze({
      displayPath: '[redacted path]',
      relativePath: null,
      redacted: true,
      invalid: false,
    });
  }
  if (typeof value !== 'string') {
    return Object.freeze({
      displayPath: '[hidden path]',
      relativePath: null,
      redacted: true,
      invalid: true,
    });
  }
  const clean = stripHiddenControlSequences(value);
  if (!clean || clean !== value.trim()) {
    return Object.freeze({
      displayPath: '[hidden path]',
      relativePath: null,
      redacted: true,
      invalid: true,
    });
  }
  if (isAbsoluteLike(clean)) {
    return Object.freeze({
      displayPath: maskAbsolutePath(value),
      relativePath: null,
      redacted: true,
      invalid: false,
    });
  }
  return Object.freeze({
    displayPath: '[hidden path]',
    relativePath: null,
    redacted: true,
    invalid: true,
  });
}

export function redactArtifactPath(value: unknown): string {
  return projectArtifactPath(value).displayPath;
}

export function containsSensitiveArtifactPathSegment(value: string): boolean {
  const clean = stripHiddenControlSequences(value);
  if (!clean) return false;
  if (ENCODED_PATH_MARKER.test(clean)) return true;
  for (const token of clean.split(METADATA_PATH_DELIMITER)) {
    if (!token) continue;
    const candidate = token.replace(/^[ab]\//i, '');
    for (const segment of candidate.split(/[\\/]+/)) {
      if (segment && isSensitiveSegment(segment)) return true;
    }
  }
  return false;
}

export function hasAbsolutePathMarker(value: string): boolean {
  const clean = stripNonFileUrls(stripHiddenControlSequences(value)).replace(
    LITERAL_DEV_NULL_REFERENCE,
    '$1',
  );
  return (
    POSIX_ABSOLUTE_PATH_MARKER.test(clean) ||
    POSIX_ABSOLUTE_ROOT_MARKER.test(clean) ||
    /(?:^|[\s"'=(:\[{,;])(?:[A-Za-z]:[\\/]|\\\\|~(?:[\\/]|$)|file:)/i.test(
      clean,
    ) ||
    /\/[A-Za-z]:\//.test(clean) ||
    /\\Users\\/i.test(clean)
  );
}
