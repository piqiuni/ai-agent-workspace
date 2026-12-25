import express, { type Request, type Response } from "express";
import type { DatabaseSync } from "node:sqlite";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { db as coreDb } from "../db/core.js";
import {
  listSafeDirectModelEndpoints,
  validateDirectModelExecutorConfig,
} from "./directModelExecutor.js";
import {
  ensureRecapMirrorSchema,
  getRecapMirrorConfig,
  isMirrorablePeriodKind,
  saveRecapMirrorConfig,
  syncAllRecapsToMirror,
  validateMirrorRoot,
  type MirrorDocumentInput,
} from "./mirror.js";
import { listRecapDocuments, type RecapDirectModelSettings } from "./store.js";
import { RecapDomainError } from "./types.js";

export interface RecapMirrorRouterDeps {
  database?: DatabaseSync;
  now?: () => number;
}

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
  res.status(500).json({ error: "Recap mirror request failed", code: "recap_mirror_internal_error" });
}

function asDirectModelConfig(raw: Record<string, unknown>): RecapDirectModelSettings {
  const strOrNull = (val: unknown): string | null =>
    typeof val === "string" && val.trim() ? val.trim() : null;
  return {
    endpointId: strOrNull(raw.endpointId),
    microEndpointId: strOrNull(raw.microEndpointId),
    microModel: strOrNull(raw.microModel),
    synthesisEndpointId: strOrNull(raw.synthesisEndpointId),
    synthesisModel: strOrNull(raw.synthesisModel),
  };
}

export function createRecapMirrorRouter(deps: RecapMirrorRouterDeps = {}): express.Router {
  const router = express.Router();
  const database = deps.database ?? coreDb;
  ensureRecapMirrorSchema(database);
  router.use(requireUser);

  router.get("/mirror/config", (req: Request, res: Response) => {
    try {
      res.status(200).json({ config: getRecapMirrorConfig(userIdOf(req), database) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.put("/mirror/config", (req: Request, res: Response) => {
    try {
      const now = deps.now?.() ?? Date.now();
      const saved = saveRecapMirrorConfig(userIdOf(req), req.body, database, now);
      res.status(200).json(saved);
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/mirror/config/validate", (req: Request, res: Response) => {
    try {
      const body = bodyOf(req);
      const validation = validateMirrorRoot(body.rootDir);
      if (!validation.valid) {
        res.status(400).json(validation);
        return;
      }
      res.status(200).json(validation);
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/mirror/sync-all", async (req: Request, res: Response) => {
    try {
      const userId = userIdOf(req);
      const config = getRecapMirrorConfig(userId, database);
      const body = bodyOf(req);
      const targetRoot =
        typeof body.rootDir === "string" && body.rootDir.trim()
          ? body.rootDir.trim()
          : config.rootDir;
      if (!targetRoot) {
        throw new RecapDomainError(
          "mirror_not_configured",
          "Configure a local Markdown mirror root directory before syncing",
          400,
        );
      }
      const summary = await syncAllRecapsToMirror(userId, targetRoot, (uid) => {
        const docs = listRecapDocuments(uid, { limit: 365 }, database);
        const mirrorable: MirrorDocumentInput[] = [];
        for (const doc of docs) {
          if (!isMirrorablePeriodKind(doc.periodKind)) continue;
          mirrorable.push({
            periodKind: doc.periodKind,
            periodKey: doc.periodKey,
            fullMarkdown: doc.fullMarkdown,
            generatedMarkdown: doc.generatedMarkdown,
            notesMarkdown: doc.notesMarkdown,
          });
        }
        return mirrorable;
      });
      res.status(200).json(summary);
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/executors/models", (req: Request, res: Response) => {
    try {
      const endpoints = listSafeDirectModelEndpoints(userIdOf(req), database);
      res.status(200).json({ endpoints });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/executors/direct-model/validate", (req: Request, res: Response) => {
    try {
      const config = asDirectModelConfig(bodyOf(req));
      const result = validateDirectModelExecutorConfig(userIdOf(req), config, { database });
      res.status(200).json(result);
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}
