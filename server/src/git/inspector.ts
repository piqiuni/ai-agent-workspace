import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { env, ensureDataDir } from "../env.js";
import {
  buildSafeGitArgs,
  BASE_BRANCH_CANDIDATES,
  disambiguateBaseRefCandidates,
  isValidGitBranchName,
  parseSymbolicHeadBranch,
  toBranchRef,
} from "./safeGitArgs.js";
import {
  buildCommitSuggestion,
  buildUntrackedFileDiff,
  isWithinDir,
  MAX_FILE_DIFF_BYTES,
  MAX_TOTAL_DIFF_BYTES,
  parsePorcelainV2Status,
  parseUnifiedDiff,
  type GitChangedFile,
  type GitCommitSuggestion,
  type GitDiffResult,
  type GitDiffScope,
  type GitFileDiff,
  type GitStatusResult,
} from "./diffParser.js";

export {
  MAX_FILE_DIFF_BYTES,
  MAX_TOTAL_DIFF_BYTES,
  type GitChangedFile,
  type GitCommitSuggestion,
  type GitDiffResult,
  type GitDiffScope,
  type GitFileDiff,
  type GitStatusResult,
};

const execFileAsync = promisify(execFile);

export const GIT_TIMEOUT_MS = 8_000;
const GIT_WORKTREE_TIMEOUT_MS = 60_000;
const GIT_PUSH_TIMEOUT_MS = 45_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;

const inFlightGitStatus = new Map<string, Promise<GitStatusResult>>();
const inFlightGitDiff = new Map<string, Promise<GitDiffResult>>();
const MAX_COMMIT_MESSAGE_LEN = 2_000;
const MAX_PATH_LEN = 4_096;
const MAX_FILE_PATH_LEN = 1_024;
const MAX_BRANCH_LEN = 120;
const UNTRACKED_PREVIEW_LIMIT = 40;

export interface GitCommitResult {
  ok: true;
  sha: string;
  shortSha: string;
  branch: string;
  summary: string;
}

export interface GitPushResult {
  ok: true;
  branch: string;
  remote: string;
  output: string;
}

export interface SessionWorktreeResult {
  worktreePath: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
  repoRoot: string;
}

export class GitInspectorError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "GitInspectorError";
  }
}

function fail(status: number, code: string, message: string): never {
  throw new GitInspectorError(status, code, message);
}

function realPathNative(target: string): string {
  return typeof fs.realpathSync.native === "function"
    ? fs.realpathSync.native(target)
    : fs.realpathSync(target);
}

function samePath(left: string, right: string): boolean {
  const norm = (value: string) =>
    process.platform === "win32"
      ? path.resolve(value).toLowerCase()
      : path.resolve(value);
  return norm(left) === norm(right);
}

export function resolveLocalDirectory(cwd: string): string {
  const raw = String(cwd ?? "").trim();
  if (!raw || raw.length > MAX_PATH_LEN || /[\u0000-\u001f]/.test(raw)) {
    fail(400, "invalid_path", "cwd must be a valid local directory path");
  }
  const resolved = path.resolve(raw);
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(resolved);
  } catch {
    fail(404, "directory_not_found", "directory does not exist on this Host");
  }
  if (!stat.isDirectory()) {
    fail(400, "invalid_path", "cwd must point to a directory");
  }
  try {
    return realPathNative(resolved);
  } catch {
    return resolved;
  }
}

export function validateRelativeFilePath(filePath: string): string {
  const raw = String(filePath ?? "").trim();
  if (!raw || raw.length > MAX_FILE_PATH_LEN || /[\u0000-\u001f]/.test(raw)) {
    fail(400, "invalid_file_path", "file path is invalid");
  }
  const normalized = raw.replace(/\\/g, "/");
  if (
    normalized.startsWith("-") ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalized)
  ) {
    fail(400, "invalid_file_path", "file path must be a safe repo-relative path");
  }
  if (normalized.split("/").some((seg) => seg === ".." || seg === "")) {
    fail(400, "invalid_file_path", "file path must not escape repository root");
  }
  return normalized;
}

export function validateGitRefName(ref: string, label = "branchName"): string {
  const trimmed = String(ref ?? "").trim();
  if (!isValidGitBranchName(trimmed, MAX_BRANCH_LEN)) {
    fail(400, "invalid_branch_name", `${label} is not a valid Git branch or ref name`);
  }
  return trimmed;
}

async function execGit(
  cwd: string,
  args: string[],
  timeout = GIT_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync("git", buildSafeGitArgs(args, { cwd }), {
      encoding: "utf8",
      timeout,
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
      fail(502, "git_unavailable", "git executable was not found on this Host");
    }
    fail(502, "git_failed", `git ${args[0] ?? "command"} failed: ${detail}`);
  }
}

