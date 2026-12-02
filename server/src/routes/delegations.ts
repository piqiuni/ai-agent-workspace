import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  DELEGATION_ACCEPTANCE_PROFILE_REGISTRY,
  DELEGATION_PERMISSIONS,
  MAX_DELEGATION_TASK_PROMPT_LENGTH,
  MAX_DELEGATION_ACCEPTANCE_PROFILES,
  PROVIDER_IDS,
  describeDelegationAcceptanceProfile,
  type DelegationAcceptanceProfileId,
  type DelegationPermission,
  type ProviderId,
} from "../contracts.js";
import {
  cancelDelegation,
  cancelDelegationRun,
  expireDelegationPlans,
  getDelegation,
  getDelegationRun,
  getLatestDelegationRuntimeRun,
  getHost,
  insertDelegation,
  listAgents,
  listDelegations,
  listDelegationQueueExecutionStatuses,
  type DelegationRow,
} from "../db.js";
import {
  MAX_DELEGATION_DEPENDENCIES,
  projectDelegationQueue,
  validateDelegationDependencies,
} from "../delegationQueue.js";
import {
  candidatesFromQueue,
  DelegationAdmissionError,
  projectDelegationAdmission,
} from "../delegationAdmission.js";
import { projectSubagentSchedule } from "../subagentScheduler.js";
import {
  cleanupDelegationExecution,
  DelegationExecutionError,
  executeFixtureDelegation,
  publicDelegationExecution,
} from "../delegationExecutor.js";
import { DelegationApplyError, preflightDelegationApply } from "../delegationApply.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import { verifiedWorkspaceScope, WorkspaceScopeError } from "../hostPathScope.js";
import { providerCapabilityDescriptor } from "../providers.js";

export const delegationsRouter = express.Router();

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function optionalId(value: unknown, maximum: number): string | null {
  const id = String(value ?? "").trim();
  return id.length > 0 && id.length <= maximum && !/[\u0000-\u001f]/.test(id) ? id : null;
}

function publicDelegation(delegation: DelegationRow, run = getDelegationRun(delegation.userId, delegation.id)) {
  return {
    id: delegation.id,
    sourceAgentId: delegation.sourceAgentId,
    sourceAgentName: delegation.sourceAgentName,
    sourceHostId: delegation.sourceHostId,
    sourceSessionId: delegation.sourceSessionId,
    targetProviderId: delegation.targetProviderId,
    targetHostId: delegation.targetHostId,
    targetWorkspaceId: delegation.targetWorkspaceId,
    targetWorkspaceRoot: delegation.targetWorkspaceRoot,
    taskPrompt: delegation.taskPrompt,
    permission: delegation.permission,
    acceptanceProfiles: delegation.acceptanceProfileIds.map((profileId) =>
      describeDelegationAcceptanceProfile(String(profileId)),
    ),
    acceptanceCommands: delegation.acceptanceCommands,
    acceptanceExecution: "blocked",
    dependsOn: delegation.dependsOn,
    status: delegation.status,
    timeoutSeconds: delegation.timeoutSeconds,
    expiresAt: delegation.expiresAt,
    canceledAt: delegation.canceledAt,
    createdAt: delegation.createdAt,
    updatedAt: delegation.updatedAt,
    executionMode: delegation.executionMode,
    worktreeCreation: delegation.worktreeCreation,
    execution: run ? publicDelegationExecution(run) : null,
  };
}

function conflict(res: Response, error: string): void {
  res.status(409).json({ error, code: "conflict" });
}

const ACCEPTANCE_EXECUTION_PARAMETERS = [
  "acceptance",
  "acceptanceProfiles",
  "acceptanceCommands",
  "acceptanceProfile",
  "acceptanceExecution",
  "runAcceptance",
  "command",
  "commands",
  "profile",
  "profiles",
  "runner",
] as const;

function requestsAcceptanceExecution(body: Record<string, unknown>): boolean {
  if (body.executor !== undefined && body.executor !== "fixture") return true;
  return ACCEPTANCE_EXECUTION_PARAMETERS.some((key) => body[key] !== undefined);
}

