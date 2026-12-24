const REDACTED_PATH = "[redacted-path]";
const HTTP_METHOD_PATTERN =
  /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)[ \t]+/g;
const POSIX_ABSOLUTE_ROOTS = new Set([
  "actions-runner",
  "app",
  "applications",
  "apps",
  "bin",
  "boot",
  "build",
  "builds",
  "code",
  "data",
  "dev",
  "etc",
  "github",
  "home",
  "lib",
  "lib32",
  "lib64",
  "library",
  "media",
  "mnt",
  "nix",
  "opt",
  "private",
  "proc",
  "project",
  "projects",
  "repo",
  "repos",
  "root",
  "run",
  "sbin",
  "sdcard",
  "share",
  "snap",
  "srv",
  "storage",
  "sys",
  "system",
  "tmp",
  "users",
  "usr",
  "var",
  "volumes",
  "work",
  "workspace",
  "workspaces",
  "www",
]);
const DELIMITER_PAIRS = new Map<string, string>([
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
  ["\u00AB", "\u00BB"],
  ["\u2018", "\u2019"],
  ["\u201C", "\u201D"],
  ["\u2039", "\u203A"],
  ["\u3008", "\u3009"],
  ["\u300A", "\u300B"],
  ["\u300C", "\u300D"],
  ["\u300E", "\u300F"],
  ["\u3010", "\u3011"],
  ["\u3014", "\u3015"],
  ["\uFF08", "\uFF09"],
]);
const HTTP_ROUTE_ROOTS = new Set(["app", "projects", "users"]);
const HTTP_ROUTE_SEGMENT = /^[A-Za-z0-9._~-]+$/;
const HTTP_ROUTE_PARAM = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const HTTP_ROUTE_COMPONENT =
  /^[A-Za-z0-9._~=&%+!$()*+,;:@?\[\]-]+$/;
const HTTP_ROUTE_PLACEHOLDERS = /\[redacted-(?:cookie|path|secret)\]/g;
const HTTP_ROUTE_STOP_CHARS = new Set([
  '"',
  "'",
  "`",
  "<",
  ">",
  "|",
  ",",
  ";",
  ")",
  "\u00BB",
  "\u2013",
  "\u2014",
  "\u2019",
  "\u201D",
  "\u2026",
  "\u203A",
  "\u3002",
  "\u3009",
  "\u300B",
  "\u300D",
  "\u300F",
  "\u3011",
  "\u3015",
  "\uFF09",
  "\uFF0C",
  "\uFF1A",
  "\uFF1B",
]);
const SENSITIVE_ROUTE_PARTS = new Set([
  "authorization",
  "aws",
  "backup",
  "backups",
  "config",
  "configs",
  "cookie",
  "cookies",
  "credential",
  "credentials",
  "dotenv",
  "dsa",
  "dump",
  "dumps",
  "ecdsa",
  "ed25519",
  "env",
  "git",
  "home",
  "key",
  "keys",
  "passphrase",
  "passwd",
  "password",
  "pem",
  "private",
  "root",
  "rsa",
  "secret",
  "secrets",
  "ssh",
  "token",
  "tokens",
  "workspace",
]);

interface TextSpan {
  start: number;
  end: number;
}

interface ParsedHttpRoute {
  fullStart: number;
  fullEnd: number;
  pathStart: number;
  pathEnd: number;
  punctuation: string;
  action: "ignore" | "preserve" | "redact";
}

type PathKind = "file" | "home" | "posix" | "rooted" | "unc" | "windows";

function splitTrailingSentencePunctuation(path: string): {
  path: string;
  punctuation: string;
} {
  const match =
    /^(.*?)([.!?:;\u3002\uFF01\uFF0E\uFF1A\uFF1B\uFF1F]+)$/.exec(path);
  if (!match || !match[1]) return { path, punctuation: "" };
  return { path: match[1], punctuation: match[2] ?? "" };
}

