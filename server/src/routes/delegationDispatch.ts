import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  blockDelegationDispatchIntent,
  cancelDelegationDispatchIntent,
  confirmDelegationDispatchIntent,
  getDelegation,
  getDelegationDispatchIntent,
  insertDelegationDispatchIntent,
  insertDelegationDispatchIntentsAtomic,
  confirmDelegationDispatchIntentsAtomic,
  listDelegations,
  listDelegationRuns,
} from "../db.js";
import { describeDelegationAcceptanceProfile } from "../contracts.js";
import { candidatesFromQueue } from "../delegationAdmission.js";
import { projectDelegationQueue } from "../delegationQueue.js";
import { projectSubagentSchedule } from "../subagentScheduler.js";
import {
  DelegationDispatchError,
  evaluateDelegationDispatch,
  publicDelegationDispatchIntent,
} from "../delegationDispatch.js";

export const delegationDispatchRouter = express.Router();

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function conflict(res: Response, error: string): void {
  res.status(409).json({ error, code: "conflict" });
}

function dispatchError(res: Response, cause: unknown): boolean {
  if (!(cause instanceof DelegationDispatchError)) return false;
  res.status(cause.status).json({ error: cause.message, code: cause.code });
  return true;
}

delegationDispatchRouter.post(
  "/schedule/dispatch-intents",
  requireUser,
  (req: Request, res: Response) => {
    const userId = userIdOf(req);
    const ids = (req.body as { delegationIds?: unknown } | undefined)?.delegationIds;
    if (
      !Array.isArray(ids) ||
      ids.length < 1 ||
      ids.length > 20 ||
      ids.some((id) => typeof id !== "string" || !id.trim())
    ) {
      res.status(400).json({ error: "delegationIds must contain 1-20 IDs", code: "validation_failed" });
      return;
    }
    const delegationIds = [...new Set(ids as string[])];
    if (delegationIds.length !== ids.length) {
      res.status(400).json({ error: "delegationIds must be unique", code: "validation_failed" });
      return;
    }
    const plans = listDelegations(userId);
    const selected = plans.filter((plan) => delegationIds.includes(plan.id));
    if (selected.length !== delegationIds.length) {
      res.status(404).json({ error: "delegation plan not found", code: "not_found" });
      return;
    }
    const existing = selected.filter((plan) => getDelegationDispatchIntent(userId, plan.id));
    if (existing.length > 0) {
      res.status(409).json({
        error: "one or more delegation dispatch intents already exist",
        code: "dispatch_intent_exists",
        delegationIds: existing.map((plan) => plan.id),
      });
      return;
    }
    const executionStatuses = new Map(
      listDelegationRuns(userId).map((run) => [run.delegationId, run.status]),
    );
    const queue = projectDelegationQueue(plans, executionStatuses);
    const schedule = projectSubagentSchedule(
      plans.map((plan) => ({
        ...plan,
        acceptanceProfiles: plan.acceptanceProfileIds.map((id) =>
          describeDelegationAcceptanceProfile(String(id))),
        acceptanceExecution: "blocked" as const,
      })),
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
        computedAt: queue.computedAt,
        maxParallel: Number(req.query.maxParallel) || undefined,
        maxPerHost: Number(req.query.maxPerHost) || undefined,
        maxPerWorkspace: Number(req.query.maxPerWorkspace) || undefined,
      },
    );
    const selectedSet = new Set(delegationIds);
    const tasks = schedule.tasks.filter((task) => selectedSet.has(task.delegationId));
    const deferred = tasks
      .filter((task) => task.decision !== "admitted")
      .map((task) => ({ delegationId: task.delegationId, reason: task.reason }));
    const missing = delegationIds.filter((id) => !tasks.some((task) => task.delegationId === id));
    if (missing.length > 0 || deferred.length > 0) {
      res.status(409).json({
        error: "one or more delegations are not admitted",
        code: "schedule_not_admitted",
        selected: delegationIds,
        deferred,
        missing,
      });
      return;
    }
    const createdRows = insertDelegationDispatchIntentsAtomic({
      delegationIds,
      userId,
    });
    const created = tasks
      .filter((task) => task.decision === "admitted")
      .map((task) => createdRows.find((intent) => intent.delegationId === task.delegationId)!)
      .map((intent) => ({
        delegationId: intent.delegationId,
        status: intent.status,
        blockers: intent.blockers,
        confirmedAt: intent.confirmedAt,
        canceledAt: intent.canceledAt,
        createdAt: intent.createdAt,
        updatedAt: intent.updatedAt,
      }));
    res.status(201).json({
      revision: "subagent-scheduler-v1",
      selected: delegationIds,
      admitted: created.map((intent) => intent.delegationId),
      created,
      deferred,
    });
  },
);

