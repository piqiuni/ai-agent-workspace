import path from "node:path";
import { getDelegation, getHost, getWorkspace } from "../../db.js";
import { isTerminalRuntimeState } from "../../delegationRuntime.js";
import {
  getCodexWorkerRun,
  type CodexWorkerRun,
} from "../../delegationWorkerStore.js";
import {
  remoteWorkerWorktreePath,
  remoteWorktreeOverlapsRepo,
  type WorkerWorktreeRuntime,
} from "../../delegationWorktree.js";
import { isHostDisabled } from "../../hostDisabled.js";
import { sameHostPath, verifyScopedHostRealPath } from "../../hostPathRealPath.js";
import { verifiedWorkspaceScope } from "../../hostPathScope.js";
import { parseGitStatus } from "./gitStatus.js";
import {
  localWorktreePath,
  readLocalUntrackedFile,
  readLocalWorktreeGitOutputs,
  verifyLocalWorktree,
} from "./local.js";
import {
  readRemoteUntrackedFile,
  readRemoteWorktreeGitOutputs,
  verifyRemoteWorktree,
} from "./remote.js";
import {
  WORKER_BRANCH_PREFIX,
  WORKER_DIFF_MAX_BYTES,
  WORKER_DIFF_MAX_STAT_BYTES,
  WORKER_DIFF_VERSION,
  WORKER_EXECUTION_ID,
  boundedUtf8,
  fail,
  redactDiffText,
  type BoundedText,
  type WorkerDiffDocument,
} from "./types.js";
import { buildUntrackedPatch, renderUntrackedStat } from "./untracked.js";

function worktreeIdentity(run: CodexWorkerRun): {
  branch: string;
  baseBranch: string;
  baseCommit: string;
} {
  const worker = (run.result as unknown as { worker?: unknown } | null)?.worker;
  const worktree =
    worker && typeof worker === "object"
      ? (worker as Record<string, unknown>).worktree
      : null;
  if (!worktree || typeof worktree !== "object" || Array.isArray(worktree)) {
    fail(409, "worktree_not_found", "this worker has no isolated worktree to inspect");
  }
  const record = worktree as Record<string, unknown>;
  const branch = typeof record.branch === "string" ? record.branch.trim() : "";
  const baseBranch = typeof record.baseBranch === "string" ? record.baseBranch.trim() : "";
  const baseCommit = typeof record.baseCommit === "string" ? record.baseCommit.trim() : "";
  if (!branch) {
    fail(409, "worktree_not_found", "this worker has no isolated worktree to inspect");
  }
  if (
    branch.length > 256 ||
    !branch.startsWith(WORKER_BRANCH_PREFIX) ||
    /\s|[\u0000-\u001f]/u.test(branch)
  ) {
    fail(409, "worktree_branch_unverified", "worker worktree branch is not owned by this adapter");
  }
  if (!baseBranch || baseBranch.length > 256 || /\s|[\u0000-\u001f]/u.test(baseBranch)) {
    fail(409, "worktree_branch_unverified", "worker base branch is malformed");
  }
  if (!/^[0-9a-f]{40,64}$/i.test(baseCommit)) {
    fail(409, "worktree_branch_unverified", "worker base commit is malformed");
  }
  return { branch, baseBranch, baseCommit };
}

/**
 * Read a bounded, redacted diff for one terminal Codex Worker worktree.
 *
 * The request contributes only a delegation id and execution id. The actual
 * path is re-derived from the persisted worker identity, the current Host and
 * Workspace mapping, and the private worktree root. Nothing is staged,
 * committed, merged, checked out, or cleaned.
 */
