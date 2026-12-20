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

export interface ProjectedArtifactPath {
  readonly displayPath: string;
  readonly relativePath: string | null;
  readonly redacted: boolean;
  readonly invalid: boolean;
}

function stripHiddenControlSequences(value: string): string {
  return value.replace(ANSI_PATTERN, '').replace(CONTROL_PATTERN, '');
}

function isAbsoluteLike(value: string): boolean {
  return (
    /^[A-Za-z]:/.test(value) ||
    /^[\\/]/.test(value) ||
    /^~(?:[\\/]|$)/.test(value) ||
    URI_SCHEME.test(value)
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

export function sanitizeRelativeArtifactPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length < 1 || value.length > 4_096) return null;
  if (
    value !== value.trim() ||
    UNSAFE_CONTROL.test(value) ||
    ENCODED_PATH_MARKER.test(value)
  ) {
    return null;
  }
  const clean = stripHiddenControlSequences(value);
  if (!clean || isAbsoluteLike(clean)) return null;
  const normalized = clean.replace(/\\/g, '/');
  if (
    normalized.startsWith('/') ||
    normalized.endsWith('/') ||
    normalized.includes('//')
  ) {
    return null;
  }
  return validateRelativeSegments(normalized.split('/'));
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
  if (homeIndex >= 0 && homeIndex + 1 < parts.length) {
    parts = parts.slice(homeIndex + 2);
  }

  parts = parts.map((part) => stripHiddenControlSequences(part)).filter(Boolean);
  if (parts.length === 0) return '[hidden path]';
  if (parts.some((part) => SENSITIVE_SEGMENT.test(part))) return '[redacted path]';

  const tail = parts.slice(-2).map((part) =>
    part.length > 80 ? `${part.slice(0, 77)}...` : part,
  );
  return `.../${tail.join('/')}`;
}

export function projectArtifactPath(value: unknown): ProjectedArtifactPath {
  const relativePath = sanitizeRelativeArtifactPath(value);
  if (relativePath) {
    return Object.freeze({
      displayPath: relativePath,
      relativePath,
      redacted: false,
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

export function hasAbsolutePathMarker(value: string): boolean {
  return (
    /(?:^|[\s"'=(])(?:[A-Za-z]:[\\/]|\\\\|\/(?:home|users|root|tmp|etc|var)\/|~(?:[\\/]|$)|file:)/i.test(
      value,
    ) ||
    /\/[A-Za-z]:\//.test(value) ||
    /\\Users\\/i.test(value)
  );
}
