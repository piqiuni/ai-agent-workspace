import express, { type Request, type Response } from "express";
import { requireUser } from "../auth.js";
import {
  deleteAgyAccount,
  listAgyAccounts,
  refreshAgyAccountQuotas,
  setAgyAccountTierOverride,
  snapshotCurrentAgyAccount,
  switchAgyAccount,
  type AgyAccountsOptions,
} from "../accounts/agyAccounts.js";
import {
  addCodexApiKeyAccount,
  deleteCodexAccount,
  listCodexAccounts,
  listCodexAccountsAsync,
  renameCodexAccount,
  snapshotCurrentCodexAccount,
  switchCodexAccount,
  type CodexAccountsOptions,
} from "../accounts/codexAccounts.js";
import {
  evaluateAutoSwitchOnce,
  getAutoSwitchView,
  updateAutoSwitchConfig,
  type AutoSwitchOptions,
} from "../accounts/autoSwitchDaemon.js";
import { ProviderAccountError, type ProviderAccountsSnapshot } from "../accounts/types.js";
import { responseAbortSignal } from "../httpAbort.js";

export interface ProviderAccountsRouterDeps {
  agyOptions?: AgyAccountsOptions;
  codexOptions?: CodexAccountsOptions;
  autoSwitchOptions?: AutoSwitchOptions;
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof ProviderAccountError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(500).json({
    error: (error as Error).message || "provider account operation failed",
    code: "internal_error",
  });
}

async function buildSnapshot(
  deps: ProviderAccountsRouterDeps,
  signal?: AbortSignal,
): Promise<ProviderAccountsSnapshot> {
  const autoOpts: AutoSwitchOptions = {
    ...deps.agyOptions,
    ...deps.autoSwitchOptions,
  };
  return {
    agy: listAgyAccounts(deps.agyOptions),
    codex: await listCodexAccountsAsync({ ...deps.codexOptions, signal }),
    autoSwitch: getAutoSwitchView(autoOpts),
  };
}

