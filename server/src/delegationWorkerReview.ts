import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  abandonDelegationWorkerReview,
  confirmDelegationWorkerReview,
  getDelegation,
  getDelegationWorkerReview,
  getHost,
  getLatestDelegationWorkerReview,
  getWorkspace,
  insertDelegationWorkerReview,
  markDelegationWorkerReviewCandidate,
  recordDelegationWorkerReviewError,
  type DelegationWorkerReviewRow,
} from "./db.js";
import { ensureDataDir, env } from "./env.js";
import {
  getCodexWorkerRun,
  type CodexWorkerRun,
} from "./delegationWorkerStore.js";
import { isTerminalRuntimeState } from "./delegationRuntime.js";
import { isHostDisabled } from "./hostDisabled.js";
import { sameHostPath, verifyScopedHostRealPath } from "./hostPathRealPath.js";
import { verifiedWorkspaceScope } from "./hostPathScope.js";

export const WORKER_REVIEW_VERSION = "worker-review-snapshot-v1";

const WORKER_EXECUTION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GIT_OBJECT_ID = /^[0-9a-f]{40,64}$/i;
const WORKER_BRANCH_PREFIX = "aiaw/worker-";
const CANDIDATE_BRANCH_PREFIX = "aiaw/candidate-";
const GIT_TIMEOUT_MS = 60_000;

export interface WorkerReview {
  revision: typeof WORKER_REVIEW_VERSION;
  id: string;
  delegationId: string;
  executionId: string;
  state: DelegationWorkerReviewRow["state"];
  snapshotHash: string;
  treeHash: string;
  sourceBranch: string;
  sourceHead: string;
  workerBranch: string;
  workerBaseCommit: string;
  workerHead: string;
  candidateBranch: string | null;
  candidateCommit: string | null;
  createdAt: number;
  confirmedAt: number | null;
  abandonedAt: number | null;
  candidateAt: number | null;
  error: string | null;
}

export class DelegationWorkerReviewError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DelegationWorkerReviewError";
  }
}

function fail(status: number, code: string, message: string): never {
  throw new DelegationWorkerReviewError(status, code, message);
}

interface GitResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
}

function git(
  cwd: string,
  args: string[],
  extraEnv: Record<string, string> = {},
): GitResult {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", ...extraEnv },
  });
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: String(result.stdout ?? "").trim(),
    stderr: String(result.stderr ?? result.error?.message ?? "").trim(),
  };
}

function gitText(cwd: string, args: string[], label: string): string {
  const result = git(cwd, args);
  if (!result.ok) {
    fail(502, "git_failed", `${label} failed: ${(result.stderr || "git command failed").slice(0, 500)}`);
  }
  return result.stdout;
}

function sameLocalPath(left: string, right: string): boolean {
  const normalize = (value: string) =>
    process.platform === "win32"
      ? path.resolve(value).toLowerCase()
      : path.resolve(value);
  return normalize(left) === normalize(right);
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return (
    relative.length > 0
    && relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  );
}

function worktreeRoot(): string {
  return path.resolve(env.dataDir, "delegation-worktrees");
}

function localWorktreePath(executionId: string): string {
  if (!WORKER_EXECUTION_ID.test(executionId)) {
    fail(409, "worktree_path_invalid", "worker execution id is not usable as a worktree path");
  }
  const target = path.resolve(worktreeRoot(), `worker-${executionId}`);
  if (!isWithin(worktreeRoot(), target)) {
    fail(409, "worktree_path_conflict", "worker worktree path escapes its private root");
  }
  return target;
}

