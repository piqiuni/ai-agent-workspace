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
  return false;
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
      res.json(
        readWorkerLog(
          userIdOf(req),
          String(req.params.id),
          String(req.params.executionId),
          stream,
          Number(req.query.offset ?? 0),
          Number(req.query.limit ?? 16 * 1024),
        ),
      );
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
        maxWorkers: body.maxWorkers === undefined ? undefined : Number(body.maxWorkers),
        maxTokens: body.maxTokens === undefined ? undefined : Number(body.maxTokens),
        maxWallMs: body.maxWallMs === undefined ? undefined : Number(body.maxWallMs),
      }),
    );
  },
);
