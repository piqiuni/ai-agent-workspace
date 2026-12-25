import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  extractRecapRegions,
  RECAP_GENERATED_END,
  RECAP_GENERATED_START,
  stripRecapMarkers,
} from "./markdown.js";
import type {
  MirrorConflictEntry,
  MirrorDocumentInput,
  MirrorErrorEntry,
  MirrorPeriodKind,
  MirrorRootValidationResult,
  MirrorSyncAllResult,
  MirrorSyncEntry,
  MirrorSyncResult,
} from "./mirrorTypes.js";
import { validateDateKey } from "./timeWindow.js";
import { RecapDomainError } from "./types.js";

export * from "./mirrorTypes.js";
export {
  ensureRecapMirrorSchema,
  getRecapMirrorConfig,
  isMirrorablePeriodKind,
  saveRecapMirrorConfig,
  tryAutoMirrorDocument,
} from "./mirrorStore.js";

const WEEKLY_KEY_RE = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/;
const MONTHLY_KEY_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const YEARLY_KEY_RE = /^(\d{4})$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const DEVICE_PREFIX_RE = /^\\\\[?.]\\/;
const POSIX_RESTRICTED_RE = /^\/(?:private\/)?(etc|proc|sys|usr|bin|sbin|dev|boot|lib|lib64|root)(\/|$)/i;
const WINDOWS_RESTRICTED_RE =
  /^[a-z]:[\\/](windows|program files|program files \(x86\)|programdata|system volume information|\$recycle\.bin)([\\/]|$)/i;
const POSIX_RESTRICTED_DIRS = ["/etc", "/proc", "/sys", "/usr", "/bin", "/sbin", "/dev", "/boot", "/lib", "/lib64", "/root"];

const sha256Hex = (content: string) => crypto.createHash("sha256").update(content, "utf8").digest("hex");

