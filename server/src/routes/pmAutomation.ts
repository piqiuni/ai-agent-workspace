import express from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { McpSkillsError } from "../mcpSkills/fsFence.js";
import { automationState, previewAutomationRun, saveAutomationRule } from "../pm/automation/service.js";

export function createPmAutomationRouter() {
  const router = express.Router({ mergeParams: true });
  router.use(requireUser);
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  router.get("/", (req: express.Request, res, next) => {
    try { res.json(automationState((req as AuthenticatedRequest).user!.id, String(req.params.id))); }
    catch (error) { next(error); }
  });
  router.post("/rules", (req: express.Request, res, next) => {
    try { res.json({ rule: saveAutomationRule((req as AuthenticatedRequest).user!.id, String(req.params.id), req.body) }); }
    catch (error) { next(error); }
  });
  router.post("/runs/:runId/preview", async (req: express.Request, res, next) => {
    try { res.json(await previewAutomationRun((req as AuthenticatedRequest).user!.id,
      String(req.params.id), String(req.params.runId))); }
    catch (error) { next(error); }
  });
  router.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error instanceof McpSkillsError ? error.status : 500).json({
      code: error instanceof McpSkillsError ? error.code : "internal_error",
      error: error instanceof McpSkillsError ? error.message : "Automation operation failed",
    });
  });
  return router;
}
