import express, { type Router } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { getProjectMilestones } from "../pm/milestones/service.js";
import { sanitizePmErrorMessage } from "../pm/workspaceCoupling.js";

export function createPmMilestonesRouter(): Router {
  const router = express.Router({ mergeParams: true });
  router.get("/milestones", requireUser, async (req, res) => {
    try {
      const timeZone = typeof req.query.timeZone === "string" ? req.query.timeZone : "UTC";
      try { new Intl.DateTimeFormat("en", { timeZone }); }
      catch {
        res.status(400).json({ error: { code: "validation_failed", message: "Invalid time zone" } });
        return;
      }
      res.json(await getProjectMilestones((req as AuthenticatedRequest).user!.id,
        String(req.params.id ?? ""), { timeZone }));
    } catch (error) {
      const known = error as { status?: number; code?: string };
      res.status(known.status && known.status >= 400 && known.status < 600 ? known.status : 500).json({
        error: { code: known.code ?? "internal_error",
          message: sanitizePmErrorMessage(error instanceof Error ? error.message : "Planning read failed") },
      });
    }
  });
  return router;
}
