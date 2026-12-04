import fs from "node:fs";
import path from "node:path";
import { getDelegation, getHost, getWorkspace } from "../../db.js";
import { isTerminalRuntimeState } from "../../delegationRuntime.js";
import { getCodexWorkerRun } from "../../delegationWorkerStore.js";
import { sameHostPath, verifyScopedHostRealPath } from "../../hostPathRealPath.js";
import { verifiedWorkspaceScope } from "../../hostPathScope.js";
import { runRemoteAsync } from "../../rpc/host-connection.js";
import {
  REMOTE_TYPE_CHECK_SCRIPT,
  runLocalCheckCommand,
  typecheckCommand,
} from "./command.js";
import {
  localTypecheckEnvironment,
  selectLocalTypecheckDependencies,
  selectRemoteTypecheckDependencies,
} from "./dependencies.js";
import {
  checkCommandDisplay,
  dependenciesMissingReceipt,
  persistReceipt,
  receiptFor,
  unsupportedReceipt,
} from "./receipts.js";
import {
  TYPE_CHECK_TIMEOUT_MS,
  WORKER_CHECK_NAMES,
  WORKER_CHECK_REGISTRY,
  WORKER_EXECUTION_ID,
  fail,
  type CodexWorkerCheckReceipt,
  type WorkerCheckName,
  type WorkerCheckRuntime,
} from "./types.js";
import {
  assertWorkerBranch,
  hasRemoteTypecheckScript,
  verifyLocalWorktree,
  verifyRemoteWorktree,
} from "./worktree.js";

/**
 * Run one fixed, bounded check in the recorded Worker worktree. The browser
 * supplies only the registry name; the execution id derives every path.
 */
export async function runCodexWorkerCheck(
  userId: string,
  delegationId: string,
  executionId: string,
  checkName: string,
  runtime: WorkerCheckRuntime = {},
): Promise<CodexWorkerCheckReceipt> {
  const check = String(checkName ?? "").trim() as WorkerCheckName;
  if (!(WORKER_CHECK_NAMES as readonly string[]).includes(check)) {
    fail(
      400,
      "validation_failed",
      `check must be one of: ${WORKER_CHECK_NAMES.join(", ")}`,
    );
  }
  if (!WORKER_EXECUTION_ID.test(executionId)) {
    fail(
      409,
      "worktree_path_invalid",
      "worker execution id is not usable as a worktree path",
    );
  }

  const startedAt = Date.now();
  const run = getCodexWorkerRun(userId, executionId);
  if (!run || run.delegationId !== delegationId) {
    fail(404, "not_found", "worker run not found");
  }
  if (!isTerminalRuntimeState(run.state)) {
    fail(409, "worker_not_terminal", "only a terminal worker can run checks");
  }
  if (run.worktreeCleanup) {
    fail(409, "already_cleaned", "worker worktree was already cleaned");
  }

  const worker = (run.result as unknown as { worker?: unknown } | null)?.worker;
  const worktree =
    worker && typeof worker === "object"
      ? ((worker as Record<string, unknown>).worktree as
          | Record<string, unknown>
          | undefined)
      : undefined;
  const branch =
    worktree && typeof worktree.branch === "string"
      ? worktree.branch.trim()
      : "";
  if (!branch) {
    fail(409, "worktree_not_found", "this worker has no recorded worktree");
  }

  const delegation = getDelegation(userId, delegationId);
  if (!delegation) fail(404, "not_found", "delegation plan not found");
  if (
    run.hostId !== delegation.targetHostId ||
    run.workspaceId !== delegation.targetWorkspaceId
  ) {
    fail(
      409,
      "worker_target_changed",
      "worker run target no longer matches its delegation",
    );
  }
  const host = getHost(userId, delegation.targetHostId);
  if (!host) fail(409, "host_missing", "target Host is missing");
  if (host.config.kind !== "local" && host.config.kind !== "ssh") {
    fail(
      409,
      "platform_unsupported",
      "Worker checks support local and SSH Hosts only",
    );
  }
  const workspace = getWorkspace(userId, delegation.targetWorkspaceId);
  if (!workspace || workspace.hostId !== host.id) {
    fail(409, "workspace_identity_changed", "target Workspace is missing or moved");
  }
  assertWorkerBranch(branch, workspace.branch ?? null);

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

  const repoRoot = await verifyScopedHostRealPath(
    host.config,
    scope,
    scope.root,
    runtime,
  );
  const worktreePath =
    host.config.kind === "ssh"
      ? await verifyRemoteWorktree({
          host,
          repoRoot,
          scope,
          executionId,
          branch,
          runtime,
        })
      : verifyLocalWorktree({ executionId, repoRoot, branch });

  const registry = WORKER_CHECK_REGISTRY[check];
  if (!registry.supported) {
    const receipt = unsupportedReceipt(
      check,
      host.config.kind === "ssh" ? "ssh" : "local",
      startedAt,
      registry.unsupportedReason ?? "This Worker check is not supported.",
    );
    persistReceipt(userId, executionId, receipt);
    return receipt;
  }

  if (check === "typecheck") {
    const localPackage = path.join(worktreePath, "package.json");
    const hasPackage =
      host.config.kind === "ssh"
        ? await hasRemoteTypecheckScript({
            host,
            worktreePath,
            runtime,
          })
        : fs.existsSync(localPackage) && fs.statSync(localPackage).isFile();
    if (!hasPackage) {
      const receipt = unsupportedReceipt(
        check,
        host.config.kind === "ssh" ? "ssh" : "local",
        startedAt,
        "The worktree has no package.json, so npm run typecheck is not available.",
      );
      persistReceipt(userId, executionId, receipt);
      return receipt;
    }

    const timeoutMs = Math.min(registry.timeoutMs, TYPE_CHECK_TIMEOUT_MS);
    const transport = host.config.kind === "ssh" ? "ssh" : "local";
    const dependencies =
      host.config.kind === "ssh"
        ? await selectRemoteTypecheckDependencies({
            host,
            runtime,
            worktreePath,
            repoRoot,
          })
        : selectLocalTypecheckDependencies(worktreePath, repoRoot);
    if (!dependencies) {
      const receipt = dependenciesMissingReceipt(
        check,
        checkCommandDisplay(transport),
        transport,
        timeoutMs,
        startedAt,
      );
      persistReceipt(userId, executionId, receipt);
      return receipt;
    }

    const command =
      host.config.kind === "ssh"
        ? [
            "sh",
            "-c",
            REMOTE_TYPE_CHECK_SCRIPT,
            "sh",
            dependencies.binDir,
            dependencies.nodeModulesRoot,
            worktreePath,
          ]
        : typecheckCommand("local", worktreePath);
    const result =
      host.config.kind === "ssh"
        ? await (runtime.runRemoteAsync ?? runRemoteAsync)(
            host.config,
            command,
            timeoutMs,
            10,
          )
        : await (runtime.runLocalCommand ?? runLocalCheckCommand)(command, {
            cwd: worktreePath,
            timeoutMs,
            env: localTypecheckEnvironment(dependencies),
          });
    const receipt = receiptFor(
      check,
      checkCommandDisplay(transport),
      transport,
      dependencies.source,
      timeoutMs,
      startedAt,
      result,
    );
    persistReceipt(userId, executionId, receipt);
    return receipt;
  }

  const receipt = unsupportedReceipt(
    check,
    host.config.kind === "ssh" ? "ssh" : "local",
    startedAt,
    "This Worker check is not implemented.",
  );
  persistReceipt(userId, executionId, receipt);
  return receipt;
}
