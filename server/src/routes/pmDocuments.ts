import express, { type Request, type Response, type Router } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { McpSkillsError } from "../mcpSkills/fsFence.js";
import { MAX_DOCUMENT_BYTES } from "../pm/documentIndex.js";
import { acquireDocumentIndexLease, closeProjectDocumentIndex, getProjectDocumentIndex, releaseDocumentIndexLease } from "../pm/documentIndexRegistry.js";
import { ProjectDefinitionError } from "../pm/projectDefinitionTypes.js";
import { sanitizePmErrorMessage } from "../pm/workspaceCoupling.js";

/** Mount under /documents; all reads resolve the authenticated explicit definition source. */
export function createPmDocumentsRouter(): Router {
  const router = express.Router({ mergeParams: true });
  const owner = (req: Request) => ({
    userId: (req as AuthenticatedRequest).user!.id,
    projectId: String(req.params.id ?? ""),
  });
  const fail = (res: Response, error: unknown) => {
    const known = error instanceof McpSkillsError || error instanceof ProjectDefinitionError;
    res.status(known ? error.status : 500).json({
      error: {
        code: known ? error.code : "internal_error",
        message: sanitizePmErrorMessage(error instanceof Error ? error.message : "Document query failed"),
      },
    });
  };
  router.get("/index", requireUser, (req, res) => {
    try {
      const { userId, projectId } = owner(req);
      const since = req.query.since === undefined ? undefined : Number(req.query.since);
      if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) {
        throw new McpSkillsError("since must be a nonnegative revision", 400);
      }
      const index = getProjectDocumentIndex(userId, projectId);
      if (typeof req.query.lease === "string" && /^[A-Za-z0-9-]{1,80}$/.test(req.query.lease)) {
        acquireDocumentIndexLease(userId, projectId, req.query.lease);
      }
      if (req.query.refresh === "true") index.recover();
      res.json({ index: index.snapshot(since, typeof req.query.instanceId === "string" ? req.query.instanceId : undefined) });
    } catch (error) { fail(res, error); }
  });
  router.get("/content", requireUser, (req, res) => {
    try {
      const { userId, projectId } = owner(req);
      const index = getProjectDocumentIndex(userId, projectId);
      const document = index.read(String(req.query.path ?? ""));
      if (!document) throw new McpSkillsError("Document not found", 404);
      res.json({ document });
    } catch (error) { fail(res, error); }
  });
  router.post("/compare", requireUser, (req, res) => {
    try {
      const { userId, projectId } = owner(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (typeof body.path !== "string" || typeof body.draft !== "string" ||
          typeof body.expectedDigest !== "string" || Buffer.byteLength(body.draft) > MAX_DOCUMENT_BYTES) {
        throw new McpSkillsError("path, bounded draft and expectedDigest are required", 400);
      }
      const current = getProjectDocumentIndex(userId, projectId).read(body.path);
      res.json({
        path: body.path,
        draft: body.draft,
        current,
        externallyModified: current?.digest !== body.expectedDigest,
        deleted: current === null,
        draftPreserved: true,
        resolution: "explicit_reload_or_compare",
      });
    } catch (error) { fail(res, error); }
  });
  router.delete("/index", requireUser, (req, res) => {
    const { userId, projectId } = owner(req);
    if (typeof req.query.lease === "string") releaseDocumentIndexLease(userId, projectId, req.query.lease);
    else closeProjectDocumentIndex(userId, projectId);
    res.json({ closed: true });
  });
  return router;
}
