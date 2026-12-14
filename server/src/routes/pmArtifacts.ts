import express, { type Request, type Response, type Router } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { artifactPreview, artifactReceipt, listProjectArtifacts, recordArtifactAcceptance,
  registerArtifact } from "../pm/artifacts/service.js";
import { sanitizePmErrorMessage } from "../pm/workspaceCoupling.js";

export function createPmArtifactsRouter(): Router {
  const router = express.Router({ mergeParams: true });
  const handler = (action: (req: Request, res: Response, userId: string, projectId: string) => unknown) =>
    async (req: Request, res: Response) => {
      try {
        await action(req, res, (req as AuthenticatedRequest).user!.id, String(req.params.id ?? ""));
      } catch (error) {
        const known = error as { status?: number; code?: string };
        res.status(known.status && known.status >= 400 && known.status < 600 ? known.status : 500).json({
          error: { code: known.code ?? "internal_error",
            message: sanitizePmErrorMessage(error instanceof Error ? error.message : "Artifact operation failed") },
        });
      }
    };
  router.get("/artifacts", requireUser, handler((req, res, userId, projectId) => {
    const since = req.query.since === undefined ? 0 : Number(req.query.since);
    if (!Number.isSafeInteger(since) || since < 0) {
      res.status(400).json({ error: { code: "validation_failed", message: "Invalid artifact timestamp" } });
      return;
    }
    res.json(listProjectArtifacts(userId, projectId, { since,
      kind: typeof req.query.kind === "string" ? req.query.kind : undefined,
      artifactId: typeof req.query.artifactId === "string" ? req.query.artifactId : undefined }));
  }));
  router.post("/artifacts", requireUser, handler(async (req, res, userId, projectId) => {
    res.status(201).json({ version: await registerArtifact(userId, projectId, req.body) });
  }));
  router.get("/artifacts/operations/:operationId", requireUser, handler((req, res, userId, projectId) => {
    res.json({ operation: artifactReceipt(userId, projectId, String(req.query.kind ?? ""), String(req.params.operationId)) });
  }));
  router.get("/artifacts/versions/:versionId/preview", requireUser, handler((req, res, userId, projectId) => {
    res.json(artifactPreview(userId, projectId, String(req.params.versionId)));
  }));
  router.post("/artifacts/acceptance", requireUser, handler(async (req, res, userId, projectId) => {
    res.status(201).json({ event: await recordArtifactAcceptance(userId, projectId, req.body) });
  }));
  return router;
}
