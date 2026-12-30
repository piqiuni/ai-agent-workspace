import { execFile } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import {
  getUserSetting,
  setUserSetting,
  type HostRow,
} from "../db.js";
import { WorkspaceScopeError } from "../hostPathScope.js";
import { runRemoteAsync } from "../rpc/host-remote-exec.js";
import {
  MAX_TOTAL_DIFF_BYTES,
  parsePorcelainV2Status,
  parseUnifiedDiff,
  type GitDiffResult,
  type GitDiffScope,
  type GitStatusResult,
} from "./diffParser.js";
import {
  GIT_TIMEOUT_MS,
  GitInspectorError,
  validateGitRefName,
  type SessionWorktreeResult,
} from "./inspector.js";
import {
  BASE_BRANCH_CANDIDATES,
  buildSafeGitArgs,
  disambiguateBaseRefCandidates,
  parseSymbolicHeadBranch,
} from "./safeGitArgs.js";

const execFileAsync = promisify(execFile);

const GIT_WORKTREE_TIMEOUT_MS = 60_000;
const GIT_HOOK_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
export const GIT_WORKTREES_SETTINGS_KEY = "git_worktrees_settings";

const BROAD_POSIX_ROOTS = new Set([
  "/",
  "/root",
  "/home",
  "/etc",
  "/usr",
  "/var",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/boot",
  "/dev",
  "/proc",
  "/sys",
  "/opt",
]);

export interface GitWorktreeSettings {
  branchPrefix: string;
  worktreeBaseDir: string;
  defaultBaseBranch: string;
  autoFetchOnOpen: boolean;
  autoPruneMerged: boolean;
  postCreateHook: string;
}

export const DEFAULT_GIT_WORKTREE_SETTINGS: GitWorktreeSettings = {
  branchPrefix: "sovrel/",
  worktreeBaseDir: "",
  defaultBaseBranch: "",
  autoFetchOnOpen: false,
  autoPruneMerged: false,
  postCreateHook: "",
};

export interface GitWorktreeEntry {
  path: string;
  head: string | null;
  branch: string | null;
  dirty: boolean | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  lockReason: string | null;
  prunable: boolean;
  pruneReason: string | null;
  isMain: boolean;
}

export interface GitBranchEntry {
  name: string;
  current: boolean;
  worktreePath: string | null;
}

export interface PostCreateHookResult {
  executed: boolean;
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export function normalizeBranchPrefix(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_GIT_WORKTREE_SETTINGS.branchPrefix;
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  validateGitRefName(trimmed, "branchPrefix");
  return `${trimmed}/`;
}

export function sanitizeGitWorktreeSettings(
  input: unknown,
  fallback: GitWorktreeSettings = DEFAULT_GIT_WORKTREE_SETTINGS,
): GitWorktreeSettings {
  if (!input || typeof input !== "object") return { ...fallback };
  const obj = input as Record<string, unknown>;

  const branchPrefix =
    obj.branchPrefix !== undefined ? normalizeBranchPrefix(obj.branchPrefix) : fallback.branchPrefix;

  let worktreeBaseDir = fallback.worktreeBaseDir;
  if (typeof obj.worktreeBaseDir === "string") {
    const clean = obj.worktreeBaseDir.trim();
    if (clean.length > 1024 || /[\u0000-\u001f]/.test(clean)) {
      throw new GitInspectorError(400, "invalid_path", "worktreeBaseDir contains invalid characters");
    }
    worktreeBaseDir = clean;
  }

  let defaultBaseBranch = fallback.defaultBaseBranch;
  if (typeof obj.defaultBaseBranch === "string") {
    const clean = obj.defaultBaseBranch.trim();
    defaultBaseBranch = clean ? validateGitRefName(clean, "defaultBaseBranch") : "";
  }

  let postCreateHook = fallback.postCreateHook;
  if (typeof obj.postCreateHook === "string") {
    const clean = obj.postCreateHook.trim();
    if (clean.length > 500 || /\0/.test(clean)) {
      throw new GitInspectorError(
        400,
        "invalid_hook",
        "postCreateHook must be <= 500 characters with no null bytes",
      );
    }
    postCreateHook = clean;
  }

  return {
    branchPrefix,
    worktreeBaseDir,
    defaultBaseBranch,
    autoFetchOnOpen:
      typeof obj.autoFetchOnOpen === "boolean" ? obj.autoFetchOnOpen : fallback.autoFetchOnOpen,
    autoPruneMerged:
      typeof obj.autoPruneMerged === "boolean" ? obj.autoPruneMerged : fallback.autoPruneMerged,
    postCreateHook,
  };
}

export function getUserGitWorktreeSettings(userId: string): GitWorktreeSettings {
  const raw = getUserSetting(userId, GIT_WORKTREES_SETTINGS_KEY);
  if (!raw) return { ...DEFAULT_GIT_WORKTREE_SETTINGS };
  try {
    return sanitizeGitWorktreeSettings(JSON.parse(raw) as unknown, DEFAULT_GIT_WORKTREE_SETTINGS);
  } catch {
    return { ...DEFAULT_GIT_WORKTREE_SETTINGS };
  }
}

export function setUserGitWorktreeSettings(
  userId: string,
  patch: unknown,
): GitWorktreeSettings {
  const current = getUserGitWorktreeSettings(userId);
  const next = sanitizeGitWorktreeSettings(patch, current);
  setUserSetting(userId, GIT_WORKTREES_SETTINGS_KEY, JSON.stringify(next));
  return next;
}

export function buildSshGitArgv(cwd: string, args: string[]): string[] {
  return ["git", ...buildSafeGitArgs(args, { cwd })];
}

function normalizePosixPath(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    /(?:^|\/)\.\.(?:\/|$)/.test(trimmed)
  ) {
    throw new WorkspaceScopeError("invalid_path", "SSH path must be a clean absolute POSIX path");
  }
  const clean = path.posix.normalize(trimmed);
  return clean.length > 1 && clean.endsWith("/") ? clean.slice(0, -1) : clean;
}

