import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  getDelegationRuntimeTaskIdentity,
  getDelegation,
  getDelegationDispatchIntent,
  getDelegationRuntimeRun,
  getLatestDelegationRuntimeRun,
  getHost,
  getHostRuntimeCapabilityEvidence,
  getWorkspace,
  recordTaskOperation,
} from "../db.js";
import {
  cancelHostExecutorExecution,
  executeHostExecutorRequest,
  HostExecutorRequestError,
  pollHostExecutorEvents,
} from "../hostExecutor.js";
import { dbHostExecutorResolver, workspaceRootDigest } from "../hostExecutorResolver.js";
import { HostDisabledError, isHostDisabled } from "../hostDisabled.js";
import { connectionFor } from "../hub.js";
import { verifiedWorkspaceScope, WorkspaceScopeError } from "../hostPathScope.js";
import {
  DelegationRuntimeError,
  isTerminalRuntimeState,
  RUNTIME_TASK_PROMPT_LIMIT,
  type HostExecutorRequestV1,
} from "../delegationRuntime.js";
import { DelegationAdmissionError } from "../delegationAdmission.js";
import { delegationRuntimeStore } from "../delegationRuntimeStore.js";
import type { StructuredRequestConnection } from "../codexNativeAdapter.js";
import { evaluateDelegationDispatch, DelegationDispatchError } from "../delegationDispatch.js";
import { delegationRuntimeTaskKey } from "../taskProjection.js";

