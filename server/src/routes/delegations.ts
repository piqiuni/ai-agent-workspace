import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  cancelDelegation,
  cancelDelegationRun,
  expireDelegationPlans,
  getDelegation,
  getDelegationRun,
  getLatestDelegationRuntimeRun,
  listDelegations,
  listDelegationQueueExecutionStatuses,
} from "../db.js";
import { projectDelegationQueue } from "../delegationQueue.js";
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
import {
  createDelegationPlan,
  DelegationPlanError,
  delegationPlanErrorPayload,
  publicDelegation,
} from "../delegationPlanCreation.js";

export const delegationsRouter = express.Router();

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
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
  try {
    const delegation = createDelegationPlan({
      userId,
      sourceAgentId: String(body.sourceAgentId ?? ""),
      sourceHostId: body.sourceHostId === undefined ? null : String(body.sourceHostId ?? ""),
      sourceSessionId: body.sourceSessionId === undefined ? null : String(body.sourceSessionId ?? ""),
      body,
    });
    res.status(201).json({ delegation: publicDelegation(delegation) });
  } catch (error) {
    if (error instanceof DelegationPlanError) {
      res.status(error.status).json(delegationPlanErrorPayload(error));
      return;
    }
    throw error;
  }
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
