import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HostConfig } from "./db.js";
import { runRemoteAsync, type RemoteAsyncResult } from "./rpc/host-remote-exec.js";
import type { FileHit } from "./sessions/types.js";

export type RemoteRunnerFn = (
  config: HostConfig,
  command: string[],
  timeoutMs?: number,
  connectTimeoutSeconds?: number,
) => Promise<RemoteAsyncResult>;

export interface HostFileEntry {
  name: string;
  path: string;
  kind: "dir" | "file" | "symlink";
  size: number | null;
  mtimeMs: number | null;
}

export interface HostDirectoryListing {
  path: string;
  parentPath: string | null;
  homePath: string | null;
  entries: HostFileEntry[];
  truncated: boolean;
}

export class HostFilesError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HostFilesError";
  }
}

const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 500;
const DEFAULT_SEARCH_LIMIT = 40;

const SSH_LIST_DIR_SCRIPT = String.raw`
import json, os, sys

raw = sys.argv[1]
query = sys.argv[2].strip().lower()
limit = max(1, min(int(sys.argv[3] or "200"), 500))
home = os.path.realpath(os.path.expanduser("~"))
target_in = raw.strip() or home
if target_in == "~" or target_in.startswith("~/"):
    target_in = os.path.expanduser(target_in)
if not os.path.isabs(target_in):
    target_in = os.path.abspath(os.path.join(home, target_in))
target = os.path.realpath(target_in)
if not os.path.isdir(target):
    print(json.dumps({"error": "not_directory", "path": target}))
    sys.exit(2)

parent = os.path.dirname(target) if target != "/" else None
rows = []
try:
    with os.scandir(target) as it:
        for entry in it:
            name = entry.name
            if query and query not in name.lower():
                continue
            try:
                is_sym = entry.is_symlink()
                is_dir = entry.is_dir(follow_symlinks=True)
                kind = "dir" if is_dir else ("symlink" if is_sym else "file")
                st = entry.stat(follow_symlinks=False)
                rows.append({
                    "name": name,
                    "path": os.path.join(target, name),
                    "kind": kind,
                    "size": None if is_dir else int(st.st_size),
                    "mtimeMs": int(st.st_mtime * 1000),
                })
            except OSError:
                continue
except OSError as exc:
    print(json.dumps({"error": "unreadable", "message": str(exc)}))
    sys.exit(3)

rows.sort(key=lambda r: (0 if r["kind"] == "dir" else 1, r["name"].lower()))
truncated = len(rows) > limit
print(json.dumps({
    "path": target,
    "parentPath": parent,
    "homePath": home,
    "entries": rows[:limit],
    "truncated": truncated,
}, ensure_ascii=False))
`;

const SSH_FUZZY_FILES_SCRIPT = String.raw`
import json, os, sys

root_in = os.path.expanduser(sys.argv[1].strip())
query = sys.argv[2].strip().lower()
limit = max(1, min(int(sys.argv[3] or "40"), 100))
root = os.path.realpath(root_in)
if not os.path.isdir(root):
    print(json.dumps({"files": []}))
    sys.exit(0)

skip = {".git", "node_modules", "__pycache__", ".venv", "target", "dist"}
hits = []
scanned = 0
stack = [(root, 0)]
while stack and scanned < 3500 and len(hits) < limit:
    cur, depth = stack.pop()
    if depth > 6:
        continue
    try:
        with os.scandir(cur) as it:
            subdirs = []
            for entry in it:
                scanned += 1
                if scanned > 3500:
                    break
                name = entry.name
                if entry.is_dir(follow_symlinks=False):
                    if name not in skip:
                        subdirs.append((entry.path, depth + 1))
                elif entry.is_file(follow_symlinks=False):
                    rel = os.path.relpath(entry.path, root).replace(os.sep, "/")
                    if not query or query in rel.lower():
                        hits.append({"path": rel, "root": root, "name": name})
                        if len(hits) >= limit:
                            break
            stack.extend(reversed(subdirs))
    except OSError:
        continue

print(json.dumps({"files": hits}, ensure_ascii=False))
`;

function cleanQueryPath(rawPath: string | undefined): string {
  const val = String(rawPath ?? "").trim();
  if (/[\u0000-\u001f\u007f]/.test(val)) {
    throw new HostFilesError(400, "invalid_path", "path contains control characters");
  }
  return val;
}

