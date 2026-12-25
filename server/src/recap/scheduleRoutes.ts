import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { backfillRecap, getBackfillableRecaps } from "./backfill.js";
import {
  getRecapSchedule,
  listRecapScheduleClaims,
  saveRecapSchedule,
  tickRecapScheduler,
} from "./scheduler.js";
import type { RecapServiceDeps } from "./service.js";
import { RecapDomainError } from "./types.js";

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof RecapDomainError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(500).json({ error: "Recap schedule request failed", code: "recap_schedule_error" });
}

export function createRecapScheduleRouter(deps: RecapServiceDeps = {}): express.Router {
  const router = express.Router();
  router.use(requireUser);

  router.get("/schedule", (req: Request, res: Response) => {
    try {
      const userId = userIdOf(req);
      const schedule = getRecapSchedule(userId, deps.database);
      const claims = listRecapScheduleClaims(userId, { limit: 20 }, deps.database);
      res.status(200).json({ schedule, claims });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.put("/schedule", (req: Request, res: Response) => {
    try {
      const nowMs = deps.now?.() ?? Date.now();
      const schedule = saveRecapSchedule(userIdOf(req), req.body, deps.database, nowMs);
      res.status(200).json({ schedule });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/schedule/tick", async (req: Request, res: Response) => {
    try {
      const userId = userIdOf(req);
      const nowMs = deps.now?.() ?? Date.now();
      const results = await tickRecapScheduler({
        userId,
        nowMs,
        database: deps.database,
        serviceDeps: deps,
      });
      const schedule = getRecapSchedule(userId, deps.database);
      res.status(200).json({ results, schedule });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/backfill/candidates", (req: Request, res: Response) => {
    try {
      const candidates = getBackfillableRecaps(userIdOf(req), {
        database: deps.database,
        checkHostOnline: deps.checkHostOnline,
      });
      res.status(200).json({ candidates });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/documents/:periodKind/:periodKey/backfill", async (req: Request, res: Response) => {
    try {
      const result = await backfillRecap(
        userIdOf(req),
        req.params.periodKind,
        req.params.periodKey,
        {
          database: deps.database,
          collectorDeps: deps.collectorDeps,
          executor: deps.executor,
          directModelExecutor: deps.directModelExecutor,
          modelChatInvoker: deps.modelChatInvoker,
          now: deps.now,
          checkHostOnline: deps.checkHostOnline,
        },
      );
      if (result.outcome === "unknown") {
        res.status(502).json({
          error: result.run.error ?? "Recap backfill outcome is unknown",
          code: "operation_outcome_unknown",
          ...result,
        });
        return;
      }
      res.status(200).json(result);
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}