function isUnicodeBoundaryChar(code: number): boolean {
  return (
    code === 0x00ab ||
    code === 0x00bb ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2010 && code <= 0x2027) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2030 && code <= 0x205e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2039 ||
    code === 0x203a ||
    (code >= 0x3000 && code <= 0x303f) ||
    code === 0xfeff ||
    (code >= 0xff01 && code <= 0xff0f) ||
    (code >= 0xff1a && code <= 0xff20) ||
    (code >= 0xff3b && code <= 0xff40) ||
    (code >= 0xff5b && code <= 0xff65)
  );
}

function isPathBoundary(value: string, index: number): boolean {
  if (index === 0) return true;
  const code = value.charCodeAt(index - 1);
  const isAsciiWordOrRelative =
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x2d ||
    code === 0x2e ||
    code === 0x2f ||
    code === 0x5c ||
    code === 0x5f ||
    code === 0x7e;
  if (isAsciiWordOrRelative) return false;
  if (code <= 0x7f) return true;
  return isUnicodeBoundaryChar(code);
}

function isUrlSchemeBefore(value: string, slashIndex: number): boolean {
  if (value[slashIndex - 1] !== ":") return false;
  let cursor = slashIndex - 2;
  while (cursor >= 0 && /[A-Za-z0-9+.-]/.test(value[cursor] ?? "")) {
    cursor -= 1;
  }
  const scheme = value.slice(cursor + 1, slashIndex - 1);
  return /^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme);
}

function isPathStopChar(char: string): boolean {
  if (/\s/.test(char)) return true;
  if ('"\'`<>|,;)]}'.includes(char)) return true;
  return isUnicodeBoundaryChar(char.charCodeAt(0));
}

function consumePathToken(value: string, start: number): number {
  let cursor = start;
  while (cursor < value.length) {
    const char = value[cursor] ?? "";
    if (char === "'" || char === '"') {
      const next = value[cursor + 1] ?? "";
      if (/[A-Za-z0-9._-]/.test(next)) {
        cursor += 2;
        continue;
      }
      break;
    }
    if (isPathStopChar(char)) break;
    cursor += 1;
  }
  return cursor;
}

function detectPathKind(value: string, start: number): PathKind | null {
  if (value.slice(start, start + 7).toLowerCase() === "file://") return "file";
  if (/^[A-Za-z]:[\\/]/.test(value.slice(start, start + 3))) {
    return "windows";
  }
  if (value[start] === "\\" && value[start + 1] === "\\") return "unc";
  if (value[start] === "\\") return "rooted";
  if (value[start] === "~") {
    let cursor = start + 1;
    while (/[A-Za-z0-9._-]/.test(value[cursor] ?? "")) cursor += 1;
    if (value[cursor] === "/" || value[cursor] === "\\") return "home";
  }
  if (value[start] === "/") return "posix";
  return null;
}