delegationsRouter.get("/", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  expireDelegationPlans(userId);
  res.json({ delegations: listDelegations(userId).map((delegation) => publicDelegation(delegation)) });
});

/**
 * Read-only queue posture. It does not expire rows, enqueue work, resolve
 * dependencies, or start an executor.
 */
delegationsRouter.get("/queue", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const executionStatuses = listDelegationQueueExecutionStatuses(userId);
  res.json({ queue: projectDelegationQueue(listDelegations(userId), executionStatuses) });
});

/**
 * Read-only admission projection. It never confirms dispatch intents, starts
 * Providers, creates worktrees, or mutates persisted delegation state.
 */
delegationsRouter.get("/admission", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const plans = listDelegations(userId);
  const executionStatuses = listDelegationQueueExecutionStatuses(userId);
  const queue = projectDelegationQueue(plans, executionStatuses);
  const parseLimit = (value: unknown): number | undefined => {
    if (value === undefined) return undefined;
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 && parsed <= 100 ? parsed : undefined;
  };
  const options = {
    maxParallel: parseLimit(req.query.maxParallel),
    maxPerHost: parseLimit(req.query.maxPerHost),
    maxPerWorkspace: parseLimit(req.query.maxPerWorkspace),
    computedAt: queue.computedAt,
  };
  const projection = projectDelegationAdmission(
    candidatesFromQueue(
      plans.map((plan) => ({
        id: plan.id,
        targetHostId: plan.targetHostId,
        targetWorkspaceId: plan.targetWorkspaceId,
        createdAt: plan.createdAt,
        expiresAt: plan.expiresAt,
      })),
      queue.entries,
    ),
    options,
  );
  res.json(projection);
});

/**
 * Read-only subagent schedule projection. It never confirms intents, starts
 * Providers, writes delegation state, creates worktrees, or runs acceptance.
 */
delegationsRouter.get("/schedule", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const plans = listDelegations(userId);
  const executionStatuses = listDelegationQueueExecutionStatuses(userId);
  const queue = projectDelegationQueue(plans, executionStatuses);
  const parseLimit = (value: unknown): number | undefined => {
    if (value === undefined) return undefined;
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 && parsed <= 100 ? parsed : undefined;
  };
  const projection = projectSubagentSchedule(
    plans.map((plan) => {
      const projected = publicDelegation(plan);
      return { ...projected, acceptanceExecution: "blocked" as const };
    }),
    candidatesFromQueue(
      plans.map((plan) => ({
        id: plan.id,
        targetHostId: plan.targetHostId,
        targetWorkspaceId: plan.targetWorkspaceId,
        createdAt: plan.createdAt,
        expiresAt: plan.expiresAt,
      })),
      queue.entries,
    ),
    {
      maxParallel: parseLimit(req.query.maxParallel),
      maxPerHost: parseLimit(req.query.maxPerHost),
      maxPerWorkspace: parseLimit(req.query.maxPerWorkspace),
      computedAt: queue.computedAt,
    },
  );
  res.json(projection);
});

delegationsRouter.get("/:id", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  expireDelegationPlans(userId);
  const delegation = getDelegation(userId, String(req.params.id));
  if (!delegation) {
    res.status(404).json({ error: "delegation plan not found", code: "not_found" });
    return;
  }
  res.json({ delegation: publicDelegation(delegation) });
});

/**
 * Persist a delegation request without executing it.
 *
 * The only path authority is a current verified Workspace mapping. No
 * Provider connection, file write, Worktree creation, queue, or result row is
 * involved.
 */
