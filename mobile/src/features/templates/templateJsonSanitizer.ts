export interface JsonSanitizerHooks {
  isSensitiveKey(key: string): boolean;
  sanitizeText(value: string): string;
  sanitizeWholeValue(value: string): string | null;
}

interface SanitizedJsonValue {
  value: unknown;
  changed: boolean;
}

const MAX_JSON_DEPTH = 12;
const REDACTED_SECRET = '[redacted-secret]';

function decodeUnicodeEscapeKey(value: string): string {
  let decoded = value;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = decoded.replace(
      /\\+u([0-9a-fA-F]{4})/g,
      (_match, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function findJsonContainerEnd(value: string, start: number): number {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < value.length; index += 1) {
    const char = value[index] ?? '';
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{' || char === '[') {
      stack.push(char);
      continue;
    }
    if (char !== '}' && char !== ']') continue;
    const opening = stack.pop();
    if ((char === '}' && opening !== '{') || (char === ']' && opening !== '[')) {
      return -1;
    }
    if (stack.length === 0) return index + 1;
  }
  return -1;
}

function findEscapedWrapperEnd(value: string, start: number): number {
  const stack: string[] = [];
  for (let index = start; index < value.length; index += 1) {
    const char = value[index] ?? '';
    if (char === '{' || char === '[') {
      stack.push(char);
    } else if (char === '}' || char === ']') {
      const opening = stack.pop();
      if ((char === '}' && opening !== '{') || (char === ']' && opening !== '[')) {
        return -1;
      }
      if (stack.length === 0) return index + 1;
    }
  }
  return -1;
}

function sanitizeJsonValue(
  value: unknown,
  hooks: JsonSanitizerHooks,
  depth: number,
): SanitizedJsonValue {
  if (depth >= MAX_JSON_DEPTH) {
    return { value: REDACTED_SECRET, changed: true };
  }
  if (typeof value === 'string') {
    return sanitizeJsonStringValue(value, hooks, depth);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const sanitized = value.map((entry) => {
      const result = sanitizeJsonValue(entry, hooks, depth + 1);
      changed ||= result.changed;
      return result.value;
    });
    return { value: changed ? sanitized : value, changed };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const sanitized = Object.create(null) as Record<string, unknown>;
    for (const [rawKey, entry] of Object.entries(
      value as Record<string, unknown>,
    )) {
      const sanitizedKey = hooks.sanitizeText(rawKey);
      const decodedKey = decodeUnicodeEscapeKey(sanitizedKey);
      const sensitive = hooks.isSensitiveKey(decodedKey);
      const key = sensitive ? decodedKey : sanitizedKey;
      if (key !== rawKey) changed = true;
      if (sensitive) {
        const redacted = entry === REDACTED_SECRET ? entry : REDACTED_SECRET;
        if (redacted !== entry) changed = true;
        sanitized[key] = redacted;
        continue;
      }
      const result = sanitizeJsonValue(entry, hooks, depth + 1);
      changed ||= result.changed;
      sanitized[key] = result.value;
    }
    return { value: changed ? sanitized : value, changed };
  }
  return { value, changed: false };
}

function sanitizeJsonStringValue(
  value: string,
  hooks: JsonSanitizerHooks,
  depth: number,
): SanitizedJsonValue {
  if (/^\[redacted-(?:cookie|path|secret)\]$/.test(value)) {
    return { value, changed: false };
  }
  const trimmed = value.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const sanitized = sanitizeJsonValue(parsed, hooks, depth + 1);
      if (!sanitized.changed) return { value, changed: false };
      return { value: JSON.stringify(sanitized.value), changed: true };
    } catch {
      return { value: REDACTED_SECRET, changed: true };
    }
  }
  if (trimmed.startsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === 'string') {
        const nested = sanitizeJsonStringValue(parsed, hooks, depth + 1);
        if (!nested.changed) return { value, changed: false };
        return { value: JSON.stringify(nested.value), changed: true };
      }
    } catch {
      if (
        trimmed.includes('\\"') ||
        trimmed.includes('{') ||
        trimmed.includes('[')
      ) {
        return { value: REDACTED_SECRET, changed: true };
      }
    }
  }
  const withJson = sanitizeJsonContainers(value, hooks, depth + 1);
  const wholeValue = hooks.sanitizeWholeValue(withJson);
  const sanitized = wholeValue ?? hooks.sanitizeText(withJson);
  return { value: sanitized, changed: sanitized !== value };
}

function sanitizeJsonContainers(
  value: string,
  hooks: JsonSanitizerHooks,
  depth: number,
): string {
  let output = '';
  let index = 0;
  while (index < value.length) {
    const char = value[index] ?? '';
    if (char !== '{' && char !== '[') {
      output += char;
      index += 1;
      continue;
    }
    const rawEnd = findJsonContainerEnd(value, index);
    if (rawEnd > index) {
      const raw = value.slice(index, rawEnd);
      try {
        const parsed = JSON.parse(raw) as unknown;
        const sanitized = sanitizeJsonValue(parsed, hooks, depth);
        output += sanitized.changed ? JSON.stringify(sanitized.value) : raw;
        index = rawEnd;
        continue;
      } catch {
        // Non-JSON braces stay untouched for the plain-text sanitizer.
      }
    }
    const wrappedEnd = findEscapedWrapperEnd(value, index);
    if (wrappedEnd > index) {
      const wrapped = value.slice(index, wrappedEnd);
      if (wrapped.includes('\\"')) {
        try {
          const parsed = JSON.parse(wrapped.replace(/\\"/g, '"')) as unknown;
          const sanitized = sanitizeJsonValue(parsed, hooks, depth);
          output += sanitized.changed ? JSON.stringify(sanitized.value) : wrapped;
          index = wrappedEnd;
          continue;
        } catch {
          // Leave ambiguous escaped text to the plain-text sanitizer.
        }
      }
    }
    output += char;
    index += 1;
  }
  return output;
}

export function sanitizeJsonAwareText(
  value: string,
  hooks: JsonSanitizerHooks,
): string {
  return sanitizeJsonContainers(value, hooks, 0);
}