function normalizedPathSegments(path: string): string[] {
  const segments: string[] = [];
  for (const segment of path.replace(/\\/g, "/").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments;
}

function isRootedSensitiveSegment(segment: string | undefined): boolean {
  return Boolean(
    segment &&
      (POSIX_ABSOLUTE_ROOTS.has(segment.toLowerCase()) ||
        segment.startsWith(".")),
  );
}

function isValidKindPath(corePath: string, kind: PathKind): boolean {
  switch (kind) {
    case "file":
      return corePath.toLowerCase().startsWith("file://");
    case "windows":
      return /^[A-Za-z]:[\\/]/.test(corePath);
    case "rooted": {
      if (!corePath.startsWith("\\") || corePath.startsWith("\\\\")) return false;
      const segments = normalizedPathSegments(corePath);
      return isRootedSensitiveSegment(segments[0]);
    }
    case "unc": {
      if (!corePath.startsWith("\\\\")) return false;
      const segments = normalizedPathSegments(corePath);
      if (isRootedSensitiveSegment(segments[0])) return true;
      const rest = corePath.slice(2);
      return rest.length > 0 && !rest.includes("\\\\") && rest.includes("\\");
    }
    case "home":
      return /^~[A-Za-z0-9._-]*[\\/]/.test(corePath);
    case "posix": {
      if (!corePath.startsWith("/")) return false;
      const segments = normalizedPathSegments(corePath);
      return isRootedSensitiveSegment(segments[0]);
    }
  }
}

export function redactAbsolutePathValue(value: string): string | null {
  const { path: corePath, punctuation } = splitTrailingSentencePunctuation(value);
  const kind = detectPathKind(corePath, 0);
  if (!kind || !isValidKindPath(corePath, kind)) return null;
  return `${REDACTED_PATH}${punctuation}`;
}

function findClosingDelimiter(
  value: string,
  start: number,
  closer: string,
): number {
  for (let cursor = start; cursor < value.length; cursor += 1) {
    const char = value[cursor] ?? "";
    if (char === "\n" || char === "\r") return -1;
    if (
      (closer === '"' || closer === "'" || closer === "`") &&
      char === "\\"
    ) {
      cursor += 1;
      continue;
    }
    if (char === closer) return cursor;
  }
  return -1;
}

function hasSensitiveRoutePart(value: string): boolean {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((part) => SENSITIVE_ROUTE_PARTS.has(part));
}

function isSafeRouteQuery(query: string): boolean {
  if (query.length === 0) return false;
  const normalized = query.replace(HTTP_ROUTE_PLACEHOLDERS, "redacted");
  if (!HTTP_ROUTE_COMPONENT.test(normalized)) return false;
  for (const component of query.split("&")) {
    const equals = component.indexOf("=");
    const key = equals >= 0 ? component.slice(0, equals) : component;
    const rawValue = equals >= 0 ? component.slice(equals + 1) : "";
    if (/^\[redacted-(?:cookie|path|secret)\]$/.test(rawValue)) continue;
    if (
      hasSensitiveRoutePart(key.replace(/\[|\]/g, "_")) ||
      hasSensitiveRoutePart(rawValue)
    ) {
      return false;
    }
  }
  return true;
}

function isSafeRouteFragment(fragment: string): boolean {
  if (fragment.length === 0) return false;
  const normalized = fragment.replace(HTTP_ROUTE_PLACEHOLDERS, "redacted");
  return (
    HTTP_ROUTE_COMPONENT.test(normalized) &&
    !hasSensitiveRoutePart(normalized)
  );
}

function isSafeGenericRoutePath(segments: readonly string[]): boolean {
  if (segments.length === 0) return false;
  let finalSegmentIsParam = false;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? "";
    if (segment === "." || segment === "..") return false;
    const param = HTTP_ROUTE_PARAM.exec(segment);
    if (param) {
      if (hasSensitiveRoutePart(param[1] ?? "")) return false;
      finalSegmentIsParam = index === segments.length - 1;
      continue;
    }
    if (
      !HTTP_ROUTE_SEGMENT.test(segment) ||
      segment.startsWith(".") ||
      hasSensitiveRoutePart(segment)
    ) {
      return false;
    }
    finalSegmentIsParam = false;
  }
  const finalSegment = segments.at(-1) ?? "";
  return finalSegmentIsParam || !/\.[A-Za-z0-9_-]{1,8}$/.test(finalSegment);
}

