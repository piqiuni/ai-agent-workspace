import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  buildUsageHosts,
  buildUsageOverviewAsync,
  buildUsageSessionDetail,
  buildUsageSessions,
  parseOptionalFilterText,
  parseOptionalProvider,
  parseUsageRange,
  parseUsageSort,
  parseUsageSortDir,
  parseUsageTimeZone,
} from "../usage/aggregation.js";
import { getSpeedSnapshot, subscribeSpeedEvents } from "../usage/speedTracker.js";
import {
  attachTrustedTpsMetrics,
  subscribeTrustedTpsMetrics,
  trustedTpsReceiptClock,
  type TrustedTpsReceiptClock,
} from "../usage/trustedTpsStore.js";
import {
  acquireSpeedAggregatorStream,
  touchSpeedAggregatorRest,
} from "../usage/liveHostSpeedAggregator.js";
import { registerDefaultLiveSpeedProviders } from "../usage/liveTurnSpeedSource.js";
import {
  cloneDefaultPricingCatalog,
  validateUsageUserSettings,
} from "../usage/pricing.js";
import {
  DEFAULT_REMOTE_PRICING_URL,
  fetchRemotePricingCatalog,
  getRemotePricingCache,
  recordRemotePricingError,
  saveRemotePricingCache,
  validateRemotePricingUrl,
  type RemotePricingFetchDeps,
} from "../usage/remotePricing.js";
import {
  getUsageSettings,
  listUnpricedModelsForUser,
  recalculateUsageLedgerForUser,
  saveUsageSettingsAndRecalculate,
} from "../usage/store.js";
import {
  settlePendingUsageNotifications,
  syncUsageForUser,
  type UsageSyncDeps,
} from "../usage/sync.js";
import { UsageApiError } from "../usage/types.js";
import { createSwrReadCache } from "../readCache.js";
import { trackSseStream } from "../runtimeMetrics.js";
import { responseAbortSignal } from "../httpAbort.js";

/**
 * ADR 0028 §3: Cross-host usage analytics, honest pricing, quota remaining,
 * online Sub2API/LiteLLM pricing sync, and budget settings routes mounted at `/api/usage`.
 *
 * All routes enforce `requireUser` + `Cache-Control: no-store` + strict
 * `req.user.id` tenant isolation. Mutating routes (`POST /sync`, `PUT /settings`,
 * `POST /pricing/refresh`) are protected by the global `csrfProtection` middleware.
 */