delegationDispatchRouter.post(
  "/schedule/dispatch-intents/confirm",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    const ids = (req.body as { delegationIds?: unknown } | undefined)?.delegationIds;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 20 || ids.some((id) => typeof id !== "string")) {
      res.status(400).json({ error: "delegationIds must contain 1-20 IDs", code: "validation_failed" });
      return;
    }
    const delegationIds = [...new Set(ids as string[])];
    if (delegationIds.length !== ids.length) {
      res.status(400).json({ error: "delegationIds must be unique", code: "validation_failed" });
      return;
    }
    const evaluations = await Promise.all(delegationIds.map(async (delegationId) => {
      const intent = getDelegationDispatchIntent(userId, delegationId);
      if (!intent) return { delegationId, intent: null, evaluation: null };
      try {
        return { delegationId, intent, evaluation: await evaluateDelegationDispatch(userId, delegationId) };
      } catch {
        return { delegationId, intent, evaluation: null };
      }
    }));
    const invalid = evaluations.filter((entry) =>
      !entry.intent ||
      !entry.evaluation ||
      entry.intent.status === "confirmed" ||
      entry.intent.status === "canceled" ||
      entry.evaluation.currentState !== "queued_for_confirmation",
    );
    if (invalid.length > 0) {
      res.status(409).json({
        error: "one or more dispatch intents are not confirmable",
        code: "dispatch_not_confirmable",
        items: evaluations.map((entry) => ({
          delegationId: entry.delegationId,
          status: entry.intent?.status ?? null,
          blockers: entry.evaluation?.blockers ?? ["intent_not_found"],
          unknownChecks: entry.evaluation?.unknownChecks ?? [],
        })),
        dispatchAuthority: "none",
      });
      return;
    }
    try {
      const confirmed = confirmDelegationDispatchIntentsAtomic({ delegationIds, userId });
      res.json({
        revision: "subagent-scheduler-v1",
        dispatchAuthority: "none",
        intents: confirmed.map((intent) => ({
          delegationId: intent.delegationId,
          status: intent.status,
          confirmedAt: intent.confirmedAt,
          canceledAt: intent.canceledAt,
        })),
      });
    } catch {
      res.status(409).json({
        error: "dispatch intents changed before confirmation",
        code: "dispatch_not_confirmable",
        dispatchAuthority: "none",
      });
    }
  },
);

/**
 * Read-only intent posture. The stored decision is returned unchanged while
 * `currentState` is recomputed against the current plans and execution rows.
 */
delegationDispatchRouter.get(
  "/:id/dispatch-intent",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    const delegationId = String(req.params.id);
    if (!getDelegation(userId, delegationId)) {
      res.status(404).json({ error: "delegation plan not found", code: "not_found" });
      return;
    }
    const intent = getDelegationDispatchIntent(userId, delegationId);
    if (!intent) {
      res.status(404).json({
        error: "delegation dispatch intent not found",
        code: "dispatch_intent_not_found",
      });
      return;
    }
    try {
      const evaluation = await evaluateDelegationDispatch(userId, delegationId);
      res.json({ intent: publicDelegationDispatchIntent(intent, evaluation) });
    } catch (cause) {
      if (!dispatchError(res, cause)) throw cause;
    }
  },
);