function inspectWorktreePath(worktreePath: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(worktreePath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
      fail(409, "worktree_not_found", "this worker has no worktree to review");
    }
    fail(409, "worktree_path_unverified", "worker worktree path cannot be inspected safely");
  }
  if (stat.isSymbolicLink()) {
    fail(409, "worktree_path_conflict", "worker worktree path is a symbolic link");
  }
  if (!stat.isDirectory()) {
    fail(409, "worktree_path_conflict", "worker worktree path is not a directory");
  }
  try {
    const canonicalRoot = fs.realpathSync(worktreeRoot());
    const canonicalTarget = fs.realpathSync(worktreePath);
    if (!isWithin(canonicalRoot, canonicalTarget)) {
      fail(409, "worktree_path_conflict", "worker worktree resolves outside its private root");
    }
  } catch {
    fail(409, "worktree_path_unverified", "worker worktree path cannot be resolved safely");
  }

  const topLevel = gitText(
    worktreePath,
    ["rev-parse", "--show-toplevel"],
    "git rev-parse --show-toplevel",
  );
  if (!topLevel || !sameLocalPath(topLevel, worktreePath)) {
    fail(409, "worktree_path_unverified", "worker directory is not a Git worktree root");
  }
}

interface WorkerIdentity {
  branch: string;
  baseBranch: string;
  baseCommit: string;
}

function workerIdentity(run: CodexWorkerRun): WorkerIdentity {
  const worker = (run.result as unknown as { worker?: unknown } | null)?.worker;
  const worktree =
    worker && typeof worker === "object" && !Array.isArray(worker)
      ? (worker as Record<string, unknown>).worktree
      : null;
  if (!worktree || typeof worktree !== "object" || Array.isArray(worktree)) {
    fail(409, "worktree_not_found", "this worker has no isolated worktree to review");
  }
  const record = worktree as Record<string, unknown>;
  const branch = typeof record.branch === "string" ? record.branch.trim() : "";
  const baseBranch =
    typeof record.baseBranch === "string" ? record.baseBranch.trim() : "";
  const baseCommit =
    typeof record.baseCommit === "string" ? record.baseCommit.trim() : "";
  if (!branch || !baseBranch || !GIT_OBJECT_ID.test(baseCommit)) {
    fail(409, "worktree_branch_unverified", "worker worktree identity is incomplete");
  }
  if (
    branch.length > 256
    || baseBranch.length > 256
    || /[\s\u0000-\u001f]/u.test(branch)
    || /[\s\u0000-\u001f]/u.test(baseBranch)
  ) {
    fail(409, "worktree_branch_unverified", "worker worktree branch is malformed");
  }
  return { branch, baseBranch, baseCommit };
}

function assertWorkerBranchOwnership(identity: WorkerIdentity, delegationId: string, executionId: string): void {
  const expected = `${WORKER_BRANCH_PREFIX}${delegationId.slice(0, 8)}-${executionId.slice(0, 8)}`;
  if (!identity.branch.startsWith(WORKER_BRANCH_PREFIX) || identity.branch !== expected) {
    fail(409, "worktree_branch_unverified", "worker worktree branch is not owned by this execution");
  }
  if (identity.branch === identity.baseBranch) {
    fail(409, "worktree_branch_unverified", "worker branch collides with the source branch");
  }
}

function registeredWorktreeBranch(repoRoot: string, worktreePath: string): string | null {
  const list = git(repoRoot, ["worktree", "list", "--porcelain"]);
  if (!list.ok) {
    fail(502, "git_failed", `git worktree list failed: ${(list.stderr || "unknown error").slice(0, 500)}`);
  }
  let current: { path: string; branch: string | null } | null = null;
  for (const line of list.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (current && sameLocalPath(current.path, worktreePath)) return current.branch;
      current = { path: line.slice("worktree ".length), branch: null };
      continue;
    }
    if (line.startsWith("branch refs/heads/") && current) {
      current.branch = line.slice("branch refs/heads/".length);
    }
  }
  if (current && sameLocalPath(current.path, worktreePath)) return current.branch;
  fail(409, "worktree_not_registered", "worker worktree is not registered with the source repository");
}

function isAncestor(repoRoot: string, ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) return true;
  const result = git(repoRoot, [
    "merge-base",
    "--is-ancestor",
    ancestor,
    descendant,
  ]);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  fail(
    502,
    "git_failed",
    `git merge-base failed: ${(result.stderr || "unknown error").slice(0, 500)}`,
  );
}

