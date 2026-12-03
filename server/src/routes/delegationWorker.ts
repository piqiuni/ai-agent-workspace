import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  cancelCodexWorker,
  configureContinuousMode,
  continuousStatusForUser,
  DelegationWorkerError,
  getWorkerSnapshot,
  getWorkerSnapshotById,
  listWorkers,
  readWorkerLog,
  startCodexWorker,
} from "../delegationSupervisor.js";
import { getDelegation } from "../db.js";
import {
  cleanupCodexWorkerWorktree,
  DelegationWorkerCleanupError,
} from "../delegationWorkerCleanup.js";
import {
  DelegationWorkerDiffError,
  readCodexWorkerWorktreeDiff,
} from "../delegationWorkerDiff.js";
import {
  abandonWorkerReviewSnapshot,
  confirmWorkerReviewSnapshot,
  createWorkerReviewCandidate,
  createWorkerReviewSnapshot,
  DelegationWorkerReviewError,
  readLatestWorkerReviewSnapshot,
} from "../delegationWorkerReview.js";
import {
  DelegationWorkerCheckError,
  runCodexWorkerCheck,
} from "../delegationWorkerChecks.js";
import { SessionInjectionError } from "../sessionInjection.js";
import { attemptWorkerSummaryReturn } from "../delegationWorkerSummaryReturn.js";
import { WorkspaceScopeError } from "../hostPathScope.js";

export const delegationWorkerRouter = express.Router();

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function sendError(res: Response, cause: unknown): boolean {
  if (cause instanceof DelegationWorkerError) {
    res.status(cause.status).json({ error: cause.message, code: cause.code });
    return true;
  }
  if (cause instanceof WorkspaceScopeError) {
    res.status(cause.status).json({ error: cause.message, code: cause.code });
    return true;
  }
  if (cause instanceof SessionInjectionError) {
    res.status(cause.status).json({ error: cause.message, code: cause.code });
    return true;
  }
  if (cause instanceof DelegationWorkerCleanupError) {
    res.status(cause.status).json({ error: cause.message, code: cause.code });
    return true;
  }
  if (cause instanceof DelegationWorkerDiffError) {
    res.status(cause.status).json({ error: cause.message, code: cause.code });
    return true;
  }
  if (cause instanceof DelegationWorkerCheckError) {
    res.status(cause.status).json({ error: cause.message, code: cause.code });
    return true;
  }
  if (cause instanceof DelegationWorkerReviewError) {
    res.status(cause.status).json({ error: cause.message, code: cause.code });
    return true;
  }
  return false;
}

function queryInteger(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
  fallback: number,
): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new DelegationWorkerError(
      400,
      "validation_failed",
      `${field} must be an integer between ${minimum} and ${maximum}`,
    );
  }
  return parsed;
}

delegationWorkerRouter.get("/workers", requireUser, (req: Request, res: Response) => {
  res.json({ workers: listWorkers(userIdOf(req)) });
});

delegationWorkerRouter.post(
  "/delegations/:id/worker",
  requireUser,
  async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const taskPrompt = String(body.taskPrompt ?? "").trim();
    const mode = body.mode === "continuous" ? "continuous" : "semi-auto";
    try {
      const snapshot = await startCodexWorker(userIdOf(req), String(req.params.id), {
        taskPrompt,
        mode,
      });
      res.status(202).json(snapshot);
    } catch (cause) {
      if (!sendError(res, cause)) throw cause;
    }
  },
);

delegationWorkerRouter.get(
  "/delegations/:id/worker",
  requireUser,
  (req: Request, res: Response) => {
    const snapshot = getWorkerSnapshot(userIdOf(req), String(req.params.id));
    if (!snapshot) {
      res.status(404).json({ error: "worker run not found", code: "not_found" });
      return;
    }
    res.json(snapshot);
  },
);

delegationWorkerRouter.get(
  "/delegations/:id/worker/:executionId",
  requireUser,
  (req: Request, res: Response) => {
    const snapshot = getWorkerSnapshotById(userIdOf(req), String(req.params.executionId));
    if (!snapshot || snapshot.execution.delegationId !== String(req.params.id)) {
      res.status(404).json({ error: "worker run not found", code: "not_found" });
      return;
    }
    res.json(snapshot);
  },
);

