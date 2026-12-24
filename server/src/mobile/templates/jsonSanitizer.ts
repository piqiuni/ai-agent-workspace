export interface JsonSanitizerHooks {
  isSensitiveKey(key: string): boolean;
  sanitizeText(value: string): string;
  sanitizeWholeValue(value: string): string | null;
}

interface ParsedJsonValue {
  end: number;
  output: string;
  changed: boolean;
}

interface SanitizedString {
  value: string;
  changed: boolean;
}

const MAX_JSON_DEPTH = 64;
const REDACTED_SECRET = "[redacted-secret]";
const REDACTED_VALUE = /^\[redacted-(?:cookie|path|secret)\]$/;
const JSON_NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function findJsonStringEnd(source: string, start: number): number {
  for (let index = start + 1; index < source.length; index += 1) {
    const code = source.charCodeAt(index);
    if (code < 0x20) return -1;
    if (source[index] === "\\") {
      index += 1;
      continue;
    }
    if (source[index] === '"') return index + 1;
  }
  return -1;
}

function decodeJsonStringToken(token: string): string | null {
  try {
    const decoded = JSON.parse(token) as unknown;
    return typeof decoded === "string" ? decoded : null;
  } catch {
    return null;
  }
}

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

function skipWhitespace(source: string, start: number): number {
  let cursor = start;
  while (
    cursor < source.length &&
    /[ \t\r\n]/.test(source[cursor] ?? "")
  ) {
    cursor += 1;
  }
  return cursor;
}

function consumeJsonValue(
  source: string,
  start: number,
  hooks: JsonSanitizerHooks,
  depth: number,
): ParsedJsonValue | null {
  if (depth >= MAX_JSON_DEPTH || start >= source.length) return null;
  const char = source[start] ?? "";
  if (char === '"') {
    const end = findJsonStringEnd(source, start);
    if (end < 0) return null;
    const token = source.slice(start, end);
    const decoded = decodeJsonStringToken(token);
    if (decoded === null) return null;
    const sanitized = sanitizeJsonStringValue(decoded, hooks, depth + 1);
    if (!sanitized.changed) {
      return { end, output: token, changed: false };
    }
    return { end, output: JSON.stringify(sanitized.value), changed: true };
  }
  if (char === "{") {
    return consumeJsonObject(source, start, hooks, depth + 1);
  }
  if (char === "[") {
    return consumeJsonArray(source, start, hooks, depth + 1);
  }
  for (const literal of ["true", "false", "null"] as const) {
    if (source.startsWith(literal, start)) {
      return {
        end: start + literal.length,
        output: literal,
        changed: false,
      };
    }
  }
  JSON_NUMBER.lastIndex = start;
  const number = JSON_NUMBER.exec(source);
  if (!number || number.index !== start) return null;
  return {
    end: JSON_NUMBER.lastIndex,
    output: source.slice(start, JSON_NUMBER.lastIndex),
    changed: false,
  };
}

