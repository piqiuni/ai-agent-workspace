import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { sanitizePmErrorMessage } from "../pm/workspaceCoupling.js";
import { collectContextSources, contextSourceDiagnostics } from "../pm/context/sources.js";
import { previewContextSelection, searchContext } from "../pm/context/search.js";
import { readContextOverlays, writeContextOverlay } from "../pm/context/overlays.js";
import { ContextError, type ContextMemoryScope } from "../pm/context/types.js";
import { getProjectDocumentIndex } from "../pm/documentIndexRegistry.js";

function identity(req: Request) {
  return { userId: (req as AuthenticatedRequest).user!.id, projectId: String(req.params.id ?? "") };
}

function failure(res: Response, error: unknown) {
  const typed = error as { status?: number; code?: string; message?: string };
  res.status(typed.status ?? 500).json({
    error: { code: typed.code ?? "internal_error", message: sanitizePmErrorMessage(typed.message ?? "Context operation failed") },
  });
}

export function createPmContextRouter() {
  const router = express.Router({ mergeParams: true });
  router.use(requireUser);
  router.get("/search", (req, res) => {
    try {
      const { userId, projectId } = identity(req);
      const query = typeof req.query.q === "string" ? req.query.q.slice(0, 500) : "";
      const sources = collectContextSources(userId, projectId);
      res.set("Cache-Control", "no-store").json({
        ...searchContext(projectId, sources, readContextOverlays(userId, projectId), query, req.query.includeDisabled === "true"),
        semantic: { available: false }, projectionOnly: true, diagnostics: {
          ...contextSourceDiagnostics(sources),
          index: getProjectDocumentIndex(userId, projectId).snapshot().diagnostics,
        },
      });
    } catch (error) { failure(res, error); }
  });
  router.post("/preview", (req, res) => {
    try {
      const { userId, projectId } = identity(req);
      const body = req.body as { refs?: unknown; budget?: unknown };
      if (!Array.isArray(body.refs) || body.refs.some(ref => typeof ref !== "string")) {
        throw new ContextError("Source references required", 400, "validation_failed");
      }
      const selection = previewContextSelection(userId, projectId,
        collectContextSources(userId, projectId), readContextOverlays(userId, projectId),
        body.refs, body.budget === undefined ? undefined : Number(body.budget));
      res.set("Cache-Control", "no-store").json({ selection });
    } catch (error) { failure(res, error); }
  });
  router.patch("/candidates", (req, res) => {
    try {
      const { userId, projectId } = identity(req);
      const body = req.body as Record<string, unknown>;
      const source = collectContextSources(userId, projectId).find(entry => entry.ref === body.sourceRef);
      const scopes: ContextMemoryScope[] = ["personal", "project", "task", "experience"];
      if (!source || source.digest !== body.sourceDigest) throw new ContextError("Source changed or unavailable");
      if (typeof body.disabled !== "boolean" || !scopes.includes(body.scope as ContextMemoryScope) ||
          !Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0 ||
          (body.correction !== null && (typeof body.correction !== "string" || body.correction.length > 2000))) {
        throw new ContextError("Invalid candidate metadata", 400, "validation_failed");
      }
      res.json({ overlay: writeContextOverlay(userId, projectId, {
        sourceRef: source.ref, sourceDigest: source.digest, disabled: body.disabled,
        scope: body.scope as ContextMemoryScope, correction: body.correction as string | null,
      }, Number(body.expectedRevision)) });
    } catch (error) { failure(res, error); }
  });
  router.post("/rebuild", (req, res) => {
    try {
      const { userId, projectId } = identity(req);
      res.json({ sources: collectContextSources(userId, projectId, true).length, sourceWrites: 0 });
    } catch (error) { failure(res, error); }
  });
  return router;
}
