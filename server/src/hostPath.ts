import {
  HOST_CASE_SENSITIVITIES,
  HOST_PLATFORMS,
  type HostCaseSensitivity,
  type HostPathErrorCode,
  type HostPathSemantics,
  type HostPlatform,
} from "./contracts.js";

/**
 * Lexical, read-only resolution of `workspace:<workspaceId>/<relative>`
 * references against an explicit Host path semantics.
 *
 * This module never touches the filesystem and never consults
 * `process.platform`, `os.homedir()`, or the Gateway cwd. Persisted
 * `PathMapping`, verification, and write-capable delegation are separate
 * slices (ADR 0009).
 */

export class HostPathError extends Error {
  readonly code: HostPathErrorCode;

  constructor(code: HostPathErrorCode, message: string) {
    super(message);
    this.name = "HostPathError";
    this.code = code;
  }
}

export interface WorkspacePathContext {
  workspaceId: string;
  /** Host-canonical absolute workspace root as registered for this Host. */
  root: string;
  semantics: HostPathSemantics;
}

export interface ParsedWorkspaceRef {
  workspaceId: string;
  relative: string;
}

const WORKSPACE_REF_PREFIX = "workspace:";
const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_PATH_LENGTH = 4096;

function fail(code: HostPathErrorCode, message: string): never {
  throw new HostPathError(code, message);
}

function hasNul(value: string): boolean {
  return value.includes("\0");
}

function isPlatform(value: unknown): value is HostPlatform {
  return (HOST_PLATFORMS as readonly string[]).includes(String(value));
}

function isCaseSensitivity(value: unknown): value is HostCaseSensitivity {
  return (HOST_CASE_SENSITIVITIES as readonly string[]).includes(String(value));
}

/**
 * Turn optional Host configuration into explicit semantics. Omitted or
 * malformed values stay `unknown`; this never consults the Gateway OS.
 */
export function hostPathSemanticsFrom(config: {
  platform?: HostPlatform;
  caseSensitivity?: HostCaseSensitivity;
  homePath?: string;
}): HostPathSemantics {
  return {
    platform: isPlatform(config.platform) ? config.platform : "unknown",
    caseSensitivity: isCaseSensitivity(config.caseSensitivity)
      ? config.caseSensitivity
      : "unknown",
    homePath:
      typeof config.homePath === "string" && config.homePath.trim() !== ""
        ? config.homePath
        : null,
  };
}

function platformOf(semantics: HostPathSemantics): HostPlatform {
  if (!semantics || !isPlatform(semantics.platform) || !isCaseSensitivity(semantics.caseSensitivity)) {
    return fail("platform_unknown", "host path semantics are missing or malformed");
  }
  return semantics.platform;
}

function rejectDevicePath(value: string): void {
  if (/^\\\\[?.]\\/.test(value) || /^\/\/[?.]\//.test(value)) {
    fail("platform_unsupported", "device paths are not supported");
  }
  if (value === "/dev" || value.startsWith("/dev/")) {
    fail("platform_unsupported", "device paths are not supported");
  }
}

function splitSegments(value: string, separators: RegExp): string[] {
  return value
    .split(separators)
    .filter((segment) => segment !== "" && segment !== ".")
    .map((segment) => {
      if (segment === "..") {
        return fail("path_outside_scope", "path must not escape the workspace root");
      }
      if (hasNul(segment)) {
        return fail("invalid_path", "path must not contain NUL bytes");
      }
      return segment;
    });
}

function normalizePosixRoot(value: string): string {
  if (!value.startsWith("/")) {
    fail("invalid_path", "POSIX workspace root must be absolute");
  }
  if (value.startsWith("//")) {
    fail("invalid_path", "POSIX workspace root must not start with a double slash");
  }
  rejectDevicePath(value);
  const segments = splitSegments(value.slice(1), /\/+/);
  for (const segment of segments) {
    if (segment.includes("\\")) {
      fail("invalid_path", "backslashes are not valid in a POSIX path");
    }
    if (segment.includes(":")) {
      fail("invalid_path", "drive syntax is not valid in a POSIX path");
    }
  }
  return `/${segments.join("/")}`;
}