export function resolveAuthorizedSshGitCwd(
  rawCwd: string,
  registeredWorkspaceCwds: readonly string[],
): string {
  const clean = normalizePosixPath(rawCwd);
  if (BROAD_POSIX_ROOTS.has(clean)) {
    throw new WorkspaceScopeError(
      "path_outside_scope",
      "cwd cannot target a filesystem root or system directory",
    );
  }

  let matched = false;
  for (const wsCwd of registeredWorkspaceCwds) {
    let wsClean: string;
    try {
      wsClean = normalizePosixPath(wsCwd);
    } catch {
      continue;
    }
    if (BROAD_POSIX_ROOTS.has(wsClean)) continue;
    if (clean === wsClean || clean.startsWith(`${wsClean}/`)) {
      matched = true;
      break;
    }
  }
  if (!matched) {
    throw new WorkspaceScopeError(
      "path_outside_scope",
      "cwd must be inside a registered Workspace on this SSH Host",
    );
  }
  return clean;
}

async function execGitForHost(
  host: HostRow,
  cwd: string,
  args: string[],
  timeoutMs = GIT_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  // Containment fence (resolveAuthorizedGitCwd / resolveAuthorizedSshGitCwd)
  // has already run before reaching here, so safe.directory=* prevents dubious
  // ownership failures on mounted/shared repos without widening workspace scope.
  const fencedArgs = ["-c", "safe.directory=*", ...args];
  if (host.config.kind === "local") {
    try {
      const result = await execFileAsync("git", buildSafeGitArgs(fencedArgs, { cwd }), {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
      });
      return {
        stdout: String(result.stdout ?? ""),
        stderr: String(result.stderr ?? ""),
      };
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
      const detail = String(err.stderr || err.stdout || err.message || "git command failed")
        .trim()
        .slice(0, 500);
      if (err.code === "ENOENT") {
        throw new GitInspectorError(502, "git_unavailable", "git executable was not found on this Host");
      }
      throw new GitInspectorError(502, "git_failed", `git ${args[0] ?? "command"} failed: ${detail}`);
    }
  }

  if (host.config.kind === "ssh") {
    const remote = await runRemoteAsync(host.config, buildSshGitArgv(cwd, fencedArgs), timeoutMs, 10);
    if (!remote.ok) {
      const detail = (remote.stderr || remote.stdout || `exit code ${remote.code ?? "null"}`)
        .trim()
        .slice(0, 500);
      throw new GitInspectorError(502, "git_failed", `git ${args[0] ?? "command"} failed: ${detail}`);
    }
    return { stdout: remote.stdout, stderr: remote.stderr };
  }

  throw new GitInspectorError(409, "platform_unsupported", "Git operations require local or SSH Host");
}