/**
 * Build a tree object from every non-ignored worktree file without touching the
 * checkout's real index. A copied temporary index preserves any prior staging
 * state while `git add -A` fills in all unstaged and untracked paths.
 */
function treeForWorktree(worktreePath: string): string {
  ensureDataDir();
  const indexPath = gitText(
    worktreePath,
    ["rev-parse", "--git-path", "index"],
    "git rev-parse --git-path index",
  );
  const resolvedIndex = path.isAbsolute(indexPath)
    ? indexPath
    : path.resolve(worktreePath, indexPath);
  const scratchRoot = path.join(env.dataDir, "worker-review-indexes");
  fs.mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
  const scratchIndex = path.join(scratchRoot, `${randomUUID()}.index`);
  try {
    if (fs.existsSync(resolvedIndex)) {
      fs.copyFileSync(resolvedIndex, scratchIndex);
    }
    const added = git(
      worktreePath,
      ["add", "-A"],
      { GIT_INDEX_FILE: scratchIndex },
    );
    if (!added.ok) {
      fail(
        502,
        "git_failed",
        `git add -A failed: ${(added.stderr || "unknown error").slice(0, 500)}`,
      );
    }
    const tree = git(
      worktreePath,
      ["write-tree"],
      { GIT_INDEX_FILE: scratchIndex },
    );
    if (!tree.ok || !GIT_OBJECT_ID.test(tree.stdout)) {
      fail(
        502,
        "git_failed",
        `git write-tree failed: ${(tree.stderr || "no tree object").slice(0, 500)}`,
      );
    }
    return tree.stdout;
  } finally {
    for (const candidate of [scratchIndex, `${scratchIndex}.lock`]) {
      try {
        fs.rmSync(candidate, { force: true });
      } catch {
        /* the temporary index is best-effort cleanup */
      }
    }
  }
}

interface InspectedWorker {
  delegationId: string;
  executionId: string;
  repoRoot: string;
  worktreePath: string;
  identity: WorkerIdentity;
  sourceBranch: string;
  sourceHead: string;
  workerHead: string;
  treeHash: string;
}

