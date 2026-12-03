import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import type {
  DelegationQueueExecutionStatus,
  DelegationReview,
} from "../contracts.js";
import {
  cancelDelegationReview,
  confirmDelegationReview,
  getDelegationReview,
  insertDelegationReview,
  listAgents,
  listDelegationReviews,
  listDelegationQueueExecutionStatuses,
  listDelegations,
  type DelegationReviewRow,
} from "../db.js";
import { listCodexWorkerRuns } from "../delegationWorkerStore.js";
import type { DelegationReviewWorkerEvidence } from "../delegationReviewRoundsContract.js";
import { projectDelegationReviewRounds } from "../delegationReviewRounds.js";
import { readWorkerLog } from "../delegationSupervisor.js";
import {
  parseWorkerResult,
  type WorkerResultDocument,
} from "../delegationWorkerResult.js";
import {
  collectDelegationReviewGraph,
  MAX_DELEGATION_REVIEW_PLANS,
  MAX_DELEGATION_REVIEW_ROUNDS,
  type DelegationReviewSourcePlan,
  terminalReviewPlanIds,
} from "../delegationReviews.js";

export const delegationReviewsRouter = express.Router();

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function optionalId(value: unknown, maximum: number): string | null {
  const id = String(value ?? "").trim();
  return id.length > 0 && id.length <= maximum && !/[\u0000-\u001f]/.test(id) ? id : null;
}

interface ReviewContext {
  plans: DelegationReviewSourcePlan[];
  executionStatuses: Map<string, DelegationQueueExecutionStatus>;
  workers: Map<string, DelegationReviewWorkerEvidence>;
}

function workerEvidence(userId: string): Map<string, DelegationReviewWorkerEvidence> {
  const workers = new Map<string, DelegationReviewWorkerEvidence>();
  for (const run of listCodexWorkerRuns(userId, 200)) {
    if (workers.has(run.delegationId)) continue;
    let workerResult: WorkerResultDocument | null = null;
    try {
      workerResult = parseWorkerResult(
        readWorkerLog(
          userId,
          run.delegationId,
          run.executionId,
          "result",
        ).text,
      );
    } catch {
      // Remote or cleaned runs keep their bounded persisted result instead.
    }
    workers.set(run.delegationId, {
      delegationId: run.delegationId,
      executionId: run.executionId,
      state: run.state,
      result: run.result,
      summaryReturn: run.summaryReturn,
      workerResult,
    });
  }
  return workers;
}

function reviewContext(userId: string): ReviewContext {
  return {
    plans: listDelegations(userId),
    executionStatuses: listDelegationQueueExecutionStatuses(userId),
    workers: workerEvidence(userId),
  };
}

function publicDelegationReview(
  review: DelegationReviewRow,
  context: ReviewContext,
): DelegationReview {
  return {
    id: review.id,
    status: review.status,
    planIds: review.planIds,
    rounds: {
      limit: review.maxRounds,
      completed: 0,
      execution: "blocked",
    },
    aggregation: {
      mode: "main-agent",
      agentId: review.aggregationAgentId,
      agentName: review.aggregationAgentName,
      summaryStatus: "not_generated",
    },
    confirmation: {
      required: true,
      state:
        review.status === "confirmed"
          ? "confirmed"
          : review.status === "canceled"
            ? "canceled"
            : "pending",
      confirmedAt: review.confirmedAt,
      canceledAt: review.canceledAt,
    },
    graph: collectDelegationReviewGraph(
      review.planIds,
      context.plans,
      context.executionStatuses,
    ),
    roundProjection: projectDelegationReviewRounds({
      review: {
        status: review.status,
        planIds: review.planIds,
        maxRounds: review.maxRounds,
      },
      plans: context.plans,
      executionStatuses: context.executionStatuses,
      workers: context.workers,
    }),
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
  };
}

function conflict(res: Response, error: string): void {
  res.status(409).json({ error, code: "conflict" });
}

delegationReviewsRouter.get("/", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const context = reviewContext(userId);
  res.json({
    reviews: listDelegationReviews(userId).map((review) =>
      publicDelegationReview(review, context),
    ),
  });
});

delegationReviewsRouter.get("/:id", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const review = getDelegationReview(userId, String(req.params.id));
  if (!review) {
    res.status(404).json({ error: "delegation review not found", code: "not_found" });
    return;
  }
  res.json({ review: publicDelegationReview(review, reviewContext(userId)) });
});

/**
 * Declare a bounded plan review. Nothing is dispatched to a Provider, no agent
 * turn is started, and the review cannot advance like a chat thread.
 */