/**
 * Queue one delegation for human confirmation. This records an intent only;
 * it never creates an execution row, worktree, Provider connection, or PTY.
 */
delegationDispatchRouter.post(
  "/:id/dispatch-intent",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    const delegationId = String(req.params.id);
    if (getDelegationDispatchIntent(userId, delegationId)) {
      conflict(res, "delegation dispatch intent already exists");
      return;
    }
    try {
      const evaluation = await evaluateDelegationDispatch(userId, delegationId);
      const intent = insertDelegationDispatchIntent({
        delegationId,
        userId,
        status: evaluation.currentState,
        blockers: evaluation.blockers,
      });
      if (!intent) {
        conflict(res, "delegation dispatch intent already exists");
        return;
      }
      res
        .status(201)
        .json({ intent: publicDelegationDispatchIntent(intent, evaluation) });
    } catch (cause) {
      if (!dispatchError(res, cause)) throw cause;
    }
  },
);

/**
 * The only transition that can make an intent usable. It re-reads plan,
 * permission, Host, Workspace, dependencies, and execution state, then records
 * the user's decision. It never dispatches the delegation.
 */
delegationDispatchRouter.post(
  "/:id/dispatch-intent/confirm",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    const delegationId = String(req.params.id);
    const intent = getDelegationDispatchIntent(userId, delegationId);
    if (!intent) {
      res.status(404).json({
        error: "delegation dispatch intent not found",
        code: "dispatch_intent_not_found",
      });
      return;
    }
    if (intent.status === "confirmed") {
      conflict(res, "delegation dispatch intent is already confirmed");
      return;
    }
    if (intent.status === "canceled") {
      conflict(res, "delegation dispatch intent is canceled");
      return;
    }

    try {
      const evaluation = await evaluateDelegationDispatch(userId, delegationId);
      if (evaluation.currentState !== "queued_for_confirmation") {
        const blocked = blockDelegationDispatchIntent(
          userId,
          delegationId,
          evaluation.blockers,
        );
        if (!blocked) {
          conflict(res, "delegation dispatch intent changed before confirmation");
          return;
        }
        res.status(409).json({
          error:
            evaluation.unknownChecks.length > 0
              ? "delegation dispatch intent is blocked by an unknown outcome; it was not replayed"
              : "delegation dispatch intent is blocked",
          code: "dispatch_blocked",
          intent: publicDelegationDispatchIntent(blocked, evaluation),
        });
        return;
      }

      const confirmed = confirmDelegationDispatchIntent(userId, delegationId);
      if (!confirmed) {
        conflict(res, "delegation dispatch intent changed before confirmation");
        return;
      }
      res.json({ intent: publicDelegationDispatchIntent(confirmed, evaluation) });
    } catch (cause) {
      if (!dispatchError(res, cause)) throw cause;
    }
  },
);

delegationDispatchRouter.post(
  "/:id/dispatch-intent/cancel",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    const delegationId = String(req.params.id);
    const intent = getDelegationDispatchIntent(userId, delegationId);
    if (!intent) {
      res.status(404).json({
        error: "delegation dispatch intent not found",
        code: "dispatch_intent_not_found",
      });
      return;
    }
    if (intent.status === "confirmed") {
      conflict(res, "delegation dispatch intent is already confirmed");
      return;
    }
    if (intent.status === "canceled") {
      conflict(res, "delegation dispatch intent is canceled");
      return;
    }

    try {
      const canceled = cancelDelegationDispatchIntent(userId, delegationId);
      if (!canceled) {
        conflict(res, "delegation dispatch intent changed before cancellation");
        return;
      }
      const evaluation = await evaluateDelegationDispatch(userId, delegationId);
      res.json({ intent: publicDelegationDispatchIntent(canceled, evaluation) });
    } catch (cause) {
      if (!dispatchError(res, cause)) throw cause;
    }
  },
);