export function createProviderAccountsRouter(deps: ProviderAccountsRouterDeps = {}): express.Router {
  const router = express.Router();
  const autoOpts: AutoSwitchOptions = {
    ...deps.agyOptions,
    ...deps.autoSwitchOptions,
  };

  router.use(requireUser, (_req: Request, res: Response, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get("/", async (_req: Request, res: Response) => {
    const signal = responseAbortSignal(res);
    try {
      res.json(await buildSnapshot(deps, signal));
    } catch (error) {
      if (!signal.aborted) sendError(res, error);
    }
  });

  router.post("/agy/switch", async (req: Request, res: Response) => {
    const signal = responseAbortSignal(res);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const accountId = typeof body.accountId === "string" ? body.accountId : "";
    const restartRunning = Boolean(body.restartRunning);
    try {
      const result = await switchAgyAccount(accountId, {
        ...deps.agyOptions,
        restartRunning,
        signal,
      });
      if (signal.aborted) return;
      res.json({
        snapshot: await buildSnapshot(deps, signal),
        restarted: result.restarted,
        resumedCount: result.resumedCount,
        switchedToEmail: result.switchedTo.email,
      });
    } catch (error) {
      if (!signal.aborted) sendError(res, error);
    }
  });

  router.post("/agy/refresh", async (_req: Request, res: Response) => {
    const signal = responseAbortSignal(res);
    try {
      const refreshed = await refreshAgyAccountQuotas({
        ...deps.agyOptions,
        signal,
      });
      if (signal.aborted) return;
      res.json({
        refreshed: refreshed.refreshed,
        warning: refreshed.warning ?? null,
        snapshot: await buildSnapshot(deps, signal),
      });
    } catch (error) {
      if (!signal.aborted) sendError(res, error);
    }
  });

  router.post("/agy/snapshot-current", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const label = typeof body.label === "string" ? body.label : undefined;
    try {
      snapshotCurrentAgyAccount(label, deps.agyOptions);
      res.json({ snapshot: await buildSnapshot(deps, responseAbortSignal(res)) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.patch("/agy/:id", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(body, "subscriptionTier")) {
      sendError(
        res,
        new ProviderAccountError(
          400,
          "invalid_subscription_tier",
          "Missing subscriptionTier field (use string or null to reset)",
        ),
      );
      return;
    }
    try {
      setAgyAccountTierOverride(String(req.params.id), body.subscriptionTier, deps.agyOptions);
      res.json({ snapshot: await buildSnapshot(deps, responseAbortSignal(res)) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete("/agy/:id", async (req: Request, res: Response) => {
    const force = req.query.force === "1" || req.query.force === "true";
    try {
      deleteAgyAccount(String(req.params.id), { ...deps.agyOptions, force });
      res.json({ snapshot: await buildSnapshot(deps, responseAbortSignal(res)) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/codex/snapshot-current", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const label = typeof body.label === "string" ? body.label : undefined;
    try {
      snapshotCurrentCodexAccount(label, deps.codexOptions);
      res.json({ snapshot: await buildSnapshot(deps, responseAbortSignal(res)) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/codex/api-key", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const label = typeof body.label === "string" ? body.label : undefined;
    const apiKey = typeof body.apiKey === "string" ? body.apiKey : "";
    try {
      addCodexApiKeyAccount({ label, apiKey }, deps.codexOptions);
      res.json({ snapshot: await buildSnapshot(deps, responseAbortSignal(res)) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/codex/switch", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const accountId = typeof body.accountId === "string" ? body.accountId : "";
    try {
      const result = switchCodexAccount(accountId, deps.codexOptions);
      res.json({
        backedUpPrevious: result.backedUpPrevious,
        snapshot: await buildSnapshot(deps, responseAbortSignal(res)),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.patch("/codex/:id", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const label = typeof body.label === "string" ? body.label : "";
    try {
      renameCodexAccount(String(req.params.id), label, deps.codexOptions);
      res.json({ snapshot: await buildSnapshot(deps, responseAbortSignal(res)) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete("/codex/:id", async (req: Request, res: Response) => {
    const force = req.query.force === "1" || req.query.force === "true";
    try {
      deleteCodexAccount(String(req.params.id), { ...deps.codexOptions, force });
      res.json({ snapshot: await buildSnapshot(deps, responseAbortSignal(res)) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/auto-switch", (_req: Request, res: Response) => {
    try {
      res.json(getAutoSwitchView(autoOpts));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.put("/auto-switch", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      updateAutoSwitchConfig(
        {
          enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
          thresholdPercent:
            typeof body.thresholdPercent === "number" ? body.thresholdPercent : undefined,
          watchGroups: Array.isArray(body.watchGroups)
            ? (body.watchGroups as ("gemini" | "claude-gpt")[])
            : undefined,
          normalIntervalSec:
            typeof body.normalIntervalSec === "number" ? body.normalIntervalSec : undefined,
          lowIntervalSec:
            typeof body.lowIntervalSec === "number" ? body.lowIntervalSec : undefined,
          criticalIntervalSec:
            typeof body.criticalIntervalSec === "number" ? body.criticalIntervalSec : undefined,
          restartOnlyRunning:
            typeof body.restartOnlyRunning === "boolean" ? body.restartOnlyRunning : undefined,
          webhookUrl:
            body.webhookUrl === null || typeof body.webhookUrl === "string"
              ? body.webhookUrl
              : undefined,
          clearWebhook: body.clearWebhook === true,
        },
        autoOpts,
      );
      res.json({ snapshot: await buildSnapshot(deps, responseAbortSignal(res)) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/auto-switch/check-now", async (_req: Request, res: Response) => {
    const signal = responseAbortSignal(res);
    try {
      const result = await evaluateAutoSwitchOnce({
        ...autoOpts,
        refreshBeforeCheck: true,
        signal,
      });
      if (signal.aborted) return;
      res.json({
        switched: result.switched,
        reason: result.reason,
        switchedToEmail: result.switchedToEmail,
        snapshot: await buildSnapshot(deps, signal),
      });
    } catch (error) {
      if (!signal.aborted) sendError(res, error);
    }
  });

  return router;
}

export const providerAccountsRouter = createProviderAccountsRouter();