export const delegationRuntimeRouter = express.Router();

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function publicRuntime(run: NonNullable<ReturnType<typeof getDelegationRuntimeRun>>) {
  return {
    executionId: run.executionId,
    delegationId: run.delegationId,
    providerId: run.providerId,
    hostId: run.hostId,
    workspaceId: run.workspaceId,
    state: run.state,
    revision: run.revision,
    cancelEpoch: run.cancelEpoch,
    nativeRunId: run.nativeRunId,
    adapterVersion: run.adapterVersion,
    result: run.result,
    errorCode: run.errorCode,
    error: run.error,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

function sendRuntimeError(res: Response, cause: unknown): boolean {
  if (cause instanceof DelegationAdmissionError) {
    res.status(409).json({
      error: cause.message,
      code: "runtime_capacity_exceeded",
      reason: cause.reason,
    });
    return true;
  }
  if (
    cause instanceof HostExecutorRequestError
    || cause instanceof DelegationRuntimeError
    || cause instanceof DelegationDispatchError
  ) {
    res.status(cause.status).json({ error: cause.message, code: cause.code });
    return true;
  }
  if (cause instanceof HostDisabledError) {
    res.status(409).json({ error: "Host is disabled", code: "host_disabled" });
    return true;
  }
  if (cause instanceof WorkspaceScopeError) {
    res.status(cause.status).json({ error: cause.message, code: cause.code });
    return true;
  }
  return false;
}

function executionForUser(userId: string, delegationId: string, executionId: string) {
  const run = getDelegationRuntimeRun(userId, executionId);
  if (!run || run.delegationId !== delegationId) return null;
  return run;
}

function runtimeErrorCode(cause: unknown): string {
  if (
    cause instanceof DelegationRuntimeError
    || cause instanceof HostExecutorRequestError
    || cause instanceof DelegationDispatchError
  ) {
    return cause.code;
  }
  if (cause instanceof HostDisabledError) return "host_disabled";
  if (cause instanceof WorkspaceScopeError) return cause.code;
  return "runtime_cancel_failed";
}

function connectionForRun(userId: string, run: NonNullable<ReturnType<typeof getDelegationRuntimeRun>>) {
  const host = getHost(userId, run.hostId);
  if (!host) {
    throw new HostExecutorRequestError(404, "host_not_found", "runtime Host not found");
  }
  if (isHostDisabled(host.config)) {
    throw new HostExecutorRequestError(409, "host_disabled", "runtime Host is disabled");
  }
  return connectionFor(userId, host);
}

delegationRuntimeRouter.post("/:id/runtime", requireUser, async (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const delegationId = String(req.params.id);
  const delegation = getDelegation(userId, delegationId);
  if (!delegation) {
    res.status(404).json({ error: "delegation plan not found", code: "not_found" });
    return;
  }
  const intent = getDelegationDispatchIntent(userId, delegationId);
  if (!intent || intent.status !== "confirmed") {
    res.status(409).json({
      error: "delegation dispatch intent must be confirmed before runtime execution",
      code: "dispatch_confirmation_required",
    });
    return;
  }
  try {
    const evaluation = await evaluateDelegationDispatch(userId, delegationId);
    if (evaluation.currentState !== "queued_for_confirmation") {
      res.status(409).json({
        error: "delegation dispatch preconditions changed after confirmation",
        code: "dispatch_blocked",
        blockers: evaluation.blockers,
        unknownChecks: evaluation.unknownChecks,
      });
      return;
    }
  } catch (cause) {
    if (!sendRuntimeError(res, cause)) throw cause;
    return;
  }
  if (delegation.permission === "readonly") {
    res.status(409).json({
      error: "readonly delegation cannot start a writable runtime",
      code: "readonly_runtime_blocked",
    });
    return;
  }
  if (delegation.targetProviderId !== "codex") {
    res.status(409).json({
      error: "structured runtime currently supports Codex only",
      code: "provider_adapter_unsupported",
    });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const keys = Object.keys(body);
  if (keys.some((key) => key !== "taskPrompt")) {
    res.status(400).json({
      error: `unsupported runtime fields: ${keys.filter((key) => key !== "taskPrompt").join(", ")}`,
      code: "validation_failed",
    });
    return;
  }
  const taskPrompt = typeof body.taskPrompt === "string" ? body.taskPrompt.trim() : "";
  if (!taskPrompt || taskPrompt.length > RUNTIME_TASK_PROMPT_LIMIT) {
    res.status(400).json({
      error: `taskPrompt must be a non-empty string of at most ${RUNTIME_TASK_PROMPT_LIMIT} characters`,
      code: "validation_failed",
    });
    return;
  }
  const host = getHost(userId, delegation.targetHostId);
  if (!host) {
    res.status(404).json({ error: "target Host not found", code: "not_found" });
    return;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json({ error: "target Host is disabled", code: "host_disabled" });
    return;
  }
  try {
    const workspace = getWorkspace(userId, delegation.targetWorkspaceId);
    if (!workspace || workspace.hostId !== host.id) {
      res.status(409).json({
        error: "target Workspace is missing or belongs to a different Host",
        code: "workspace_identity_changed",
      });
      return;
    }
    const scope = verifiedWorkspaceScope(userId, host, workspace.id);
    if (!workspace.branch) {
      res.status(409).json({
        error: "target Workspace has no registered branch",
        code: "worktree_identity_missing",
      });
      return;
    }
    const request: HostExecutorRequestV1 = {
      version: "host-executor-v1",
      executionId: crypto.randomUUID(),
      delegationId,
      hostId: host.id,
      providerId: "codex",
      workspace: {
        id: workspace.id,
        rootDigest: workspaceRootDigest(scope),
      },
      worktree: {
        branch: workspace.branch,
        directoryId: workspace.id,
      },
      policy: {
        permission: delegation.permission,
        taskPrompt,
        acceptanceProfileIds: delegation.acceptanceProfileIds,
        deadline: delegation.expiresAt,
        cancelEpoch: 0,
      },
    };
    const connection = connectionFor(userId, host);
    const structuredConnection: StructuredRequestConnection = {
      request: (method, params) => connection.request(method, params),
    };
    const run = await executeHostExecutorRequest(request, {
      authenticatedUserId: userId,
      resolver: dbHostExecutorResolver(userId),
      runtimeStore: delegationRuntimeStore,
      connection: structuredConnection,
      runtimeCapabilities: getHostRuntimeCapabilityEvidence(userId, host.id, request.providerId),
    });
    res.status(202).json({ execution: publicRuntime(run) });
  } catch (cause) {
    if (!sendRuntimeError(res, cause)) throw cause;
  }
});

delegationRuntimeRouter.get("/:id/runtime/:executionId", requireUser, (req: Request, res: Response) => {
  const run = executionForUser(userIdOf(req), String(req.params.id), String(req.params.executionId));
  if (!run) {
    res.status(404).json({ error: "runtime execution not found", code: "not_found" });
    return;
  }
  res.json({ execution: publicRuntime(run) });
});

delegationRuntimeRouter.get(
  "/:id/runtime",
  requireUser,
  (req: Request, res: Response) => {
    const userId = userIdOf(req);
    const delegationId = String(req.params.id);
    if (!getDelegation(userId, delegationId)) {
      res.status(404).json({ error: "delegation plan not found", code: "not_found" });
      return;
    }
    const run = getLatestDelegationRuntimeRun(userId, delegationId);
    res.json({ execution: run ? publicRuntime(run) : null });
  },
);

delegationRuntimeRouter.get(
  "/:id/runtime/:executionId/events",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    const run = executionForUser(userId, String(req.params.id), String(req.params.executionId));
    if (!run) {
      res.status(404).json({ error: "runtime execution not found", code: "not_found" });
      return;
    }
    const cursor = typeof req.query.cursor === "string" ? req.query.cursor : undefined;
    if (cursor !== undefined && (cursor.length === 0 || cursor.length > 512 || /[\u0000-\u001f]/.test(cursor))) {
      res.status(400).json({ error: "cursor is invalid", code: "validation_failed" });
      return;
    }
    try {
      const connection = connectionForRun(userId, run);
      const structuredConnection: StructuredRequestConnection = {
        request: (method, params) => connection.request(method, params),
      };
      const result = await pollHostExecutorEvents(run.executionId, cursor, {
        authenticatedUserId: userId,
        runtimeStore: delegationRuntimeStore,
        connection: structuredConnection,
      });
      res.json({ execution: publicRuntime(result.run), cursor: result.cursor });
    } catch (cause) {
      if (!sendRuntimeError(res, cause)) throw cause;
    }
  },
);

delegationRuntimeRouter.post(
  "/:id/runtime/:executionId/cancel",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    const requestedAt = Date.now();
    const run = executionForUser(userId, String(req.params.id), String(req.params.executionId));
    if (!run) {
      const identity = getDelegationRuntimeTaskIdentity(String(req.params.executionId));
      if (identity) {
        recordTaskOperation({
          userId,
          taskKey: delegationRuntimeTaskKey(identity),
          action: "cancel_delegation_runtime",
          outcome: "rejected",
          providerCode: "runtime_identity_mismatch",
          createdAt: requestedAt,
          settledAt: Date.now(),
        });
      }
      res.status(404).json({ error: "runtime execution not found", code: "not_found" });
      return;
    }
    const taskKey = delegationRuntimeTaskKey(run);
    const record = (
      outcome: "accepted" | "rejected" | "outcome_unknown",
      providerCode: string | null,
    ) => recordTaskOperation({
      userId,
      taskKey,
      action: "cancel_delegation_runtime",
      outcome,
      providerCode,
      createdAt: requestedAt,
      settledAt: Date.now(),
    });
    if (isTerminalRuntimeState(run.state)) {
      record("rejected", "runtime_already_terminal");
      res.status(409).json({
        error: `runtime execution is already ${run.state}`,
        code: "runtime_already_terminal",
      });
      return;
    }
    if (run.state === "cancel_requested") {
      record("accepted", "cancel_requested");
      res.json({ execution: publicRuntime(run) });
      return;
    }
    try {
      const connection = connectionForRun(userId, run);
      const structuredConnection: StructuredRequestConnection = {
        request: (method, params) => connection.request(method, params),
      };
      const canceled = await cancelHostExecutorExecution(run.executionId, {
        authenticatedUserId: userId,
        runtimeStore: delegationRuntimeStore,
        connection: structuredConnection,
      });
      if (canceled.state === "outcome_unknown") {
        record("outcome_unknown", canceled.errorCode ?? "cancel_outcome_unknown");
      } else {
        record("accepted", canceled.state);
      }
      res.json({ execution: publicRuntime(canceled) });
    } catch (cause) {
      record("rejected", runtimeErrorCode(cause));
      if (!sendRuntimeError(res, cause)) throw cause;
    }
  },
);