delegationsRouter.post("/", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const sourceAgentId = optionalId(body.sourceAgentId, 100);
  if (!sourceAgentId) {
    res.status(400).json({ error: "sourceAgentId is invalid", code: "validation_failed" });
    return;
  }
  const sourceAgent = listAgents(userId).find((agent) => agent.id === sourceAgentId);
  if (!sourceAgent) {
    res.status(404).json({ error: "source agent not found", code: "not_found" });
    return;
  }
  const sourceHostId = optionalId(body.sourceHostId, 100);
  const sourceSessionId = optionalId(body.sourceSessionId, 512);
  if (sourceSessionId && !sourceHostId) {
    res.status(400).json({
      error: "sourceHostId is required with sourceSessionId",
      code: "validation_failed",
    });
    return;
  }
  if (sourceHostId && !getHost(userId, sourceHostId)) {
    res.status(404).json({ error: "source Host not found", code: "not_found" });
    return;
  }

  const target = (body.target ?? {}) as Record<string, unknown>;
  const targetProviderId = String(target.providerId ?? "");
  if (!PROVIDER_IDS.includes(targetProviderId as ProviderId)) {
    res.status(400).json({ error: "target provider is invalid", code: "validation_failed" });
    return;
  }
  const targetHostId = optionalId(target.hostId, 500);
  const targetWorkspaceId = optionalId(target.workspaceId, 500);
  if (!targetHostId || !targetWorkspaceId) {
    res.status(400).json({
      error: "target hostId and workspaceId are required",
      code: "validation_failed",
    });
    return;
  }
  const host = getHost(userId, targetHostId);
  if (!host) {
    res.status(404).json({ error: "target host not found", code: "not_found" });
    return;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return;
  }
  const providerDescriptor = providerCapabilityDescriptor(host, targetProviderId as ProviderId);
  if (providerDescriptor.availability !== "available") {
    res.status(409).json({
      error: `target Host does not advertise ${targetProviderId}`,
      code: "provider_not_supported",
      hostId: host.id,
      providerId: targetProviderId,
    });
    return;
  }

  let workspaceRoot: string;
  try {
    workspaceRoot = verifiedWorkspaceScope(userId, host, targetWorkspaceId).root;
  } catch (error) {
    if (error instanceof WorkspaceScopeError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    throw error;
  }

  const permission = String(body.permission ?? "");
  if (!DELEGATION_PERMISSIONS.includes(permission as DelegationPermission)) {
    res.status(400).json({
      error: "permission must be readonly, workspace or full",
      code: "validation_failed",
    });
    return;
  }

  // Task text is review metadata. Runtime start still requires its own
  // explicit taskPrompt, so a saved plan never becomes implicit execution.
  if (body.taskPrompt !== undefined && typeof body.taskPrompt !== "string") {
    res.status(400).json({
      error: "taskPrompt must be a string",
      code: "validation_failed",
    });
    return;
  }
  const taskPrompt =
    typeof body.taskPrompt === "string" ? body.taskPrompt.trim() : "";
  if (taskPrompt.length > MAX_DELEGATION_TASK_PROMPT_LENGTH) {
    res.status(400).json({
      error: `taskPrompt must be at most ${MAX_DELEGATION_TASK_PROMPT_LENGTH} characters`,
      code: "validation_failed",
    });
    return;
  }

  const rawProfiles = body.acceptanceProfiles;
  if (
    rawProfiles !== undefined &&
    (!Array.isArray(rawProfiles) || rawProfiles.length > MAX_DELEGATION_ACCEPTANCE_PROFILES)
  ) {
    res.status(400).json({
      error: `acceptanceProfiles must be an array of at most ${MAX_DELEGATION_ACCEPTANCE_PROFILES} profile IDs`,
      code: "validation_failed",
    });
    return;
  }
  const acceptanceProfiles: DelegationAcceptanceProfileId[] = [];
  for (const entry of rawProfiles ?? []) {
    if (typeof entry !== "string") {
      res.status(400).json({ error: "acceptanceProfiles contains a non-string profile ID", code: "validation_failed" });
      return;
    }
    const profileId = entry.trim();
    if (!DELEGATION_ACCEPTANCE_PROFILE_REGISTRY.some((profile) => profile.id === profileId)) {
      res.status(400).json({ error: "acceptanceProfiles contains an unknown profile ID", code: "validation_failed" });
      return;
    }
    if (acceptanceProfiles.includes(profileId as DelegationAcceptanceProfileId)) {
      res.status(400).json({ error: "acceptanceProfiles contains a duplicate profile ID", code: "validation_failed" });
      return;
    }
    acceptanceProfiles.push(profileId as DelegationAcceptanceProfileId);
  }

  // Legacy free-form commands stay preview metadata; omitting them now means
  // "no command request". Supplying an empty array still fails validation so
  // existing clients cannot silently send an empty acceptance request.
  const acceptanceCommands: string[] = [];
  if (body.acceptanceCommands !== undefined) {
    const rawCommands = body.acceptanceCommands;
    if (!Array.isArray(rawCommands) || rawCommands.length === 0 || rawCommands.length > 8) {
      res.status(400).json({
        error: "acceptanceCommands must contain 1-8 commands",
        code: "validation_failed",
      });
      return;
    }
    acceptanceCommands.push(...rawCommands.map((entry) => String(entry).trim()));
    if (acceptanceCommands.some((entry) => !entry || entry.length > 500 || entry.includes("\0"))) {
      res.status(400).json({ error: "acceptanceCommands contains an invalid command", code: "validation_failed" });
      return;
    }
  }

  const timeoutSeconds =
    body.timeoutSeconds === undefined ? 3600 : Number(body.timeoutSeconds);
  if (
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < 1 ||
    timeoutSeconds > 86_400
  ) {
    res.status(400).json({
      error: "timeoutSeconds must be an integer between 1 and 86400",
      code: "validation_failed",
    });
    return;
  }

  const rawDependsOn = body.dependsOn;
  if (
    rawDependsOn !== undefined &&
    (!Array.isArray(rawDependsOn) || rawDependsOn.length > MAX_DELEGATION_DEPENDENCIES)
  ) {
    res.status(400).json({
      error: `dependsOn must be an array of at most ${MAX_DELEGATION_DEPENDENCIES} delegation IDs`,
      code: "validation_failed",
    });
    return;
  }
  const requestedDependencies: string[] = [];
  for (const entry of rawDependsOn ?? []) {
    const dependencyId = optionalId(entry, 100);
    if (!dependencyId) {
      res.status(400).json({ error: "dependsOn contains an invalid delegation ID", code: "validation_failed" });
      return;
    }
    requestedDependencies.push(dependencyId);
  }

  const delegationId = crypto.randomUUID();
  const dependencyValidation = validateDelegationDependencies(
    delegationId,
    requestedDependencies,
    listDelegations(userId),
  );
  if (dependencyValidation.error) {
    const { code, message } = dependencyValidation.error;
    if (code === "dependency_not_found") {
      res.status(404).json({ error: message, code: "not_found" });
      return;
    }
    if (code === "dependency_cycle") {
      res.status(409).json({ error: message, code: "dependency_cycle" });
      return;
    }
    res.status(400).json({ error: message, code: "validation_failed" });
    return;
  }

  const now = Date.now();
  const delegation = insertDelegation({
    id: delegationId,
    userId,
    sourceAgentId: sourceAgent.id,
    sourceAgentName: sourceAgent.name,
    sourceHostId,
    sourceSessionId,
    targetProviderId: targetProviderId as ProviderId,
    targetHostId: host.id,
    targetWorkspaceId,
    targetWorkspaceRoot: workspaceRoot,
    taskPrompt,
    permission: permission as DelegationPermission,
    acceptanceProfileIds: acceptanceProfiles,
    acceptanceCommands,
    dependsOn: dependencyValidation.dependsOn,
    status: "planned",
    timeoutSeconds,
    expiresAt: now + timeoutSeconds * 1000,
    canceledAt: null,
    executionMode: "preview_only",
    worktreeCreation: false,
  });
  res.status(201).json({ delegation: publicDelegation(delegation) });
});