function classifyHttpApiRoutePath(
  path: string,
): "ignore" | "preserve" | "redact" {
  if (!path.startsWith("/")) return "ignore";
  const hashIndex = path.indexOf("#");
  const beforeFragment = hashIndex >= 0 ? path.slice(0, hashIndex) : path;
  const fragment = hashIndex >= 0 ? path.slice(hashIndex + 1) : null;
  const queryIndex = beforeFragment.indexOf("?");
  const basePath =
    queryIndex >= 0 ? beforeFragment.slice(0, queryIndex) : beforeFragment;
  const query =
    queryIndex >= 0 ? beforeFragment.slice(queryIndex + 1) : null;
  if (
    !basePath.startsWith("/") ||
    basePath.includes("//") ||
    (query !== null && !isSafeRouteQuery(query)) ||
    (fragment !== null && !isSafeRouteFragment(fragment))
  ) {
    return "redact";
  }
  const rawSegments = basePath.split("/").slice(1);
  const segments =
    rawSegments.at(-1) === "" ? rawSegments.slice(0, -1) : rawSegments;
  const root = segments[0] ?? "";
  if (!HTTP_ROUTE_ROOTS.has(root)) {
    if (POSIX_ABSOLUTE_ROOTS.has(root.toLowerCase())) return "redact";
    return isSafeGenericRoutePath(segments) ? "preserve" : "redact";
  }
  if (segments.length < 2) {
    return "redact";
  }
  let finalSegmentIsParam = false;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? "";
    const param = HTTP_ROUTE_PARAM.exec(segment);
    if (param) {
      if (hasSensitiveRoutePart(param[1] ?? "")) return "redact";
      finalSegmentIsParam = index === segments.length - 1;
      continue;
    }
    if (
      !HTTP_ROUTE_SEGMENT.test(segment) ||
      segment === "." ||
      segment === ".." ||
      hasSensitiveRoutePart(segment)
    ) {
      return "redact";
    }
    finalSegmentIsParam = false;
  }
  const finalSegment = segments.at(-1) ?? "";
  return finalSegmentIsParam || !/\.[A-Za-z0-9_-]{1,8}$/.test(finalSegment)
    ? "preserve"
    : "redact";
}

function scanExplicitHttpRoutes(value: string): ParsedHttpRoute[] {
  const routes: ParsedHttpRoute[] = [];
  HTTP_METHOD_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTTP_METHOD_PATTERN.exec(value)) !== null) {
    const start = match.index + match[0].length;
    const opener = value[start];
    if (!opener) continue;
    const closer = DELIMITER_PAIRS.get(opener);
    let fullStart = start;
    let fullEnd: number;
    let pathStart = start;
    let pathEnd: number;
    if (closer) {
      pathStart = start + 1;
      const closeIndex = findClosingDelimiter(value, pathStart, closer);
      if (closeIndex < 0) continue;
      pathEnd = closeIndex;
      fullEnd = closeIndex + 1;
    } else {
      let cursor = start;
      let braceDepth = 0;
      let bracketDepth = 0;
      while (cursor < value.length) {
        const char = value[cursor] ?? "";
        if (
          /\s/.test(char) ||
          HTTP_ROUTE_STOP_CHARS.has(char) ||
          (char === "}" && braceDepth === 0) ||
          (char === "]" && bracketDepth === 0)
        ) {
          break;
        }
        if (char === "{") braceDepth += 1;
        if (char === "}") braceDepth -= 1;
        if (char === "[") bracketDepth += 1;
        if (char === "]") bracketDepth -= 1;
        cursor += 1;
      }
      pathEnd = cursor;
      fullEnd = cursor;
    }
    const candidate = value.slice(pathStart, pathEnd);
    const { path: routePath, punctuation } =
      splitTrailingSentencePunctuation(candidate);
    routes.push({
      fullStart,
      fullEnd,
      pathStart,
      pathEnd,
      punctuation,
      action: classifyHttpApiRoutePath(routePath),
    });
    HTTP_METHOD_PATTERN.lastIndex = Math.max(
      HTTP_METHOD_PATTERN.lastIndex,
      fullEnd,
    );
  }
  return routes;
}

function redactUnsafeExplicitHttpRoutes(value: string): string {
  const routes = scanExplicitHttpRoutes(value);
  if (routes.every((route) => route.action !== "redact")) return value;
  let output = "";
  let cursor = 0;
  for (const route of routes) {
    if (route.fullStart < cursor) continue;
    output += value.slice(cursor, route.fullStart);
    if (route.action !== "redact") {
      output += value.slice(route.fullStart, route.fullEnd);
    } else {
      const opener = value.slice(route.fullStart, route.pathStart);
      const closer = value.slice(route.pathEnd, route.fullEnd);
      output += `${opener}${REDACTED_PATH}${route.punctuation}${closer}`;
    }
    cursor = route.fullEnd;
  }
  return output + value.slice(cursor);
}

