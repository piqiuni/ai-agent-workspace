import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { db as coreDb } from "../db/core.js";
import {
  backfillLegacyProvenance,
  listSessionProvenance,
  type SessionOrigin,
  type SessionSourceKind,
} from "../sessions/provenance.js";
import { collectRecapWindow, type RecapCollectorDeps } from "./collector.js";
import { formatLocalDateKey, validateCutoverHour, validateDateKey, validateTimeZone } from "./timeWindow.js";
import { normalizeRecapScope, RecapDomainError } from "./types.js";

export interface RecapPreviewRouterDeps extends RecapCollectorDeps {}

const VALID_ORIGINS = new Set<SessionOrigin>(["sovrel", "external", "recap_self"]);
const VALID_SOURCE_KINDS = new Set<SessionSourceKind>([
  "cli",
  "direct-model",
  "delegation",
  "schedule",
  "side_chat",
  "recap_self",
  "external",
]);

function userIdOf(req: Request): string {
  return (req as AuthenticatedRequest).user!.id;
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof RecapDomainError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(500).json({ error: "Recap preview request failed", code: "recap_internal_error" });
}

export function createRecapPreviewRouter(deps: RecapPreviewRouterDeps = {}): express.Router {
  const router = express.Router();
  router.use(requireUser);

  router.post("/collect/preview", async (req: Request, res: Response) => {
    try {
      const userId = userIdOf(req);
      const body = (req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? req.body
        : {}) as Record<string, unknown>;
      const timeZone = validateTimeZone(body.timeZone === undefined ? "UTC" : body.timeZone);
      const cutoverHour = validateCutoverHour(body.cutoverHour === undefined ? 0 : body.cutoverHour);
      const dateKey =
        body.dateKey === undefined || body.dateKey === null || body.dateKey === ""
          ? formatLocalDateKey(Date.now(), timeZone, cutoverHour)
          : validateDateKey(body.dateKey);
      const scope = normalizeRecapScope(body.scope);
      const preview = await collectRecapWindow(userId, dateKey, scope, timeZone, cutoverHour, deps);
      res.status(200).json(preview);
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/provenance", (req: Request, res: Response) => {
    try {
      const userId = userIdOf(req);
      const database = deps.database ?? coreDb;
      const shouldBackfill = req.query.backfill === "true" || req.query.backfill === "1";
      const backfill = shouldBackfill ? backfillLegacyProvenance(userId, database) : undefined;

      const originRaw = typeof req.query.origin === "string" ? req.query.origin.trim() : "";
      const sourceKindRaw = typeof req.query.sourceKind === "string" ? req.query.sourceKind.trim() : "";
      const providerRaw = typeof req.query.provider === "string" ? req.query.provider.trim() : "";
      const hostIdRaw = typeof req.query.hostId === "string" ? req.query.hostId.trim() : "";
      const limitRaw = typeof req.query.limit === "string" ? Number(req.query.limit) : 100;

      if (originRaw && !VALID_ORIGINS.has(originRaw as SessionOrigin)) {
        throw new RecapDomainError("validation_failed", "Invalid origin filter", 400);
      }
      if (sourceKindRaw && !VALID_SOURCE_KINDS.has(sourceKindRaw as SessionSourceKind)) {
        throw new RecapDomainError("validation_failed", "Invalid sourceKind filter", 400);
      }
      if (!Number.isFinite(limitRaw) || limitRaw < 1) {
        throw new RecapDomainError("validation_failed", "limit must be a positive integer", 400);
      }

      const records = listSessionProvenance(
        userId,
        {
          ...(originRaw ? { origin: originRaw as SessionOrigin } : {}),
          ...(sourceKindRaw ? { sourceKind: sourceKindRaw as SessionSourceKind } : {}),
          ...(providerRaw ? { provider: providerRaw } : {}),
          ...(hostIdRaw ? { hostId: hostIdRaw } : {}),
          limit: Math.min(Math.trunc(limitRaw), 500),
        },
        database,
      );
      res.status(200).json({ records, ...(backfill ? { backfill } : {}) });
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}