async function inspectWorker(
  userId: string,
  delegationId: string,
  executionId: string,
): Promise<InspectedWorker> {
  if (!WORKER_EXECUTION_ID.test(executionId)) {
    fail(404, "not_found", "worker run not found");
  }
  const run = getCodexWorkerRun(userId, executionId);
  if (!run || run.delegationId !== delegationId) {
    fail(404, "not_found", "worker run not found");
  }
  if (!isTerminalRuntimeState(run.state)) {
    fail(409, "worker_not_terminal", "only a terminal worker can be reviewed");
  }
  if (run.worktreeCleanup) {
    fail(409, "already_cleaned", "worker worktree cleanup was already recorded");
  }

  const delegation = getDelegation(userId, delegationId);
  if (!delegation) fail(404, "not_found", "delegation plan not found");
  if (
    run.hostId !== delegation.targetHostId
    || run.workspaceId !== delegation.targetWorkspaceId
  ) {
    fail(409, "worker_scope_changed", "worker run no longer matches the delegation target");
  }
  const host = getHost(userId, delegation.targetHostId);
  if (!host) fail(409, "host_missing", "target Host is missing");
  if (isHostDisabled(host.config)) fail(409, "host_disabled", "target Host is disabled");
  if (host.config.kind !== "local") {
    fail(
      409,
      "platform_unsupported",
      "Worker review snapshots and candidate branches currently require a local Host",
    );
  }

  const workspace = getWorkspace(userId, delegation.targetWorkspaceId);
  if (!workspace || workspace.hostId !== host.id) {
    fail(409, "workspace_identity_changed", "target Workspace is missing or moved");
  }
  const scope = verifiedWorkspaceScope(userId, host, workspace.id);
  if (!scope.root) fail(409, "path_unverified", "target Workspace has no verified root");
  try {
    if (!sameHostPath(scope.root, delegation.targetWorkspaceRoot, scope.semantics)) {
      fail(409, "workspace_root_changed", "Workspace root no longer matches the delegation root");
    }
  } catch {
    fail(409, "path_unverified", "Workspace root cannot be compared with the delegation root");
  }
  const repoRoot = await verifyScopedHostRealPath(host.config, scope, scope.root);
  const topLevel = gitText(
    repoRoot,
    ["rev-parse", "--show-toplevel"],
    "git rev-parse --show-toplevel",
  );
  if (!sameLocalPath(topLevel, repoRoot)) {
    fail(409, "workspace_not_repo_root", "verified Workspace must be the Git repository root");
  }

  const identity = workerIdentity(run);
  assertWorkerBranchOwnership(identity, delegationId, executionId);
  const worktreePath = localWorktreePath(executionId);
  inspectWorktreePath(worktreePath);
  const registeredBranch = registeredWorktreeBranch(repoRoot, worktreePath);
  if (registeredBranch !== identity.branch) {
    fail(
      409,
      "worktree_branch_unverified",
      "registered worktree branch does not match the worker receipt",
    );
  }

  const branchTip = gitText(
    repoRoot,
    ["rev-parse", "--verify", `refs/heads/${identity.branch}^{commit}`],
    "git rev-parse worker branch",
  );
  const workerHeadBefore = gitText(
    worktreePath,
    ["rev-parse", "HEAD"],
    "git rev-parse worker HEAD",
  );
  if (!GIT_OBJECT_ID.test(branchTip) || branchTip !== workerHeadBefore) {
    fail(409, "worktree_head_mismatch", "worker HEAD does not match its execution branch");
  }
  if (!isAncestor(repoRoot, identity.baseCommit, workerHeadBefore)) {
    fail(409, "worker_base_mismatch", "worker HEAD does not descend from its base commit");
  }

  const sourceBranch = gitText(
    repoRoot,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    "git rev-parse source branch",
  );
  const sourceHeadBefore = gitText(
    repoRoot,
    ["rev-parse", "HEAD"],
    "git rev-parse source HEAD",
  );
  if (!GIT_OBJECT_ID.test(sourceHeadBefore)) {
    fail(502, "git_failed", "source checkout HEAD is not a commit");
  }
  if (sourceBranch !== identity.baseBranch) {
    fail(
      409,
      "source_branch_mismatch",
      `source checkout is on ${sourceBranch}, worker base is ${identity.baseBranch}`,
    );
  }
  if (!isAncestor(repoRoot, identity.baseCommit, sourceHeadBefore)) {
    fail(409, "source_moved", "source HEAD no longer descends from the worker base commit");
  }
  if (sourceHeadBefore !== identity.baseCommit) {
    fail(
      409,
      "source_moved_since_worker",
      "source checkout advanced since this Worker started; rebase or rerun the Worker before reviewing/applying",
    );
  }

  const treeHash = treeForWorktree(worktreePath);
  const workerHeadAfter = gitText(
    worktreePath,
    ["rev-parse", "HEAD"],
    "git rev-parse worker HEAD",
  );
  const sourceHeadAfter = gitText(
    repoRoot,
    ["rev-parse", "HEAD"],
    "git rev-parse source HEAD",
  );
  if (
    workerHeadAfter !== workerHeadBefore
    || sourceHeadAfter !== sourceHeadBefore
  ) {
    fail(409, "snapshot_moved", "HEAD moved while the Worker review snapshot was being built");
  }

  const status = git(repoRoot, [
    "status",
    "--porcelain",
    "--untracked-files=all",
  ]);
  if (!status.ok) {
    fail(502, "git_failed", `git status failed: ${(status.stderr || "unknown error").slice(0, 500)}`);
  }
  if (status.stdout.length > 0) {
    fail(409, "source_dirty", "source checkout has uncommitted or untracked changes");
  }

  return {
    delegationId,
    executionId,
    repoRoot,
    worktreePath,
    identity,
    sourceBranch,
    sourceHead: sourceHeadBefore,
    workerHead: workerHeadBefore,
    treeHash,
  };
}

