import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  buildUsageHosts,
  buildUsageOverview,
  buildUsageSessionDetail,
  buildUsageSessions,
  parseOptionalFilterText,
  parseOptionalProvider,
  parseUsageRange,
  parseUsageSort,
} from "../usage/aggregation.js";
import {
  cloneDefaultPricingCatalog,
  validateUsageUserSettings,
} from "../usage/pricing.js";
import {
  getUsageSettings,
  saveUsageSettingsAndRecalculate,
} from "../usage/store.js";
import { syncUsageForUser, type UsageSyncDeps } from "../usage/sync.js";
import { UsageApiError } from "../usage/types.js";

/**
 * ADR 0028 §3: Cross-host usage analytics, honest pricing, quota remaining,
 * and budget settings routes mounted at `/api/usage`.
 *
 * All 7 routes enforce `requireUser` + `Cache-Control: no-store` + strict
 * `req.user.id` tenant isolation. Mutating routes (`POST /sync`, `PUT /settings`)
 * are protected by the global `csrfProtection` middleware.
 */
export interface UsageRouterDeps {
  syncDeps?: UsageSyncDeps;
  now?: () => number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseBoundedIntQuery(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
  field: string,
): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw new UsageApiError(400, "invalid_request", `${field} must be an integer between ${min} and ${max}`);
  }
  const value = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new UsageApiError(400, "invalid_request", `${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseSyncBody(body: unknown): { hostIds?: string[] } {
  if (body === undefined || body === null) return {};
  if (!isPlainObject(body)) {
    throw new UsageApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  for (const key of Object.keys(body)) {
    if (key !== "hostIds") {
      throw new UsageApiError(400, "invalid_request", `Unknown field "${key}" in sync request`);
    }
  }
  if (body.hostIds === undefined) return {};
  if (
    !Array.isArray(body.hostIds) ||
    body.hostIds.length > 128 ||
    body.hostIds.some((id) => typeof id !== "string" || id.trim().length === 0 || id.length > 128)
  ) {
    throw new UsageApiError(
      400,
      "invalid_request",
      "hostIds must be an array of non-empty host ID strings",
    );
  }
  return { hostIds: body.hostIds.map((id) => id.trim()) };
}

function sendError(res: Response, error: unknown, fallbackMessage: string): void {
  if (error instanceof UsageApiError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(500).json({ error: fallbackMessage, code: "internal_error" });
}

export function createUsageRouter(deps: UsageRouterDeps = {}): express.Router {
  const router = express.Router();
  const clock = deps.now ?? Date.now;

  router.get("/overview", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as AuthenticatedRequest).user!;
    try {
      const range = parseUsageRange(req.query.range);
      const hostId = parseOptionalFilterText(req.query.hostId);
      const provider = parseOptionalProvider(req.query.provider);
      const model = parseOptionalFilterText(req.query.model);
      const overview = buildUsageOverview(
        user.id,
        { range, hostId, provider, model },
        clock(),
      );
      res.json(overview);
    } catch (error) {
      sendError(res, error, "Unable to load usage overview");
    }
  });

  router.get("/hosts", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as AuthenticatedRequest).user!;
    try {
      const range = parseUsageRange(req.query.range);
      res.json(buildUsageHosts(user.id, range, clock()));
    } catch (error) {
      sendError(res, error, "Unable to load host usage breakdown");
    }
  });

  router.get("/sessions", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as AuthenticatedRequest).user!;
    try {
      const range = parseUsageRange(req.query.range);
      const sort = parseUsageSort(req.query.sort);
      const hostId = parseOptionalFilterText(req.query.hostId);
      const provider = parseOptionalProvider(req.query.provider);
      const model = parseOptionalFilterText(req.query.model);
      const q = parseOptionalFilterText(req.query.q);
      const limit = parseBoundedIntQuery(req.query.limit, 50, 1, 200, "limit");
      const offset = parseBoundedIntQuery(req.query.offset, 0, 0, 100_000, "offset");
      const result = buildUsageSessions(
        user.id,
        { range, hostId, provider, model, q, sort, limit, offset },
        clock(),
      );
      res.json(result);
    } catch (error) {
      sendError(res, error, "Unable to load usage sessions");
    }
  });

  router.get("/session/:hostId/:sessionId", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as AuthenticatedRequest).user!;
    const hostId = String(req.params.hostId ?? "").trim();
    const sessionId = String(req.params.sessionId ?? "").trim();
    if (!hostId || !sessionId) {
      res.status(404).json({
        error: "Session usage not found",
        code: "usage_session_not_found",
      });
      return;
    }
    try {
      const detail = buildUsageSessionDetail(user.id, hostId, sessionId, clock());
      if (!detail) {
        res.status(404).json({
          error: "Session usage not found",
          code: "usage_session_not_found",
        });
        return;
      }
      res.json(detail);
    } catch (error) {
      sendError(res, error, "Unable to load session usage detail");
    }
  });

  router.post("/sync", requireUser, async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as AuthenticatedRequest).user!;
    try {
      const parsed = parseSyncBody(req.body);
      const syncDeps: UsageSyncDeps = {
        ...deps.syncDeps,
        ...(deps.now && !deps.syncDeps?.now ? { now: deps.now } : {}),
      };
      const result = await syncUsageForUser(user.id, parsed, syncDeps);
      res.json(result);
    } catch (error) {
      sendError(res, error, "Unable to synchronize usage data");
    }
  });

  router.get("/settings", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as AuthenticatedRequest).user!;
    try {
      const { settings, updatedAt } = getUsageSettings(user.id);
      res.json({
        settings,
        defaultPricing: cloneDefaultPricingCatalog(),
        updatedAt,
      });
    } catch (error) {
      sendError(res, error, "Unable to load usage settings");
    }
  });

  router.put("/settings", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as AuthenticatedRequest).user!;
    const validated = validateUsageUserSettings(req.body);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error, code: "invalid_settings" });
      return;
    }
    try {
      const saved = saveUsageSettingsAndRecalculate(user.id, validated.settings, clock());
      res.json({
        settings: saved.settings,
        defaultPricing: cloneDefaultPricingCatalog(),
        updatedAt: saved.updatedAt,
        recalculatedSessions: saved.recalculatedSessions,
      });
    } catch (error) {
      sendError(res, error, "Unable to save usage settings");
    }
  });

  return router;
}

export const usageRouter = createUsageRouter();