function consumeJsonObject(
  source: string,
  start: number,
  hooks: JsonSanitizerHooks,
  depth: number,
): ParsedJsonValue | null {
  let cursor = start + 1;
  let output = "{";
  let changed = false;
  let whitespaceStart = cursor;
  cursor = skipWhitespace(source, cursor);
  output += source.slice(whitespaceStart, cursor);
  if (source[cursor] === "}") {
    return { end: cursor + 1, output: `${output}}`, changed: false };
  }
  while (cursor < source.length) {
    if (source[cursor] !== '"') return null;
    const keyEnd = findJsonStringEnd(source, cursor);
    if (keyEnd < 0) return null;
    const keyToken = source.slice(cursor, keyEnd);
    const decodedKey = decodeJsonStringToken(keyToken);
    if (decodedKey === null) return null;
    const sensitiveKey = decodeUnicodeEscapeKey(decodedKey);
    const sensitive = hooks.isSensitiveKey(sensitiveKey);
    const sanitizedKey = sensitive ? sensitiveKey : hooks.sanitizeText(decodedKey);
    const keyOutput =
      sensitive || sanitizedKey !== decodedKey
        ? JSON.stringify(sanitizedKey)
        : keyToken;
    if (keyOutput !== keyToken) changed = true;
    output += keyOutput;

    whitespaceStart = keyEnd;
    cursor = skipWhitespace(source, keyEnd);
    output += source.slice(whitespaceStart, cursor);
    if (source[cursor] !== ":") return null;
    output += ":";
    whitespaceStart = cursor + 1;
    cursor = skipWhitespace(source, whitespaceStart);
    output += source.slice(whitespaceStart, cursor);

    const valueStart = cursor;
    const value = consumeJsonValue(source, valueStart, hooks, depth);
    if (!value) return null;
    if (sensitive) {
      const redacted = JSON.stringify(REDACTED_SECRET);
      if (source.slice(valueStart, value.end) !== redacted) changed = true;
      output += redacted;
    } else if (value.changed) {
      changed = true;
      output += value.output;
    } else {
      output += source.slice(valueStart, value.end);
    }

    whitespaceStart = value.end;
    cursor = skipWhitespace(source, value.end);
    output += source.slice(whitespaceStart, cursor);
    if (source[cursor] === ",") {
      output += ",";
      whitespaceStart = cursor + 1;
      cursor = skipWhitespace(source, whitespaceStart);
      output += source.slice(whitespaceStart, cursor);
      continue;
    }
    if (source[cursor] === "}") {
      return { end: cursor + 1, output: `${output}}`, changed };
    }
    return null;
  }
  return null;
}

function consumeJsonArray(
  source: string,
  start: number,
  hooks: JsonSanitizerHooks,
  depth: number,
): ParsedJsonValue | null {
  let cursor = start + 1;
  let output = "[";
  let changed = false;
  let whitespaceStart = cursor;
  cursor = skipWhitespace(source, cursor);
  output += source.slice(whitespaceStart, cursor);
  if (source[cursor] === "]") {
    return { end: cursor + 1, output: `${output}]`, changed: false };
  }
  while (cursor < source.length) {
    const valueStart = cursor;
    const value = consumeJsonValue(source, valueStart, hooks, depth);
    if (!value) return null;
    if (value.changed) {
      changed = true;
      output += value.output;
    } else {
      output += source.slice(valueStart, value.end);
    }
    whitespaceStart = value.end;
    cursor = skipWhitespace(source, value.end);
    output += source.slice(whitespaceStart, cursor);
    if (source[cursor] === ",") {
      output += ",";
      whitespaceStart = cursor + 1;
      cursor = skipWhitespace(source, whitespaceStart);
      output += source.slice(whitespaceStart, cursor);
      continue;
    }
    if (source[cursor] === "]") {
      return { end: cursor + 1, output: `${output}]`, changed };
    }
    return null;
  }
  return null;
}

function sanitizeJsonContainerText(
  source: string,
  hooks: JsonSanitizerHooks,
  depth: number,
): string | null {
  if (source[0] !== "{" && source[0] !== "[") return null;
  const parsed = consumeJsonValue(source, 0, hooks, depth);
  if (!parsed || parsed.end !== source.length) return null;
  return parsed.changed ? parsed.output : source;
}

