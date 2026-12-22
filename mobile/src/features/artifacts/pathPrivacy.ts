const MAX_RELATIVE_PATH_CHARACTERS = 512;
const MAX_SEGMENTS = 32;
const MAX_SEGMENT_CHARACTERS = 160;

const ANSI_PATTERN = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g;
const UNSAFE_CONTROL = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const WINDOWS_FORBIDDEN_SEGMENT = /[:*?"<>|]/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const SENSITIVE_SEGMENT = /^(?:\.ssh|\.aws|\.gnupg|\.config|\.env(?:\..*)?|\.(?:bash|zsh)_history|\.git-credentials|\.npmrc|\.netrc|\.pgpass|\.my\.cnf|id_(?:rsa|dsa|ecdsa|ed25519)|credentials(?:\.[a-z0-9]+)?|secrets?\.(?:json|ya?ml|txt)|known_hosts|.*\.(?:pem|key|p12|pfx|kdbx|ovpn))$/i;
const ENCODED_PATH_BOUNDARY_MARKER = /(?:^|[\\/])%(?:2e|2f|5c)/i;
const ENCODED_PATH_SEPARATOR_MARKER = /%(?:2f|5c)/i;
const ENCODED_PATH_ESCAPE = /%(2e|2f|5c)/gi;
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const METADATA_PATH_DELIMITER = /[\s"'`=()[\]{},;:<>?!#|]+/;
const PATH_BOUNDARY = /[\s\p{P}\p{S}]/u;
const PATH_CONTENT_TERMINATOR =
  /[\s"'`)\]}>.,;:!\u3002\uFF0C\u3001\uFF1B\uFF1A\uFF01\uFF1F\uFF09\u3011\u300D\u300F\u300B\u3009\u201D\u2019]/u;
const SENTENCE_PUNCTUATION =
  /[\s"'`)\]}>.,;:!?\u3002\uFF0C\u3001\uFF1B\uFF1A\uFF01\uFF1F\uFF09\u3011\u300D\u300F\u300B\u3009\u201D\u2019\u2026\u2014\u2013]/u;
const DEV_NULL = '/dev/null';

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

function codePointAtIndex(value: string, index: number): string {
  const point = value.codePointAt(index);
  return point === undefined ? '' : String.fromCodePoint(point);
}

function codePointBefore(value: string, index: number): string {
  if (index <= 0) return '';
  let start = index - 1;
  const low = value.charCodeAt(start);
  if (low >= 0xdc00 && low <= 0xdfff && start > 0) {
    const high = value.charCodeAt(start - 1);
    if (high >= 0xd800 && high <= 0xdbff) start -= 1;
  }
  return codePointAtIndex(value, start);
}

function isPathBoundaryBefore(value: string, index: number): boolean {
  if (index <= 0) return true;
  const previous = codePointBefore(value, index);
  if (previous === '_') return false;
  if (previous === '.') {
    let runStart = index - 1;
    while (runStart > 0 && value[runStart - 1] === '.') runStart -= 1;
    if (runStart === 0) return false;
    const beforeRun = codePointBefore(value, runStart);
    return !PATH_BOUNDARY.test(beforeRun);
  }
  return PATH_BOUNDARY.test(previous);
}

function isPathContentStart(value: string, index: number): boolean {
  if (index >= value.length) return false;
  return !PATH_CONTENT_TERMINATOR.test(codePointAtIndex(value, index));
}

function decodeEncodedPathEscapes(value: string): string {
  return value.replace(ENCODED_PATH_ESCAPE, (_match, hex: string) => {
    const normalized = hex.toLowerCase();
    if (normalized === '2e') return '.';
    if (normalized === '2f') return '/';
    return '\\';
  });
}

function hasEncodedPathMarker(value: string): boolean {
  if (ENCODED_PATH_BOUNDARY_MARKER.test(value)) return true;
  if (/[\\/]/.test(value) && ENCODED_PATH_SEPARATOR_MARKER.test(value)) return true;
  const decoded = decodeEncodedPathEscapes(value);
  return (
    decoded !== value &&
    decoded.split(/[\\/]+/).some((segment) => segment === '.' || segment === '..')
  );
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

function isLiteralDevNullTerminator(value: string, index: number): boolean {
  if (index >= value.length) return true;
  const next = value[index]!;
  if (/[A-Za-z0-9_/\\~%$]/.test(next)) return false;
  if (next === '.') {
    let cursor = index;
    while (value[cursor] === '.') cursor += 1;
    if (cursor >= value.length) return true;
    return SENTENCE_PUNCTUATION.test(codePointAtIndex(value, cursor));
  }
  if (next === '-') {
    if (index + 1 >= value.length) return true;
    return SENTENCE_PUNCTUATION.test(codePointAtIndex(value, index + 1));
  }
  return SENTENCE_PUNCTUATION.test(codePointAtIndex(value, index));
}

function isWindowsDrivePrefixBefore(value: string, index: number): boolean {
  if (index < 2 || value[index - 1] !== ':') return false;
  const driveIndex = index - 2;
  if (!/[A-Za-z]/.test(value[driveIndex]!)) return false;
  return driveIndex === 0 || isPathBoundaryBefore(value, driveIndex);
}

function isStandaloneLiteralDevNull(value: string, index: number): boolean {
  if (index > 0) {
    const previous = codePointBefore(value, index);
    if (
      previous === '/' ||
      previous === '\\' ||
      previous === '~' ||
      previous === '$' ||
      !isPathBoundaryBefore(value, index) ||
      isWindowsDrivePrefixBefore(value, index)
    ) {
      return false;
    }
  }
  return isLiteralDevNullTerminator(value, index + DEV_NULL.length);
}

function neutralizeLiteralDevNull(value: string): string {
  let cursor = 0;
  let result = '';
  while (cursor < value.length) {
    const found = value.indexOf(DEV_NULL, cursor);
    if (found < 0) return result + value.slice(cursor);
    if (isStandaloneLiteralDevNull(value, found)) {
      result += value.slice(cursor, found) + ' '.repeat(DEV_NULL.length);
      cursor = found + DEV_NULL.length;
    } else {
      result += value.slice(cursor, found + 1);
      cursor = found + 1;
    }
  }
  return result;
}

function looksLikePosixAbsolute(value: string, index: number): boolean {
  let cursor = index;
  while (
    cursor < value.length &&
    (value[cursor] === '/' || value[cursor] === '\\')
  ) {
    cursor += 1;
  }
  return isPathContentStart(value, cursor);
}

function looksLikeBackslashAbsolute(value: string, index: number): boolean {
  let cursor = index;
  let separators = 0;
  while (
    cursor < value.length &&
    (value[cursor] === '\\' || value[cursor] === '/')
  ) {
    cursor += 1;
    separators += 1;
  }
  if (!isPathContentStart(value, cursor)) return false;
  if (separators >= 2) return true;
  const remainder = value.slice(cursor);
  return /[\\/]/.test(remainder) || /\.[^\\/\s.]+/.test(remainder);
}

function hasLeadingAbsolutePath(value: string): boolean {
  for (let index = 0; index < value.length; ) {
    const char = codePointAtIndex(value, index);
    if (char === '/') {
      if (isPathBoundaryBefore(value, index) && looksLikePosixAbsolute(value, index)) {
        return true;
      }
    } else if (char === '\\') {
      if (
        isPathBoundaryBefore(value, index) &&
        looksLikeBackslashAbsolute(value, index)
      ) {
        return true;
      }
    } else if (char === '~') {
      if (isPathBoundaryBefore(value, index)) {
        const next = value[index + 1];
        if (next === undefined || next === '/' || next === '\\') return true;
      }
    } else if (/[A-Za-z]/.test(char) && isPathBoundaryBefore(value, index)) {
      const next = value[index + 1];
      const afterNext = value[index + 2];
      if (next === ':' && (afterNext === '/' || afterNext === '\\')) return true;
      if (value.slice(index, index + 5).toLowerCase() === 'file:') return true;
    }
    index += char.length;
  }
  return false;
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
    UNSAFE_CONTROL.test(value)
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
  if (hasEncodedPathMarker(normalized)) return { kind: 'invalid' };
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
  if (!clean || hasEncodedPathMarker(clean)) return '[hidden path]';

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
  const posixRooted =
    !hadUncPrefix &&
    pathPart.startsWith('/') &&
    !/^\/+[A-Za-z]:[\\/]/.test(pathPart);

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
  } else if (parts[0] === '~') {
    parts = parts.slice(1);
  } else if (posixRooted && parts.length > 0) {
    parts = parts.slice(1);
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
  for (const token of clean.split(METADATA_PATH_DELIMITER)) {
    if (!token) continue;
    const candidate = token.replace(/^[ab]\//i, '');
    if (hasEncodedPathMarker(candidate)) return true;
    for (const segment of candidate.split(/[\\/]+/)) {
      if (segment && isSensitiveSegment(segment)) return true;
    }
  }
  return false;
}

export function hasAbsolutePathMarker(value: string): boolean {
  const clean = stripNonFileUrls(stripHiddenControlSequences(value));
  return hasLeadingAbsolutePath(neutralizeLiteralDevNull(clean));
}
