import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  blockDelegationDispatchIntent,
  cancelDelegationDispatchIntent,
  confirmDelegationDispatchIntent,
  getDelegation,
  getDelegationDispatchIntent,
  insertDelegationDispatchIntent,
} from "../db.js";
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