export function publicWorkerReview(
  review: DelegationWorkerReviewRow,
): WorkerReview {
  return {
    revision: WORKER_REVIEW_VERSION,
    id: review.id,
    delegationId: review.delegationId,
    executionId: review.executionId,
    state: review.state,
    snapshotHash: review.snapshotHash,
    treeHash: review.treeHash,
    sourceBranch: review.sourceBranch,
    sourceHead: review.sourceHead,
    workerBranch: review.workerBranch,
    workerBaseCommit: review.workerBaseCommit,
    workerHead: review.workerHead,
    candidateBranch: review.candidateBranch,
    candidateCommit: review.candidateCommit,
    createdAt: review.createdAt,
    confirmedAt: review.confirmedAt,
    abandonedAt: review.abandonedAt,
    candidateAt: review.candidateAt,
    error: review.error,
  };
}

/**
 * Persist a content-addressed review of one terminal local Worker worktree.
 * The source checkout is read only; the temporary staging index is discarded.
 */
export async function createWorkerReviewSnapshot(
  userId: string,
  delegationId: string,
  executionId: string,
): Promise<WorkerReview> {
  const inspected = await inspectWorker(userId, delegationId, executionId);
  const row = insertDelegationWorkerReview({
    id: randomUUID(),
    userId,
    delegationId,
    executionId,
    snapshotHash: inspected.treeHash,
    treeHash: inspected.treeHash,
    sourceBranch: inspected.sourceBranch,
    sourceHead: inspected.sourceHead,
    workerBranch: inspected.identity.branch,
    workerBaseCommit: inspected.identity.baseCommit,
    workerHead: inspected.workerHead,
  });
  if (!row) {
    fail(409, "already_cleaned", "worker worktree cleanup won before the review snapshot was recorded");
  }
  return publicWorkerReview(row);
}

/** Read the newest persisted review without staging Git or writing the DB. */
export function readLatestWorkerReviewSnapshot(
  userId: string,
  delegationId: string,
  executionId: string,
): WorkerReview {
  if (!WORKER_EXECUTION_ID.test(executionId)) {
    fail(404, "not_found", "worker review not found");
  }
  const review = getLatestDelegationWorkerReview(
    userId,
    delegationId,
    executionId,
  );
  if (!review) fail(404, "not_found", "worker review not found");
  return publicWorkerReview(review);
}

function assertReviewMatchesInspection(
  review: DelegationWorkerReviewRow,
  inspected: InspectedWorker,
): void {
  if (
    review.delegationId !== inspected.delegationId
    || review.executionId !== inspected.executionId
    || review.treeHash !== inspected.treeHash
    || review.sourceBranch !== inspected.sourceBranch
    || review.sourceHead !== inspected.sourceHead
    || review.workerBranch !== inspected.identity.branch
    || review.workerBaseCommit !== inspected.identity.baseCommit
    || review.workerHead !== inspected.workerHead
  ) {
    fail(
      409,
      "snapshot_changed",
      "the Worker worktree or source checkout changed since this review was recorded",
    );
  }
}

/**
 * Explicit one-shot confirmation. It re-derives the tree and all four Git
 * baselines before a CAS draft -> confirmed transition.
 */
export async function confirmWorkerReviewSnapshot(
  userId: string,
  delegationId: string,
  executionId: string,
  input: {
    reviewId: string;
    expectedTreeHash: string;
    expectedSourceHead: string;
    expectedWorkerHead: string;
  },
): Promise<WorkerReview> {
  const review = getDelegationWorkerReview(userId, input.reviewId);
  if (
    !review
    || review.delegationId !== delegationId
    || review.executionId !== executionId
  ) {
    fail(404, "review_not_found", "worker review not found");
  }
  if (review.state !== "draft") {
    fail(409, "review_not_draft", `worker review is already ${review.state}`);
  }
  if (
    input.expectedTreeHash !== review.treeHash
    || input.expectedSourceHead !== review.sourceHead
    || input.expectedWorkerHead !== review.workerHead
  ) {
    fail(409, "review_mismatch", "confirmation does not match the recorded review");
  }

  const inspected = await inspectWorker(userId, delegationId, executionId);
  assertReviewMatchesInspection(review, inspected);
  if (
    input.expectedTreeHash !== inspected.treeHash
    || input.expectedSourceHead !== inspected.sourceHead
    || input.expectedWorkerHead !== inspected.workerHead
  ) {
    fail(409, "review_mismatch", "confirmation does not match the current Worker snapshot");
  }

  const confirmed = confirmDelegationWorkerReview(
    userId,
    review.id,
    executionId,
    {
      treeHash: inspected.treeHash,
      sourceHead: inspected.sourceHead,
      workerHead: inspected.workerHead,
    },
  );
  if (!confirmed) {
    fail(409, "review_not_draft", "worker review changed before confirmation");
  }
  return publicWorkerReview(confirmed);
}