export function parseWorktreePorcelain(stdout: string): GitWorktreeEntry[] {
  const entries: GitWorktreeEntry[] = [];
  const blocks = stdout
    .split(/\r?\n\r?\n+/)
    .map((b) => b.trim())
    .filter(Boolean);

  for (let idx = 0; idx < blocks.length; idx += 1) {
    const lines = blocks[idx]!.split(/\r?\n/);
    let worktreePath = "";
    let head: string | null = null;
    let branch: string | null = null;
    let bare = false;
    let detached = false;
    let locked = false;
    let lockReason: string | null = null;
    let prunable = false;
    let pruneReason: string | null = null;

    for (const line of lines) {
      if (line.startsWith("worktree ")) {
        worktreePath = line.slice("worktree ".length).trim();
      } else if (line.startsWith("HEAD ")) {
        head = line.slice("HEAD ".length).trim() || null;
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (line === "bare") {
        bare = true;
      } else if (line === "detached") {
        detached = true;
      } else if (line === "locked" || line.startsWith("locked ")) {
        locked = true;
        lockReason = line.slice("locked".length).trim() || null;
      } else if (line === "prunable" || line.startsWith("prunable ")) {
        prunable = true;
        pruneReason = line.slice("prunable".length).trim() || null;
      }
    }

    if (!worktreePath) continue;
    entries.push({
      path: worktreePath,
      head,
      branch,
      dirty: null,
      bare,
      detached,
      locked,
      lockReason,
      prunable,
      pruneReason,
      isMain: entries.length === 0,
    });
  }
  return entries;
}

async function resolveHostRepoRoot(host: HostRow, cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execGitForHost(host, cwd, ["rev-parse", "--show-toplevel"]);
    const top = stdout.trim();
    return top || null;
  } catch (error) {
    if (error instanceof GitInspectorError && /not a git repository/i.test(error.message)) {
      return null;
    }
    throw error;
  }
}

export async function listGitWorktrees(
  host: HostRow,
  cwd: string,
): Promise<{ repoRoot: string | null; worktrees: GitWorktreeEntry[] }> {
  const repoRoot = await resolveHostRepoRoot(host, cwd);
  if (!repoRoot) return { repoRoot: null, worktrees: [] };
  const { stdout } = await execGitForHost(host, repoRoot, ["worktree", "list", "--porcelain"]);
  const parsed = parseWorktreePorcelain(stdout);
  const worktrees: GitWorktreeEntry[] = [];
  for (const entry of parsed) {
    if (entry.bare || entry.prunable) {
      worktrees.push(entry);
      continue;
    }
    try {
      const status = await execGitForHost(
        host,
        entry.path,
        ["status", "--porcelain", "--untracked-files=normal"],
        5_000,
      );
      worktrees.push({ ...entry, dirty: status.stdout.trim().length > 0 });
    } catch {
      worktrees.push({ ...entry, dirty: null });
    }
  }
  return {
    repoRoot,
    worktrees,
  };
}

export async function listGitBranches(
  host: HostRow,
  cwd: string,
): Promise<GitBranchEntry[]> {
  const repoRoot = await resolveHostRepoRoot(host, cwd);
  if (!repoRoot) return [];
  const { stdout } = await execGitForHost(host, repoRoot, [
    "for-each-ref",
    "--format=%(refname:short)\t%(HEAD)\t%(worktreepath)",
    "refs/heads",
  ]);
  const branches: GitBranchEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const [name = "", headMark = "", worktreePath = ""] = rawLine.split("\t");
    const cleanName = name.trim();
    if (!cleanName) continue;
    branches.push({
      name: cleanName,
      current: headMark.trim() === "*",
      worktreePath: worktreePath.trim() || null,
    });
  }
  return branches;
}

function sameWorktreePath(host: HostRow, a: string, b: string): boolean {
  if (host.config.kind === "local") {
    return process.platform === "win32"
      ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
      : path.resolve(a) === path.resolve(b);
  }
  return normalizePosixPath(a) === normalizePosixPath(b);
}