function normalizeForCompare(targetPath: string): string {
  const normalized = path.resolve(targetPath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isContained(baseDir: string, candidate: string, allowEqual: boolean): boolean {
  const rel = path.relative(normalizeForCompare(baseDir), normalizeForCompare(candidate));
  return rel === "" ? allowEqual : !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isFilesystemRoot(targetPath: string): boolean {
  const normalized = path.resolve(targetPath);
  return normalizeForCompare(path.parse(normalized).root) === normalizeForCompare(normalized);
}

function isRestrictedSystemPath(targetPath: string): boolean {
  if (POSIX_RESTRICTED_RE.test(targetPath.replace(/\\/g, "/")) || WINDOWS_RESTRICTED_RE.test(targetPath)) return true;
  const resolved = path.resolve(targetPath);
  if (WINDOWS_RESTRICTED_RE.test(resolved)) return true;
  const envDirs = [
    process.env.SystemRoot,
    process.env.WINDIR,
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    process.env.ProgramData,
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0 && path.isAbsolute(v));
  if (envDirs.some((dir) => isContained(dir, resolved, true))) return true;
  return process.platform !== "win32" && POSIX_RESTRICTED_DIRS.some((dir) => isContained(dir, resolved, true));
}

function findNearestExistingAncestor(resolvedPath: string): string | null {
  let cursor = resolvedPath;
  for (let i = 0; i < 64; i += 1) {
    if (fs.existsSync(cursor)) return cursor;
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
  return null;
}

const isAbsoluteAnyPlatform = (raw: string) => path.isAbsolute(raw) || /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith("/");
const rejectRoot = (code: string, error: string): MirrorRootValidationResult => ({ valid: false, code, error });

/** Validate and canonicalize a local Markdown mirror root directory per ADR 0018. */
export function validateMirrorRoot(
  rawRoot: unknown,
  options: { allowedBaseDir?: string; mustExist?: boolean } = {},
): MirrorRootValidationResult {
  if (typeof rawRoot !== "string") return rejectRoot("invalid_mirror_root", "Mirror root directory must be a string");
  const trimmed = rawRoot.trim();
  if (!trimmed) return rejectRoot("invalid_mirror_root", "Mirror root directory is required");
  if (CONTROL_CHAR_RE.test(trimmed)) return rejectRoot("invalid_mirror_root", "Mirror root directory contains control characters");
  if (DEVICE_PREFIX_RE.test(trimmed)) return rejectRoot("restricted_system_path", "Device namespace paths are not allowed");
  if (!isAbsoluteAnyPlatform(trimmed)) return rejectRoot("invalid_mirror_root", "Mirror root directory must be an absolute path");
  if (trimmed.split(/[\\/]+/).some((seg) => seg === "..")) {
    return rejectRoot("path_traversal", "Path traversal ('..') is not allowed in mirror root");
  }
  if (trimmed === "/" || /^[a-zA-Z]:[\\/]*$/.test(trimmed)) {
    return rejectRoot("restricted_system_path", "Filesystem root cannot be used as mirror directory");
  }
  if (isRestrictedSystemPath(trimmed)) {
    return rejectRoot("restricted_system_path", "OS system directories cannot be used as mirror directory");
  }
  const resolved = path.resolve(trimmed);
  if (isFilesystemRoot(resolved) || isRestrictedSystemPath(resolved)) {
    return rejectRoot("restricted_system_path", "OS system directories or filesystem roots are not allowed");
  }

  let allowedRealBase: string | null = null;
  if (options.allowedBaseDir) {
    try {
      allowedRealBase = fs.realpathSync(path.resolve(options.allowedBaseDir));
    } catch {
      return rejectRoot("invalid_mirror_root", "Allowed base directory does not exist");
    }
  }

  let lstat: fs.Stats | null = null;
  try {
    lstat = fs.lstatSync(resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return rejectRoot("invalid_mirror_root", "Cannot access mirror root directory");
    }
  }

  if (lstat) {
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(resolved);
    } catch {
      return rejectRoot("symlink_escape", "Mirror root symlink target cannot be resolved");
    }
    let realStat: fs.Stats;
    try {
      realStat = fs.statSync(realRoot);
    } catch {
      return rejectRoot("invalid_mirror_root", "Cannot stat mirror root directory");
    }
    if (!realStat.isDirectory()) return rejectRoot("mirror_root_not_directory", "Mirror root path must be a directory");
    if (isFilesystemRoot(realRoot) || isRestrictedSystemPath(realRoot)) {
      return rejectRoot("restricted_system_path", "Mirror root resolves to a restricted system directory");
    }
    if (lstat.isSymbolicLink() && !isContained(fs.realpathSync(path.dirname(resolved)), realRoot, false)) {
      return rejectRoot("symlink_escape", "Mirror root symlink points outside its parent directory");
    }
    if (allowedRealBase && !isContained(allowedRealBase, realRoot, true)) {
      return rejectRoot("symlink_escape", "Mirror root resolves outside the allowed base directory");
    }
    return { valid: true, rootDir: resolved, realRootDir: realRoot };
  }

  if (options.mustExist) return rejectRoot("mirror_root_missing", "Mirror root directory does not exist");
  const ancestor = findNearestExistingAncestor(resolved);
  if (!ancestor) return rejectRoot("mirror_root_missing", "No existing parent directory found for mirror root");
  let realAncestor: string;
  try {
    realAncestor = fs.realpathSync(ancestor);
  } catch {
    return rejectRoot("symlink_escape", "Parent directory symlink cannot be resolved");
  }
  if (!fs.statSync(realAncestor).isDirectory()) return rejectRoot("mirror_root_not_directory", "Parent path is not a directory");
  if (isRestrictedSystemPath(realAncestor)) {
    return rejectRoot("restricted_system_path", "Mirror root resolves inside a restricted system directory");
  }
  const remainder = path.relative(ancestor, resolved);
  if (remainder.split(path.sep).some((seg) => seg === "..")) {
    return rejectRoot("path_traversal", "Mirror root escapes its parent directory");
  }
  const projectedReal = path.join(realAncestor, remainder);
  if (allowedRealBase && !isContained(allowedRealBase, projectedReal, true)) {
    return rejectRoot("symlink_escape", "Mirror root resolves outside the allowed base directory");
  }
  return { valid: true, rootDir: resolved, realRootDir: projectedReal };
}

/** Map a validated period kind and key to a deterministic safe relative Markdown path. */
export function mirrorRelativePathFor(periodKind: MirrorPeriodKind, periodKey: string): string {
  if (typeof periodKey !== "string" || CONTROL_CHAR_RE.test(periodKey)) {
    throw new RecapDomainError("invalid_period_key", "periodKey contains invalid characters", 400);
  }
  const key = periodKey.trim();
  let rel: string;
  if (periodKind === "daily") {
    const valid = validateDateKey(key);
    rel = `daily/${valid.slice(0, 4)}/${valid}.md`;
  } else if (periodKind === "weekly") {
    if (!WEEKLY_KEY_RE.test(key)) throw new RecapDomainError("invalid_period_key", "weekly periodKey must match YYYY-Www", 400);
    rel = `weekly/${key}.md`;
  } else if (periodKind === "monthly") {
    if (!MONTHLY_KEY_RE.test(key)) throw new RecapDomainError("invalid_period_key", "monthly periodKey must match YYYY-MM", 400);
    rel = `monthly/${key}.md`;
  } else if (periodKind === "yearly") {
    if (!YEARLY_KEY_RE.test(key)) throw new RecapDomainError("invalid_period_key", "yearly periodKey must match YYYY", 400);
    rel = `yearly/${key}.md`;
  } else {
    throw new RecapDomainError("invalid_period_kind", `Unsupported mirror periodKind: ${String(periodKind)}`, 400);
  }
  if (rel.includes("..") || path.isAbsolute(rel)) {
    throw new RecapDomainError("invalid_period_key", "Computed mirror path is unsafe", 400);
  }
  return rel;
}

function splitFrontmatter(markdown: string): { frontmatterBlock: string | null; body: string } {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  if (normalized.startsWith("---\n")) {
    const endFence = normalized.indexOf("\n---\n", 4);
    if (endFence !== -1) {
      return { frontmatterBlock: normalized.slice(0, endFence + 4), body: normalized.slice(endFence + 5) };
    }
  }
  return { frontmatterBlock: null, body: normalized };
}

function ensureContainedSubdir(realRootDir: string, relativeDir: string): string {
  if (!fs.existsSync(realRootDir)) fs.mkdirSync(realRootDir, { recursive: true });
  let current = realRootDir;
  for (const part of relativeDir.split(/[\\/]+/).filter(Boolean)) {
    if (part === "." || part === "..") throw new RecapDomainError("path_traversal", "Invalid subdirectory segment", 400);
    current = path.join(current, part);
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (!stat) {
      fs.mkdirSync(current);
      stat = fs.lstatSync(current);
    }
    if (stat.isSymbolicLink()) throw new RecapDomainError("symlink_escape", "Mirror subdirectory cannot be a symlink", 400);
    if (!stat.isDirectory()) throw new RecapDomainError("mirror_target_invalid", "Mirror path segment is not a directory", 400);
    const realCurrent = fs.realpathSync(current);
    if (!isContained(realRootDir, realCurrent, false)) {
      throw new RecapDomainError("symlink_escape", "Mirror subdirectory escapes root directory", 400);
    }
    current = realCurrent;
  }
  return current;
}

function writeAtomic(targetDir: string, targetPath: string, content: string): void {
  const tmpPath = path.join(targetDir, `.recap-tmp-${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      /* best-effort cleanup */
    }
    throw error;
  }
}

function mergeWithExistingMarkdown(existingText: string, doc: MirrorDocumentInput): {
  conflict?: { reason: string };
  content?: string;
} {
  const existingSplit = splitFrontmatter(existingText);
  const extracted = extractRecapRegions(existingText);
  const hasStart = existingSplit.body.includes(RECAP_GENERATED_START);
  const hasEnd = existingSplit.body.includes(RECAP_GENERATED_END);
  if (extracted.conflict || !hasStart || !hasEnd) {
    return {
      conflict: {
        reason: extracted.conflict ? (extracted.conflictReason ?? "malformed_markers") : "missing_markers",
      },
    };
  }
  const incomingSplit = splitFrontmatter(doc.fullMarkdown);
  const incomingRegions = extractRecapRegions(doc.fullMarkdown);
  const nextGenerated = stripRecapMarkers((doc.generatedMarkdown ?? incomingRegions.generatedBody).replace(/\r\n?/g, "\n")).trim();
  const startIdx = existingSplit.body.indexOf(RECAP_GENERATED_START);
  const endIdx = existingSplit.body.indexOf(RECAP_GENERATED_END);
  const before = existingSplit.body.slice(0, startIdx).trim();
  const after = existingSplit.body.slice(endIdx + RECAP_GENERATED_END.length).trim();
  const fallbackNotes = !before && !after && doc.notesMarkdown
    ? stripRecapMarkers(doc.notesMarkdown.replace(/\r\n?/g, "\n")).trim()
    : "";

  const parts: string[] = [];
  if (incomingSplit.frontmatterBlock) parts.push(incomingSplit.frontmatterBlock, "");
  if (before) parts.push(before, "");
  parts.push(RECAP_GENERATED_START, ...(nextGenerated ? [nextGenerated] : []), RECAP_GENERATED_END);
  const tail = after || fallbackNotes;
  if (tail) parts.push("", tail);
  return { content: `${parts.join("\n")}\n` };
}

/** Sync one Recap document into the validated local Markdown mirror directory. */
export function syncRecapToMirror(rootDir: string, doc: MirrorDocumentInput): MirrorSyncResult {
  const validation = validateMirrorRoot(rootDir);
  if (!validation.valid) {
    return { status: "error", code: validation.code, periodKind: doc.periodKind, periodKey: doc.periodKey, error: validation.error };
  }
  let relativePath: string;
  try {
    relativePath = mirrorRelativePathFor(doc.periodKind, doc.periodKey);
  } catch (error) {
    return {
      status: "error",
      code: error instanceof RecapDomainError ? error.code : "invalid_period_key",
      periodKind: doc.periodKind,
      periodKey: doc.periodKey,
      error: error instanceof Error ? error.message : "Invalid periodKey",
    };
  }
  try {
    const realRoot = fs.existsSync(validation.rootDir) ? fs.realpathSync(validation.rootDir) : validation.realRootDir;
    const targetDir = ensureContainedSubdir(realRoot, path.posix.dirname(relativePath));
    const targetPath = path.join(targetDir, path.posix.basename(relativePath));

    let existingStat: fs.Stats | null = null;
    try {
      existingStat = fs.lstatSync(targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    if (existingStat) {
      if (existingStat.isSymbolicLink()) {
        return { status: "error", code: "symlink_escape", periodKind: doc.periodKind, periodKey: doc.periodKey, relativePath, error: "Mirror target file cannot be a symlink" };
      }
      if (!existingStat.isFile()) {
        return { status: "error", code: "mirror_target_invalid", periodKind: doc.periodKind, periodKey: doc.periodKey, relativePath, error: "Mirror target path is not a regular file" };
      }
      if (!isContained(realRoot, fs.realpathSync(targetPath), false)) {
        return { status: "error", code: "symlink_escape", periodKind: doc.periodKind, periodKey: doc.periodKey, relativePath, error: "Mirror target escapes mirror root directory" };
      }
      const existingText = fs.readFileSync(targetPath, "utf8");
      const merged = mergeWithExistingMarkdown(existingText, doc);
      if (merged.conflict) {
        return {
          status: "conflict",
          code: "marker_conflict",
          periodKind: doc.periodKind,
          periodKey: doc.periodKey,
          relativePath,
          path: targetPath,
          existingDigest: sha256Hex(existingText),
          reason: merged.conflict.reason,
        };
      }
      const nextContent = merged.content!;
      if (existingText.replace(/\r\n?/g, "\n") === nextContent) {
        return { status: "skipped", periodKind: doc.periodKind, periodKey: doc.periodKey, relativePath, path: targetPath, reason: "unchanged" };
      }
      writeAtomic(targetDir, targetPath, nextContent);
      return { status: "synced", periodKind: doc.periodKind, periodKey: doc.periodKey, relativePath, path: targetPath };
    }

    writeAtomic(targetDir, targetPath, `${doc.fullMarkdown.replace(/\r\n?/g, "\n").trimEnd()}\n`);
    return { status: "synced", periodKind: doc.periodKind, periodKey: doc.periodKey, relativePath, path: targetPath };
  } catch (error) {
    return {
      status: "error",
      code: error instanceof RecapDomainError ? error.code : "mirror_write_failed",
      periodKind: doc.periodKind,
      periodKey: doc.periodKey,
      relativePath,
      error: error instanceof Error ? error.message : "Mirror write failed",
    };
  }
}

export async function syncAllRecapsToMirror(
  userId: string,
  rootDir: string,
  listDocsFn: (userId: string) => MirrorDocumentInput[] | Promise<MirrorDocumentInput[]>,
): Promise<MirrorSyncAllResult> {
  const validation = validateMirrorRoot(rootDir);
  if (!validation.valid) throw new RecapDomainError(validation.code, validation.error, 400);
  const docs = await listDocsFn(userId);
  const synced: MirrorSyncEntry[] = [];
  const skipped: MirrorSyncEntry[] = [];
  const conflicts: MirrorConflictEntry[] = [];
  const errors: MirrorErrorEntry[] = [];
  for (const doc of docs) {
    const result = syncRecapToMirror(validation.rootDir, doc);
    if (result.status === "synced") synced.push(result);
    else if (result.status === "skipped") skipped.push(result);
    else if (result.status === "conflict") conflicts.push(result);
    else if (result.status === "error") errors.push(result);
  }
  return {
    rootDir: validation.rootDir,
    synced,
    skipped,
    conflicts,
    errors,
    totals: { synced: synced.length, skipped: skipped.length, conflicts: conflicts.length, errors: errors.length },
  };
}