export interface UsageRouterDeps {
  syncDeps?: UsageSyncDeps;
  remotePricingDeps?: RemotePricingFetchDeps;
  now?: () => number;
  tpsClock?: TrustedTpsReceiptClock;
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

function parseSyncBody(body: unknown): { hostIds?: string[]; force?: boolean } {
  if (body === undefined || body === null) return {};
  if (!isPlainObject(body)) {
    throw new UsageApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  for (const key of Object.keys(body)) {
    if (key !== "hostIds" && key !== "force") {
      throw new UsageApiError(400, "invalid_request", `Unknown field "${key}" in sync request`);
    }
  }
  const result: { hostIds?: string[]; force?: boolean } = {};
  if (body.force !== undefined) {
    if (typeof body.force !== "boolean") {
      throw new UsageApiError(400, "invalid_request", "force must be a boolean");
    }
    result.force = body.force;
  }
  if (body.hostIds !== undefined) {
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
    result.hostIds = body.hostIds.map((id) => id.trim());
  }
  return result;
}

function parsePricingRefreshBody(body: unknown): { hasUrl: boolean; url: string | null } {
  if (body === undefined || body === null) return { hasUrl: false, url: null };
  if (!isPlainObject(body)) {
    throw new UsageApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  for (const key of Object.keys(body)) {
    if (key !== "url") {
      throw new UsageApiError(400, "invalid_request", `Unknown field "${key}" in pricing refresh request`);
    }
  }
  if (body.url === undefined) return { hasUrl: false, url: null };
  if (body.url === null || body.url === "") return { hasUrl: true, url: null };
  if (typeof body.url !== "string") {
    throw new UsageApiError(400, "invalid_pricing_url", "url must be a string or null");
  }
  const checked = validateRemotePricingUrl(body.url);
  if (!checked.ok) {
    throw new UsageApiError(400, "invalid_pricing_url", checked.error);
  }
  return { hasUrl: true, url: checked.url };
}

function sendError(res: Response, error: unknown, fallbackMessage: string): void {
  if (error instanceof UsageApiError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(500).json({ error: fallbackMessage, code: "internal_error" });
}

export function createUsageRouter(deps: UsageRouterDeps = {}): express.Router {
  registerDefaultLiveSpeedProviders();
  const router = express.Router();
  const clock = deps.now ?? Date.now;
  const tpsClock = deps.tpsClock ?? trustedTpsReceiptClock;
  const inFlightPricingByUser = new Map<string, Promise<Record<string, unknown>>>();
  const usageReadCache = createSwrReadCache<unknown>({
    id: "usageRead",
    maxEntries: 128,
    freshTtlMs: 8_000,
    staleTtlMs: 60_000,
    now: clock,
  });

  router.get("/speed", requireUser, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as AuthenticatedRequest).user!;
    if (!deps.now) touchSpeedAggregatorRest(user.id);
    res.json(attachTrustedTpsMetrics(
      user.id,
      getSpeedSnapshot(user.id, clock()),
      { clock: tpsClock },
    ));
  });

  router.get("/speed/stream", requireUser, (req: Request, res: Response) => {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const user = (req as AuthenticatedRequest).user!;
    const releaseSse = trackSseStream();
    const releaseAggregator = deps.now ? () => undefined : acquireSpeedAggregatorStream(user.id);
    let closed = false;
    let pushTimer: ReturnType<typeof setTimeout> | null = null;
    let decayTimer: ReturnType<typeof setTimeout> | null = null;
    const clearDecay = () => {
      if (decayTimer) {
        clearTimeout(decayTimer);
        decayTimer = null;
      }
    };
    const writeSnapshot = () => {
      if (closed || res.writableEnded) return;
      clearDecay();
      const snapshot = attachTrustedTpsMetrics(
        user.id,
        getSpeedSnapshot(user.id, clock()),
        { clock: tpsClock },
      );
      res.write(`event: speed\ndata: ${JSON.stringify(snapshot)}\n\n`);
      // While tokens were recently streaming or within the 60s decay window,
      // schedule a lightweight decay tick so TPS smoothly transitions back to idle.
      if ((snapshot.currentTps > 0 || snapshot.avgTps60s > 0) && !closed && !res.writableEnded) {
        const delayMs = snapshot.currentTps > 0 ? 2_000 : 5_000;
        decayTimer = setTimeout(() => {
          decayTimer = null;
          writeSnapshot();
        }, delayMs);
      }
    };

    writeSnapshot();
    const scheduleSnapshot = () => {
      if (closed || pushTimer) return;
      pushTimer = setTimeout(() => {
        pushTimer = null;
        writeSnapshot();
      }, 120);
    };
    const unsubscribe = subscribeSpeedEvents(user.id, scheduleSnapshot);
    const unsubscribeTrustedTps = subscribeTrustedTpsMetrics(
      user.id,
      scheduleSnapshot,
    );
    const keepalive = setInterval(() => {
      if (!closed && !res.writableEnded) res.write(": keepalive\n\n");
    }, 15_000);

    req.on("close", () => {
      closed = true;
      if (pushTimer) clearTimeout(pushTimer);
      clearDecay();
      clearInterval(keepalive);
      unsubscribe();
      unsubscribeTrustedTps();
      releaseAggregator();
      releaseSse();
      if (!res.writableEnded) res.end();
    });
  });

  router.get("/overview", requireUser, async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as AuthenticatedRequest).user!;
    try {
      await settlePendingUsageNotifications(user.id);
      const range = parseUsageRange(req.query.range);
      const hostId = parseOptionalFilterText(req.query.hostId);
      const provider = parseOptionalProvider(req.query.provider);
      const model = parseOptionalFilterText(req.query.model);
      const timezone = parseUsageTimeZone(req.query.tzOffsetMinutes, req.query.tzName);
      const bypass = req.query.fresh === "1" || req.query.fresh === "true";
      const key = `${user.id}:overview:${range}:${hostId ?? ""}:${provider ?? ""}:${model ?? ""}:${timezone.offsetMinutes}:${timezone.tzName ?? ""}`;
      const overview = await usageReadCache.read(
        key,
        () => buildUsageOverviewAsync(user.id, { range, hostId, provider, model, timezone }, clock()),
        { bypass },
      );
      res.json(overview);
    } catch (error) {
      sendError(res, error, "Unable to load usage overview");
    }
  });

