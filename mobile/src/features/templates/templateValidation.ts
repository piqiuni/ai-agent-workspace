import { sanitizeTemplateText } from './templateSanitizer';
import {
  MOBILE_TEMPLATE_PROVIDERS,
  type MobilePromptTemplate,
  type MobileTemplateProvider,
} from './types';

export { sanitizeTemplateText } from './templateSanitizer';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const keys = Object.keys(value);
  return (
    keys.length === expected.length &&
    keys.every((key) => expected.includes(key))
  );
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function parseText(
  value: unknown,
  max: number,
  multiline: boolean,
): string | null {
  if (
    typeof value !== 'string' ||
    value.length > max * 8 ||
    hasLoneSurrogate(value)
  ) {
    return null;
  }
  const sanitized = sanitizeTemplateText(value);
  if (hasLoneSurrogate(sanitized)) return null;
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

function compareTemplates(
  left: MobilePromptTemplate,
  right: MobilePromptTemplate,
): number {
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
  if (new Set(templates.map((entry) => entry.id)).size !== templates.length) {
    return null;
  }
  return Object.freeze([...templates].sort(compareTemplates));
}