async function resolveRepoRoot(cwd: string): Promise<string | null> {
  const dir = resolveLocalDirectory(cwd);
  try {
    const { stdout } = await execGit(dir, ["rev-parse", "--show-toplevel"]);
    const top = stdout.trim();
    if (!top) return null;
    try {
      return realPathNative(path.resolve(top));
    } catch {
      return path.resolve(top);
    }
  } catch (error) {
    if (error instanceof GitInspectorError && /not a git repository/i.test(error.message)) {
      return null;
    }
    throw error;
  }
}

function requireRepoRoot(repoRoot: string | null): string {
  if (!repoRoot) fail(409, "not_git_repo", "selected directory is not a Git repository");
  return repoRoot;
}

export async function inspectGitStatus(cwd: string): Promise<GitStatusResult> {
  const dir = resolveLocalDirectory(cwd);
  const existing = inFlightGitStatus.get(dir);
  if (existing) return existing;
  const task = (async (): Promise<GitStatusResult> => {
    const repoRoot = await resolveRepoRoot(dir);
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
    const { stdout } = await execGit(repoRoot, [
      "-c",
      "core.quotepath=false",
      "status",
      "--porcelain=v2",
      "--branch",
      "--untracked-files=all",
    ]);
    return parsePorcelainV2Status(stdout, repoRoot);
  })().finally(() => {
    if (inFlightGitStatus.get(dir) === task) inFlightGitStatus.delete(dir);
  });
  inFlightGitStatus.set(dir, task);
  return task;
}

