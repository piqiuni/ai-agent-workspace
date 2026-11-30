import type { StructuredRequestConnection } from "./codexNativeAdapter.js";
import { createCodexNativeStructuredAdapter } from "./codexNativeAdapter.js";
import {
  applyRuntimeEvent,
  assertUsableProviderRuntimeCapabilities,
  DelegationRuntimeError,
  type DelegationRuntimeRun,
  type DelegationRuntimeStore,
  type HostExecutorRequestV1,
  type ProviderRuntimeCapabilityEvidenceV1,
  requestRuntimeCancellation,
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
  runtimeCapabilities?: ProviderRuntimeCapabilityEvidenceV1 | null;
  allowTestFixtureCapabilities?: boolean;
  now?: number;
}

export interface HostExecutorRuntimeDependencies {
  authenticatedUserId: string;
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
  let runtimeCapabilities: ProviderRuntimeCapabilityEvidenceV1;
  try {
    runtimeCapabilities = assertUsableProviderRuntimeCapabilities(
      dependencies.runtimeCapabilities,
      { providerId: request.providerId, hostId: request.hostId, now: dependencies.now },
      { allowTestFixture: dependencies.allowTestFixtureCapabilities },
    );
  } catch (cause) {
    if (cause instanceof DelegationRuntimeError) {
      throw new HostExecutorRequestError(
        cause.status,
        cause.code,
        cause.message,
      );
    }
    throw cause;
  }
  if (runtimeCapabilities.adapterId !== "codex-native-structured") {
    throw new HostExecutorRequestError(
      409,
      "provider_adapter_mismatch",
      "runtime capability evidence names an unexpected Codex adapter",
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

  const adapter = createCodexNativeStructuredAdapter(
    dependencies.connection,
    runtimeCapabilities,
  );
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
      capabilityEvidence: runtimeCapabilities,
    },
    dependencies.now,
  );
}

function runtimeAdapter(
  executionId: string,
  dependencies: HostExecutorRuntimeDependencies,
) {
  const run = dependencies.runtimeStore.get(dependencies.authenticatedUserId, executionId);
  if (!run) {
    throw new HostExecutorRequestError(404, "runtime_execution_not_found", "runtime execution not found");
  }
  if (run.providerId !== "codex") {
    throw new HostExecutorRequestError(
      409,
      "provider_adapter_unsupported",
      `HostExecutor has no structured adapter for ${run.providerId}`,
    );
  }
  const runtimeCapabilities = assertUsableProviderRuntimeCapabilities(
    run.capabilityEvidence,
    { providerId: run.providerId, hostId: run.hostId },
    { allowTestFixture: true, allowStale: true },
  );
  if (runtimeCapabilities.adapterId !== "codex-native-structured") {
    throw new HostExecutorRequestError(
      409,
      "provider_adapter_mismatch",
      "runtime capability evidence names an unexpected Codex adapter",
    );
  }
  return {
    run,
    adapter: createCodexNativeStructuredAdapter(dependencies.connection, runtimeCapabilities),
  };
}

export async function pollHostExecutorEvents(
  executionId: string,
  cursor: string | undefined,
  dependencies: HostExecutorRuntimeDependencies,
): Promise<{ run: DelegationRuntimeRun; cursor: string | null }> {
  const { run, adapter } = runtimeAdapter(executionId, dependencies);
  if (!run.nativeRunId) {
    throw new HostExecutorRequestError(
      409,
      "runtime_native_run_missing",
      "runtime execution has no Provider run ID",
    );
  }
  let batch;
  try {
    batch = await adapter.events(run.nativeRunId, cursor);
  } catch {
    const disconnected = await applyRuntimeEvent(
      dependencies.runtimeStore,
      adapter,
      dependencies.authenticatedUserId,
      executionId,
      { kind: "disconnected", nativeRunId: run.nativeRunId },
      dependencies.now,
    );
    return { run: disconnected, cursor: cursor ?? null };
  }
  let current = run;
  for (const event of batch.events) {
    current = await applyRuntimeEvent(
      dependencies.runtimeStore,
      adapter,
      dependencies.authenticatedUserId,
      executionId,
      event,
      dependencies.now,
    );
  }
  return { run: current, cursor: batch.cursor };
}

export async function cancelHostExecutorExecution(
  executionId: string,
  dependencies: HostExecutorRuntimeDependencies,
): Promise<DelegationRuntimeRun> {
  const { adapter } = runtimeAdapter(executionId, dependencies);
  return requestRuntimeCancellation(
    dependencies.runtimeStore,
    adapter,
    dependencies.authenticatedUserId,
    executionId,
    dependencies.now,
  );
}
