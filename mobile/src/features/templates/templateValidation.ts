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
const COOKIE_HEADER = /\b(?:cookie|set-cookie|authorization)\s*:\s*[^\n]+/gi;
const CREDENTIAL_ASSIGNMENT =
  /\b(api[_-]?key|access[_-]?token|auth[_-]?token|token|password|passwd|secret|cookie)\s*([:=])\s*[^\s]+/gi;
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
const POSIX_ABSOLUTE =
  /(^|[\s"'`=(])(\/(?:Users|home|root|tmp|var|etc|opt|mnt|private|Volumes|srv|usr|bin|Applications|Library)(?:\/[^\r\n"'`<>|]*)?)/gi;
const HOME_ABSOLUTE = /(^|[\s"'`=(])(~[\\/][^\r\n"'`<>|]*)/g;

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
  let result = value
    .replace(PRIVATE_KEY_BLOCK, '[redacted-secret]')
    .replace(PRIVATE_KEY_MARKER, '[redacted-secret]')
    .replace(COOKIE_HEADER, '[redacted-cookie]')
    .replace(SESSION_COOKIE, '[redacted-cookie]')
    .replace(CREDENTIAL_ASSIGNMENT, '[redacted-secret]')
    .replace(BEARER_VALUE, 'Bearer [redacted-secret]')
    .replace(FILE_URI, '[redacted-path]')
    .replace(WINDOWS_ABSOLUTE, '[redacted-path]')
    .replace(UNC_ABSOLUTE, '[redacted-path]')
    .replace(POSIX_ABSOLUTE, (_match, prefix: string) => `${prefix}[redacted-path]`)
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