function collectSafeHttpRouteSpans(value: string): TextSpan[] {
  return scanExplicitHttpRoutes(value)
    .filter((route) => route.action === "preserve")
    .map((route) => ({ start: route.pathStart, end: route.pathEnd }));
}

function overlapsSpan(
  spans: readonly TextSpan[],
  start: number,
  end: number,
): boolean {
  return spans.some((span) => start < span.end && end > span.start);
}

function lineEndFrom(value: string, start: number): number {
  for (let cursor = start; cursor < value.length; cursor += 1) {
    const char = value[cursor];
    if (char === "\n" || char === "\r") return cursor;
  }
  return value.length;
}

function redactDelimitedPaths(
  value: string,
  protectedSpans: readonly TextSpan[],
): string {
  const noCloserUntil = new Map<string, number>();
  let output = "";
  let index = 0;
  while (index < value.length) {
    const opener = value[index] ?? "";
    const closer = DELIMITER_PAIRS.get(opener);
    if (!closer) {
      output += opener;
      index += 1;
      continue;
    }
    const innerStart = index + 1;
    if (!detectPathKind(value, innerStart)) {
      output += opener;
      index += 1;
      continue;
    }
    const failedUntil = noCloserUntil.get(closer) ?? -1;
    if (innerStart <= failedUntil) {
      output += opener;
      index += 1;
      continue;
    }
    const closeIndex = findClosingDelimiter(value, innerStart, closer);
    if (closeIndex < 0) {
      noCloserUntil.set(closer, lineEndFrom(value, innerStart));
      output += opener;
      index += 1;
      continue;
    }
    const protectedAsWhole = protectedSpans.some(
      (span) => span.start === innerStart && span.end === closeIndex,
    );
    if (protectedAsWhole) {
      output += value.slice(index, closeIndex + 1);
      index = closeIndex + 1;
      continue;
    }
    const inner = value.slice(innerStart, closeIndex);
    if (inner.includes("\n") || inner.includes("\r")) {
      output += opener;
      index += 1;
      continue;
    }
    const redacted = redactAbsolutePathValue(inner);
    if (redacted === null) {
      output += opener;
      index += 1;
      continue;
    }
    output += `${opener}${redacted}${closer}`;
    index = closeIndex + 1;
  }
  return output;
}

function redactUnquotedPaths(
  value: string,
  protectedSpans: readonly TextSpan[],
): string {
  let output = "";
  let index = 0;
  while (index < value.length) {
    if (!isPathBoundary(value, index)) {
      output += value[index] ?? "";
      index += 1;
      continue;
    }
    const kind = detectPathKind(value, index);
    if (!kind) {
      output += value[index] ?? "";
      index += 1;
      continue;
    }
    const tokenEnd = consumePathToken(value, index);
    if (
      kind === "posix" &&
      value[index] === "/" &&
      value[index + 1] === "/" &&
      isUrlSchemeBefore(value, index)
    ) {
      output += value[index] ?? "";
      index += 1;
      continue;
    }
    if (overlapsSpan(protectedSpans, index, tokenEnd)) {
      output += value.slice(index, tokenEnd);
      index = tokenEnd;
      continue;
    }
    const token = value.slice(index, tokenEnd);
    const { path: corePath, punctuation } =
      splitTrailingSentencePunctuation(token);
    if (!isValidKindPath(corePath, kind)) {
      output += value[index] ?? "";
      index += 1;
      continue;
    }
    output += `${REDACTED_PATH}${punctuation}`;
    index = tokenEnd;
  }
  return output;
}

export function redactPaths(value: string): string {
  const withoutUnsafeRoutes = redactUnsafeExplicitHttpRoutes(value);
  const delimited = redactDelimitedPaths(
    withoutUnsafeRoutes,
    collectSafeHttpRouteSpans(withoutUnsafeRoutes),
  );
  return redactUnquotedPaths(delimited, collectSafeHttpRouteSpans(delimited));
}
