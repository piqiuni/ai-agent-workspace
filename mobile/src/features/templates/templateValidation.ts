import {
  MOBILE_TEMPLATE_PROVIDERS,
  type MobilePromptTemplate,
  type MobileTemplateProvider,
} from './types';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi;
const PRIVATE_KEY_MARKER =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|-----END [A-Z0-9 ]*PRIVATE KEY-----/gi;
const COOKIE_HEADER =
  /\b(?:cookie|set-cookie|authorization)[ \t]*:(?![ \t]*(?:[|>]|(?:(?:&[^ \t]+|!<[^>]+>|![^ \t]+)[ \t]*)+[|>]))[^\n]+/gi;
const CREDENTIAL_KEY_SOURCE =
  '[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|master[_-]?key|encryption[_-]?key|client[_-]?key|app[_-]?key|ssh[_-]?key|access[_-]?token|auth[_-]?token|token|password|passwd|passphrase|secret|cookie|cookies|authorization|credential|credentials)';
const CREDENTIAL_KEY_NAME = new RegExp(`^${CREDENTIAL_KEY_SOURCE}$`, 'i');
const QUOTED_CREDENTIAL_ASSIGNMENT = new RegExp(
  `(["'])(${CREDENTIAL_KEY_SOURCE})\\1(\\s*[:=]\\s*)(["'])((?:\\\\.|(?!\\4)[^\\\\\\r\\n])+)\\4`,
  'gi',
);
const QUOTED_CREDENTIAL_VALUE_ASSIGNMENT = new RegExp(
  `\\b(${CREDENTIAL_KEY_SOURCE})(\\s*[:=]\\s*)(["'])((?:\\\\.|(?!\\3)[^\\\\\\r\\n])+)\\3`,
  'gi',
);
const QUOTED_CREDENTIAL_KEY_ASSIGNMENT = new RegExp(
  `(["'])(${CREDENTIAL_KEY_SOURCE})\\1(\\s*[:=]\\s*)(?![\\[\\{"'|>])(?![ \\t]*(?:(?:&[^ \\t]+|!<[^>]+>|![^ \\t]+)[ \\t]*)+[|>])([^\\s,;}\\]]+)`,
  'gi',
);
const CREDENTIAL_ASSIGNMENT = new RegExp(
  `\\b(${CREDENTIAL_KEY_SOURCE})(\\s*[:=]\\s*)(?![\\[\\{"'|>])(?![ \\t]*(?:(?:&[^ \\t]+|!<[^>]+>|![^ \\t]+)[ \\t]*)+[|>])([^\\s,;}\\]]+)`,
  'gi',
);
const JSON_STRING_TOKEN = /"(?:\\.|[^"\\\r\n])*"/g;
const JSON_ESCAPE_TRIGGER = /(?:\\+u[0-9a-fA-F]{4}|\\+\/|\\+")/;
const SESSION_COOKIE = /\b(?:ch_session|sessionid|session_id)=[^\s]+/gi;
const BEARER_VALUE = /\bBearer\s+[^\s]+/gi;
const KNOWN_TOKENS = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/gi,
  /\bgh[pousr]_[A-Za-z0-9]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
] as const;
const FILE_URI = /\bfile:\/\/[^\r\n"'`<>]+/gi;
const WINDOWS_ABSOLUTE = /\b[A-Za-z]:[\\/][^\r\n"'`<>|]*/g;
const UNC_ABSOLUTE = /\\\\[^\r\n"'`<>|]+/g;
const POSIX_ABSOLUTE_ROOTS = new Set([
  'actions-runner',
  'app',
  'applications',
  'apps',
  'bin',
  'boot',
  'build',
  'builds',
  'code',
  'data',
  'dev',
  'etc',
  'github',
  'home',
  'lib',
  'lib32',
  'lib64',
  'library',
  'media',
  'mnt',
  'nix',
  'opt',
  'private',
  'proc',
  'project',
  'projects',
  'repo',
  'repos',
  'root',
  'run',
  'sbin',
  'sdcard',
  'share',
  'snap',
  'srv',
  'storage',
  'sys',
  'system',
  'tmp',
  'users',
  'usr',
  'var',
  'volumes',
  'work',
  'workspace',
  'workspaces',
  'www',
]);
const POSIX_ABSOLUTE =
  /(^|[\s"'`=(:,[{\u00AB\u00BB\u2010-\u2027\u2030-\u205E\u3000-\u303F\uFF01-\uFF65])(\/([A-Za-z0-9_-]+)(?:\/(?:[^\s"'`<>|,;)\]\}\u2010-\u2027\u2030-\u205E\u3000-\u303F\uFF01-\uFF65]+|['"][A-Za-z0-9._-]+)*)?)(?=\/|$|[\s"'`<>|,;:!?()\[\]{}\u00AB\u00BB\u2010-\u2027\u2030-\u205E\u3000-\u303F\uFF01-\uFF65]|\.+(?=$|[\s"'`<>|,;:!?()\[\]{}\u00AB\u00BB\u2010-\u2027\u2030-\u205E\u3000-\u303F\uFF01-\uFF65]))/g;
const HOME_ABSOLUTE = /(^|[\s"'`=(])(~[\\/][^\r\n"'`<>|]*)/g;
const DELIMITER_PAIRS = new Map<string, string>([
  ['"', '"'],
  ["'", "'"],
  ['`', '`'],
  ['\u00AB', '\u00BB'],
  ['\u2018', '\u2019'],
  ['\u201C', '\u201D'],
  ['\u2039', '\u203A'],
  ['\u3008', '\u3009'],
  ['\u300A', '\u300B'],
  ['\u300C', '\u300D'],
  ['\u300E', '\u300F'],
  ['\u3010', '\u3011'],
  ['\u3014', '\u3015'],
  ['\uFF08', '\uFF09'],
]);
const HTTP_ROUTE_ROOTS = new Set(['app', 'projects', 'users']);
const HTTP_METHOD_PATTERN = /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)[ \t]+/g;
const HTTP_ROUTE_SEGMENT = /^[A-Za-z0-9._~-]+$/;
const HTTP_ROUTE_PARAM = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const HTTP_ROUTE_QUERY =
  /^(?:\[redacted-(?:cookie|path|secret)\]|[A-Za-z0-9._~=&%+-])+$/;
const HTTP_ROUTE_STOP_CHARS = new Set([
  '"',
  "'",
  '`',
  '<',
  '>',
  '|',
  ',',
  ';',
  ':',
  ')',
  '\u00BB',
  '\u2013',
  '\u2014',
  '\u2019',
  '\u201D',
  '\u2026',
  '\u203A',
  '\u3002',
  '\u3009',
  '\u300B',
  '\u300D',
  '\u300F',
  '\u3011',
  '\u3015',
  '\uFF09',
  '\uFF0C',
  '\uFF1A',
  '\uFF1B',
]);
const SENSITIVE_ROUTE_PARTS = new Set([
  'authorization',
  'backup',
  'backups',
  'config',
  'configs',
  'credential',
  'credentials',
  'cookie',
  'cookies',
  'dotenv',
  'dump',
  'dumps',
  'env',
  'home',
  'key',
  'keys',
  'passphrase',
  'passwd',
  'password',
  'pem',
  'private',
  'root',
  'secret',
  'secrets',
  'ssh',
  'token',
  'tokens',
  'workspace',
]);

interface TextSpan {
  start: number;
  end: number;
}

function normalizeJsonStringToken(token: string): string {
  if (!JSON_ESCAPE_TRIGGER.test(token)) return token;
  let decoded = token.slice(1, -1);
  const original = decoded;
  for (let pass = 0; pass < 4; pass += 1) {
    let parsed: string;
    try {
      parsed = JSON.parse(`"${decoded}"`) as string;
    } catch {
      break;
    }
    if (parsed === decoded) break;
    decoded = parsed;
  }
  return decoded === original ? token : JSON.stringify(decoded);
}

function normalizeEscapedJsonWrappers(value: string): string {
  let output = '';
  let index = 0;
  while (index < value.length) {
    const char = value[index] ?? '';
    if (char === '"') {
      const closeIndex = findClosingDelimiter(value, index + 1, '"');
      if (closeIndex >= 0) {
        output += value.slice(index, closeIndex + 1);
        index = closeIndex + 1;
        continue;
      }
    }
    if (char === '\\' && value[index + 1] === '"') {
      output += '"';
      index += 2;
      continue;
    }
    output += char;
    index += 1;
  }
  return output;
}

function normalizeJsonEscapes(value: string): string {
  let preprocessed = value;
  for (let pass = 0; pass < 2; pass += 1) {
    const next = normalizeEscapedJsonWrappers(preprocessed);
    if (next === preprocessed) break;
    preprocessed = next;
  }
  let normalized = preprocessed.replace(
    JSON_STRING_TOKEN,
    normalizeJsonStringToken,
  );
  for (let pass = 0; pass < 3; pass += 1) {
    const next = normalized
      .replace(/\\+u([0-9a-fA-F]{4})/g, (match, hex: string) => {
        const code = Number.parseInt(hex, 16);
        if (code === 0x22 || code === 0x5c || code < 0x20 || code === 0x7f) {
          return match;
        }
        return String.fromCharCode(code);
      })
      .replace(/\\+\//g, '/');
    if (next === normalized) break;
    normalized = next;
  }
  return normalized;
}

function skipHorizontalSpaces(line: string, start: number): number {
  let cursor = start;
  while (line[cursor] === ' ' || line[cursor] === '\t') cursor += 1;
  return cursor;
}

function parseYamlKey(
  line: string,
  start: number,
): { key: string; next: number } | null {
  const first = line[start];
  if (first === '"') {
    let cursor = start + 1;
    let key = '';
    while (cursor < line.length) {
      const char = line[cursor] ?? '';
      if (char === '\\') {
        key += line[cursor + 1] ?? '';
        cursor += 2;
        continue;
      }
      if (char === '"') return { key, next: cursor + 1 };
      key += char;
      cursor += 1;
    }
    return null;
  }
  if (first === "'") {
    let cursor = start + 1;
    let key = '';
    while (cursor < line.length) {
      const char = line[cursor] ?? '';
      if (char === "'" && line[cursor + 1] === "'") {
        key += "'";
        cursor += 2;
        continue;
      }
      if (char === "'") return { key, next: cursor + 1 };
      key += char;
      cursor += 1;
    }
    return null;
  }
  const match = /^[A-Za-z0-9_.-]+/.exec(line.slice(start));
  if (!match) return null;
  return { key: match[0], next: start + match[0].length };
}

function parseYamlBlockScalarHeader(
  line: string,
): { key: string; indentWidth: number } | null {
  const content = line.endsWith('\r') ? line.slice(0, -1) : line;
  const prefix = /^[ \t]*(?:-[ \t]+)?/.exec(content)?.[0] ?? '';
  let cursor = prefix.length;
  const parsedKey = parseYamlKey(content, cursor);
  if (!parsedKey) return null;
  cursor = skipHorizontalSpaces(content, parsedKey.next);
  if (content[cursor] !== ':') return null;
  cursor = skipHorizontalSpaces(content, cursor + 1);
  while (cursor < content.length) {
    const char = content[cursor] ?? '';
    if (char === '|' || char === '>') {
      let end = cursor + 1;
      while (end < content.length && !/[ \t]/.test(content[end] ?? '')) {
        end += 1;
      }
      const indicator = content.slice(cursor, end);
      if (!/^[|>](?:[+-][1-9]?|[1-9][+-]?)?$/.test(indicator)) return null;
      if (!/^[ \t]*(?:#.*)?$/.test(content.slice(end))) return null;
      return { key: parsedKey.key, indentWidth: prefix.length };
    }
    if (char === '&' || char === '!') {
      if (char === '!' && content[cursor + 1] === '<') {
        const closeIndex = content.indexOf('>', cursor + 2);
        if (closeIndex < 0) return null;
        cursor = closeIndex + 1;
      } else {
        let end = cursor + 1;
        while (end < content.length && !/[ \t]/.test(content[end] ?? '')) {
          end += 1;
        }
        if (end === cursor + 1) return null;
        cursor = end;
      }
      cursor = skipHorizontalSpaces(content, cursor);
      continue;
    }
    return null;
  }
  return null;
}

function sanitizeYamlCredentialBlocks(value: string): string {
  if (!/[|>]/.test(value)) return value;
  const lines = value.split('\n');
  const output: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const header = lines[index] ?? '';
    const parsed = parseYamlBlockScalarHeader(header);
    if (!parsed || !CREDENTIAL_KEY_NAME.test(parsed.key)) {
      output.push(header);
      continue;
    }
    const headerIndent = parsed.indentWidth;
    let cursor = index + 1;
    let lastContent = -1;
    let contentIndent = '';
    while (cursor < lines.length) {
      const line = (lines[cursor] ?? '').replace(/\r$/, '');
      if (line.trim().length === 0) {
        cursor += 1;
        continue;
      }
      const indent = /^[ \t]*/.exec(line)?.[0] ?? '';
      if (indent.length <= headerIndent) break;
      if (lastContent < 0) contentIndent = indent;
      lastContent = cursor;
      cursor += 1;
    }
    output.push(header);
    if (lastContent >= index + 1) {
      output.push(`${contentIndent}[redacted-secret]`);
      for (let trailing = lastContent + 1; trailing < cursor; trailing += 1) {
        output.push(lines[trailing] ?? '');
      }
      index = cursor - 1;
    }
  }
  return output.join('\n');
}

function splitTrailingSentencePunctuation(path: string): {
  path: string;
  punctuation: string;
} {
  const match = /^(.*?)([.!?:;\u3002\uFF01\uFF0E\uFF1A\uFF1B\uFF1F]+)$/.exec(path);
  if (!match || !match[1]) return { path, punctuation: '' };
  return { path: match[1], punctuation: match[2] ?? '' };
}

function hasSensitiveRoutePart(value: string): boolean {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((part) => SENSITIVE_ROUTE_PARTS.has(part));
}

function isSafeHttpApiRoutePath(candidate: string): boolean {
  const { path } = splitTrailingSentencePunctuation(candidate);
  const queryIndex = path.indexOf('?');
  const basePath = queryIndex >= 0 ? path.slice(0, queryIndex) : path;
  const query = queryIndex >= 0 ? path.slice(queryIndex + 1) : null;
  if (
    !basePath.startsWith('/') ||
    basePath.includes('//') ||
    basePath.includes('#') ||
    (query !== null && (query.length === 0 || !HTTP_ROUTE_QUERY.test(query)))
  ) {
    return false;
  }
  const rawSegments = basePath.split('/').slice(1);
  const segments =
    rawSegments.at(-1) === '' ? rawSegments.slice(0, -1) : rawSegments;
  if (segments.length < 2 || !HTTP_ROUTE_ROOTS.has(segments[0] ?? '')) {
    return false;
  }
  let finalSegmentIsParam = false;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? '';
    const param = HTTP_ROUTE_PARAM.exec(segment);
    if (param) {
      if (hasSensitiveRoutePart(param[1] ?? '')) return false;
      finalSegmentIsParam = index === segments.length - 1;
      continue;
    }
    if (
      !HTTP_ROUTE_SEGMENT.test(segment) ||
      segment === '.' ||
      segment === '..' ||
      hasSensitiveRoutePart(segment)
    ) {
      return false;
    }
    finalSegmentIsParam = false;
  }
  const finalSegment = segments.at(-1) ?? '';
  return finalSegmentIsParam || !/\.[A-Za-z0-9_-]{1,8}$/.test(finalSegment);
}

function findClosingDelimiter(
  value: string,
  start: number,
  closer: string,
): number {
  for (let cursor = start; cursor < value.length; cursor += 1) {
    const char = value[cursor] ?? '';
    if (char === '\n' || char === '\r') return -1;
    if (
      (closer === '"' || closer === "'" || closer === '`') &&
      char === '\\'
    ) {
      cursor += 1;
      continue;
    }
    if (char === closer) return cursor;
  }
  return -1;
}

function findProtectedHttpRoutes(value: string): TextSpan[] {
  const spans: TextSpan[] = [];
  HTTP_METHOD_PATTERN.lastIndex = 0;
  let methodMatch: RegExpExecArray | null;
  while ((methodMatch = HTTP_METHOD_PATTERN.exec(value)) !== null) {
    const start = methodMatch.index + methodMatch[0].length;
    const opener = value[start];
    if (!opener) continue;
    const closer = DELIMITER_PAIRS.get(opener);
    let pathStart = start;
    let pathEnd: number;
    if (closer) {
      pathStart = start + 1;
      const closeIndex = findClosingDelimiter(value, pathStart, closer);
      if (closeIndex < 0) continue;
      pathEnd = closeIndex;
    } else {
      let cursor = start;
      let braceDepth = 0;
      let bracketDepth = 0;
      while (cursor < value.length) {
        const char = value[cursor] ?? '';
        if (
          /\s/.test(char) ||
          HTTP_ROUTE_STOP_CHARS.has(char) ||
          (char === '}' && braceDepth === 0) ||
          (char === ']' && bracketDepth === 0)
        ) {
          break;
        }
        if (char === '{') braceDepth += 1;
        if (char === '}') braceDepth -= 1;
        if (char === '[') bracketDepth += 1;
        if (char === ']') bracketDepth -= 1;
        cursor += 1;
      }
      pathEnd = cursor;
    }
    const candidate = value.slice(pathStart, pathEnd);
    if (!isSafeHttpApiRoutePath(candidate)) continue;
    spans.push({ start: pathStart, end: pathEnd });
    HTTP_METHOD_PATTERN.lastIndex = Math.max(
      HTTP_METHOD_PATTERN.lastIndex,
      pathEnd,
    );
  }
  return spans;
}

function overlapsSpan(
  spans: readonly TextSpan[],
  start: number,
  end: number,
): boolean {
  return spans.some((span) => start < span.end && end > span.start);
}

function redactDelimitedPosixPaths(
  value: string,
  protectedSpans: readonly TextSpan[],
): string {
  let output = '';
  let index = 0;
  while (index < value.length) {
    const opener = value[index] ?? '';
    const closer = DELIMITER_PAIRS.get(opener);
    if (!closer) {
      output += opener;
      index += 1;
      continue;
    }
    const innerStart = index + 1;
    const closeIndex = findClosingDelimiter(value, innerStart, closer);
    if (closeIndex < 0) {
      output += opener;
      index += 1;
      continue;
    }
    const protectedAsWhole = protectedSpans.some(
      (span) => span.start === innerStart && span.end === closeIndex,
    );
    const inner = value.slice(innerStart, closeIndex);
    const { path: corePath, punctuation } =
      splitTrailingSentencePunctuation(inner);
    const rootMatch = /^\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(corePath);
    if (
      protectedAsWhole ||
      inner.includes('\n') ||
      inner.includes('\r') ||
      !rootMatch ||
      !POSIX_ABSOLUTE_ROOTS.has((rootMatch[1] ?? '').toLowerCase())
    ) {
      if (!protectedAsWhole) {
        output += opener;
        index += 1;
        continue;
      }
      output += value.slice(index, closeIndex + 1);
      index = closeIndex + 1;
      continue;
    }
    output += `${opener}[redacted-path]${punctuation}${closer}`;
    index = closeIndex + 1;
  }
  return output;
}

function redactPosixAbsolute(
  match: string,
  prefix: string,
  path: string,
  root: string,
): string {
  if (!POSIX_ABSOLUTE_ROOTS.has(root.toLowerCase())) return match;
  const { path: corePath, punctuation } =
    splitTrailingSentencePunctuation(path);
  if (corePath.length <= 1) return match;
  return `${prefix}[redacted-path]${punctuation}`;
}

function redactPosixAbsolutePaths(value: string): string {
  let protectedSpans = findProtectedHttpRoutes(value);
  let result = redactDelimitedPosixPaths(value, protectedSpans);
  protectedSpans = findProtectedHttpRoutes(result);
  return result.replace(
    POSIX_ABSOLUTE,
    (match, prefix: string, path: string, root: string, offset: number) => {
      if (overlapsSpan(protectedSpans, offset, offset + match.length)) {
        return match;
      }
      return redactPosixAbsolute(match, prefix, path, root);
    },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

/**
 * Defense in depth for the public template list. The Windows adapter should
 * already redact, but the mobile projection never trusts that blindly.
 */
export function sanitizeTemplateText(value: string): string {
  let result = sanitizeYamlCredentialBlocks(normalizeJsonEscapes(value))
    .replace(PRIVATE_KEY_BLOCK, '[redacted-secret]')
    .replace(PRIVATE_KEY_MARKER, '[redacted-secret]')
    .replace(COOKIE_HEADER, '[redacted-cookie]')
    .replace(SESSION_COOKIE, '[redacted-cookie]')
    .replace(
      QUOTED_CREDENTIAL_ASSIGNMENT,
      (_match, keyQuote: string, key: string, separator: string, valueQuote: string) =>
        `${keyQuote}${key}${keyQuote}${separator}${valueQuote}[redacted-secret]${valueQuote}`,
    )
    .replace(
      QUOTED_CREDENTIAL_VALUE_ASSIGNMENT,
      (_match, key: string, separator: string, valueQuote: string) =>
        `${key}${separator}${valueQuote}[redacted-secret]${valueQuote}`,
    )
    .replace(
      QUOTED_CREDENTIAL_KEY_ASSIGNMENT,
      (_match, keyQuote: string, key: string, separator: string) =>
        `${keyQuote}${key}${keyQuote}${separator}[redacted-secret]`,
    )
    .replace(CREDENTIAL_ASSIGNMENT, (_match, key: string, separator: string) =>
      `${key}${separator}[redacted-secret]`,
    )
    .replace(BEARER_VALUE, 'Bearer [redacted-secret]')
    .replace(FILE_URI, '[redacted-path]')
    .replace(WINDOWS_ABSOLUTE, '[redacted-path]')
    .replace(UNC_ABSOLUTE, '[redacted-path]');
  result = redactPosixAbsolutePaths(result).replace(
    HOME_ABSOLUTE,
    (_match, prefix: string) => `${prefix}[redacted-path]`,
  );
  for (const pattern of KNOWN_TOKENS) {
    result = result.replace(pattern, '[redacted-secret]');
  }
  return result
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

function parseText(
  value: unknown,
  max: number,
  multiline: boolean,
): string | null {
  if (typeof value !== 'string' || value.length > max * 8) return null;
  const sanitized = sanitizeTemplateText(value);
  const normalized = multiline
    ? sanitized.replace(/[ \u00a0]+$/gm, '').trim()
    : sanitized.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0 || normalized.length > max) return null;
  return normalized;
}

function parseOptionalText(
  value: unknown,
  max: number,
  multiline: boolean,
): string | null | undefined {
  if (value === null) return null;
  const parsed = parseText(value, max, multiline);
  return parsed === null ? undefined : parsed;
}

function parseTemplate(value: unknown): MobilePromptTemplate | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'id',
      'title',
      'description',
      'category',
      'prompt',
      'targetProvider',
    ])
  ) {
    return null;
  }
  if (
    typeof value.id !== 'string' ||
    !SAFE_ID.test(value.id) ||
    value.id.includes('..')
  ) {
    return null;
  }
  const title = parseText(value.title, 160, false);
  const description = parseOptionalText(value.description, 2_000, false);
  const category = parseOptionalText(value.category, 80, false);
  const prompt = parseText(value.prompt, 20_000, true);
  const targetProvider = MOBILE_TEMPLATE_PROVIDERS.includes(
    value.targetProvider as MobileTemplateProvider,
  )
    ? (value.targetProvider as MobileTemplateProvider)
    : null;
  if (
    title === null ||
    description === undefined ||
    category === undefined ||
    prompt === null ||
    targetProvider === null
  ) {
    return null;
  }
  return Object.freeze({
    id: value.id,
    title,
    description,
    category,
    prompt,
    targetProvider,
  });
}

function compareTemplates(left: MobilePromptTemplate, right: MobilePromptTemplate): number {
  const titleA = left.title.toLowerCase();
  const titleB = right.title.toLowerCase();
  if (titleA < titleB) return -1;
  if (titleA > titleB) return 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export function validateMobilePromptTemplates(
  value: unknown,
): readonly MobilePromptTemplate[] | null {
  if (!Array.isArray(value) || value.length > 200) return null;
  const parsed = value.map(parseTemplate);
  if (parsed.some((entry) => entry === null)) return null;
  const templates = parsed as MobilePromptTemplate[];
  if (new Set(templates.map((entry) => entry.id)).size !== templates.length) return null;
  return Object.freeze([...templates].sort(compareTemplates));
}
