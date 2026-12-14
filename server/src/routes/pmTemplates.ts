import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { confirmProjectTemplates, previewProjectTemplates } from "../pm/projectTemplates.js";
import { ProjectDefinitionError } from "../pm/projectDefinitionTypes.js";
import { sanitizePmErrorMessage } from "../pm/workspaceCoupling.js";

export function createPmTemplatesRouter() {
  const router = express.Router({ mergeParams: true });
  for (const action of ["preview", "confirm"] as const) {
    router.post(`/${action}`, requireUser, (req: Request, res: Response) => {
      try {
        const userId = (req as AuthenticatedRequest).user!.id;
        const projectId = String(req.params.id ?? "");
        const input = req.body ?? {};
        res.json(action === "preview"
          ? previewProjectTemplates(userId, projectId, input)
          : confirmProjectTemplates(userId, projectId, input, String(input.previewDigest ?? "")));
      } catch (error) {
        const status = error instanceof ProjectDefinitionError ? error.status : 500;
        res.status(status).json({
          code: error instanceof ProjectDefinitionError ? error.code : "internal_error",
          error: sanitizePmErrorMessage(error instanceof Error ? error.message : "Template operation failed"),
          details: error instanceof ProjectDefinitionError ? error.details : {},
        });
      }
    });
  }
  return router;
}