export async function readCodexWorkerWorktreeDiff(
  userId: string,
  delegationId: string,
  executionId: string,
  runtime: WorkerWorktreeRuntime = {},
): Promise<WorkerDiffDocument> {
  if (!WORKER_EXECUTION_ID.test(executionId)) {
    fail(409, "worktree_path_invalid", "worker execution id is not usable as a worktree path");
  }
  const run = getCodexWorkerRun(userId, executionId);
  if (!run || run.delegationId !== delegationId) {
    fail(404, "not_found", "worker run not found");
  }
  if (!isTerminalRuntimeState(run.state)) {
    fail(409, "worker_not_terminal", "only a terminal worker can expose its worktree diff");
  }
  if (run.worktreeCleanup) {
    fail(409, "already_cleaned", "worker worktree cleanup was already recorded");
  }
  const identity = worktreeIdentity(run);

  const delegation = getDelegation(userId, delegationId);
  if (!delegation) fail(404, "not_found", "delegation plan not found");
  if (
    run.hostId !== delegation.targetHostId ||
    run.workspaceId !== delegation.targetWorkspaceId
  ) {
    fail(409, "worker_scope_changed", "worker run no longer matches the delegation target");
  }
  const host = getHost(userId, delegation.targetHostId);
  if (!host) fail(409, "host_missing", "target Host is missing");
  if (isHostDisabled(host.config)) fail(409, "host_disabled", "target Host is disabled");
  if (host.config.kind !== "local" && host.config.kind !== "ssh") {
    fail(
      409,
      "platform_unsupported",
      "Worker diff supports local and SSH Hosts only",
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
      fail(
        409,
        "workspace_root_changed",
        "Workspace root no longer matches the delegation's verified root",
      );
    }
  } catch {
    fail(409, "path_unverified", "Workspace root cannot be compared with the delegation root");
  }
  if (workspace.branch && identity.branch === workspace.branch) {
    fail(409, "worktree_branch_unverified", "worker branch collides with the source checkout branch");
  }

  const repoRoot = await verifyScopedHostRealPath(host.config, scope, scope.root, runtime);

  let patch: BoundedText;
  let stat: BoundedText;
  let status: BoundedText;
  let worktreePath: string;

  if (host.config.kind === "ssh") {
    worktreePath = remoteWorkerWorktreePath({
      executionId,
      homePath: scope.semantics.homePath,
    });
    if (!path.posix.isAbsolute(worktreePath)) {
      fail(409, "worktree_path_unverified", "worker worktree path is not absolute");
    }
    if (remoteWorktreeOverlapsRepo(repoRoot, worktreePath)) {
      fail(409, "worktree_path_conflict", "worker worktree overlaps the source checkout");
    }
    await verifyRemoteWorktree(host.config, repoRoot, worktreePath, runtime);
    ({ patch, stat, status } = await readRemoteWorktreeGitOutputs(
      host.config,
      worktreePath,
      runtime,
    ));
  } else {
    worktreePath = localWorktreePath(executionId);
    await verifyLocalWorktree(repoRoot, worktreePath);
    ({ patch, stat, status } = await readLocalWorktreeGitOutputs(worktreePath));
  }

  const statusSummary = parseGitStatus(status.text);
  const untracked = await buildUntrackedPatch(
    statusSummary.untrackedFiles,
    statusSummary.untrackedOmitted,
    WORKER_DIFF_MAX_BYTES,
    host.config.kind === "ssh"
      ? async (relativePath, limit) =>
          readRemoteUntrackedFile(host.config, worktreePath, relativePath, limit, runtime)
      : async (relativePath, limit) =>
          readLocalUntrackedFile(worktreePath, relativePath, limit),
  );

  const redactedUntrackedPatch = boundedUtf8(
    redactDiffText(untracked.text),
    WORKER_DIFF_MAX_BYTES,
  );
  const redactedTrackedPatch = boundedUtf8(
    redactDiffText(patch.text),
    Math.max(0, WORKER_DIFF_MAX_BYTES - redactedUntrackedPatch.bytes),
  );
  let combinedPatch = redactedTrackedPatch.text;
  if (combinedPatch && redactedUntrackedPatch.text && !combinedPatch.endsWith("\n")) {
    combinedPatch += "\n";
  }
  combinedPatch += redactedUntrackedPatch.text;
  const finalPatch = boundedUtf8(combinedPatch, WORKER_DIFF_MAX_BYTES);

  const untrackedStatText = renderUntrackedStat(
    untracked.stats,
    WORKER_DIFF_MAX_STAT_BYTES,
  );
  const redactedUntrackedStat = boundedUtf8(
    redactDiffText(untrackedStatText),
    WORKER_DIFF_MAX_STAT_BYTES,
  );
  const redactedTrackedStat = boundedUtf8(
    redactDiffText(stat.text).trim(),
    Math.max(0, WORKER_DIFF_MAX_STAT_BYTES - redactedUntrackedStat.bytes),
  );
  let combinedStat = redactedTrackedStat.text;
  if (combinedStat && redactedUntrackedStat.text) combinedStat += "\n";
  combinedStat += redactedUntrackedStat.text;
  const finalStat = boundedUtf8(combinedStat, WORKER_DIFF_MAX_STAT_BYTES);

  return {
    version: WORKER_DIFF_VERSION,
    transport: host.config.kind === "ssh" ? "ssh" : "local",
    branch: identity.branch,
    baseBranch: identity.baseBranch,
    baseCommit: identity.baseCommit,
    patch: finalPatch.text,
    stat: finalStat.text,
    changedFiles: statusSummary.changedFiles,
    bytes: finalPatch.bytes,
    truncated:
      patch.truncated ||
      redactedTrackedPatch.truncated ||
      untracked.truncated ||
      redactedUntrackedPatch.truncated ||
      finalPatch.truncated ||
      status.truncated ||
      statusSummary.truncated,
  };
}