async function listLocalDirectoryEntries(
  requestedPath: string | undefined,
  query: string,
  limit: number,
): Promise<HostDirectoryListing> {
  const home = os.homedir();
  const clean = cleanQueryPath(requestedPath);
  let targetIn = clean || home;
  if (targetIn === "~" || targetIn.startsWith("~/") || targetIn.startsWith("~\\")) {
    targetIn = path.join(home, targetIn.slice(1));
  }
  targetIn = path.resolve(home, targetIn);
  let realTarget: string;
  try {
    realTarget = await fs.realpath(targetIn);
  } catch {
    throw new HostFilesError(404, "not_found", "directory does not exist");
  }
  const stat = await fs.stat(realTarget).catch(() => null);
  if (!stat?.isDirectory()) {
    throw new HostFilesError(400, "invalid_path", "target path is not a directory");
  }
  const dirents = await fs.readdir(realTarget, { withFileTypes: true }).catch(() => {
    throw new HostFilesError(403, "unreadable", "cannot read directory");
  });
  const qLower = query.trim().toLowerCase();
  const entries: HostFileEntry[] = [];
  for (const dirent of dirents) {
    if (qLower && !dirent.name.toLowerCase().includes(qLower)) continue;
    const fullPath = path.join(realTarget, dirent.name);
    let kind: HostFileEntry["kind"] = dirent.isDirectory()
      ? "dir"
      : dirent.isSymbolicLink()
        ? "symlink"
        : "file";
    let size: number | null = null;
    let mtimeMs: number | null = null;
    try {
      const lstat = await fs.lstat(fullPath);
      mtimeMs = Math.round(lstat.mtimeMs);
      if (dirent.isSymbolicLink()) {
        const targetStat = await fs.stat(fullPath).catch(() => null);
        if (targetStat?.isDirectory()) kind = "dir";
        else if (targetStat) size = targetStat.size;
      } else if (kind !== "dir") {
        size = lstat.size;
      }
    } catch {
      /* ignore broken/unreadable stat */
    }
    entries.push({ name: dirent.name, path: fullPath, kind, size, mtimeMs });
  }
  entries.sort((a, b) => {
    const rank = (k: HostFileEntry["kind"]) => (k === "dir" ? 0 : 1);
    const diff = rank(a.kind) - rank(b.kind);
    return diff !== 0 ? diff : a.name.localeCompare(b.name);
  });
  const parentRaw = path.dirname(realTarget);
  return {
    path: realTarget,
    parentPath: parentRaw && parentRaw !== realTarget ? parentRaw : null,
    homePath: home,
    entries: entries.slice(0, limit),
    truncated: entries.length > limit,
  };
}

export async function listHostDirectoryEntries(
  config: HostConfig,
  requestedPath: string | undefined,
  options: {
    query?: string;
    limit?: number;
    runRemoteAsync?: RemoteRunnerFn;
  } = {},
): Promise<HostDirectoryListing> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_LIST_LIMIT), 1), MAX_LIST_LIMIT);
  const query = String(options.query ?? "");
  if (config.kind === "local") {
    return listLocalDirectoryEntries(requestedPath, query, limit);
  }
  if (config.kind !== "ssh") {
    throw new HostFilesError(409, "platform_unsupported", "Directory browsing is available only for local and SSH Hosts");
  }
  const clean = cleanQueryPath(requestedPath);
  const runner = options.runRemoteAsync ?? runRemoteAsync;
  const result = await runner(
    config,
    ["python3", "-c", SSH_LIST_DIR_SCRIPT, clean, query, String(limit)],
    20_000,
    10,
  );
  if (result.code === 2) {
    throw new HostFilesError(404, "not_found", "directory does not exist on remote Host");
  }
  if (!result.ok) {
    throw new HostFilesError(
      502,
      result.timedOut ? "timeout" : "upstream_failed",
      result.timedOut ? "Remote directory listing timed out" : result.stderr.trim() || "Failed to list remote directory",
    );
  }
  const parsed = JSON.parse(result.stdout || "{}") as HostDirectoryListing & { error?: string };
  if (parsed.error) {
    throw new HostFilesError(400, parsed.error, "Cannot read remote directory");
  }
  return parsed;
}

const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", "target", "dist"]);

export async function searchHostFilesByCwd(
  config: HostConfig,
  cwd: string,
  query: string,
  limit = DEFAULT_SEARCH_LIMIT,
  runRemoteFn?: RemoteRunnerFn,
): Promise<FileHit[]> {
  const cleanRoot = cleanQueryPath(cwd);
  if (!cleanRoot) return [];
  const boundedLimit = Math.min(Math.max(Math.trunc(limit), 1), 100);
  const qLower = query.trim().toLowerCase();

  if (config.kind === "local") {
    let realRoot: string;
    try {
      realRoot = await fs.realpath(cleanRoot);
    } catch {
      return [];
    }
    const stat = await fs.stat(realRoot).catch(() => null);
    if (!stat?.isDirectory()) return [];
    const hits: FileHit[] = [];
    const stack: Array<{ dir: string; depth: number }> = [{ dir: realRoot, depth: 0 }];
    let scanned = 0;
    while (stack.length > 0 && scanned < 3500 && hits.length < boundedLimit) {
      const next = stack.pop()!;
      if (next.depth > 6) continue;
      const dirents = await fs.readdir(next.dir, { withFileTypes: true }).catch(() => []);
      for (const entry of dirents) {
        scanned += 1;
        if (scanned > 3500) break;
        const full = path.join(next.dir, entry.name);
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) stack.push({ dir: full, depth: next.depth + 1 });
        } else if (entry.isFile()) {
          const rel = path.relative(realRoot, full).split(path.sep).join("/");
          if (!qLower || rel.toLowerCase().includes(qLower)) {
            hits.push({ path: rel, root: realRoot, name: entry.name });
            if (hits.length >= boundedLimit) break;
          }
        }
      }
    }
    return hits;
  }

  if (config.kind !== "ssh") return [];
  const runner = runRemoteFn ?? runRemoteAsync;
  const result = await runner(
    config,
    ["python3", "-c", SSH_FUZZY_FILES_SCRIPT, cleanRoot, query, String(boundedLimit)],
    12_000,
    10,
  );
  if (!result.ok) return [];
  try {
    const parsed = JSON.parse(result.stdout || "{}") as { files?: FileHit[] };
    return Array.isArray(parsed.files) ? parsed.files.slice(0, boundedLimit) : [];
  } catch {
    return [];
  }
}
