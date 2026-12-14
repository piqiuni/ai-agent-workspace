import express, { type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { McpSkillsError } from "../mcpSkills/fsFence.js";
import { ProjectDefinitionError } from "../pm/projectDefinitionTypes.js";
import { previewProjectReview, saveProjectReview, type ReviewDraftInput } from "../pm/reviews/service.js";
import { sanitizePmErrorMessage, type PmCouplingDeps } from "../pm/workspaceCoupling.js";

export function createPmReviewsRouter(deps: PmCouplingDeps = {}) {
  const router = express.Router({ mergeParams: true });
  const fail = (res: Response, error: unknown) => {
    const known = error instanceof McpSkillsError || error instanceof ProjectDefinitionError;
    res.status(known ? error.status : 500).json({
      error: sanitizePmErrorMessage(error instanceof Error ? error.message : "Review operation failed"),
      code: known ? error.code : "internal_error", details: {},
    });
  };
  router.post("/preview", requireUser, async (req, res) => {
    try {
      res.json(await previewProjectReview((req as AuthenticatedRequest).user!.id,
        String(req.params.id), req.body as ReviewDraftInput, deps));
    } catch (error) { fail(res, error); }
  });
  router.post("/save", requireUser, async (req, res) => {
    try {
      res.json(await saveProjectReview((req as AuthenticatedRequest).user!.id,
        String(req.params.id), req.body ?? {}, deps));
    } catch (error) { fail(res, error); }
  });
  return router;
}
