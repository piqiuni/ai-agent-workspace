import { redactSwarmText } from "../../agySwarm/firewall.js";

const URL_PATTERN = /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'`<>]+/g;
const HEADER_PATTERN = /\b(?:cookie|set-cookie|authorization)[ \t]*:[^\r\n]*/gi;
const KNOWN_TOKEN_PATTERN =
  /\b(?:github_pat_[A-Za-z0-9_]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9._-]{6,})\b/g;
const CREDENTIAL_KEY_SOURCE =
  "[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|master[_-]?key|encryption[_-]?key|client[_-]?key|app[_-]?key|ssh[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|token|password|passwd|passphrase|secret|cookie|cookies|authorization|credential|credentials|apiKey|accessToken|refreshToken|privateKey|clientSecret|secretKey)";
const EMPHASIS = "(?:\\*\\*|__|`)";
const DECORATION = "(?:\\\\*[\"']|\\*\\*|__|[*_`])*";
const QUOTED_VALUE = "(?:\\\\*[\"'])(?:\\\\.|[^\"'\\\\\\r\\n])*(?:\\\\*[\"'])";
const STYLED_VALUE = "(?:\\*\\*|__|`)[^\\r\\n]*?(?:\\*\\*|__|`)";
const VALUE_PATTERN =
  `(?:${QUOTED_VALUE}|${STYLED_VALUE}|\\{[^{}\\r\\n]{0,512}\\}|\\[[^\\[\\]\\r\\n]{0,512}\\]|[^\\s,;}\\]\\r\\n]+)`;