delegationsRouter.post("/:id/cancel", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  expireDelegationPlans(userId);
  const current = getDelegation(userId, String(req.params.id));
  if (!current) {
    res.status(404).json({ error: "delegation plan not found", code: "not_found" });
    return;
  }
  if (current.status === "expired") {
    conflict(res, "delegation plan has expired");
    return;
  }
  if (current.status === "canceled") {
    conflict(res, "delegation plan is already canceled");
    return;
  }
  if (
    getDelegationRun(userId, current.id)
    || getLatestDelegationRuntimeRun(userId, current.id)
  ) {
    conflict(res, "delegation has an execution record and cannot be canceled at plan level");
    return;
  }
  const canceled = cancelDelegation(userId, current.id);
  if (!canceled) {
    const latest = getDelegation(userId, current.id);
    if (!latest) {
      res.status(404).json({ error: "delegation plan not found", code: "not_found" });
      return;
    }
    if (
      getDelegationRun(userId, current.id)
      || getLatestDelegationRuntimeRun(userId, current.id)
    ) {
      conflict(res, "delegation has an execution record and cannot be canceled at plan level");
      return;
    }
    conflict(res, "delegation plan changed before cancellation");
    return;
  }
  res.json({ delegation: publicDelegation(canceled) });
});

delegationsRouter.get("/:id/execution", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const run = getDelegationRun(userId, String(req.params.id));
  if (!run) {
    res.status(404).json({ error: "delegation execution not found", code: "not_found" });
    return;
  }
  res.json({ execution: publicDelegationExecution(run) });
});

