/**
 * Safe `sandbox:/` workspace-file link resolver for read-only workspace previews.
 * Strictly blocks path traversal, encoded escapes, authority injection, null
 * bytes, restricted system dirs, and sensitive credential/database files.
 */

export interface SandboxLinkResolution {
  /** Normalized workspace-relative or verified absolute path without scheme or line fragment. */
  path: string;
  /** True when `path` is relative to the active workspace root. */
  relative: boolean;
  /** Short basename label suitable for rendering a file pill. */
  displayLabel: string;
  lineStart: number | null;
  lineEnd: number | null;
  mode: 'readonly-preview';
  /** True when the input used an explicit `sandbox:` scheme. */
  fromSandboxScheme: boolean;
}

const UNSAFE_SCHEME_RE = /^(?:javascript|vbscript|data|blob|ftp|http|https):/i;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const RESTRICTED_WIN_DIRS = new Set([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'system volume information',
  '$recycle.bin',
  'recovery',
]);
const RESTRICTED_POSIX_PREFIXES = [
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/var',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/root',
  '/system',
  '/library',
  '/private/etc',
  '/private/var',
];
const SENSITIVE_DIR_SEGMENTS = [
  '/.ssh/',
  '/.gnupg/',
  '/.aws/',
  '/.kube/',
  '/.antigravity_tools/accounts/',
];
const SENSITIVE_BASENAMES = new Set([
  'secret.key',
  'hub.db',
  'hub.db-wal',
  'hub.db-shm',
  'auth.json',
  'accounts.json',
  'antigravity-oauth-token',
  'jetski-standalone-oauth-token',
  'oauth_creds.json',
  '.credentials.json',
  'id_rsa',
  'id_rsa.pub',
  'id_ed25519',
  'id_ecdsa',
]);
const SENSITIVE_EXT_RE = /\.(?:pem|key|pfx|p12)$/i;

function safeDecodeMulti(raw: string): string | null {
  let current = raw;
  for (let i = 0; i < 3; i += 1) {
    if (!/%[0-9A-Fa-f]{2}/.test(current)) break;
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      current = next;
    } catch {
      return null;
    }
  }
  return current;
}

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function hasTraversalSegment(posixPath: string): boolean {
  const segments = posixPath.split('/');
  return segments.some((seg) => seg === '..');
}

function isSensitivePath(posixPath: string): boolean {
  const lower = posixPath.toLowerCase();
  const base = lower.split('/').filter(Boolean).pop() ?? '';
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (SENSITIVE_EXT_RE.test(base)) return true;
  if ((base === '.env' || base.startsWith('.env.')) && base !== '.env.example' && base !== '.env.sample') {
    return true;
  }
  const padded = lower.startsWith('/') ? lower : `/${lower}`;
  return SENSITIVE_DIR_SEGMENTS.some(
    (seg) => padded.includes(seg) || padded.endsWith(seg.slice(0, -1)),
  );
}