/** Explicitly discard a draft or confirmed review. No files are removed. */
export function abandonWorkerReviewSnapshot(
  userId: string,
  delegationId: string,
  executionId: string,
  reviewId: string,
): WorkerReview {
  const review = getDelegationWorkerReview(userId, reviewId);
  if (
    !review
    || review.delegationId !== delegationId
    || review.executionId !== executionId
  ) {
    fail(404, "review_not_found", "worker review not found");
  }
  const abandoned = abandonDelegationWorkerReview(userId, review.id);
  if (!abandoned) {
    fail(409, "review_not_abandonable", `worker review is already ${review.state}`);
  }
  return publicWorkerReview(abandoned);
}

/**
 * Create one review-specific candidate ref in the source repository. The only
 * writes are a Git object and `refs/heads/aiaw/candidate-*`; the checkout,
 * index, current branch and remote refs are untouched.
 */
export async function createWorkerReviewCandidate(
  userId: string,
  delegationId: string,
  executionId: string,
  reviewId: string,
): Promise<WorkerReview> {
  const review = getDelegationWorkerReview(userId, reviewId);
  if (
    !review
    || review.delegationId !== delegationId
    || review.executionId !== executionId
  ) {
    fail(404, "review_not_found", "worker review not found");
  }
  if (review.state !== "confirmed") {
    fail(409, "review_not_confirmed", `worker review is ${review.state}`);
  }

  try {
    const inspected = await inspectWorker(userId, delegationId, executionId);
    assertReviewMatchesInspection(review, inspected);

    const candidateBranch = `${CANDIDATE_BRANCH_PREFIX}${review.id.slice(0, 8)}`;
    const existing = git(inspected.repoRoot, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${candidateBranch}`,
    ]);
    if (existing.status === 0) {
      fail(409, "candidate_exists", "candidate branch already exists");
    }
    if (existing.status !== 1) {
      fail(
        502,
        "git_failed",
        `git show-ref failed: ${(existing.stderr || "unknown error").slice(0, 500)}`,
      );
    }

    const commit = gitText(
      inspected.repoRoot,
      [
        "-c",
        "user.name=AI Agent Workspace",
        "-c",
        "user.email=ai-agent-workspace@localhost",
        "commit-tree",
        inspected.treeHash,
        "-p",
        inspected.workerHead,
        "-m",
        `aiaw worker review ${review.id}`,
      ],
      "git commit-tree",
    );
    if (!GIT_OBJECT_ID.test(commit)) {
      fail(502, "git_failed", "git commit-tree returned no commit object");
    }

    const branch = git(inspected.repoRoot, [
      "branch",
      candidateBranch,
      commit,
    ]);
    if (!branch.ok) {
      fail(
        502,
        "git_failed",
        `git branch failed: ${(branch.stderr || "unknown error").slice(0, 500)}`,
      );
    }

    const candidate = markDelegationWorkerReviewCandidate(
      userId,
      review.id,
      candidateBranch,
      commit,
    );
    if (!candidate) {
      fail(409, "review_not_confirmed", "worker review changed before its candidate branch was recorded");
    }
    return publicWorkerReview(candidate);
  } catch (cause) {
    const code =
      cause instanceof DelegationWorkerReviewError
        ? cause.code
        : "review_operation_failed";
    recordDelegationWorkerReviewError(userId, review.id, code);
    throw cause;
  }
}
