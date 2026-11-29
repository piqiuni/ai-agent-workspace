import type { StructuredRequestConnection } from "./codexNativeAdapter.js";
import { createCodexNativeStructuredAdapter } from "./codexNativeAdapter.js";
import {
  type DelegationRuntimeRun,
  type DelegationRuntimeStore,
  type HostExecutorRequestV1,
  startRuntimeExecution,
  validateHostExecutorRequest,
} from "./delegationRuntime.js";

export interface HostExecutorResolution {
  userId: string;
  hostId: string;
  workspaceId: string;
  workspaceRootDigest: string;
  worktreeBranch: string;
  worktreeDirectoryId: string;
}

export interface HostExecutorResolver {
  resolve(request: HostExecutorRequestV1): Promise<HostExecutorResolution | null>;
}

export interface HostExecutorDependencies {
  authenticatedUserId: string;
  resolver: HostExecutorResolver;
  runtimeStore: DelegationRuntimeStore;
  connection: StructuredRequestConnection;
  now?: number;
}

export class HostExecutorRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HostExecutorRequestError";
  }
}

/**
 * Tier-1 executor seam: validate the closed request, re-resolve ownership and
 * workspace identity, then hand the provider operation to the structured
 * native adapter/runtime. No shell, cwd, env, path or HTTP authority crosses
 * this boundary.
 */
export async function executeHostExecutorRequest(
  value: unknown,
  dependencies: HostExecutorDependencies,
): Promise<DelegationRuntimeRun> {
  const validation = validateHostExecutorRequest(value);
  if (!validation.ok) {
    throw new HostExecutorRequestError(400, validation.code!, validation.message!);
  }
  const request = value as HostExecutorRequestV1;
  if (request.providerId !== "codex") {
    throw new HostExecutorRequestError(
      409,
      "provider_adapter_unsupported",
      `HostExecutor has no structured adapter for ${request.providerId}`,
    );
  }
  const resolved = await dependencies.resolver.resolve(request);
  if (!resolved) {
    throw new HostExecutorRequestError(
      403,
      "host_executor_ownership_mismatch",
      "host, workspace or worktree is not owned by the requesting user",
    );
  }
  if (resolved.userId !== dependencies.authenticatedUserId) {
    throw new HostExecutorRequestError(
      403,
      "host_executor_user_mismatch",
      "resolved ownership does not match the authenticated user",
    );
  }
  if (
    resolved.hostId !== request.hostId
    || resolved.workspaceId !== request.workspace.id
    || resolved.workspaceRootDigest !== request.workspace.rootDigest
    || resolved.worktreeBranch !== request.worktree.branch
    || resolved.worktreeDirectoryId !== request.worktree.directoryId
  ) {
    throw new HostExecutorRequestError(
      409,
      "host_executor_identity_changed",
      "host, workspace or worktree identity changed during resolution",
    );
  }

  const adapter = createCodexNativeStructuredAdapter(dependencies.connection);
  return startRuntimeExecution(
    dependencies.runtimeStore,
    adapter,
    {
      userId: resolved.userId,
      executionId: request.executionId,
      delegationId: request.delegationId,
      providerId: request.providerId,
      hostId: request.hostId,
      workspaceId: request.workspace.id,
      permission: request.policy.permission,
      taskPrompt: request.policy.taskPrompt,
      cancelEpoch: request.policy.cancelEpoch,
    },
    dependencies.now,
  );
}
