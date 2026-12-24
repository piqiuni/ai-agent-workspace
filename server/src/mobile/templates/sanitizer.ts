import { sanitizeJsonAwareText } from "./jsonSanitizer.js";
import { redactAbsolutePathValue, redactPaths } from "./pathSanitizer.js";

const PRIVATE_KEY_BLOCK =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi;
const PRIVATE_KEY_MARKER =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|-----END [A-Z0-9 ]*PRIVATE KEY-----/gi;
const COOKIE_HEADER =
  /\b(?:cookie|set-cookie|authorization)[ \t]*:(?![ \t]*(?:[|>]|(?:(?:&[^ \t]+|!(?:<[^>]+>|[^ \t]*))[ \t]*)+[|>]))[^\n]+/gi;
const CREDENTIAL_KEY_SOURCE =
  "[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|master[_-]?key|encryption[_-]?key|client[_-]?key|app[_-]?key|ssh[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|token|password|passwd|passphrase|secret|cookie|cookies|authorization|credential|credentials)";
const CREDENTIAL_KEY_NAME = new RegExp(`^${CREDENTIAL_KEY_SOURCE}$`, "i");
const QUOTED_CREDENTIAL_ASSIGNMENT = new RegExp(
  `(["'])(${CREDENTIAL_KEY_SOURCE})\\1(\\s*[:=]\\s*)(["'])((?:\\\\.|(?!\\4)[^\\\\\\r\\n])+)\\4`,
  "gi",
);
const QUOTED_CREDENTIAL_VALUE_ASSIGNMENT = new RegExp(
  `(?<![A-Za-z0-9_.-])(${CREDENTIAL_KEY_SOURCE})(\\s*[:=]\\s*)(["'])((?:\\\\.|(?!\\3)[^\\\\\\r\\n])+)\\3`,
  "gi",
);
const QUOTED_CREDENTIAL_KEY_ASSIGNMENT = new RegExp(
  `(["'])(${CREDENTIAL_KEY_SOURCE})\\1(\\s*[:=]\\s*)(?![\\[\\{"'|>])(?![ \\t]*(?:(?:&[^ \\t]+|!(?:<[^>]+>|[^ \\t]*))[ \\t]*)+[|>])([^\\s,;}\\]]+)`,
  "gi",
);
const CREDENTIAL_ASSIGNMENT = new RegExp(
  `(?<![A-Za-z0-9_.-])(${CREDENTIAL_KEY_SOURCE})(\\s*[:=]\\s*)(?![\\[\\{"'|>])(?![ \\t]*(?:(?:&[^ \\t]+|!(?:<[^>]+>|[^ \\t]*))[ \\t]*)+[|>])([^\\s,;}\\]]+)`,
  "gi",
);
const SESSION_COOKIE = /\b(?:ch_session|sessionid|session_id)=[^\s]+/gi;
const BEARER_VALUE = /\bBearer\s+[^\s]+/gi;
const KNOWN_TOKENS = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/gi,
  /\bgithub_pat_[A-Za-z0-9_]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{16,}/g,
  /\bya29\.[0-9A-Za-z._-]{16,}/g,
  /\bglpat-[A-Za-z0-9_-]{8,}/g,
  /\bnpm_[A-Za-z0-9]{8,}/g,
  /\bhf_[A-Za-z0-9]{8,}/g,
] as const;

function skipHorizontalSpaces(line: string, start: number): number {
  let cursor = start;
  while (line[cursor] === " " || line[cursor] === "\t") cursor += 1;
  return cursor;
}