delegationWorkerRouter.get(
  "/delegations/:id/worker/:executionId/logs",
  requireUser,
  (req: Request, res: Response) => {
    const stream = String(req.query.stream ?? "stdout");
    if (stream !== "stdout" && stream !== "stderr" && stream !== "result") {
      res.status(400).json({ error: "invalid log stream", code: "validation_failed" });
      return;
    }
    try {
      const offset = queryInteger(req.query.offset, "offset", 0, 2 * 1024 * 1024, 0);
      const limit = queryInteger(req.query.limit, "limit", 1, 64 * 1024, 16 * 1024);
      res.json(
        readWorkerLog(
          userIdOf(req),
          String(req.params.id),
          String(req.params.executionId),
          stream,
          offset,
          limit,
          req.query.tail === "1" || req.query.tail === "true",
        ),
      );
    } catch (cause) {
      if (!sendError(res, cause)) throw cause;
    }
  },
);

delegationWorkerRouter.get(
  "/delegations/:id/worker/:executionId/diff",
  requireUser,
  async (req: Request, res: Response) => {
    try {
      res.json(
        await readCodexWorkerWorktreeDiff(
          userIdOf(req),
          String(req.params.id),
          String(req.params.executionId),
        ),
      );
    } catch (cause) {
      if (!sendError(res, cause)) throw cause;
    }
  },
);

delegationWorkerRouter.post(
  "/delegations/:id/worker/:executionId/review",
  requireUser,
  async (req: Request, res: Response) => {
    try {
      const review = await createWorkerReviewSnapshot(
        userIdOf(req),
        String(req.params.id),
        String(req.params.executionId),
      );
      res.status(201).json({ review });
    } catch (cause) {
      if (!sendError(res, cause)) throw cause;
    }
  },
);

delegationWorkerRouter.get(
  "/delegations/:id/worker/:executionId/review",
  requireUser,
  (req: Request, res: Response) => {
    try {
      res.json({
        review: readLatestWorkerReviewSnapshot(
          userIdOf(req),
          String(req.params.id),
          String(req.params.executionId),
        ),
      });
    } catch (cause) {
      if (!sendError(res, cause)) throw cause;
    }
  },
);

delegationWorkerRouter.post(
  "/delegations/:id/worker/:executionId/review/confirm",
  requireUser,
  async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.confirm !== true) {
      res.status(400).json({
        error: "confirm must be true for an explicit Worker review confirmation",
        code: "validation_failed",
      });
      return;
    }
    const reviewId = String(body.reviewId ?? "").trim();
    const expectedTreeHash = String(body.expectedTreeHash ?? "").trim();
    const expectedSourceHead = String(body.expectedSourceHead ?? "").trim();
    const expectedWorkerHead = String(body.expectedWorkerHead ?? "").trim();
    if (
      !reviewId
      || !expectedTreeHash
      || !expectedSourceHead
      || !expectedWorkerHead
    ) {
      res.status(400).json({
        error:
          "reviewId, expectedTreeHash, expectedSourceHead and expectedWorkerHead are required",
        code: "validation_failed",
      });
      return;
    }
    try {
      const review = await confirmWorkerReviewSnapshot(
        userIdOf(req),
        String(req.params.id),
        String(req.params.executionId),
        {
          reviewId,
          expectedTreeHash,
          expectedSourceHead,
          expectedWorkerHead,
        },
      );
      res.json({ review });
    } catch (cause) {
      if (!sendError(res, cause)) throw cause;
    }
  },
);

delegationWorkerRouter.post(
  "/delegations/:id/worker/:executionId/review/abandon",
  requireUser,
  (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const reviewId = String(body.reviewId ?? "").trim();
    try {
      const latest = reviewId
        ? null
        : readLatestWorkerReviewSnapshot(
            userIdOf(req),
            String(req.params.id),
            String(req.params.executionId),
          );
      res.json({
        review: abandonWorkerReviewSnapshot(
          userIdOf(req),
          String(req.params.id),
          String(req.params.executionId),
          reviewId || latest!.id,
        ),
      });
    } catch (cause) {
      if (!sendError(res, cause)) throw cause;
    }
  },
);

