import {
  clipCharacters,
  hasExactKeys,
  isNonNegativeSafeInteger,
  isRecord,
  isSafeIdentifier,
  truncateUtf8,
  utf8ByteLength,
} from './validation';
import { resolveArtifactLimits } from './policy';
import {
  containsSensitiveArtifactPathSegment,
  hasAbsolutePathMarker,
  projectArtifactPath,
  stripHiddenControlSequences,
  type ProjectedArtifactPath,
} from './pathPrivacy';
import type {
  ArtifactLimits,
  DiffFile,
  DiffFileStatus,
  DiffLine,
  DiffModel,
  DiffNoticeCode,
  DiffTreeNode,
  DiffTruncationReason,
} from './types';

const DIFF_KEYS = [
  'id',
  'path',
  'status',
  'additions',
  'deletions',
  'binary',
  'truncated',
  'patch',
] as const;

const DIFF_STATUSES = new Set<DiffFileStatus>([
  'added',
  'modified',
  'deleted',
  'renamed',
  'untracked',
]);

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const SAFE_META_PREFIXES = [
  'index ',
  'new file mode ',
  'deleted file mode ',
  'old mode ',
  'new mode ',
  'similarity index ',
  'dissimilarity index ',
] as const;
const PATH_QUOTE_PAIRS: Readonly<Record<string, string>> = Object.freeze({
  "'": "'",
  '"': '"',
  '`': '`',
  '\u201c': '\u201d',
  '\u2018': '\u2019',
  '\u00ab': '\u00bb',
  '\u2039': '\u203a',
  '\u300c': '\u300d',
  '\u300e': '\u300f',
  '\u300a': '\u300b',
  '\u3008': '\u3009',
  '\u3010': '\u3011',
  '\uff08': '\uff09',
  '\u3014': '\u3015',
  '\u3016': '\u3017',
});
const PATH_QUOTE_CHARACTERS = new Set([
  ...Object.keys(PATH_QUOTE_PAIRS),
  ...Object.values(PATH_QUOTE_PAIRS),
]);

interface DiffBudget {
  remainingBytes: number;
  remainingLines: number;
}

interface ParsedPatch {
  readonly lines: readonly DiffLine[];
  readonly reasons: readonly DiffTruncationReason[];
  readonly failure: DiffFile['failure'];
}

interface ProjectedDiffEntry {
  readonly file: DiffFile;
  readonly identity: string;
}

interface MutableDirectory {
  readonly kind: 'directory';
  readonly id: string;
  readonly name: string;
  readonly displayPath: string;
  readonly children: Map<string, MutableDirectory | MutableFile>;
}

interface MutableFile {
  readonly kind: 'file';
  readonly id: string;
  readonly name: string;
  readonly displayPath: string;
  readonly fileId: string;
  readonly status: DiffFile['status'];
  readonly additions: number;
  readonly deletions: number;
  readonly failed: boolean;
}

function notice(code: DiffNoticeCode): DiffLine {
  return Object.freeze({ kind: 'notice', code });
}

function textLine(
  kind: 'add' | 'delete' | 'context' | 'hunk' | 'meta',
  text: string,
  oldLine: number | null = null,
  newLine: number | null = null,
): DiffLine {
  return Object.freeze({ kind, text, oldLine, newLine });
}

function fileNameFor(displayPath: string): string {
  const parts = displayPath.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? displayPath;
}

// Keep redacted paths distinguishable without persisting raw path text in model output.
function opaqueArtifactPathKey(value: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  let third = 0x85ebca6b;
  let fourth = 0xc2b2ae35;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ (code + index), 0x85ebca6b);
    third = Math.imul(third ^ (code ^ (index << 1)), 0xc2b2ae35);
    fourth = Math.imul(fourth ^ (code + (index << 3)), 0x27d4eb2f);
  }
  return [first, second, third, fourth]
    .map((part) => (part >>> 0).toString(16).padStart(8, '0'))
    .join('');
}