delegationReviewsRouter.post("/", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const body = (req.body ?? {}) as Record<string, unknown>;

  const rawPlanIds = body.planIds;
  if (
    !Array.isArray(rawPlanIds) ||
    rawPlanIds.length === 0 ||
    rawPlanIds.length > MAX_DELEGATION_REVIEW_PLANS
  ) {
    res.status(400).json({
      error: `planIds must contain 1-${MAX_DELEGATION_REVIEW_PLANS} delegation IDs`,
      code: "validation_failed",
    });
    return;
  }
  const planIds: string[] = [];
  for (const entry of rawPlanIds) {
    const planId = optionalId(entry, 100);
    if (!planId) {
      res.status(400).json({
        error: "planIds contains an invalid delegation ID",
        code: "validation_failed",
      });
      return;
    }
    if (planIds.includes(planId)) {
      res.status(400).json({
        error: `plan ${planId} is listed more than once`,
        code: "validation_failed",
      });
      return;
    }
    planIds.push(planId);
  }

  const maxRounds = body.maxRounds === undefined ? 1 : Number(body.maxRounds);
  if (
    !Number.isInteger(maxRounds) ||
    maxRounds < 1 ||
    maxRounds > MAX_DELEGATION_REVIEW_ROUNDS
  ) {
    res.status(400).json({
      error: `maxRounds must be an integer between 1 and ${MAX_DELEGATION_REVIEW_ROUNDS}`,
      code: "validation_failed",
    });
    return;
  }

  const plans = listDelegations(userId);
  const planById = new Map(plans.map((plan) => [plan.id, plan]));
  const missingPlanIds = planIds.filter((id) => !planById.has(id));
  if (missingPlanIds.length > 0) {
    res.status(404).json({
      error: `delegation plan ${missingPlanIds[0]} was not found`,
      code: "not_found",
    });
    return;
  }
  const terminalPlanIds = terminalReviewPlanIds(planIds, plans);
  if (terminalPlanIds.length > 0) {
    res.status(409).json({
      error: "delegation plans must still be reviewable",
      code: "review_plan_terminal",
      planIds: terminalPlanIds,
    });
    return;
  }

  let aggregationAgentId: string | null = null;
  let aggregationAgentName: string | null = null;
  if (body.aggregationAgentId !== undefined) {
    aggregationAgentId = optionalId(body.aggregationAgentId, 100);
    if (!aggregationAgentId) {
      res.status(400).json({
        error: "aggregationAgentId is invalid",
        code: "validation_failed",
      });
      return;
    }
    const agent = listAgents(userId).find((entry) => entry.id === aggregationAgentId);
    if (!agent) {
      res.status(404).json({ error: "aggregation agent not found", code: "not_found" });
      return;
    }
    aggregationAgentName = agent.name;
  }

  const review = insertDelegationReview({
    id: crypto.randomUUID(),
    userId,
    aggregationAgentId,
    aggregationAgentName,
    maxRounds,
    planIds,
  });
  res.status(201).json({ review: publicDelegationReview(review, reviewContext(userId)) });
});

/**
 * The only transition that can make a review meaningful. It records the
 * authenticated user's decision and nothing else.
 */
delegationReviewsRouter.post("/:id/confirm", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const review = getDelegationReview(userId, String(req.params.id));
  if (!review) {
    res.status(404).json({ error: "delegation review not found", code: "not_found" });
    return;
  }
  if (review.status === "confirmed") {
    conflict(res, "delegation review is already confirmed");
    return;
  }
  if (review.status === "canceled") {
    conflict(res, "delegation review is canceled");
    return;
  }
  const plans = listDelegations(userId);
  const terminalPlanIds = terminalReviewPlanIds(review.planIds, plans);
  if (terminalPlanIds.length > 0) {
    res.status(409).json({
      error: "delegation plans must still be reviewable",
      code: "review_plan_terminal",
      planIds: terminalPlanIds,
    });
    return;
  }
  const confirmed = confirmDelegationReview(userId, review.id);
  if (!confirmed) {
    res.status(404).json({ error: "delegation review not found", code: "not_found" });
    return;
  }
  res.json({ review: publicDelegationReview(confirmed, reviewContext(userId)) });
});

delegationReviewsRouter.post("/:id/cancel", requireUser, (req: Request, res: Response) => {
  const userId = userIdOf(req);
  const review = getDelegationReview(userId, String(req.params.id));
  if (!review) {
    res.status(404).json({ error: "delegation review not found", code: "not_found" });
    return;
  }
  if (review.status === "confirmed") {
    conflict(res, "delegation review is already confirmed");
    return;
  }
  if (review.status === "canceled") {
    conflict(res, "delegation review is canceled");
    return;
  }
  const canceled = cancelDelegationReview(userId, review.id);
  if (!canceled) {
    res.status(404).json({ error: "delegation review not found", code: "not_found" });
    return;
  }
  res.json({ review: publicDelegationReview(canceled, reviewContext(userId)) });
});