/**
 * Read-only merge/apply preflight. It never merges, applies, checks out,
 * resets, pushes, cleans up, or executes acceptance profiles.
 */
delegationsRouter.get("/:id/apply-preflight", requireUser, async (req: Request, res: Response) => {
  const userId = userIdOf(req);
  try {
    const preflight = await preflightDelegationApply(userId, String(req.params.id));
    res.json({ preflight });
  } catch (cause) {
    if (cause instanceof DelegationApplyError) {
      res.status(cause.status).json({ error: cause.message, code: cause.code });
      return;
    }
    throw cause;
  }
});

delegationsRouter.post("/:id/execute", requireUser, async (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const executor = String(body.executor ?? "");
  if (requestsAcceptanceExecution(body)) {
    res.status(409).json({
      error: "acceptance execution is blocked; the fixture executor only records metadata and writes a marker",
      code: "acceptance_execution_blocked",
    });
    return;
  }
  if (executor !== "fixture") {
    res.status(400).json({
      error: "executor must be fixture; real Provider execution is not enabled",
      code: "validation_failed",
    });
    return;
  }
  try {
    const result = await executeFixtureDelegation(userId, String(req.params.id));
    res.status(201).json({
      execution: result.execution,
      operationToken: result.operationToken,
    });
  } catch (cause) {
    if (cause instanceof DelegationAdmissionError) {
      res.status(409).json({
        error: cause.message,
        code: "runtime_capacity_exceeded",
        reason: cause.reason,
      });
      return;
    }
    if (cause instanceof DelegationExecutionError) {
      res.status(cause.status).json({ error: cause.message, code: cause.code });
      return;
    }
    throw cause;
  }
});

delegationsRouter.post("/:id/execution/cancel", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const delegationId = String(req.params.id);
  const run = getDelegationRun(userId, delegationId);
  if (!run) {
    res.status(404).json({ error: "delegation execution not found", code: "not_found" });
    return;
  }
  if (run.status !== "queued" && run.status !== "running") {
    conflict(res, `delegation execution is already ${run.status}`);
    return;
  }
  const canceled = cancelDelegationRun(userId, delegationId);
  if (!canceled) {
    res.status(404).json({ error: "delegation execution not found", code: "not_found" });
    return;
  }
  res.json({ execution: publicDelegationExecution(canceled) });
});

delegationsRouter.post("/:id/execution/cleanup", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  try {
    const execution = cleanupDelegationExecution(userId, String(req.params.id));
    if (execution.cleanup.status === "failed" || execution.cleanup.status === "partial") {
      res.status(409).json({
        error: execution.cleanup.error ?? "delegation cleanup did not remove every artifact",
        code: execution.cleanup.status === "failed" ? "cleanup_failed" : "cleanup_partial",
        execution,
      });
      return;
    }
    res.json({ execution });
  } catch (cause) {
    if (cause instanceof DelegationExecutionError) {
      res.status(cause.status).json({ error: cause.message, code: cause.code });
      return;
    }
    throw cause;
  }
});