function parseYamlKey(
  line: string,
  start: number,
): { key: string; next: number } | null {
  const first = line[start];
  if (first === '"') {
    let cursor = start + 1;
    let key = "";
    while (cursor < line.length) {
      const char = line[cursor] ?? "";
      if (char === "\\") {
        key += line[cursor + 1] ?? "";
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
    let key = "";
    while (cursor < line.length) {
      const char = line[cursor] ?? "";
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
  const content = line.endsWith("\r") ? line.slice(0, -1) : line;
  const prefix = /^[ \t]*(?:-[ \t]+)?/.exec(content)?.[0] ?? "";
  let cursor = prefix.length;
  const parsedKey = parseYamlKey(content, cursor);
  if (!parsedKey) return null;
  cursor = skipHorizontalSpaces(content, parsedKey.next);
  if (content[cursor] !== ":") return null;
  cursor = skipHorizontalSpaces(content, cursor + 1);
  while (cursor < content.length) {
    const char = content[cursor] ?? "";
    if (char === "|" || char === ">") {
      let end = cursor + 1;
      while (end < content.length && !/[ \t]/.test(content[end] ?? "")) {
        end += 1;
      }
      const indicator = content.slice(cursor, end);
      if (!/^[|>](?:[+-][1-9]?|[1-9][+-]?)?$/.test(indicator)) return null;
      if (!/^[ \t]*(?:#.*)?$/.test(content.slice(end))) return null;
      return { key: parsedKey.key, indentWidth: prefix.length };
    }
    if (char === "&" || char === "!") {
      if (char === "!" && content[cursor + 1] === "<") {
        const closeIndex = content.indexOf(">", cursor + 2);
        if (closeIndex < 0) return null;
        cursor = closeIndex + 1;
      } else if (
        char === "!" &&
        (cursor + 1 >= content.length ||
          content[cursor + 1] === " " ||
          content[cursor + 1] === "\t")
      ) {
        cursor += 1;
      } else {
        let end = cursor + 1;
        while (end < content.length && !/[ \t]/.test(content[end] ?? "")) {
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
  const lines = value.split("\n");
  const output: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const header = lines[index] ?? "";
    const parsed = parseYamlBlockScalarHeader(header);
    if (!parsed || !CREDENTIAL_KEY_NAME.test(parsed.key)) {
      output.push(header);
      continue;
    }
    const headerIndent = parsed.indentWidth;
    let cursor = index + 1;
    let lastContent = -1;
    let contentIndent = "";
    while (cursor < lines.length) {
      const line = (lines[cursor] ?? "").replace(/\r$/, "");
      if (line.trim().length === 0) {
        cursor += 1;
        continue;
      }
      const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
      if (indent.length <= headerIndent) break;
      if (lastContent < 0) contentIndent = indent;
      lastContent = cursor;
      cursor += 1;
    }
    output.push(header);
    if (lastContent >= index + 1) {
      output.push(`${contentIndent}[redacted-secret]`);
      for (let trailing = lastContent + 1; trailing < cursor; trailing += 1) {
        output.push(lines[trailing] ?? "");
      }
      index = cursor - 1;
    }
  }
  return output.join("\n");
}

function isSensitiveCredentialKey(key: string): boolean {
  return CREDENTIAL_KEY_NAME.test(key);
}

const CONTROL_AND_FORMAT_CHARS =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const LINE_SEPARATORS = /[\u2028\u2029]/g;

function stripControlAndFormat(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(LINE_SEPARATORS, "\n")
    .replace(/\t/g, "  ")
    .replace(CONTROL_AND_FORMAT_CHARS, "");
}

function sanitizePlainText(value: string): string {
  let result = sanitizeYamlCredentialBlocks(value)
    .replace(PRIVATE_KEY_BLOCK, "[redacted-secret]")
    .replace(PRIVATE_KEY_MARKER, "[redacted-secret]")
    .replace(COOKIE_HEADER, "[redacted-cookie]")
    .replace(SESSION_COOKIE, "[redacted-cookie]")
    .replace(
      QUOTED_CREDENTIAL_ASSIGNMENT,
      (
        _match,
        keyQuote: string,
        key: string,
        separator: string,
        valueQuote: string,
      ) =>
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
    .replace(BEARER_VALUE, "Bearer [redacted-secret]");
  result = redactPaths(result);
  for (const pattern of KNOWN_TOKENS) {
    result = result.replace(pattern, "[redacted-secret]");
  }
  return result;
}

const JSON_SANITIZER_HOOKS = {
  isSensitiveKey: isSensitiveCredentialKey,
  sanitizeText: sanitizePlainText,
  sanitizeWholeValue: redactAbsolutePathValue,
};

function runSingleSanitizePass(value: string): string {
  const jsonSanitized = sanitizeJsonAwareText(value, JSON_SANITIZER_HOOKS);
  return sanitizePlainText(jsonSanitized);
}

/**
 * Two-pass redaction: first pass runs on unstripped input so word/path
 * boundaries trigger at control/format chars; then C0/C1, zero-width, bidi,
 * and line-separator characters are stripped/normalized; second pass catches
 * tokens/keys/paths that were split apart by those invisible characters.
 */
export function sanitizeMobileTemplateText(value: string): string {
  const pass1 = runSingleSanitizePass(value);
  const cleaned = stripControlAndFormat(pass1);
  return runSingleSanitizePass(cleaned);
}