async function resolveBranchBaseRef(
  repoRoot: string,
): Promise<{ baseRef: string; mergeBase: string } | null> {
  let currentBranch = "";
  try {
    const headRef = (
      await execGit(repoRoot, ["rev-parse", "--symbolic-full-name", "HEAD"])
    ).stdout;
    currentBranch = parseSymbolicHeadBranch(headRef) ?? "";
  } catch {
    return null;
  }

  const candidates: Array<{ label: string; ref: string }> = [];
  for (const base of BASE_BRANCH_CANDIDATES.slice(0, 2)) {
    if (currentBranch && currentBranch !== base.label) candidates.push(base);
  }
  try {
    const upFull = (
      await execGit(repoRoot, ["rev-parse", "--symbolic-full-name", "@{upstream}"])
    ).stdout.trim();
    if (upFull) {
      const label = upFull.startsWith("refs/remotes/")
        ? upFull.slice("refs/remotes/".length)
        : upFull;
      candidates.push({ label, ref: upFull });
    }
  } catch {
    /* no upstream */
  }
  candidates.push(...BASE_BRANCH_CANDIDATES.slice(2));

  const seenRefs = new Set<string>();
  for (const candidate of candidates) {
    if (seenRefs.has(candidate.ref)) continue;
    seenRefs.add(candidate.ref);
    try {
      await execGit(repoRoot, ["rev-parse", "--verify", `${candidate.ref}^{commit}`]);
      const mergeBase = (await execGit(repoRoot, ["merge-base", candidate.ref, "HEAD"])).stdout.trim();
      if (/^[0-9a-f]{40,64}$/i.test(mergeBase)) {
        return { baseRef: candidate.label, mergeBase };
      }
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

export async function inspectGitDiff(
  cwd: string,
  scope: GitDiffScope,
  filePath?: string,
): Promise<GitDiffResult> {
  if (scope !== "unstaged" && scope !== "staged" && scope !== "branch") {
    fail(400, "invalid_scope", "scope must be unstaged, staged, or branch");
  }
  const safeFile = filePath ? validateRelativeFilePath(filePath) : null;
  const dir = resolveLocalDirectory(cwd);
  const flightKey = `${dir}\0${scope}\0${safeFile ?? ""}`;
  const existing = inFlightGitDiff.get(flightKey);
  if (existing) return existing;
  const task = inspectGitDiffUncached(dir, scope, safeFile).finally(() => {
    if (inFlightGitDiff.get(flightKey) === task) inFlightGitDiff.delete(flightKey);
  });
  inFlightGitDiff.set(flightKey, task);
  return task;
}

async function inspectGitDiffUncached(
  cwd: string,
  scope: GitDiffScope,
  safeFile: string | null,
): Promise<GitDiffResult> {
  const repoRoot = await resolveRepoRoot(cwd);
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

  let baseRef: string | null = null;
  const args = ["-c", "core.quotepath=false", "diff", "--no-color", "--unified=3"];
  if (scope === "staged") {
    args.push("--cached");
  } else if (scope === "branch") {
    const resolvedBase = await resolveBranchBaseRef(repoRoot);
    if (!resolvedBase) {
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
    baseRef = resolvedBase.baseRef;
    args.push(resolvedBase.mergeBase, "HEAD");
  }
  if (safeFile) args.push("--", safeFile);

  const { stdout } = await execGit(repoRoot, args);
  const parsed = parseUnifiedDiff(stdout);

  if (scope === "unstaged") {
    const status = await inspectGitStatus(repoRoot);
    const seen = new Set(parsed.files.map((item) => item.path));
    const untrackedTargets = status.untracked
      .map((item) => item.path)
      .filter((item) => (!safeFile || item === safeFile) && !seen.has(item))
      .slice(0, UNTRACKED_PREVIEW_LIMIT);

    let usedBytes = parsed.files.reduce((sum, item) => sum + Buffer.byteLength(item.diff, "utf8"), 0);
    for (const rel of untrackedTargets) {
      const remaining = Math.max(0, MAX_TOTAL_DIFF_BYTES - usedBytes);
      const { entry, bytesUsed } = buildUntrackedFileDiff(repoRoot, rel, remaining);
      parsed.files.push(entry);
      parsed.totalAdditions += entry.additions;
      parsed.totalDeletions += entry.deletions;
      if (entry.truncated) parsed.truncated = true;
      usedBytes += bytesUsed;
    }
  }

  return {
    isGitRepo: true,
    scope,
    baseRef,
    files: parsed.files,
    totalAdditions: parsed.totalAdditions,
    totalDeletions: parsed.totalDeletions,
    truncated: parsed.truncated,
  };
}

export async function suggestCommitMessage(cwd: string): Promise<GitCommitSuggestion> {
  const status = await inspectGitStatus(cwd);
  const repoRoot = requireRepoRoot(status.repoRoot);
  const basedOn: "staged" | "working-tree" = status.staged.length > 0 ? "staged" : "working-tree";
  const files = basedOn === "staged" ? status.staged : [...status.unstaged, ...status.untracked];
  if (files.length === 0) return buildCommitSuggestion([], "", basedOn);
  const diff = await inspectGitDiff(repoRoot, basedOn === "staged" ? "staged" : "unstaged");
  const sample = diff.files.map((item) => item.diff.slice(0, 1024)).join("\n");
  return buildCommitSuggestion(files, sample, basedOn);
}

export async function commitGitChanges(
  cwd: string,
  options: { message: string; stageAll?: boolean },
): Promise<GitCommitResult> {
  const repoRoot = requireRepoRoot(await resolveRepoRoot(cwd));
  const message = String(options.message ?? "").trim();
  if (!message || message.length > MAX_COMMIT_MESSAGE_LEN || message.includes("\0")) {
    fail(400, "invalid_commit_message", "commit message must be a non-empty string up to 2000 characters");
  }
  if (options.stageAll) {
    await execGit(repoRoot, ["add", "-A"]);
  }
  const stagedNames = await execGit(repoRoot, ["diff", "--cached", "--name-only"]);
  if (!stagedNames.stdout.trim()) {
    fail(409, "nothing_staged", "no staged changes to commit");
  }
  await execGit(repoRoot, ["commit", "-m", message]);
  const [shaRes, shortRes, branchRes] = await Promise.all([
    execGit(repoRoot, ["rev-parse", "HEAD"]),
    execGit(repoRoot, ["rev-parse", "--short", "HEAD"]),
    execGit(repoRoot, ["rev-parse", "--symbolic-full-name", "HEAD"]),
  ]);
  return {
    ok: true,
    sha: shaRes.stdout.trim(),
    shortSha: shortRes.stdout.trim(),
    branch: parseSymbolicHeadBranch(branchRes.stdout) ?? "HEAD",
    summary: message.split(/\r?\n/)[0] ?? message,
  };
}

export async function pushGitChanges(cwd: string): Promise<GitPushResult> {
  const repoRoot = requireRepoRoot(await resolveRepoRoot(cwd));
  const branch = parseSymbolicHeadBranch(
    (await execGit(repoRoot, ["rev-parse", "--symbolic-full-name", "HEAD"])).stdout,
  );
  if (!branch) {
    fail(409, "detached_head", "cannot push from a detached HEAD state");
  }

  let hasUpstream = false;
  let remote = "origin";
  try {
    const upstream = (
      await execGit(repoRoot, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"])
    ).stdout.trim();
    if (upstream) {
      hasUpstream = true;
      remote = upstream.split("/")[0] || "origin";
    }
  } catch {
    hasUpstream = false;
  }

  if (hasUpstream) {
    const pushed = await execGit(repoRoot, ["push"], GIT_PUSH_TIMEOUT_MS);
    return {
      ok: true,
      branch,
      remote,
      output: (pushed.stderr || pushed.stdout || "pushed").trim().slice(0, 500),
    };
  }

  try {
    await execGit(repoRoot, ["remote", "get-url", "origin"]);
  } catch {
    fail(409, "no_remote", "no git remote (origin) is configured for push");
  }

  const pushed = await execGit(repoRoot, ["push", "-u", "origin", toBranchRef(branch)], GIT_PUSH_TIMEOUT_MS);
  return {
    ok: true,
    branch,
    remote: "origin",
    output: (pushed.stderr || pushed.stdout || "pushed").trim().slice(0, 500),
  };
}

function slugifySegment(value: string, fallback: string, maxLen = 28): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
  return cleaned || fallback;
}

async function resolveBaseCommit(repoRoot: string, ref: string): Promise<string> {
  const candidates = disambiguateBaseRefCandidates(ref);
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const sha = (
        await execGit(repoRoot, ["rev-parse", "--verify", `${candidate}^{commit}`])
      ).stdout.trim();
      if (/^[0-9a-f]{40,64}$/i.test(sha)) return sha;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  fail(409, "worktree_identity_missing", "base branch does not resolve to a commit");
}

export async function createSessionWorktree(
  cwd: string,
  options: { branchName?: string; baseBranch?: string; worktreeRootDir?: string } = {},
): Promise<SessionWorktreeResult> {
  const repoRoot = requireRepoRoot(await resolveRepoRoot(cwd));
  const currentHead =
    parseSymbolicHeadBranch(
      (await execGit(repoRoot, ["rev-parse", "--symbolic-full-name", "HEAD"])).stdout,
    ) ?? "HEAD";
  const resolvedBaseBranch = options.baseBranch?.trim()
    ? validateGitRefName(options.baseBranch, "baseBranch")
    : currentHead;
  const baseCommit = await resolveBaseCommit(repoRoot, resolvedBaseBranch);
  if (!/^[0-9a-f]{40,64}$/i.test(baseCommit)) {
    fail(409, "worktree_identity_missing", "base branch does not resolve to a commit");
  }

  const repoSlug = slugifySegment(path.basename(repoRoot), "repo", 24);
  const shortId = crypto.randomBytes(4).toString("hex");
  const branch = options.branchName?.trim()
    ? validateGitRefName(options.branchName, "branchName")
    : `session/${repoSlug}-${shortId}`;

  try {
    await execGit(repoRoot, ["show-ref", "--verify", "--quiet", toBranchRef(branch)]);
    fail(409, "branch_exists", `branch '${branch}' already exists`);
  } catch (error) {
    if (error instanceof GitInspectorError && error.code === "branch_exists") throw error;
  }

  const worktreeRoot = options.worktreeRootDir
    ? path.resolve(options.worktreeRootDir)
    : (ensureDataDir(), path.join(env.dataDir, "session-worktrees"));
  const branchSlug = slugifySegment(branch, "session", 32);
  const worktreePath = path.join(worktreeRoot, `${repoSlug}-${branchSlug}-${shortId}`);

  if (
    samePath(repoRoot, worktreePath) ||
    isWithinDir(repoRoot, worktreePath) ||
    isWithinDir(worktreePath, repoRoot)
  ) {
    fail(409, "worktree_path_conflict", "session worktree path would overlap the source checkout");
  }
  if (fs.existsSync(worktreePath)) {
    fail(409, "worktree_path_conflict", "session worktree path already exists");
  }

  fs.mkdirSync(worktreeRoot, { recursive: true, mode: 0o700 });
  try {
    await execGit(
      repoRoot,
      ["worktree", "add", "-b", branch, worktreePath, baseCommit],
      GIT_WORKTREE_TIMEOUT_MS,
    );
  } catch (error) {
    try {
      if (fs.existsSync(worktreePath)) {
        await execGit(repoRoot, ["worktree", "remove", "--force", worktreePath], GIT_WORKTREE_TIMEOUT_MS);
      }
    } catch {
      /* keep original error */
    }
    throw error;
  }

  const finalPath = fs.existsSync(worktreePath) ? realPathNative(worktreePath) : worktreePath;
  return {
    worktreePath: finalPath,
    branch,
    baseBranch: resolvedBaseBranch,
    baseCommit,
    repoRoot,
  };
}
