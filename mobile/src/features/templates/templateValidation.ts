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
  /\b(?:cookie|set-cookie|authorization)[ \t]*:(?![ \t]*[|>])[^\n]+/gi;
const CREDENTIAL_KEY_SOURCE =
  '[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|password|passwd|secret|cookie)';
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
  `(["'])(${CREDENTIAL_KEY_SOURCE})\\1(\\s*[:=]\\s*)(?![\\[\\{"'|>])([^\\s,;}\\]]+)`,
  'gi',
);
const CREDENTIAL_ASSIGNMENT = new RegExp(
  `\\b(${CREDENTIAL_KEY_SOURCE})(\\s*[:=]\\s*)(?![\\[\\{"'|>])([^\\s,;}\\]]+)`,
  'gi',
);
const QUOTED_JSON_KEY = /(["'])((?:\\.|(?!\1)[^\\\r\n])+)\1(?=\s*[:=])/g;
const YAML_CREDENTIAL_BLOCK_HEADER =
  /^([ \t]*(?:-[ \t]+)?)(?:(?:"((?:\\.|[^"\\])*)")|(?:'((?:''|[^'])*)')|([A-Za-z0-9_.-]+))[ \t]*:[ \t]*[|>](?:[+-][1-9]?|[1-9][+-]?)?[ \t]*(?:#.*)?\r?$/;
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
const QUOTED_POSIX_ABSOLUTE =
  /(["'])(\/([A-Za-z0-9_-]+)(?:\/(?:\\.|(?!\1)[^\\\r\n])*)?)\1/g;
const POSIX_ABSOLUTE =
  /(^|[\s"'`=(:,[{])(\/([A-Za-z0-9_-]+)(?:\/(?:[^\s"'`<>|,;)\]}]+|['"][A-Za-z0-9._-]+)*)?)(?=\/|$|[\s"'`<>|,;:!?()[\]{}]|\.+(?=$|[\s"'`<>|,;)\]}!?]))/g;
const HOME_ABSOLUTE = /(^|[\s"'`=(])(~[\\/][^\r\n"'`<>|]*)/g;
const HTTP_ROUTE_ROOTS = new Set(['app', 'projects', 'users']);
const HTTP_METHOD_BEFORE =
  /(?:^|[^A-Za-z0-9_])(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)[ \t]+$/;
const HTTP_ROUTE_SEGMENT = /^[A-Za-z0-9._~-]+$/;
const SENSITIVE_ROUTE_PARTS = new Set([
  'backup',
  'backups',
  'config',
  'configs',
  'credential',
  'credentials',
  'dotenv',
  'dump',
  'dumps',
  'env',
  'home',
  'key',
  'keys',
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

function normalizeEscapedCredentialKeys(value: string): string {
  if (!/\\u005[fF]/.test(value)) return value;
  return value.replace(
    QUOTED_JSON_KEY,
    (match, quote: string, rawKey: string) => {
      const normalized = rawKey.replace(/\\u005[fF]/g, '_');
      return normalized !== rawKey && CREDENTIAL_KEY_NAME.test(normalized)
        ? `${quote}${normalized}${quote}`
        : match;
    },
  );
}

function isSensitiveYamlBlockKey(key: string): boolean {
  return CREDENTIAL_KEY_NAME.test(key) || /^authorization$/i.test(key);
}

function sanitizeYamlCredentialBlocks(value: string): string {
  if (!/[|>]/.test(value)) return value;
  const lines = value.split('\n');
  const output: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const header = lines[index] ?? '';
    const match = YAML_CREDENTIAL_BLOCK_HEADER.exec(header);
    const key = match
      ? (match[2] ?? match[3]?.replace(/''/g, "'") ?? match[4] ?? '')
      : '';
    if (!match || !key || !isSensitiveYamlBlockKey(key)) {
      output.push(header);
      continue;
    }
    const headerIndent = (match[1] ?? '').length;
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
  const match = /^(.*?)([.!?]+)$/.exec(path);
  if (!match || !match[1]) return { path, punctuation: '' };
  return { path: match[1], punctuation: match[2] ?? '' };
}

function isHttpApiRoute(
  root: string,
  path: string,
  prefix: string,
  offset: number,
  source: string,
): boolean {
  if (!HTTP_ROUTE_ROOTS.has(root)) return false;
  const slashOffset = offset + prefix.length;
  const before = source.slice(Math.max(0, slashOffset - 24), slashOffset);
  if (!HTTP_METHOD_BEFORE.test(before)) return false;
  const rawSegments = path.split('/').slice(1);
  const segments =
    rawSegments.at(-1) === '' ? rawSegments.slice(0, -1) : rawSegments;
  if (
    segments.length < 2 ||
    segments.some(
      (segment) =>
        !HTTP_ROUTE_SEGMENT.test(segment) || segment === '.' || segment === '..',
    )
  ) {
    return false;
  }
  const finalSegment = segments.at(-1) ?? '';
  if (/\.[A-Za-z0-9_-]{1,8}$/.test(finalSegment)) return false;
  return !segments.some((segment) =>
    segment
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .some((part) => SENSITIVE_ROUTE_PARTS.has(part)),
  );
}

function redactPosixAbsolute(
  match: string,
  prefix: string,
  path: string,
  root: string,
  offset: number,
  source: string,
): string {
  if (!POSIX_ABSOLUTE_ROOTS.has(root.toLowerCase())) return match;
  const { path: corePath, punctuation } =
    splitTrailingSentencePunctuation(path);
  if (isHttpApiRoute(root, corePath, prefix, offset, source)) return match;
  return `${prefix}[redacted-path]${punctuation}`;
}

function redactQuotedPosixAbsolute(
  match: string,
  quote: string,
  path: string,
  root: string,
): string {
  if (!POSIX_ABSOLUTE_ROOTS.has(root.toLowerCase())) return match;
  const { punctuation } = splitTrailingSentencePunctuation(path);
  return `${quote}[redacted-path]${punctuation}${quote}`;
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
  let result = sanitizeYamlCredentialBlocks(
    normalizeEscapedCredentialKeys(value),
  )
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
    .replace(UNC_ABSOLUTE, '[redacted-path]')
    .replace(QUOTED_POSIX_ABSOLUTE, redactQuotedPosixAbsolute)
    .replace(POSIX_ABSOLUTE, redactPosixAbsolute)
    .replace(HOME_ABSOLUTE, (_match, prefix: string) => `${prefix}[redacted-path]`);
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
