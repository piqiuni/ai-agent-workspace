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

type JsonParseResult = ParsedJsonValue | "depth" | null;

interface SanitizedString {
  value: string;
  changed: boolean;
}

const MAX_JSON_DEPTH = 64;
const REDACTED_SECRET = "[redacted-secret]";
const REDACTED_VALUE = /^\[redacted-(?:cookie|path|secret)\]$/;
const JSON_NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function findJsonStringEnd(
  source: string,
  contentStart: number,
  limit = source.length,
  openLen: 1 | 2 = 1,
): number {
  let backslashes = 0;
  for (let index = contentStart; index < limit; index += 1) {
    const code = source.charCodeAt(index);
    if (code < 0x20) return -1;
    if (code === 92) {
      backslashes += 1;
      continue;
    }
    if (code === 34) {
      if (openLen === 2) {
        const mod = backslashes % 4;
        if (mod === 1) return index + 1;
        if (mod === 3) {
          backslashes = 0;
          continue;
        }
        return -1;
      }
      if (backslashes % 2 === 0) return index + 1;
      backslashes = 0;
      continue;
    }
    backslashes = 0;
  }
  return -1;
}

function findOpeningQuoteLength(
  source: string,
  start: number,
  limit: number,
  escapedQuotes: boolean,
): 0 | 1 | 2 {
  if (start >= limit) return 0;
  if (source[start] === '"') return 1;
  if (
    escapedQuotes &&
    source[start] === "\\" &&
    start + 1 < limit &&
    source[start + 1] === '"'
  ) {
    return 2;
  }
  return 0;
}

function isJsonValueOpener(
  source: string,
  pos: number,
  limit: number,
  escapedQuotes: boolean,
): boolean {
  if (pos >= limit) return false;
  const char = source[pos] ?? "";
  return (
    char === '"' ||
    (escapedQuotes && char === "\\" && pos + 1 < limit && source[pos + 1] === '"') ||
    char === "{" ||
    char === "[" ||
    char === "-" ||
    (char >= "0" && char <= "9") ||
    char === "t" ||
    char === "f" ||
    char === "n"
  );
}

