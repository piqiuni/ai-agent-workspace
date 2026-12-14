import crypto from "node:crypto";
import express, { type Request, type Response, type Router } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { PROVIDER_IDS, type ProviderId } from "../contracts.js";
import { archiveItem, associateRunSession, getRunHistory, itemArchive,
  listRunHistory, reconcileRun } from "../pm/runHistory.js";
import { PmRunError } from "../pm/pmRunTypes.js";
import { createAdapterForContext, resolveProjectPmContext, sanitizePmErrorMessage,
  type PmCouplingDeps } from "../pm/workspaceCoupling.js";

function operationId(req: Request): string {
  return req.header("Idempotency-Key") ||
    (typeof req.body?.operationId === "string" ? req.body.operationId : crypto.randomUUID());
}

export function handleRunError(res: Response, error: unknown, opId: string): void {
  const known = error as { status?: number; code?: string };
  res.status(known.status && known.status >= 400 && known.status < 600 ? known.status : 500).json({
    error: sanitizePmErrorMessage(error instanceof Error ? error.message : "Run operation failed"),
    code: known.code ?? "internal_error",
    operationId: error instanceof PmRunError ? error.operationId ?? opId : opId,
    details: error instanceof PmRunError ? error.details : {},
  });
}

export function createPmRunsRouter(deps: PmCouplingDeps = {}): Router {
  const router = express.Router({ mergeParams: true });
  const handler = (fn: (req: Request, res: Response, userId: string, projectId: string) => unknown) =>
    async (req: Request, res: Response) => {
      try {
        await fn(req, res, (req as AuthenticatedRequest).user!.id, String(req.params.id ?? ""));
      } catch (error) {
        handleRunError(res, error, operationId(req));
      }
    };
  router.get("/runs", requireUser, handler((req, res, userId, projectId) => {
    res.json({ runs: listRunHistory(userId, projectId,
      typeof req.query.ref === "string" ? req.query.ref : undefined) });
  }));
  router.get("/runs/:runId", requireUser, handler((req, res, userId, projectId) => {
    res.json(getRunHistory(userId, projectId, String(req.params.runId)));
  }));
  router.get("/items/:ref/runs", requireUser, handler((req, res, userId, projectId) => {
    res.json({ runs: listRunHistory(userId, projectId, String(req.params.ref)) });
  }));
  router.post("/runs/:runId/session", requireUser, handler((req, res, userId, projectId) => {
    const body = req.body ?? {};
    if (!PROVIDER_IDS.includes(body.provider) || typeof body.sessionId !== "string" ||
        !body.sessionId.trim() || body.sessionId.length > 1024 ||
        typeof body.taskWorkspaceId !== "string" || typeof body.hostId !== "string") {
      throw new PmRunError("Provider, session, Host and task workspace are required",
        400, "validation_failed");
    }
    const run = associateRunSession(userId, projectId, String(req.params.runId), {
      provider: body.provider as ProviderId, sessionId: body.sessionId.trim(),
      hostId: body.hostId, taskWorkspaceId: body.taskWorkspaceId,
    });
    res.json({ run });
  }));
  router.post("/runs/:runId/reconcile", requireUser, handler((req, res, userId, projectId) => {
    const turnId = typeof req.body?.turnId === "string" ? req.body.turnId : "";
    res.json({ run: reconcileRun(userId, projectId, String(req.params.runId), turnId) });
  }));
  router.get("/items/:ref/archive", requireUser, handler((req, res, userId, projectId) => {
    res.json({ archive: itemArchive(userId, projectId, String(req.params.ref)) });
  }));
  for (const archived of [true, false]) {
    router.post(`/items/:ref/archive${archived ? "" : "/restore"}`, requireUser,
      handler(async (req, res, userId, projectId) => {
        const ctx = resolveProjectPmContext(userId, projectId);
        const item = await createAdapterForContext(ctx, deps).getItem(String(req.params.ref));
        if (!item) throw new PmRunError("WorkItem not found", 404, "not_found");
        const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() || null : null;
        res.json(archiveItem(userId, projectId, item.ref, archived, reason));
      }));
  }
  return router;
}