function internalPathIdentity(
  rawPath: unknown,
  projected: ProjectedArtifactPath | null,
  index: number,
): string {
  if (projected?.relativePath !== null && projected?.relativePath !== undefined) {
    return `relative:${projected.relativePath}`;
  }
  if (typeof rawPath === 'string') return `opaque:${opaqueArtifactPathKey(rawPath)}`;
  return `entry:${index}`;
}

function failureFile(input: {
  readonly id: string;
  readonly path: ProjectedArtifactPath | null;
  readonly status?: DiffFile['status'];
  readonly additions?: number;
  readonly deletions?: number;
  readonly reason: 'invalid' | 'unavailable' | 'path';
  readonly code: string;
}): DiffFile {
  const displayPath = input.path?.displayPath ?? '.../unavailable';
  return Object.freeze({
    id: input.id,
    name: fileNameFor(displayPath),
    displayPath,
    relativePath: input.path?.relativePath ?? null,
    pathRedacted: input.path?.redacted ?? true,
    status: input.status ?? 'unknown',
    additions: input.additions ?? 0,
    deletions: input.deletions ?? 0,
    binary: false,
    truncated: false,
    truncationReasons: Object.freeze([]),
    lines: Object.freeze([notice('diff_unavailable')]),
    failure: Object.freeze({ reason: input.reason, code: input.code }),
  });
}

function unwrapPathToken(token: string): string | null {
  let candidate = token;
  while (candidate.length >= 2) {
    const first = candidate[0]!;
    const last = candidate[candidate.length - 1]!;
    const expectedClose = PATH_QUOTE_PAIRS[first];
    if (expectedClose !== undefined) {
      if (last !== expectedClose) return null;
      candidate = candidate.slice(1, -1);
      continue;
    }
    if (PATH_QUOTE_CHARACTERS.has(last)) return null;
    break;
  }
  if (candidate.length === 1 && PATH_QUOTE_CHARACTERS.has(candidate)) return null;
  return candidate;
}