function normalizeWin32Root(value: string): string {
  rejectDevicePath(value);
  const drive = /^([A-Za-z]):[\\/]/.exec(value);
  if (drive) {
    const letter = (drive[1] ?? fail("invalid_path", "drive path is malformed")).toUpperCase();
    const segments = splitSegments(value.slice(2), /[\\/]+/);
    for (const segment of segments) {
      if (segment.includes(":")) {
        fail("invalid_path", "path must not contain a second drive or stream name");
      }
    }
    return segments.length === 0 ? `${letter}:\\` : `${letter}:\\${segments.join("\\")}`;
  }

  const unc = /^(?:\\\\|\/\/)/.test(value);
  if (!unc) {
    fail("invalid_path", "win32 workspace root must be a drive path or UNC path");
  }
  const segments = splitSegments(value, /[\\/]+/);
  const [server, share] = segments;
  if (!server || !share) {
    fail("invalid_path", "UNC workspace root must include a server and share");
  }
  for (const segment of segments) {
    if (segment.includes(":")) {
      fail("invalid_path", "path must not contain a drive or stream name");
    }
  }
  return `\\\\${segments.join("\\")}`;
}

/**
 * Lexically normalize a Host-absolute path for the supplied semantics.
 * `unknown` semantics reject every absolute path: the Gateway must not guess
 * separators or case rules for a Host whose adapter has not reported them.
 */
export function normalizeHostAbsolutePath(
  value: string,
  semantics: HostPathSemantics,
): string {
  if (typeof value !== "string" || value.trim() === "") {
    fail("invalid_path", "path must be a non-empty string");
  }
  if (value.length > MAX_PATH_LENGTH) {
    fail("invalid_path", "path is too long");
  }
  if (hasNul(value)) {
    fail("invalid_path", "path must not contain NUL bytes");
  }

  switch (platformOf(semantics)) {
    case "posix":
      return normalizePosixRoot(value);
    case "win32":
      return normalizeWin32Root(value);
    case "unknown":
      return fail("platform_unknown", "host path platform is unknown");
  }
}

/**
 * Expand a leading `~` using only a Host-reported home path. The Gateway home
 * directory is deliberately never consulted; without a reported home the
 * reference is rejected.
 */
export function expandHostHomePath(value: string, semantics: HostPathSemantics): string {
  if (value !== "~" && !value.startsWith("~/") && !value.startsWith("~\\")) return value;
  if (hasNul(value)) {
    fail("invalid_path", "path must not contain NUL bytes");
  }
  const platform = platformOf(semantics);
  if (platform === "unknown") {
    fail("platform_unknown", "host path platform is unknown");
  }
  if (semantics.homePath == null || semantics.homePath.trim() === "") {
    fail(
      "invalid_path",
      "host home path is unknown; `~` cannot be resolved by the Gateway",
    );
  }
  const home = normalizeHostAbsolutePath(semantics.homePath, semantics);
  const rest = value.slice(1).replace(/^[\\/]+/, "");
  if (rest === "") return home;
  return joinHostPath(home, relativeSegments(rest, platform), platform);
}

/**
 * Parse the workspace reference prefix only. A bare path (no `workspace:`
 * prefix) has no authority and is rejected.
 */
