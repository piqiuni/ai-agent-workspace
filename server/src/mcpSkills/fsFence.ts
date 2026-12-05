import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class McpSkillsError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "McpSkillsError";
    this.status = status;
    this.code =
      code ??
      (status === 400
        ? "validation_failed"
        : status === 403
          ? "forbidden"
          : status === 404
            ? "not_found"
            : status === 409
              ? "conflict"
              : status === 413
                ? "payload_too_large"
                : "internal_error");
  }
}

export function resolveHomeDir(): string {
  const override = process.env.CODEX_HUB_MCP_SKILLS_HOME?.trim();
  if (override) return path.resolve(override);
  if (process.platform === "win32") {
    return path.resolve(process.env.USERPROFILE?.trim() || os.homedir());
  }
  return path.resolve(process.env.HOME?.trim() || os.homedir());
}

export function normalizeComparePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isPathWithinRoot(rootPath: string, candidatePath: string): boolean {
  const root = normalizeComparePath(rootPath).replace(/[\\/]+$/, "");
  const candidate = normalizeComparePath(candidatePath).replace(/[\\/]+$/, "");
  if (candidate === root) return true;
  const separator = process.platform === "win32" ? "\\" : "/";
  const rootWithSep = root.endsWith(separator) ? root : `${root}${separator}`;
  return candidate.startsWith(rootWithSep);
}

/**
 * Verify that `targetPath` stays strictly within `rootDir` and that neither
 * `rootDir` nor any existing path component between `rootDir` and `targetPath`
 * (inclusive) is a symbolic link.
 */
export function assertFencedPath(rootDir: string, targetPath: string): void {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);

  if (!isPathWithinRoot(resolvedRoot, resolvedTarget)) {
    throw new McpSkillsError("path escapes controlled directory", 403, "forbidden");
  }

  // Check rootDir itself if it exists.
  let rootReal = resolvedRoot;
  try {
    const rootStat = fs.lstatSync(resolvedRoot);
    if (rootStat.isSymbolicLink()) {
      throw new McpSkillsError("symbolic link root is not allowed", 403, "forbidden");
    }
    rootReal = fs.realpathSync(resolvedRoot);
  } catch (error) {
    if (error instanceof McpSkillsError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new McpSkillsError("could not inspect controlled directory", 500);
    }
  }

  // Walk every relative segment from rootDir to targetPath and reject symlinks.
  const rel = path.relative(resolvedRoot, resolvedTarget);
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cursor = resolvedRoot;
  let deepestExisting = fs.existsSync(resolvedRoot) ? resolvedRoot : null;

  for (const segment of segments) {
    if (segment === "..") {
      throw new McpSkillsError("path traversal is not allowed", 403, "forbidden");
    }
    cursor = path.join(cursor, segment);
    try {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) {
        throw new McpSkillsError("symbolic link access is not allowed", 403, "forbidden");
      }
      deepestExisting = cursor;
    } catch (error) {
      if (error instanceof McpSkillsError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        break;
      }
      throw new McpSkillsError("could not inspect target path", 500);
    }
  }

  if (deepestExisting && fs.existsSync(resolvedRoot)) {
    let existingReal: string;
    try {
      existingReal = fs.realpathSync(deepestExisting);
    } catch {
      throw new McpSkillsError("could not resolve target path", 403, "forbidden");
    }
    if (!isPathWithinRoot(rootReal, existingReal)) {
      throw new McpSkillsError("canonical path escapes controlled directory", 403, "forbidden");
    }
  }
}

/**
 * Reject a standalone config file (or its immediate parent dir) if it is a
 * symbolic link. Used for ~/.codex/config.toml and ~/.claude.json.
 */
export function assertNotSymlinkFile(filePath: string): void {
  const resolved = path.resolve(filePath);
  const parent = path.dirname(resolved);
  try {
    const parentStat = fs.lstatSync(parent);
    if (parentStat.isSymbolicLink()) {
      throw new McpSkillsError("symbolic link config directory is not allowed", 403, "forbidden");
    }
  } catch (error) {
    if (error instanceof McpSkillsError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new McpSkillsError("could not inspect config directory", 500);
    }
  }
  try {
    const fileStat = fs.lstatSync(resolved);
    if (fileStat.isSymbolicLink()) {
      throw new McpSkillsError("symbolic link config file is not allowed", 403, "forbidden");
    }
  } catch (error) {
    if (error instanceof McpSkillsError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new McpSkillsError("could not inspect config file", 500);
    }
  }
}

export function readBoundedFile(filePath: string, maxBytes: number): {
  content: string;
  bytes: number;
  mtimeMs: number;
} | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new McpSkillsError("file could not be inspected", 500);
  }
  if (stat.isSymbolicLink()) {
    throw new McpSkillsError("symbolic link file is not allowed", 403, "forbidden");
  }
  if (!stat.isFile()) {
    throw new McpSkillsError("target path is not a regular file", 400, "validation_failed");
  }
  if (stat.size > maxBytes) {
    throw new McpSkillsError(`file exceeds ${maxBytes} byte limit`, 413, "payload_too_large");
  }

  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new McpSkillsError("file could not be opened", 500);
  }
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes) {
      throw new McpSkillsError(`file exceeds ${maxBytes} byte limit`, 413, "payload_too_large");
    }
    return {
      content: buffer.subarray(0, bytesRead).toString("utf8"),
      bytes: bytesRead,
      mtimeMs: stat.mtimeMs,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function atomicWriteFile(filePath: string, content: string, mode = 0o600): void {
  const resolved = path.resolve(filePath);
  const parent = path.dirname(resolved);
  assertNotSymlinkFile(resolved);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  assertNotSymlinkFile(resolved);

  const tempPath = path.join(
    parent,
    `.${path.basename(resolved)}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
  );
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", mode, flag: "wx" });
    fs.renameSync(tempPath, resolved);
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      /* best effort cleanup */
    }
    if (error instanceof McpSkillsError) throw error;
    throw new McpSkillsError("failed to atomically write file", 500);
  }
}
