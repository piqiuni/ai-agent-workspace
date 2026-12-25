import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { createRecapMirrorRouter } from "./mirrorRoutes.js";
import { createRecapPreviewRouter } from "./previewRouter.js";
import {
  generateRollupRecap,
  inspectMissingChildPeriods,
  validateMissingStrategy,
  validateRollupPeriodKind,
} from "./rollup.js";
import { createRecapScheduleRouter } from "./scheduleRoutes.js";
import {
  generateDailyRecap,
  getRecapDocumentView,
  getRecapSettingsView,
  listRecapDocumentViews,
  listRecapRevisionViews,
  listRecapRunViews,
  saveRecapSettingsView,
  updateRecapNotesWithMirror,
  type RecapServiceDeps,
} from "./service.js";
import { RecapDomainError } from "./types.js";

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function bodyOf(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {};
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof RecapDomainError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(500).json({ error: "Recap request failed", code: "recap_internal_error" });
}

export function createRecapRouter(deps: RecapServiceDeps = {}): express.Router {
  const router = express.Router();
  router.use(requireUser);

  router.use("/", createRecapPreviewRouter(deps.collectorDeps));
  router.use("/", createRecapMirrorRouter({ database: deps.database, now: deps.now }));
  router.use("/", createRecapScheduleRouter(deps));

  router.get("/settings", (req: Request, res: Response) => {
    try {
      res.status(200).json({ settings: getRecapSettingsView(userIdOf(req), deps) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.put("/settings", (req: Request, res: Response) => {
    try {
      const settings = saveRecapSettingsView(userIdOf(req), req.body, deps);
      res.status(200).json({ settings });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/documents", (req: Request, res: Response) => {
    try {
      const periodKind = typeof req.query.periodKind === "string" ? req.query.periodKind : undefined;
      const limitRaw = typeof req.query.limit === "string" ? Number(req.query.limit) : undefined;
      if (limitRaw !== undefined && (!Number.isFinite(limitRaw) || limitRaw < 1)) {
        throw new RecapDomainError("validation_failed", "limit must be a positive integer", 400);
      }
      const documents = listRecapDocumentViews(
        userIdOf(req),
        { ...(periodKind ? { periodKind } : {}), ...(limitRaw ? { limit: limitRaw } : {}) },
        deps,
      );
      res.status(200).json({ documents });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/documents/:periodKind/:periodKey", (req: Request, res: Response) => {
    try {
      const document = getRecapDocumentView(
        userIdOf(req),
        req.params.periodKind,
        req.params.periodKey,
        deps,
      );
      res.status(200).json({ document });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.put("/documents/:periodKind/:periodKey/notes", (req: Request, res: Response) => {
    try {
      const body = bodyOf(req);
      const result = updateRecapNotesWithMirror(
        userIdOf(req),
        req.params.periodKind,
        req.params.periodKey,
        body.notesMarkdown,
        deps,
      );
      res.status(200).json({
        document: result.document,
        ...(result.mirrorStatus ? { mirrorStatus: result.mirrorStatus } : {}),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/documents/:periodKind/:periodKey/revisions", (req: Request, res: Response) => {
    try {
      const limitRaw = typeof req.query.limit === "string" ? Number(req.query.limit) : 30;
      if (!Number.isFinite(limitRaw) || limitRaw < 1) {
        throw new RecapDomainError("validation_failed", "limit must be a positive integer", 400);
      }
      const revisions = listRecapRevisionViews(
        userIdOf(req),
        req.params.periodKind,
        req.params.periodKey,
        limitRaw,
        deps,
      );
      res.status(200).json({ revisions });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/rollups/:periodKind/:periodKey/gaps", (req: Request, res: Response) => {
    try {
      const gaps = inspectMissingChildPeriods(
        userIdOf(req),
        req.params.periodKind,
        req.params.periodKey,
        deps,
      );
      res.status(200).json({ gaps });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/generate", async (req: Request, res: Response) => {
    try {
      const body = bodyOf(req);
      const periodKind = body.periodKind === undefined ? "daily" : String(body.periodKind).trim();
      if (periodKind === "daily") {
        const result = await generateDailyRecap(
          userIdOf(req),
          body.periodKey,
          { overrides: body.overrides },
          deps,
        );
        if (result.outcome === "unknown") {
          res.status(502).json({
            error: result.run.error ?? "Recap generation outcome is unknown",
            code: "operation_outcome_unknown",
            outcome: "unknown",
            run: result.run,
            document: result.document,
          });
          return;
        }
        res.status(200).json({
          outcome: result.outcome,
          run: result.run,
          document: result.document,
          ...(result.mirrorStatus ? { mirrorStatus: result.mirrorStatus } : {}),
        });
        return;
      }

      const rollupKind = validateRollupPeriodKind(periodKind);
      const missingStrategy = validateMissingStrategy(body.missingStrategy);
      const result = await generateRollupRecap(
        userIdOf(req),
        rollupKind,
        body.periodKey,
        { missingStrategy, overrides: body.overrides },
        deps,
      );
      if (result.outcome === "unknown") {
        res.status(502).json({
          error: result.run.error ?? "Recap rollup outcome is unknown",
          code: "operation_outcome_unknown",
          outcome: "unknown",
          run: result.run,
          document: result.document,
          gaps: result.gaps,
          backfilledChildren: result.backfilledChildren,
        });
        return;
      }
      res.status(200).json({
        outcome: result.outcome,
        run: result.run,
        document: result.document,
        gaps: result.gaps,
        backfilledChildren: result.backfilledChildren,
        ...(result.mirrorStatus ? { mirrorStatus: result.mirrorStatus } : {}),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/runs", (req: Request, res: Response) => {
    try {
      const periodKey = typeof req.query.periodKey === "string" ? req.query.periodKey.trim() : undefined;
      const limitRaw = typeof req.query.limit === "string" ? Number(req.query.limit) : undefined;
      if (limitRaw !== undefined && (!Number.isFinite(limitRaw) || limitRaw < 1)) {
        throw new RecapDomainError("validation_failed", "limit must be a positive integer", 400);
      }
      const runs = listRecapRunViews(
        userIdOf(req),
        { ...(periodKey ? { periodKey } : {}), ...(limitRaw ? { limit: limitRaw } : {}) },
        deps,
      );
      res.status(200).json({ runs });
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}