export function parseWorkspaceRef(ref: string): ParsedWorkspaceRef {
  if (typeof ref !== "string" || ref === "") {
    fail("invalid_path", "workspace reference must be a non-empty string");
  }
  if (ref.length > MAX_PATH_LENGTH) {
    fail("invalid_path", "workspace reference is too long");
  }
  if (hasNul(ref)) {
    fail("invalid_path", "workspace reference must not contain NUL bytes");
  }
  if (!ref.startsWith(WORKSPACE_REF_PREFIX)) {
    fail("invalid_path", "path must be a workspace:<workspaceId>/<relative> reference");
  }

  const rest = ref.slice(WORKSPACE_REF_PREFIX.length);
  const slash = rest.indexOf("/");
  const workspaceId = slash === -1 ? rest : rest.slice(0, slash);
  if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
    fail("invalid_path", "workspace reference has an invalid workspace id");
  }
  return {
    workspaceId,
    relative: slash === -1 ? "" : rest.slice(slash + 1),
  };
}

function relativeSegments(relative: string, platform: HostPlatform): string[] {
  if (platform === "unknown") {
    fail("platform_unknown", "host path platform is unknown");
  }
  if (relative === "") return [];
  if (hasNul(relative)) {
    fail("invalid_path", "path must not contain NUL bytes");
  }

  if (platform === "posix") {
    if (relative.startsWith("/")) {
      fail("invalid_path", "workspace reference must not contain an absolute path");
    }
    if (relative.includes("\\")) {
      fail("invalid_path", "backslashes are not valid in a POSIX relative path");
    }
    if (relative.includes(":")) {
      fail("invalid_path", "drive syntax is not valid in a POSIX relative path");
    }
    return splitSegments(relative, /\/+/);
  }

  if (relative.startsWith("/") || /^[A-Za-z]:/.test(relative) || /^(?:\\\\|\/\/)/.test(relative)) {
    fail("invalid_path", "workspace reference must not contain an absolute path");
  }
  const segments = splitSegments(relative, /[\\/]+/);
  for (const segment of segments) {
    if (segment.includes(":")) {
      fail("invalid_path", "path must not contain a drive or stream name");
    }
  }
  return segments;
}

function joinHostPath(root: string, segments: string[], platform: HostPlatform): string {
  if (platform === "unknown") {
    return fail("platform_unknown", "host path platform is unknown");
  }
  if (segments.length === 0) return root;
  const separator = platform === "posix" ? "/" : "\\";
  const relative = segments.join(separator);
  if (root.endsWith(separator)) return root + relative;
  return root + separator + relative;
}

/**
 * Resolve a workspace reference to a Host-canonical absolute path.
 * Resolution is purely lexical; existence, mapping verification, and Host
 * reachability are deliberately out of scope for this slice.
 */
export function resolveWorkspaceRef(ref: string, context: WorkspacePathContext): string {
  const parsed = parseWorkspaceRef(ref);
  if (parsed.workspaceId !== context.workspaceId) {
    fail("path_outside_scope", "workspace reference targets a different workspace");
  }

  const platform = platformOf(context.semantics);
  const root = normalizeHostAbsolutePath(context.root, context.semantics);
  const resolved = joinHostPath(root, relativeSegments(parsed.relative, platform), platform);
  if (!isHostPathWithinScope(root, resolved, context.semantics)) {
    fail("path_outside_scope", "resolved path is outside the workspace root");
  }
  return resolved;
}

/**
 * Case-aware lexical scope check. `caseSensitivity: "unknown"` is treated as
 * sensitive so a comparison can only narrow, never widen, the accepted scope.
 */
export function isHostPathWithinScope(
  root: string,
  candidate: string,
  semantics: HostPathSemantics,
): boolean {
  const platform = platformOf(semantics);
  const normalizedRoot = normalizeHostAbsolutePath(root, semantics);
  const normalizedCandidate = normalizeHostAbsolutePath(candidate, semantics);
  const insensitive = semantics.caseSensitivity === "insensitive";
  const scope = insensitive ? normalizedRoot.toLowerCase() : normalizedRoot;
  const target = insensitive ? normalizedCandidate.toLowerCase() : normalizedCandidate;
  if (target === scope) return true;
  const separator = platform === "posix" ? "/" : "\\";
  const prefix = scope.endsWith(separator) ? scope : scope + separator;
  return target.startsWith(prefix);
}