const CREDENTIAL_ASSIGNMENT = new RegExp(
  `((?<![A-Za-z0-9_])${DECORATION}${CREDENTIAL_KEY_SOURCE}${DECORATION}\\s*[:=]\\s*)(${VALUE_PATTERN})`,
  "gi",
);
const CREDENTIAL_KEY_NAME = new RegExp(`^${CREDENTIAL_KEY_SOURCE}$`, "i");
const EMPHASIZED_COLON_ASSIGNMENT = new RegExp(
  `((?<![A-Za-z0-9_])${EMPHASIS}(?:${CREDENTIAL_KEY_SOURCE})\\s*[:=]\\s*${EMPHASIS})(\\s*)(${VALUE_PATTERN})`,
  "gi",
);
const WINDOWS_DRIVE_START = /^[A-Za-z]:[\\/]/;
const SAFE_HTTP_ROUTE =
  /^\/(?:api|v\d+|graphql|health|metrics)(?:\/[A-Za-z0-9._~-]+)*\/?(?=$|[\s"'`<>)\]},;])/i;
const POSIX_ABSOLUTE_START = /^\/[A-Za-z0-9._~-]+(?:[\\/]|$)/;
const HARD_PATH_STOPS = new Set([
  "\r",
  "\n",
  '"',
  "'",
  "`",
  "<",
  ">",
  "|",
  ",",
  ";",
  "。",
  "，",
  "；",
  "：",
  "！",
  "？",
]);

export function sanitizeProjectionText(value: string): string {
  let text = redactYamlBlockScalars(value);
  text = redactStrictAbsolutePaths(text);
  text = text.replace(URL_PATTERN, "[redacted-url]");
  text = text.replace(HEADER_PATTERN, "[redacted-header]");
  text = redactEmphasizedColonAssignments(text);
  text = redactCredentialAssignments(text);
  text = redactSwarmText(text);
  text = redactEmphasizedColonAssignments(text);
  text = redactCredentialAssignments(text);
  return text.replace(KNOWN_TOKEN_PATTERN, "[redacted-key]");
}

function redactCredentialAssignments(value: string): string {
  return value.replace(
    CREDENTIAL_ASSIGNMENT,
    (_match, prefix: string, assigned: string) =>
      `${prefix}${redactedAssignedValue(assigned)}`,
  );
}

function redactEmphasizedColonAssignments(value: string): string {
  return value.replace(
    EMPHASIZED_COLON_ASSIGNMENT,
    (_match, prefix: string, whitespace: string, assigned: string) =>
      `${prefix}${whitespace}${redactedAssignedValue(assigned)}`,
  );
}

function redactedAssignedValue(value: string): string {
  const quote = /^(\\*["'`])/.exec(value)?.[1];
  if (quote) return `${quote}[redacted-secret]${quote}`;
  const emphasis = /^(\*\*|__)/.exec(value)?.[1];
  if (emphasis) return `${emphasis}[redacted-secret]${emphasis}`;
  return "[redacted-secret]";
}

function redactStrictAbsolutePaths(value: string): string {
  let output = "";
  let index = 0;
  while (index < value.length) {
    if (isPathStart(value, index)) {
      const end = consumePath(value, index);
      if (end > index + 2) {
        output += "[redacted-path]";
        index = end;
        continue;
      }
    }
    output += value[index] ?? "";
    index += 1;
  }
  return output;
}

function isPathStart(value: string, index: number): boolean {
  const previous = index > 0 ? value[index - 1] ?? "" : "";
  if (/[A-Za-z0-9_.-]/.test(previous)) return false;
  const rest = value.slice(index);
  if (WINDOWS_DRIVE_START.test(rest)) return true;
  if (rest.startsWith("\\\\")) {
    return /^\\\\[^\\/\s]+[\\/][^\\/\s]+/.test(rest);
  }
  if (rest.startsWith("~/") || rest.startsWith("~\\")) return true;
  return (
    rest.startsWith("/") &&
    !SAFE_HTTP_ROUTE.test(rest) &&
    POSIX_ABSOLUTE_START.test(rest)
  );
}

function consumePath(value: string, start: number): number {
  let index = start;
  let parentheses = 0;
  let brackets = 0;
  let braces = 0;
  while (index < value.length) {
    const char = value[index] ?? "";
    if (HARD_PATH_STOPS.has(char)) break;
    if (char === ")" && parentheses === 0) {
      const next = value[index + 1] ?? "";
      if (next !== "\\" && next !== "/") break;
    }
    if (char === "]" && brackets === 0) break;
    if (char === "}" && braces === 0) break;
    if (char === "(") parentheses += 1;
    else if (char === ")" && parentheses > 0) parentheses -= 1;
    else if (char === "[") brackets += 1;
    else if (char === "]" && brackets > 0) brackets -= 1;
    else if (char === "{") braces += 1;
    else if (char === "}" && braces > 0) braces -= 1;
    index += 1;
  }
  return index;
}

function redactYamlBlockScalars(value: string): string {
  if (!/[|>]/.test(value)) return value;
  const eol = value.includes("\r\n") ? "\r\n" : "\n";
  const lines = value.split(/\r?\n/);
  const output: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const header = lines[index] ?? "";
    const parsed = parseYamlBlockHeader(header);
    if (!parsed || !CREDENTIAL_KEY_NAME.test(parsed.key)) {
      output.push(header);
      continue;
    }
    let cursor = index + 1;
    let lastContent = -1;
    let contentIndent = "";
    while (cursor < lines.length) {
      const line = lines[cursor] ?? "";
      if (line.trim().length === 0) {
        cursor += 1;
        continue;
      }
      const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
      if (indent.length <= parsed.indentWidth) break;
      if (!contentIndent) contentIndent = indent;
      lastContent = cursor;
      cursor += 1;
    }
    output.push(header);
    if (lastContent > index) {
      output.push(`${contentIndent}[redacted-secret]`);
      for (let trailing = lastContent + 1; trailing < cursor; trailing += 1) {
        output.push(lines[trailing] ?? "");
      }
      index = cursor - 1;
    }
  }
  return output.join(eol);
}

function parseYamlBlockHeader(
  line: string,
): { readonly key: string; readonly indentWidth: number } | null {
  const content = line.endsWith("\r") ? line.slice(0, -1) : line;
  const leading = /^[ \t]*/.exec(content)?.[0] ?? "";
  let cursor = leading.length;
  const list = /^-[ \t]+/.exec(content.slice(cursor));
  if (list) cursor += list[0].length;
  const parsedKey = parseYamlKey(content, cursor);
  if (!parsedKey) return null;
  cursor = skipHorizontalSpaces(content, parsedKey.next);
  if (content[cursor] !== ":") return null;
  cursor = skipHorizontalSpaces(content, cursor + 1);
  while (cursor < content.length) {
    const char = content[cursor] ?? "";
    if (char === "|" || char === ">") {
      let end = cursor + 1;
      while (end < content.length && !/[ \t]/.test(content[end] ?? "")) end += 1;
      const indicator = content.slice(cursor, end);
      if (!/^[|>](?:[+-][1-9]?|[1-9][+-]?)?$/.test(indicator)) return null;
      if (!/^[ \t]*(?:#.*)?$/.test(content.slice(end))) return null;
      return { key: parsedKey.key, indentWidth: leading.length };
    }
    if (char === "&" || char === "!") {
      if (char === "!" && content[cursor + 1] === "<") {
        const close = content.indexOf(">", cursor + 2);
        if (close < 0) return null;
        cursor = close + 1;
      } else {
        let end = cursor + 1;
        while (end < content.length && !/[ \t]/.test(content[end] ?? "")) end += 1;
        cursor = end;
      }
      cursor = skipHorizontalSpaces(content, cursor);
      continue;
    }
    return null;
  }
  return null;
}

function parseYamlKey(
  line: string,
  start: number,
): { readonly key: string; readonly next: number } | null {
  const quote = line[start];
  if (quote === '"' || quote === "'") {
    let cursor = start + 1;
    let key = "";
    while (cursor < line.length) {
      const char = line[cursor] ?? "";
      if (quote === '"' && char === "\\") {
        key += line[cursor + 1] ?? "";
        cursor += 2;
        continue;
      }
      if (char === quote) {
        if (quote === "'" && line[cursor + 1] === "'") {
          key += "'";
          cursor += 2;
          continue;
        }
        return { key, next: cursor + 1 };
      }
      key += char;
      cursor += 1;
    }
    return null;
  }
  const match = /^[A-Za-z0-9_.-]+/.exec(line.slice(start));
  return match ? { key: match[0], next: start + match[0].length } : null;
}

function skipHorizontalSpaces(line: string, start: number): number {
  let cursor = start;
  while (line[cursor] === " " || line[cursor] === "\t") cursor += 1;
  return cursor;
}