function sanitizeJsonStringValue(
  value: string,
  hooks: JsonSanitizerHooks,
  depth: number,
): SanitizedString {
  if (REDACTED_VALUE.test(value)) return { value, changed: false };
  if (depth >= MAX_JSON_DEPTH) return { value: REDACTED_SECRET, changed: true };
  const trimmed = value.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const start = value.length - value.trimStart().length;
    const parsed = consumeJsonValue(value, start, hooks, depth);
    if (!parsed || value.slice(parsed.end).trim().length > 0) {
      return { value: REDACTED_SECRET, changed: true };
    }
    if (!parsed.changed) return { value, changed: false };
    return {
      value: `${value.slice(0, start)}${parsed.output}${value.slice(parsed.end)}`,
      changed: true,
    };
  }
  if (trimmed.startsWith('"')) {
    const start = value.length - value.trimStart().length;
    const end = findJsonStringEnd(value, start);
    if (end > start && value.slice(end).trim().length === 0) {
      const decoded = decodeJsonStringToken(value.slice(start, end));
      if (decoded !== null) {
        const nested = sanitizeJsonStringValue(decoded, hooks, depth + 1);
        if (!nested.changed) return { value, changed: false };
        return {
          value: `${value.slice(0, start)}${JSON.stringify(nested.value)}${value.slice(end)}`,
          changed: true,
        };
      }
    }
    if (
      trimmed.includes('\\"') ||
      trimmed.includes("{") ||
      trimmed.includes("[")
    ) {
      return { value: REDACTED_SECRET, changed: true };
    }
  }
  const withJson = sanitizeJsonContainers(value, hooks, depth + 1);
  const wholeValue = hooks.sanitizeWholeValue(withJson);
  const sanitized = wholeValue ?? hooks.sanitizeText(withJson);
  return { value: sanitized, changed: sanitized !== value };
}

function findBalancedJsonCandidates(value: string): Map<number, number> {
  const candidates = new Map<number, number>();
  const stack: Array<{ opening: string; start: number }> = [];
  let inString = false;
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] ?? "";
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{" || char === "[") {
      stack.push({ opening: char, start: index });
      continue;
    }
    if (char !== "}" && char !== "]") continue;
    const frame = stack.at(-1);
    if (!frame) continue;
    const expected = char === "}" ? "{" : "[";
    if (frame.opening !== expected) {
      stack.length = 0;
      inString = false;
      escaped = false;
      continue;
    }
    stack.pop();
    candidates.set(frame.start, index + 1);
  }
  return candidates;
}

function findBalancedEscapedContainers(value: string): Map<number, number> {
  const candidates = new Map<number, number>();
  const stack: Array<{ opening: string; start: number }> = [];
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] ?? "";
    if (char === "{" || char === "[") {
      stack.push({ opening: char, start: index });
      continue;
    }
    if (char !== "}" && char !== "]") continue;
    const frame = stack.at(-1);
    if (!frame) continue;
    const expected = char === "}" ? "{" : "[";
    if (frame.opening !== expected) {
      stack.length = 0;
      continue;
    }
    stack.pop();
    candidates.set(frame.start, index + 1);
  }
  return candidates;
}

function sanitizeJsonContainers(
  value: string,
  hooks: JsonSanitizerHooks,
  depth: number,
): string {
  const candidates = findBalancedJsonCandidates(value);
  const escapedCandidates = value.includes('\\"')
    ? findBalancedEscapedContainers(value)
    : null;
  let output = "";
  let index = 0;
  while (index < value.length) {
    const char = value[index] ?? "";
    if ((char === "{" || char === "[") && candidates.has(index)) {
      const end = candidates.get(index) ?? index;
      const raw = value.slice(index, end);
      const sanitized = sanitizeJsonContainerText(raw, hooks, depth);
      if (sanitized !== null) {
        output += sanitized;
        index = end;
        continue;
      }
    }
    if (
      escapedCandidates &&
      !candidates.has(index) &&
      (char === "{" || char === "[") &&
      escapedCandidates.has(index)
    ) {
      const end = escapedCandidates.get(index) ?? index;
      if (end > index) {
        const firstInner = skipWhitespace(value, index + 1);
        const openerOk =
          char !== "{" ||
          value[firstInner] === "}" ||
          value[firstInner] === '"' ||
          (value[firstInner] === "\\" && value[firstInner + 1] === '"');
        if (openerOk) {
          const wrapped = value.slice(index, end);
          if (wrapped.includes('\\"')) {
            const unescaped = wrapped.replace(/\\"/g, '"');
            const sanitized = sanitizeJsonContainerText(unescaped, hooks, depth);
            if (sanitized !== null) {
              output += sanitized === unescaped ? wrapped : sanitized;
              index = end;
              continue;
            }
          }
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