  router.get("/hosts", requireUser, async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as AuthenticatedRequest).user!;
    try {
      await settlePendingUsageNotifications(user.id);
      const range = parseUsageRange(req.query.range);
      const timezone = parseUsageTimeZone(req.query.tzOffsetMinutes, req.query.tzName);
      const bypass = req.query.fresh === "1" || req.query.fresh === "true";
      const key = `${user.id}:hosts:${range}:${timezone.offsetMinutes}:${timezone.tzName ?? ""}`;
      res.json(
        await usageReadCache.read(
          key,
          async () => buildUsageHosts(user.id, range, clock(), timezone),
          { bypass },
        ),
      );
    } catch (error) {
      sendError(res, error, "Unable to load host usage breakdown");
    }
  });

  router.get("/sessions", requireUser, async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as AuthenticatedRequest).user!;
    try {
      await settlePendingUsageNotifications(user.id);
      const range = parseUsageRange(req.query.range);
      const sort = parseUsageSort(req.query.sort);
      const sortDir = parseUsageSortDir(req.query.sortDir);
      const hostId = parseOptionalFilterText(req.query.hostId);
      const provider = parseOptionalProvider(req.query.provider);
      const model = parseOptionalFilterText(req.query.model);
      const q = parseOptionalFilterText(req.query.q);
      const limit = parseBoundedIntQuery(req.query.limit, 50, 1, 200, "limit");
      const offset = parseBoundedIntQuery(req.query.offset, 0, 0, 100_000, "offset");
      const timezone = parseUsageTimeZone(req.query.tzOffsetMinutes, req.query.tzName);
      const bypass = req.query.fresh === "1" || req.query.fresh === "true";
      const key = `${user.id}:sessions:${range}:${hostId ?? ""}:${provider ?? ""}:${model ?? ""}:${q ?? ""}:${sort}:${sortDir}:${limit}:${offset}:${timezone.offsetMinutes}:${timezone.tzName ?? ""}`;
      const result = await usageReadCache.read(
        key,
        async () =>
          buildUsageSessions(
            user.id,
            { range, hostId, provider, model, q, sort, sortDir, limit, offset, timezone },
            clock(),
          ),
        { bypass },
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
    const signal = responseAbortSignal(res);
    try {
      const parsed = parseSyncBody(req.body);
      const syncDeps: UsageSyncDeps = {
        ...deps.syncDeps,
        ...(deps.now && !deps.syncDeps?.now ? { now: deps.now } : {}),
      };
      const result = await syncUsageForUser(
        user.id,
        { ...parsed, signal },
        syncDeps,
      );
      usageReadCache.invalidatePrefix(`${user.id}:`);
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
      const { meta: remotePricing } = getRemotePricingCache(user.id, settings.remotePricingUrl);
      res.json({
        settings,
        defaultPricing: cloneDefaultPricingCatalog(),
        remotePricing,
        unpricedModels: listUnpricedModelsForUser(user.id),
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
      usageReadCache.invalidatePrefix(`${user.id}:`);
      const { meta: remotePricing } = getRemotePricingCache(user.id, saved.settings.remotePricingUrl);
      res.json({
        settings: saved.settings,
        defaultPricing: cloneDefaultPricingCatalog(),
        remotePricing,
        unpricedModels: listUnpricedModelsForUser(user.id),
        updatedAt: saved.updatedAt,
        recalculatedSessions: saved.recalculatedSessions,
      });
    } catch (error) {
      sendError(res, error, "Unable to save usage settings");
    }
  });

  router.post("/pricing/refresh", requireUser, async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const user = (req as AuthenticatedRequest).user!;
    try {
      const body = parsePricingRefreshBody(req.body);
      const now = clock();
      const current = getUsageSettings(user.id);
      let activeSettings = current.settings;
      let activeUpdatedAt = current.updatedAt;

      const targetUrl = body.hasUrl
        ? body.url ?? DEFAULT_REMOTE_PRICING_URL
        : activeSettings.remotePricingUrl ?? DEFAULT_REMOTE_PRICING_URL;

      if (body.hasUrl && body.url !== activeSettings.remotePricingUrl) {
        const nextSettings = {
          ...activeSettings,
          remotePricingUrl: body.url === DEFAULT_REMOTE_PRICING_URL ? null : body.url,
        };
        const saved = saveUsageSettingsAndRecalculate(user.id, nextSettings, now);
        activeSettings = saved.settings;
        activeUpdatedAt = saved.updatedAt;
      }

      const runRefresh = async (): Promise<Record<string, unknown>> => {
        const fetchDeps: RemotePricingFetchDeps = {
          ...deps.remotePricingDeps,
          ...(deps.now && !deps.remotePricingDeps?.now ? { now: deps.now } : {}),
        };
        const fetched = await fetchRemotePricingCatalog(targetUrl, fetchDeps);

        if (!fetched.ok) {
          recordRemotePricingError(user.id, fetched.error);
          const { meta } = getRemotePricingCache(user.id, activeSettings.remotePricingUrl);
          return {
            refreshed: false,
            fallbackUsed: true,
            error: fetched.error,
            recalculatedSessions: 0,
            settings: activeSettings,
            defaultPricing: cloneDefaultPricingCatalog(),
            remotePricing: { ...meta, sourceUrl: targetUrl, lastError: fetched.error },
            unpricedModels: listUnpricedModelsForUser(user.id),
            updatedAt: activeUpdatedAt,
          };
        }

        const remotePricing = saveRemotePricingCache(user.id, fetched.sourceUrl, fetched.prices, now);
        const recalculatedSessions = recalculateUsageLedgerForUser(user.id, now);
        usageReadCache.invalidatePrefix(`${user.id}:`);
        return {
          refreshed: true,
          fallbackUsed: false,
          error: null,
          recalculatedSessions,
          settings: activeSettings,
          defaultPricing: cloneDefaultPricingCatalog(),
          remotePricing,
          unpricedModels: listUnpricedModelsForUser(user.id),
          updatedAt: activeUpdatedAt,
        };
      };

      const existing = !body.hasUrl ? inFlightPricingByUser.get(user.id) : undefined;
      if (existing) {
        res.json(await existing);
        return;
      }
      const task = runRefresh().finally(() => {
        if (inFlightPricingByUser.get(user.id) === task) {
          inFlightPricingByUser.delete(user.id);
        }
      });
      inFlightPricingByUser.set(user.id, task);
      res.json(await task);
    } catch (error) {
      sendError(res, error, "Unable to refresh remote model pricing");
    }
  });

  return router;
}

export const usageRouter = createUsageRouter();
