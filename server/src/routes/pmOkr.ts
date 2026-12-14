import express, { type Router } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { McpSkillsError } from "../mcpSkills/fsFence.js";
import { validateEvidence } from "../pm/okr/evidence.js";
import { appendProjectOkrEvidence, getProjectOkr } from "../pm/okr/service.js";
import { sanitizePmErrorMessage } from "../pm/workspaceCoupling.js";

export function createPmOkrRouter(): Router {
  const router = express.Router({ mergeParams: true });
  router.use(requireUser);
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  router.get("/okr", (req, res, next) => {
    try {
      res.json(getProjectOkr((req as AuthenticatedRequest).user!.id, String((req.params as Record<string, string>).id)));
    } catch (error) { next(error); }
  });
  router.post("/okr/evidence", (req, res, next) => {
    try {
      const body = req.body ?? {};
      if (typeof body.path !== "string" || typeof body.expectedDigest !== "string"
        || !body.path || !body.expectedDigest) {
        throw new McpSkillsError("Document path and revision required", 400, "validation_failed");
      }
      let event;
      try { event = validateEvidence(body.event); }
      catch { throw new McpSkillsError("Invalid OKR evidence", 400, "validation_failed"); }
      res.json(appendProjectOkrEvidence((req as AuthenticatedRequest).user!.id, String((req.params as Record<string, string>).id),
        { path: body.path, expectedDigest: body.expectedDigest, event }));
    } catch (error) { next(error); }
  });
  router.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const known = error as { status?: number; code?: string };
    res.status(known.status && known.status >= 400 && known.status < 600 ? known.status : 500).json({
      error: sanitizePmErrorMessage(error instanceof Error ? error.message : "OKR operation failed"),
      code: known.code ?? "internal_error",
    });
  });
  return router;
}