delegationWorkerRouter.post(
  "/delegations/:id/worker/:executionId/review/candidate",
  requireUser,
  async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const reviewId = String(body.reviewId ?? "").trim();
    try {
      const latest = reviewId
        ? null
        : readLatestWorkerReviewSnapshot(
            userIdOf(req),
            String(req.params.id),
            String(req.params.executionId),
          );
      res.json({
        review: await createWorkerReviewCandidate(
          userIdOf(req),
          String(req.params.id),
          String(req.params.executionId),
          reviewId || latest!.id,
        ),
      });
    } catch (cause) {
      if (!sendError(res, cause)) throw cause;
    }
  },
);

delegationWorkerRouter.post(
  "/delegations/:id/worker/:executionId/cancel",
  requireUser,
  (req: Request, res: Response) => {
    try {
      res.json(
        cancelCodexWorker(
          userIdOf(req),
          String(req.params.id),
          String(req.params.executionId),
        ),
      );
    } catch (cause) {
      if (!sendError(res, cause)) throw cause;
    }
  },
);

delegationWorkerRouter.post(
  "/delegations/:id/worker/:executionId/reinject",
  requireUser,
  async (req: Request, res: Response) => {
    const userId = userIdOf(req);
    const delegationId = String(req.params.id);
    const executionId = String(req.params.executionId);
    const snapshot = getWorkerSnapshotById(userId, executionId);
    if (!snapshot || snapshot.execution.delegationId !== delegationId) {
      res.status(404).json({ error: "worker run not found", code: "not_found" });
      return;
    }
    if (snapshot.execution.state !== "succeeded") {
      res.status(409).json({
        error: "only a succeeded worker can return its summary",
        code: "worker_not_succeeded",
      });
      return;
    }
    const delegation = getDelegation(userId, delegationId);
    if (!delegation?.sourceHostId || !delegation.sourceSessionId) {
      res.status(409).json({
        error: "this delegation has no bound source conversation",
        code: "source_session_missing",
      });
      return;
    }
    const summary = snapshot.execution.result?.summary?.trim();
    if (!summary) {
      res.status(409).json({
        error: "the worker produced no summary to return",
        code: "summary_missing",
      });
      return;
    }
    try {
      const result = await attemptWorkerSummaryReturn(
        userId,
        delegationId,
        executionId,
      );
      const { receipt } = result;
      if (receipt.state === "accepted") {
        res.json({
          ok: true,
          duplicate: result.duplicate,
          mode: result.mode,
          turnId: result.turnId,
          receipt,
        });
        return;
      }
      res.status(receipt.state === "outcome_unknown" ? 502 : 409).json({
        error: receipt.error ?? "the summary was not accepted by the Provider",
        code: receipt.errorCode ?? "summary_return_blocked",
        receipt,
      });
    } catch (cause) {
      if (!sendError(res, cause)) throw cause;
    }
  },
);

delegationWorkerRouter.delete(
  "/delegations/:id/worker/:executionId/worktree",
  requireUser,
  async (req: Request, res: Response) => {
    try {
      res.json(
        await cleanupCodexWorkerWorktree(
          userIdOf(req),
          String(req.params.id),
          String(req.params.executionId),
        ),
      );
    } catch (cause) {
      if (!sendError(res, cause)) throw cause;
    }
  },
);

delegationWorkerRouter.post(
  "/delegations/:id/worker/:executionId/checks",
  requireUser,
  async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      res.json(
        await runCodexWorkerCheck(
          userIdOf(req),
          String(req.params.id),
          String(req.params.executionId),
          String(body.check ?? ""),
        ),
      );
    } catch (cause) {
      if (!sendError(res, cause)) throw cause;
    }
  },
);

delegationWorkerRouter.get("/worker-supervisor", requireUser, (req: Request, res: Response) => {
  res.json(continuousStatusForUser(userIdOf(req)));
});

delegationWorkerRouter.post(
  "/worker-supervisor",
  requireUser,
  (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    res.json(
      configureContinuousMode(userIdOf(req), {
        enabled: body.enabled === true,
        maxWorkers: body.maxWorkers as number | undefined,
        maxRuns: body.maxRuns as number | undefined,
        maxTokens: body.maxTokens as number | undefined,
        maxWallMs: body.maxWallMs as number | undefined,
      }),
    );
  },
);
