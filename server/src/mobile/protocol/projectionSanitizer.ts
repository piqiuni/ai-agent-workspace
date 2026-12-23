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
const EMPHASIZED_COLON_ASSIGNMENT = new RegExp(
  `((?<![A-Za-z0-9_])${EMPHASIS}(?:${CREDENTIAL_KEY_SOURCE})\\s*[:=]\\s*${EMPHASIS})(\\s*)(${VALUE_PATTERN})`,
  "gi",
);
const WINDOWS_DRIVE_START = /^[A-Za-z]:[\\/]/;
const POSIX_ROOTS =
  /^\/(?:Users|home|root|etc|var|tmp|opt|srv|mnt|private|usr|proc|sys|Volumes|Library|Applications|workspace|workspaces)(?:[\\/]|$)/i;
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
  let text = redactStrictAbsolutePaths(value);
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
  return rest.startsWith("/") && POSIX_ROOTS.test(rest);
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