function safePathToken(token: string): string {
  if (hasAbsolutePathMarker(token) || containsSensitiveArtifactPathSegment(token)) {
    return '[hidden path]';
  }
  const unwrapped = unwrapPathToken(token);
  if (unwrapped === null) return '[hidden path]';
  if (unwrapped === '/dev/null') return unwrapped;
  const projected = projectArtifactPath(unwrapped.replace(/^[ab]\//, ''));
  if (projected.invalid || projected.redacted) return '[hidden path]';
  return projected.relativePath ?? projected.displayPath;
}

function sanitizeMetadataLine(line: string): string {
  const cleanLine = stripHiddenControlSequences(line);
  if (!cleanLine) return line.length === 0 ? '' : '[file metadata hidden]';

  const pathLine =
    line.startsWith('--- ') || line.startsWith('+++ ') ? line : cleanLine;
  if (pathLine.startsWith('--- ') || pathLine.startsWith('+++ ')) {
    const prefix = pathLine.slice(0, 4);
    const token = pathLine.slice(4).split('\t', 1)[0] ?? '';
    return `${prefix}${safePathToken(token)}`;
  }
  if (cleanLine.startsWith('diff --git ')) {
    if (
      cleanLine.includes('\\') ||
      hasAbsolutePathMarker(cleanLine) ||
      /(?:^|\s)[A-Za-z]:/.test(cleanLine)
    ) {
      return 'diff --git [path hidden]';
    }
    const match = /^diff --git a\/(.+) b\/(.+)$/.exec(cleanLine);
    if (!match) return 'diff --git [path hidden]';
    const left = projectArtifactPath(match[1]);
    const right = projectArtifactPath(match[2]);
    if (left.invalid || right.invalid || left.redacted || right.redacted) {
      return 'diff --git [path hidden]';
    }
    return `diff --git a/${left.relativePath} b/${right.relativePath}`;
  }
  if (cleanLine.startsWith('rename from ') || cleanLine.startsWith('rename to ')) {
    const prefix = cleanLine.startsWith('rename from ') ? 'rename from ' : 'rename to ';
    return `${prefix}${safePathToken(cleanLine.slice(prefix.length))}`;
  }
  if (cleanLine.startsWith('Binary files ')) {
    if (
      cleanLine.includes('\\') ||
      hasAbsolutePathMarker(cleanLine) ||
      containsSensitiveArtifactPathSegment(cleanLine)
    ) {
      return 'Binary files [path hidden] differ';
    }
    return cleanLine;
  }
  const backslashPayload = cleanLine.startsWith('\\') ? cleanLine.slice(1) : null;
  if (
    hasAbsolutePathMarker(cleanLine) ||
    containsSensitiveArtifactPathSegment(cleanLine) ||
    (backslashPayload !== null &&
      (hasAbsolutePathMarker(backslashPayload) ||
        containsSensitiveArtifactPathSegment(backslashPayload)))
  ) {
    return '[file metadata hidden]';
  }
  return cleanLine;
}

function sanitizeHunkLine(cleanLine: string): string {
  if (!cleanLine) return '@@ [hidden path]';
  const match = HUNK_HEADER.exec(cleanLine);
  if (!match) {
    return hasAbsolutePathMarker(cleanLine) ||
      containsSensitiveArtifactPathSegment(cleanLine)
      ? '@@ [hidden path]'
      : cleanLine;
  }
  const suffix = cleanLine.slice(match[0].length);
  if (
    suffix.length > 0 &&
    (hasAbsolutePathMarker(suffix) || containsSensitiveArtifactPathSegment(suffix))
  ) {
    return `${match[0]} [hidden path]`;
  }
  return cleanLine;
}

export function classifyDiffLine(line: string): DiffLine['kind'] {
  if (line.startsWith('@@ ') || line.startsWith('@@ -')) return 'hunk';
  if (
    line.startsWith('diff --git ') ||
    line.startsWith('--- ') ||
    line.startsWith('+++ ') ||
    line.startsWith('rename from ') ||
    line.startsWith('rename to ') ||
    SAFE_META_PREFIXES.some((prefix) => line.startsWith(prefix))
  ) {
    return 'meta';
  }
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'delete';
  if (line.startsWith(' ')) return 'context';
  return 'meta';
}

function parsePatch(input: {
  readonly patch: string | null;
  readonly binary: boolean;
  readonly gatewayTruncated: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly limits: ArtifactLimits;
  readonly budget: DiffBudget;
}): ParsedPatch {
  const reasons = new Set<DiffTruncationReason>();
  if (input.gatewayTruncated) reasons.add('gateway');

  if (input.binary) {
    reasons.delete('byte_limit');
    reasons.delete('line_limit');
    reasons.delete('total_limit');
    reasons.delete('line_length');
    const lines: DiffLine[] = [notice('binary_diff_unavailable')];
    if (reasons.size > 0) lines.push(notice('diff_truncated'));
    return {
      lines: Object.freeze(lines),
      reasons: Object.freeze([...reasons]),
      failure: null,
    };
  }

  if (input.patch === null) {
    const empty = input.additions === 0 && input.deletions === 0;
    const lines: DiffLine[] = [notice(empty ? 'no_text_diff' : 'diff_unavailable')];
    if (reasons.size > 0) lines.push(notice('diff_truncated'));
    return {
      lines: Object.freeze(lines),
      reasons: Object.freeze([...reasons]),
      failure: empty
        ? null
        : Object.freeze({ reason: 'unavailable' as const, code: 'diff_unavailable' }),
    };
  }

  const patchBytes = utf8ByteLength(input.patch);
  const byteBudget = Math.min(input.limits.maxPatchBytesPerFile, input.budget.remainingBytes);
  const truncatedPatch = truncateUtf8(input.patch, byteBudget);
  input.budget.remainingBytes -= Math.min(patchBytes, Math.max(byteBudget, 0));
  if (truncatedPatch.truncated) reasons.add('byte_limit');
  if (patchBytes > 0 && byteBudget === 0) reasons.add('total_limit');

  let rawLines = truncatedPatch.text.length
    ? truncatedPatch.text.split(/\r?\n/)
    : [];
  if (truncatedPatch.text.endsWith('\n')) rawLines.pop();

  const lineBudget = Math.min(
    input.limits.maxDiffLinesPerFile,
    input.budget.remainingLines,
  );
  if (rawLines.length > lineBudget) {
    reasons.add(
      input.budget.remainingLines < input.limits.maxDiffLinesPerFile
        ? 'total_limit'
        : 'line_limit',
    );
    rawLines = rawLines.slice(0, lineBudget);
  }
  input.budget.remainingLines -= rawLines.length;

  const lines: DiffLine[] = [];
  let inHunk = false;
  let oldCursor = 0;
  let newCursor = 0;

  for (const rawLine of rawLines) {
    const cleanLine = stripHiddenControlSequences(rawLine);
    const hunk = HUNK_HEADER.exec(cleanLine);
    if (hunk) {
      inHunk = true;
      oldCursor = Number.parseInt(hunk[1]!, 10);
      newCursor = Number.parseInt(hunk[2]!, 10);
      const sanitized = sanitizeHunkLine(cleanLine);
      lines.push(
        textLine(
          'hunk',
          clipCharacters(sanitized, input.limits.maxDiffLineCharacters).text,
          oldCursor,
          newCursor,
        ),
      );
      continue;
    }

    const beforeHunkMeta =
      !inHunk &&
      (cleanLine.startsWith('diff --git ') ||
        cleanLine.startsWith('--- ') ||
        cleanLine.startsWith('+++ ') ||
        cleanLine.startsWith('rename from ') ||
        cleanLine.startsWith('rename to ') ||
        cleanLine.startsWith('Binary files ') ||
        SAFE_META_PREFIXES.some((prefix) => cleanLine.startsWith(prefix)));
    if (beforeHunkMeta) {
      const sanitized = sanitizeMetadataLine(rawLine);
      const clipped = clipCharacters(sanitized, input.limits.maxDiffLineCharacters);
      if (clipped.truncated) reasons.add('line_length');
      lines.push(textLine('meta', clipped.text));
      continue;
    }

    if (cleanLine.startsWith('\\')) {
      const sanitized = sanitizeMetadataLine(rawLine);
      const clipped = clipCharacters(sanitized, input.limits.maxDiffLineCharacters);
      if (clipped.truncated) reasons.add('line_length');
      lines.push(textLine('meta', clipped.text));
      continue;
    }

    if (cleanLine.startsWith('@@ ') || cleanLine.startsWith('@@ -')) {
      inHunk = true;
      const sanitized = sanitizeHunkLine(cleanLine);
      const clipped = clipCharacters(sanitized, input.limits.maxDiffLineCharacters);
      if (clipped.truncated) reasons.add('line_length');
      lines.push(textLine('hunk', clipped.text));
      continue;
    }

    let kind: 'add' | 'delete' | 'context' | 'meta' = 'meta';
    let oldLine: number | null = null;
    let newLine: number | null = null;
    if (rawLine.startsWith('+')) {
      kind = 'add';
      newLine = newCursor;
      newCursor += 1;
    } else if (rawLine.startsWith('-')) {
      kind = 'delete';
      oldLine = oldCursor;
      oldCursor += 1;
    } else if (rawLine.startsWith(' ') || (inHunk && rawLine.length === 0)) {
      kind = 'context';
      oldLine = oldCursor;
      newLine = newCursor;
      oldCursor += 1;
      newCursor += 1;
    }

    const sanitized = kind === 'meta' ? sanitizeMetadataLine(rawLine) : rawLine;
    const clipped = clipCharacters(sanitized, input.limits.maxDiffLineCharacters);
    if (clipped.truncated) reasons.add('line_length');
    lines.push(textLine(kind, clipped.text, oldLine, newLine));
  }

  if (lines.length === 0) {
    const empty = input.additions === 0 && input.deletions === 0;
    const truncatedBeforeLines =
      !empty && (reasons.has('total_limit') || reasons.has('byte_limit'));
    if (empty) {
      lines.push(notice('no_text_diff'));
    } else if (!truncatedBeforeLines) {
      lines.push(notice('diff_unavailable'));
    }
    if (reasons.size > 0) lines.push(notice('diff_truncated'));
    return {
      lines: Object.freeze(lines),
      reasons: Object.freeze([...reasons]),
      failure:
        empty || truncatedBeforeLines
          ? null
          : Object.freeze({ reason: 'unavailable' as const, code: 'diff_unavailable' }),
    };
  }

  if (reasons.size > 0) lines.push(notice('diff_truncated'));
  return {
    lines: Object.freeze(lines),
    reasons: Object.freeze([...reasons]),
    failure: null,
  };
}

function projectDiffFile(
  raw: unknown,
  index: number,
  limits: ArtifactLimits,
  budget: DiffBudget,
  seenPaths: Set<string>,
): ProjectedDiffEntry {
  const record = isRecord(raw) ? raw : null;
  const fallbackPath = record ? projectArtifactPath(record.path) : null;
  const fallbackIdentity = internalPathIdentity(record?.path, fallbackPath, index);
  const fallbackId =
    record && isSafeIdentifier(record.id, 128) ? record.id : `diff-invalid-${index + 1}`;
  if (
    !record ||
    !hasExactKeys(record, DIFF_KEYS) ||
    !isSafeIdentifier(record.id, 128) ||
    typeof record.path !== 'string' ||
    record.path.length < 1 ||
    record.path.length > 4_096 ||
    !DIFF_STATUSES.has(record.status as DiffFileStatus) ||
    !isNonNegativeSafeInteger(record.additions) ||
    record.additions > 1_000_000_000 ||
    !isNonNegativeSafeInteger(record.deletions) ||
    record.deletions > 1_000_000_000 ||
    typeof record.binary !== 'boolean' ||
    typeof record.truncated !== 'boolean' ||
    !(record.patch === null || typeof record.patch === 'string')
  ) {
    return {
      file: failureFile({
        id: fallbackId,
        path: fallbackPath,
        reason: 'invalid',
        code: 'invalid_diff_file',
      }),
      identity: fallbackIdentity,
    };
  }

  const path = projectArtifactPath(record.path);
  const identity = internalPathIdentity(record.path, path, index);
  const status = record.status as DiffFileStatus;
  if (path.invalid) {
    return {
      file: failureFile({
        id: record.id,
        path,
        status,
        additions: record.additions,
        deletions: record.deletions,
        reason: 'path',
        code: 'invalid_path',
      }),
      identity,
    };
  }

  if (seenPaths.has(identity)) {
    return {
      file: failureFile({
        id: record.id,
        path,
        status,
        additions: record.additions,
        deletions: record.deletions,
        reason: 'invalid',
        code: 'duplicate_path',
      }),
      identity,
    };
  }
  seenPaths.add(identity);

  const parsed = parsePatch({
    patch: record.patch,
    binary: record.binary,
    gatewayTruncated: record.truncated,
    additions: record.additions,
    deletions: record.deletions,
    limits,
    budget,
  });
  return {
    file: Object.freeze({
      id: record.id,
      name: fileNameFor(path.displayPath),
      displayPath: path.displayPath,
      relativePath: path.relativePath,
      pathRedacted: path.redacted,
      status,
      additions: record.additions,
      deletions: record.deletions,
      binary: record.binary,
      truncated: parsed.reasons.length > 0,
      truncationReasons: parsed.reasons,
      lines: parsed.lines,
      failure: parsed.failure,
    }),
    identity,
  };
}

function compareNames(left: string, right: string): number {
  const a = left.toLocaleLowerCase();
  const b = right.toLocaleLowerCase();
  if (a < b) return -1;
  if (a > b) return 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

function freezeTree(
  node: MutableDirectory | MutableFile,
): DiffTreeNode {
  if (node.kind === 'file') {
    return Object.freeze({ ...node });
  }
  const children = [...node.children.values()]
    .sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : 1;
      return compareNames(left.name, right.name);
    })
    .map(freezeTree);
  let fileCount = 0;
  let additions = 0;
  let deletions = 0;
  for (const child of children) {
    if (child.kind === 'file') {
      fileCount += 1;
      additions += child.additions;
      deletions += child.deletions;
    } else {
      fileCount += child.fileCount;
      additions += child.additions;
      deletions += child.deletions;
    }
  }
  return Object.freeze({
    kind: 'directory',
    id: node.id,
    name: node.name,
    displayPath: node.displayPath,
    fileCount,
    additions,
    deletions,
    children: Object.freeze(children),
  });
}

function buildDiffTree(
  entries: readonly ProjectedDiffEntry[],
): readonly DiffTreeNode[] {
  const root: MutableDirectory = {
    kind: 'directory',
    id: 'dir:',
    name: '',
    displayPath: '',
    children: new Map(),
  };

  for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
    const { file, identity } = entries[entryIndex]!;
    const path = file.relativePath ?? file.displayPath;
    const segments = path.split('/').filter(Boolean);
    const safeSegments = segments.length > 0 ? segments : [file.name];
    let current = root;
    let currentPath = '';
    for (let index = 0; index < safeSegments.length - 1; index += 1) {
      const segment = safeSegments[index]!;
      currentPath = currentPath ? `${currentPath}/${segment}` : segment;
      const existing = current.children.get(segment);
      if (existing?.kind === 'directory') {
        current = existing;
        continue;
      }
      const directory: MutableDirectory = {
        kind: 'directory',
        id: `dir:${currentPath}`,
        name: segment,
        displayPath: currentPath,
        children: new Map(),
      };
      current.children.set(segment, directory);
      current = directory;
    }
    const leaf = safeSegments[safeSegments.length - 1] ?? file.name;
    current.children.set(`\u0000file:${identity}:${entryIndex}`, {
      kind: 'file',
      id: `file-node:${file.id}`,
      name: leaf,
      displayPath: file.displayPath,
      fileId: file.id,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      failed: file.failure !== null,
    });
  }

  return Object.freeze(
    [...root.children.values()]
      .sort((left, right) => {
        if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : 1;
        return compareNames(left.name, right.name);
      })
      .map(freezeTree),
  );
}

export function projectDiff(
  rawChanges: unknown,
  overrides?: Partial<ArtifactLimits>,
): DiffModel {
  const limits = resolveArtifactLimits(overrides);
  if (!Array.isArray(rawChanges)) {
    return Object.freeze({
      files: Object.freeze([]),
      tree: Object.freeze([]),
      totals: Object.freeze({ files: 0, additions: 0, deletions: 0 }),
      truncated: false,
      omittedFiles: 0,
    });
  }

  const selected = rawChanges.slice(0, limits.maxDiffFiles);
  const budget: DiffBudget = {
    remainingBytes: limits.maxPatchBytesTotal,
    remainingLines: limits.maxDiffLinesTotal,
  };
  const seenPaths = new Set<string>();
  const projectedEntries = selected.map((entry, index) =>
    projectDiffFile(entry, index, limits, budget, seenPaths),
  );
  const files = projectedEntries.map((entry) => entry.file);
  const omittedFiles = rawChanges.length - selected.length;
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return Object.freeze({
    files: Object.freeze(files),
    tree: buildDiffTree(projectedEntries),
    totals: Object.freeze({ files: files.length, additions, deletions }),
    truncated:
      omittedFiles > 0 || files.some((file) => file.truncated),
    omittedFiles,
  });
}