function isRestrictedSystemPath(posixPath: string): boolean {
  const lower = posixPath.toLowerCase();
  const winDrive = /^[a-z]:\/([^/]+)/.exec(lower);
  if (winDrive) {
    return RESTRICTED_WIN_DIRS.has(winDrive[1]!);
  }
  if (/^[a-z]:\/?$/.test(lower) || lower === '/') return true;
  return RESTRICTED_POSIX_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`),
  );
}

function extractLineRange(value: string): {
  body: string;
  lineStart: number | null;
  lineEnd: number | null;
} {
  const hashMatch = /^(.*?)#L(\d+)(?:-L?(\d+))?$/i.exec(value);
  if (hashMatch) {
    const start = Number.parseInt(hashMatch[2]!, 10);
    const end = hashMatch[3] ? Number.parseInt(hashMatch[3], 10) : null;
    return {
      body: hashMatch[1] ?? '',
      lineStart: Number.isFinite(start) && start > 0 ? start : null,
      lineEnd: end !== null && Number.isFinite(end) && end >= start ? end : null,
    };
  }
  const colonMatch = /^(.*?):(\d+)(?::\d+)?(?:-(\d+))?$/.exec(value);
  if (colonMatch && !/^[A-Za-z]:$/.test(colonMatch[1] ?? '')) {
    const start = Number.parseInt(colonMatch[2]!, 10);
    const end = colonMatch[3] ? Number.parseInt(colonMatch[3], 10) : null;
    return {
      body: colonMatch[1] ?? '',
      lineStart: Number.isFinite(start) && start > 0 ? start : null,
      lineEnd: end !== null && Number.isFinite(end) && end >= start ? end : null,
    };
  }
  return { body: value, lineStart: null, lineEnd: null };
}

function normalizePosixSlashes(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+/g, '/');
}

function isContainedInRoot(absPosixPath: string, rootPosix: string): boolean {
  const cleanRoot = normalizePosixSlashes(rootPosix).replace(/\/+$/, '');
  const cleanTarget = normalizePosixSlashes(absPosixPath).replace(/\/+$/, '');
  if (!cleanRoot) return false;
  const winCase = /^[A-Za-z]:\//.test(cleanRoot) || /^[A-Za-z]:$/.test(cleanRoot);
  const lhs = winCase ? cleanTarget.toLowerCase() : cleanTarget;
  const rhs = winCase ? cleanRoot.toLowerCase() : cleanRoot;
  return lhs === rhs || lhs.startsWith(`${rhs}/`);
}

function joinRootAndRelative(root: string, rel: string): string {
  const cleanRoot = normalizePosixSlashes(root).replace(/\/+$/, '');
  const cleanRel = rel.replace(/^\/+/, '');
  return cleanRel ? `${cleanRoot}/${cleanRel}` : cleanRoot;
}

/**
 * Resolves a `sandbox:/` link safely for read-only workspace preview.
 * Returns `null` for non-sandbox URLs or any rejected/unsafe path.
 */
export function resolveSandboxFileLink(
  rawUrl: string,
  workspaceRoot?: string | null,
): SandboxLinkResolution | null {
  let raw = String(rawUrl ?? '').trim();
  if (raw.startsWith('<') && raw.endsWith('>')) {
    raw = raw.slice(1, -1).trim();
  }
  if (!raw || UNSAFE_SCHEME_RE.test(raw) || hasControlChars(raw)) return null;
  if (!/^sandbox:/i.test(raw)) return null;

  const afterScheme = raw.slice('sandbox:'.length);
  const rawIsEmptyAuthority = /^\/\/\/(?![/\\])/.test(afterScheme);
  const rawIsDriveAuthority = /^\/\/[A-Za-z]:[\\/]/.test(afterScheme);
  // Reject remote host authority injection (sandbox://evil.com/secret) or UNC (sandbox:////host/share),
  // while allowing RFC 8089 empty-authority triples (sandbox:///C:/path, sandbox:///home/user/path).
  if (afterScheme.startsWith('//') && !rawIsEmptyAuthority && !rawIsDriveAuthority) {
    return null;
  }

  const decoded = safeDecodeMulti(afterScheme);
  if (decoded === null || hasControlChars(decoded)) return null;
  if (
    decoded.startsWith('//') &&
    !(rawIsEmptyAuthority && /^\/\/\/(?![/\\])/.test(decoded)) &&
    !(rawIsDriveAuthority && /^\/\/[A-Za-z]:[\\/]/.test(decoded))
  ) {
    return null;
  }

  const { body, lineStart, lineEnd } = extractLineRange(decoded.trim());
  if (!body) return null;

  // Reject any literal traversal before collapsing slashes.
  const slashed = normalizePosixSlashes(body);
  if (hasTraversalSegment(slashed)) return null;

  // Strip leading slashes before a Windows drive letter (sandbox:///C:/foo -> C:/foo).
  let normalized = slashed.replace(/^\/+([A-Za-z]:\/)/, '$1');

  // Drop query strings (never needed for read-only workspace preview).
  const qIdx = normalized.indexOf('?');
  if (qIdx >= 0) normalized = normalized.slice(0, qIdx);

  if (isSensitivePath(normalized)) return null;

  const isWinAbs = WINDOWS_ABS_RE.test(normalized);
  const rootPosix = workspaceRoot ? normalizePosixSlashes(workspaceRoot.trim()).replace(/\/+$/, '') : '';

  // Case 1: Absolute Windows path (e.g. sandbox:/C:/repo/src/a.ts)
  if (isWinAbs) {
    if (isRestrictedSystemPath(normalized)) return null;
    if (rootPosix && !isContainedInRoot(normalized, rootPosix)) return null;
    const base = normalized.split('/').filter(Boolean).pop() || normalized;
    return {
      path: normalized,
      relative: false,
      displayLabel: base,
      lineStart,
      lineEnd,
      mode: 'readonly-preview',
      fromSandboxScheme: true,
    };
  }

  // Case 2: POSIX absolute path inside workspaceRoot (e.g. sandbox:/home/dev/repo/src/a.ts)
  if (rootPosix && normalized.startsWith('/') && isContainedInRoot(normalized, rootPosix)) {
    if (isRestrictedSystemPath(normalized)) return null;
    const base = normalized.split('/').filter(Boolean).pop() || normalized;
    return {
      path: normalized,
      relative: false,
      displayLabel: base,
      lineStart,
      lineEnd,
      mode: 'readonly-preview',
      fromSandboxScheme: true,
    };
  }

  // Case 3: sandbox:/workspace/<rel> or sandbox:/<rel> (workspace-relative!)
  if (normalized.startsWith('/')) {
    if (isRestrictedSystemPath(normalized)) return null;
    const stripped = normalized.replace(/^\/+/, '');
    if (!stripped) return null;
    // Reject absolute sibling-prefix escapes sharing the workspace root's first segment
    // (e.g. sandbox:/repo/project-evil/secret.ts when workspaceRoot is /repo/project).
    if (rootPosix && rootPosix.startsWith('/') && !stripped.startsWith('workspace/')) {
      const rootFirst = rootPosix.split('/').filter(Boolean)[0] ?? '';
      const targetFirst = stripped.split('/').filter(Boolean)[0] ?? '';
      if (rootFirst && targetFirst === rootFirst) return null;
    }
    const relCandidate = stripped.startsWith('workspace/')
      ? stripped.slice('workspace/'.length)
      : stripped;
    // Reject absolute home/system escapes when no workspaceRoot matches them.
    if (/^(?:home|homes|Users|mnt|opt|srv|Volumes|tmp)\//i.test(stripped)) {
      if (rootPosix) return null;
      const base = normalized.split('/').filter(Boolean).pop() || normalized;
      return {
        path: normalized,
        relative: false,
        displayLabel: base,
        lineStart,
        lineEnd,
        mode: 'readonly-preview',
        fromSandboxScheme: true,
      };
    }
    const cleanRel = relCandidate.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    if (!cleanRel || hasTraversalSegment(cleanRel) || isSensitivePath(cleanRel)) return null;
    const resolvedPath = rootPosix ? joinRootAndRelative(rootPosix, cleanRel) : cleanRel;
    if (rootPosix && !isContainedInRoot(resolvedPath, rootPosix)) return null;
    const base = cleanRel.split('/').filter(Boolean).pop() || cleanRel;
    return {
      path: resolvedPath,
      relative: !rootPosix,
      displayLabel: base,
      lineStart,
      lineEnd,
      mode: 'readonly-preview',
      fromSandboxScheme: true,
    };
  }

  // Case 4: Relative path (sandbox:src/app.ts)
  const cleanRel = normalized.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
  if (!cleanRel || hasTraversalSegment(cleanRel) || isSensitivePath(cleanRel)) return null;
  const resolvedPath = rootPosix ? joinRootAndRelative(rootPosix, cleanRel) : cleanRel;
  if (rootPosix && !isContainedInRoot(resolvedPath, rootPosix)) return null;
  const base = cleanRel.split('/').filter(Boolean).pop() || cleanRel;
  return {
    path: resolvedPath,
    relative: !rootPosix,
    displayLabel: base,
    lineStart,
    lineEnd,
    mode: 'readonly-preview',
    fromSandboxScheme: true,
  };
}

export function isSandboxSchemeUrl(rawUrl: string): boolean {
  return /^\s*<?sandbox:/i.test(rawUrl);
}