export async function removeGitWorktree(
  host: HostRow,
  cwd: string,
  worktreePath: string,
  options: { force?: boolean } = {},
): Promise<{ ok: true; worktreePath: string }> {
  const target = String(worktreePath ?? "").trim();
  if (!target) {
    throw new GitInspectorError(400, "invalid_path", "worktreePath is required");
  }
  const { repoRoot, worktrees } = await listGitWorktrees(host, cwd);
  if (!repoRoot) {
    throw new GitInspectorError(409, "not_git_repo", "selected directory is not a Git repository");
  }
  const matched = worktrees.find((wt) => sameWorktreePath(host, wt.path, target));
  if (!matched) {
    throw new GitInspectorError(404, "worktree_not_found", "Worktree not found in this repository");
  }
  if (matched.isMain) {
    throw new GitInspectorError(409, "main_worktree_protected", "Cannot remove the primary repository worktree");
  }

  const args = ["worktree", "remove"];
  if (options.force) args.push("--force");
  args.push(matched.path);
  await execGitForHost(host, repoRoot, args, GIT_WORKTREE_TIMEOUT_MS);
  return { ok: true, worktreePath: matched.path };
}

export async function pruneGitWorktrees(
  host: HostRow,
  cwd: string,
): Promise<{ ok: true; output: string }> {
  const repoRoot = await resolveHostRepoRoot(host, cwd);
  if (!repoRoot) {
    throw new GitInspectorError(409, "not_git_repo", "selected directory is not a Git repository");
  }
  const { stdout, stderr } = await execGitForHost(
    host,
    repoRoot,
    ["worktree", "prune", "--verbose"],
    GIT_WORKTREE_TIMEOUT_MS,
  );
  return { ok: true, output: (stdout || stderr || "").trim() };
}