function decodeJsonStringToken(
  source: string,
  start: number,
  end: number,
  openLen: 1 | 2,
): { token: string; decoded: string } | null {
  const rawToken = source.slice(start, end);
  const token =
    openLen === 2
      ? `"${rawToken.slice(2, -2).replace(/\\(\\|")/g, "$1")}"`
      : rawToken;
  try {
    const decoded = JSON.parse(token) as unknown;
    return typeof decoded === "string" ? { token, decoded } : null;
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

function skipWhitespace(
  source: string,
  start: number,
  limit = source.length,
): number {
  let cursor = start;
  while (cursor < limit) {
    const code = source.charCodeAt(cursor);
    if (code !== 32 && code !== 9 && code !== 13 && code !== 10) break;
    cursor += 1;
  }
  return cursor;
}

function consumeJsonValue(
  source: string,
  start: number,
  limit: number,
  hooks: JsonSanitizerHooks,
  depth: number,
  escapedQuotes: boolean,
  failedStarts: Set<number> | null,
): JsonParseResult {
  if (depth >= MAX_JSON_DEPTH) return "depth";
  if (start >= limit) return null;
  if (failedStarts?.has(start)) return null;
  const openLen = findOpeningQuoteLength(source, start, limit, escapedQuotes);
  if (openLen !== 0) {
    const end = findJsonStringEnd(source, start + openLen, limit, openLen);
    if (end < 0) return null;
    const parsedToken = decodeJsonStringToken(source, start, end, openLen);
    if (!parsedToken) return null;
    const { token, decoded } = parsedToken;
    const sanitized = sanitizeJsonStringValue(decoded, hooks, depth + 1);
    if (!sanitized.changed) {
      return { end, output: token, changed: false };
    }
    return { end, output: JSON.stringify(sanitized.value), changed: true };
  }
  const char = source[start] ?? "";
  if (char === "{") {
    const result = consumeJsonObject(
      source,
      start,
      limit,
      hooks,
      depth + 1,
      escapedQuotes,
      failedStarts,
    );
    if (result === null) failedStarts?.add(start);
    return result;
  }
  if (char === "[") {
    const result = consumeJsonArray(
      source,
      start,
      limit,
      hooks,
      depth + 1,
      escapedQuotes,
      failedStarts,
    );
    if (result === null) failedStarts?.add(start);
    return result;
  }
  for (const literal of ["true", "false", "null"] as const) {
    if (start + literal.length <= limit && source.startsWith(literal, start)) {
      return {
        end: start + literal.length,
        output: literal,
        changed: false,
      };
    }
  }
  JSON_NUMBER.lastIndex = start;
  const number = JSON_NUMBER.exec(source);
  if (!number || number.index !== start || JSON_NUMBER.lastIndex > limit) return null;
  return {
    end: JSON_NUMBER.lastIndex,
    output: source.slice(start, JSON_NUMBER.lastIndex),
    changed: false,
  };
}

function consumeJsonObject(
  source: string,
  start: number,
  limit: number,
  hooks: JsonSanitizerHooks,
  depth: number,
  escapedQuotes: boolean,
  failedStarts: Set<number> | null,
): JsonParseResult {
  let cursor = start + 1;
  let output = "{";
  let changed = false;
  let whitespaceStart = cursor;
  cursor = skipWhitespace(source, cursor, limit);
  output += source.slice(whitespaceStart, cursor);
  if (cursor < limit && source[cursor] === "}") {
    return { end: cursor + 1, output: `${output}}`, changed: false };
  }
  while (cursor < limit) {
    const keyOpenLen = findOpeningQuoteLength(source, cursor, limit, escapedQuotes);
    if (keyOpenLen === 0) return null;
    const keyEnd = findJsonStringEnd(source, cursor + keyOpenLen, limit, keyOpenLen);
    if (keyEnd < 0) return null;
    const parsedKey = decodeJsonStringToken(source, cursor, keyEnd, keyOpenLen);
    if (!parsedKey) return null;
    const { token: keyToken, decoded: decodedKey } = parsedKey;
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
    cursor = skipWhitespace(source, keyEnd, limit);
    output += source.slice(whitespaceStart, cursor);
    if (cursor >= limit || source[cursor] !== ":") return null;
    output += ":";
    whitespaceStart = cursor + 1;
    cursor = skipWhitespace(source, whitespaceStart, limit);
    output += source.slice(whitespaceStart, cursor);

    const value = consumeJsonValue(
      source,
      cursor,
      limit,
      hooks,
      depth,
      escapedQuotes,
      failedStarts,
    );
    if (value === "depth") return "depth";
    if (!value) return null;
    if (sensitive) {
      const redacted = JSON.stringify(REDACTED_SECRET);
      if (value.changed || value.output !== redacted) changed = true;
      output += redacted;
    } else if (value.changed) {
      changed = true;
      output += value.output;
    } else {
      output += value.output;
    }

    whitespaceStart = value.end;
    cursor = skipWhitespace(source, value.end, limit);
    output += source.slice(whitespaceStart, cursor);
    if (cursor < limit && source[cursor] === ",") {
      output += ",";
      whitespaceStart = cursor + 1;
      cursor = skipWhitespace(source, whitespaceStart, limit);
      output += source.slice(whitespaceStart, cursor);
      continue;
    }
    if (cursor < limit && source[cursor] === "}") {
      return { end: cursor + 1, output: `${output}}`, changed };
    }
    return null;
  }
  return null;
}

function consumeJsonArray(
  source: string,
  start: number,
  limit: number,
  hooks: JsonSanitizerHooks,
  depth: number,
  escapedQuotes: boolean,
  failedStarts: Set<number> | null,
): JsonParseResult {
  let cursor = start + 1;
  let output = "[";
  let changed = false;
  let whitespaceStart = cursor;
  cursor = skipWhitespace(source, cursor, limit);
  output += source.slice(whitespaceStart, cursor);
  if (cursor < limit && source[cursor] === "]") {
    return { end: cursor + 1, output: `${output}]`, changed: false };
  }
  while (cursor < limit) {
    const value = consumeJsonValue(
      source,
      cursor,
      limit,
      hooks,
      depth,
      escapedQuotes,
      failedStarts,
    );
    if (value === "depth") return "depth";
    if (!value) return null;
    if (value.changed) {
      changed = true;
      output += value.output;
    } else {
      output += value.output;
    }
    whitespaceStart = value.end;
    cursor = skipWhitespace(source, value.end, limit);
    output += source.slice(whitespaceStart, cursor);
    if (cursor < limit && source[cursor] === ",") {
      output += ",";
      whitespaceStart = cursor + 1;
      cursor = skipWhitespace(source, whitespaceStart, limit);
      output += source.slice(whitespaceStart, cursor);
      continue;
    }
    if (cursor < limit && source[cursor] === "]") {
      return { end: cursor + 1, output: `${output}]`, changed };
    }
    return null;
  }
  return null;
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
    const parsed = consumeJsonValue(value, start, value.length, hooks, depth, false, null);
    if (!parsed || parsed === "depth" || value.slice(parsed.end).trim().length > 0) {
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
    const end = findJsonStringEnd(value, start + 1, value.length, 1);
    if (end > start && value.slice(end).trim().length === 0) {
      const parsedToken = decodeJsonStringToken(value, start, end, 1);
      if (parsedToken !== null) {
        const nested = sanitizeJsonStringValue(parsedToken.decoded, hooks, depth + 1);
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

function buildOpenBracketChainLengths(value: string): Int32Array {
  const lengths = new Int32Array(value.length);
  let nextNonWs = value.length;
  for (let index = value.length - 1; index >= 0; index -= 1) {
    const code = value.charCodeAt(index);
    if (code === 32 || code === 9 || code === 13 || code === 10) {
      continue;
    }
    if (code === 91) {
      lengths[index] =
        nextNonWs < value.length && value.charCodeAt(nextNonWs) === 91
          ? lengths[nextNonWs]! + 1
          : 1;
    }
    nextNonWs = index;
  }
  return lengths;
}

function buildNextEscapedQuoteIndex(value: string): Int32Array {
  const next = new Int32Array(value.length + 1);
  let last = value.length;
  next[value.length] = last;
  for (let index = value.length - 1; index >= 0; index -= 1) {
    if (value[index] === "\\" && value[index + 1] === '"') {
      last = index;
    }
    next[index] = last;
  }
  return next;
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
  const nextEscapedQuote = value.includes('\\"')
    ? buildNextEscapedQuoteIndex(value)
    : null;
  const escapedCandidates = nextEscapedQuote
    ? findBalancedEscapedContainers(value)
    : null;
  const openBracketChains =
    candidates.size > 0 || (escapedCandidates && escapedCandidates.size > 0)
      ? buildOpenBracketChainLengths(value)
      : null;
  const failedJson = new Set<number>();
  const failedEscaped = escapedCandidates ? new Set<number>() : null;
  const maxAllowedChain = MAX_JSON_DEPTH - depth;
  let output = "";
  let index = 0;
  while (index < value.length) {
    const char = value[index] ?? "";
    if (
      (char === "{" || char === "[") &&
      candidates.has(index) &&
      !failedJson.has(index) &&
      (char !== "[" || (openBracketChains?.[index] ?? 0) <= maxAllowedChain)
    ) {
      const end = candidates.get(index) ?? index;
      const firstInner = skipWhitespace(value, index + 1, end);
      const openerOk =
        char === "{"
          ? value[firstInner] === "}" || value[firstInner] === '"'
          : value[firstInner] === "]" || isJsonValueOpener(value, firstInner, end, false);
      if (openerOk) {
        const parsed = consumeJsonValue(
          value,
          index,
          end,
          hooks,
          depth,
          false,
          failedJson,
        );
        if (parsed && parsed !== "depth" && parsed.end === end) {
          output += parsed.changed ? parsed.output : value.slice(index, end);
          index = end;
          continue;
        }
      }
    }
    if (
      escapedCandidates &&
      nextEscapedQuote &&
      failedEscaped &&
      !candidates.has(index) &&
      (char === "{" || char === "[") &&
      escapedCandidates.has(index) &&
      !failedEscaped.has(index) &&
      (char !== "[" || (openBracketChains?.[index] ?? 0) <= maxAllowedChain)
    ) {
      const end = escapedCandidates.get(index) ?? index;
      if (end > index && nextEscapedQuote[index]! + 1 < end) {
        const firstInner = skipWhitespace(value, index + 1, end);
        const openerOk =
          char === "{"
            ? value[firstInner] === "}" ||
              value[firstInner] === '"' ||
              (value[firstInner] === "\\" &&
                firstInner + 1 < end &&
                value[firstInner + 1] === '"')
            : value[firstInner] === "]" ||
              isJsonValueOpener(value, firstInner, end, true);
        if (openerOk) {
          const parsed = consumeJsonValue(
            value,
            index,
            end,
            hooks,
            depth,
            true,
            failedEscaped,
          );
          if (parsed && parsed !== "depth" && parsed.end === end) {
            output += parsed.changed ? parsed.output : value.slice(index, end);
            index = end;
            continue;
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
