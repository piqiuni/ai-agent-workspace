import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { createDelegationBatch } from "../delegationBatchCreation.js";
import {
  DelegationPlanError,
  delegationPlanErrorPayload,
  publicDelegation,
} from "../delegationPlanCreation.js";

export const delegationBatchRouter = express.Router();

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

/**
 * Atomic preset submission: creates review-only plans and one pending review.
 * It never dispatches a Provider or starts a runtime/queue execution.
 */
delegationBatchRouter.post("/batch", requireUser, (req: Request, res: Response) => {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    res.status(400).json({ error: "body must be an object", code: "validation_failed" });
    return;
  }
  const input = body as Record<string, unknown>;
  try {
    const result = createDelegationBatch({
      userId: userIdOf(req),
      sourceAgentId: String(input.sourceAgentId ?? ""),
      sourceHostId: input.sourceHostId === undefined
        ? null
        : String(input.sourceHostId ?? ""),
      sourceSessionId: input.sourceSessionId === undefined
        ? null
        : String(input.sourceSessionId ?? ""),
      body: input,
    });
    res.status(201).json({
      review: {
        id: result.review.id,
        planIds: result.review.planIds,
        maxRounds: result.review.maxRounds,
        status: result.review.status,
        createdAt: result.review.createdAt,
        updatedAt: result.review.updatedAt,
      },
      plans: result.plans.map((plan) => publicDelegation(plan)),
      steps: result.stepPlanIds,
    });
  } catch (error) {
    if (error instanceof DelegationPlanError) {
      res.status(error.status).json(delegationPlanErrorPayload(error));
      return;
    }
    throw error;
  }
});