export async function runPostCreateHook(
  host: HostRow,
  worktreePath: string,
  hookCommand: string,
): Promise<PostCreateHookResult> {
  const cleanHook = hookCommand.trim();
  if (!cleanHook) {
    return { executed: false, ok: true, exitCode: 0, stdout: "", stderr: "" };
  }
  if (host.config.kind === "local") {
    const shellCmd = process.platform === "win32" ? "cmd" : "sh";
    const shellArgs = process.platform === "win32" ? ["/d", "/s", "/c", cleanHook] : ["-lc", cleanHook];
    try {
      const res = await execFileAsync(shellCmd, shellArgs, {
        cwd: worktreePath,
        encoding: "utf8",
        timeout: GIT_HOOK_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      return {
        executed: true,
        ok: true,
        exitCode: 0,
        stdout: String(res.stdout ?? "").slice(0, 2000),
        stderr: String(res.stderr ?? "").slice(0, 2000),
      };
    } catch (error) {
      const err = error as { code?: number; stdout?: string; stderr?: string; message?: string };
      return {
        executed: true,
        ok: false,
        exitCode: typeof err.code === "number" ? err.code : 1,
        stdout: String(err.stdout ?? "").slice(0, 2000),
        stderr: String(err.stderr || err.message || "").slice(0, 2000),
      };
    }
  }

  if (host.config.kind === "ssh") {
    const script = `cd ${JSON.stringify(worktreePath)} && ${cleanHook}`;
    const res = await runRemoteAsync(host.config, ["sh", "-c", script], GIT_HOOK_TIMEOUT_MS, 10);
    return {
      executed: true,
      ok: res.ok,
      exitCode: res.code,
      stdout: res.stdout.slice(0, 2000),
      stderr: res.stderr.slice(0, 2000),
    };
  }

  return {
    executed: false,
    ok: false,
    exitCode: null,
    stdout: "",
    stderr: "Unsupported host kind for post-create hook",
  };
}

export async function inspectSshGitStatus(host: HostRow, cwd: string): Promise<GitStatusResult> {
  const repoRoot = await resolveHostRepoRoot(host, cwd);
  if (!repoRoot) {
    return {
      isGitRepo: false,
      repoRoot: null,
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      untracked: [],
      totalChanged: 0,
    };
  }
  const { stdout } = await execGitForHost(host, repoRoot, [
    "-c",
    "core.quotepath=false",
    "status",
    "--porcelain=v2",
    "--branch",
    "--untracked-files=all",
  ]);
  return parsePorcelainV2Status(stdout, repoRoot);
}

export async function inspectSshGitDiff(
  host: HostRow,
  cwd: string,
  scope: GitDiffScope,
  filePath?: string,
): Promise<GitDiffResult> {
  const repoRoot = await resolveHostRepoRoot(host, cwd);
  if (!repoRoot) {
    return {
      isGitRepo: false,
      scope,
      baseRef: null,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
    };
  }
  const args = ["-c", "core.quotepath=false", "diff", "--no-color", "--unified=3"];
  let baseRef: string | null = null;
  if (scope === "staged") {
    args.push("--cached");
  } else if (scope === "branch") {
    for (const cand of BASE_BRANCH_CANDIDATES) {
      try {
        await execGitForHost(host, repoRoot, ["rev-parse", "--verify", `${cand.ref}^{commit}`]);
        const mb = await execGitForHost(host, repoRoot, ["merge-base", cand.ref, "HEAD"]);
        const sha = mb.stdout.trim();
        if (/^[0-9a-f]{40,64}$/i.test(sha)) {
          baseRef = cand.label;
          args.push(sha);
          break;
        }
      } catch {
        /* try next */
      }
    }
    if (!baseRef) {
      return {
        isGitRepo: true,
        scope,
        baseRef: null,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        truncated: false,
      };
    }
  }
  if (filePath?.trim()) {
    args.push("--", filePath.trim());
  }
  const { stdout } = await execGitForHost(host, repoRoot, args);
  const parsed = parseUnifiedDiff(stdout);
  return {
    isGitRepo: true,
    scope,
    baseRef,
    files: parsed.files,
    totalAdditions: parsed.totalAdditions,
    totalDeletions: parsed.totalDeletions,
    truncated: parsed.truncated || Buffer.byteLength(stdout, "utf8") >= MAX_TOTAL_DIFF_BYTES,
  };
}

export async function createSshSessionWorktree(
  host: HostRow,
  cwd: string,
  options: { branchName?: string; baseBranch?: string } = {},
): Promise<SessionWorktreeResult> {
  const repoRoot = await resolveHostRepoRoot(host, cwd);
  if (!repoRoot) {
    throw new GitInspectorError(409, "not_git_repo", "selected directory is not a Git repository");
  }
  const currentHead =
    parseSymbolicHeadBranch(
      (await execGitForHost(host, repoRoot, ["rev-parse", "--symbolic-full-name", "HEAD"])).stdout,
    ) ?? "HEAD";
  const baseBranch = options.baseBranch?.trim()
    ? validateGitRefName(options.baseBranch, "baseBranch")
    : currentHead;
  let baseCommit = "";
  let lastBaseErr: unknown;
  for (const candidate of disambiguateBaseRefCandidates(baseBranch)) {
    try {
      const res = await execGitForHost(host, repoRoot, ["rev-parse", "--verify", `${candidate}^{commit}`]);
      const sha = res.stdout.trim();
      if (/^[0-9a-f]{40,64}$/i.test(sha)) {
        baseCommit = sha;
        break;
      }
    } catch (error) {
      lastBaseErr = error;
    }
  }
  if (!baseCommit) {
    if (lastBaseErr) throw lastBaseErr;
    throw new GitInspectorError(409, "worktree_identity_missing", "base branch does not resolve to a commit");
  }
  const repoSlug = path.posix.basename(repoRoot).toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24) || "repo";
  const shortId = crypto.randomBytes(4).toString("hex");
  const branch = options.branchName?.trim()
    ? validateGitRefName(options.branchName, "branchName")
    : `sovrel/${repoSlug}-${shortId}`;
  const slug = branch.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "wt";
  const worktreePath = `${path.posix.dirname(repoRoot)}/.sovrel-worktrees/${repoSlug}-${slug}-${shortId}`;
  await execGitForHost(
    host,
    repoRoot,
    ["worktree", "add", "-b", branch, worktreePath, baseCommit],
    GIT_WORKTREE_TIMEOUT_MS,
  );
  return { worktreePath, branch, baseBranch, baseCommit, repoRoot };
}
