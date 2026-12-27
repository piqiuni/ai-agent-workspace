import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { db } from "../db/core.js";
import { ensureModelGatewaySchema } from "../db/modelGatewaySchema.js";
import { SqliteModelEndpointRepository } from "../db/modelGatewayRepository.js";
import { createModelEndpointService } from "../modelGateway/service.js";
import type { ModelAuthMode, ModelNetworkClass, ModelProtocol } from "../modelGateway/types.js";
import { listRelayQuotas, updateRelayQuotaMonitor } from "../usage/relayQuota.js";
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
  addCodexRelayAccount,
  deleteCodexAccount,
  listCodexAccountsAsync,
  markCodexAccountSynced,
  renameCodexAccount,
  snapshotCurrentCodexAccount,
  switchCodexAccount,
  type CodexAccountsOptions,
  type ExtendedCodexAccountsOverview,
} from "../accounts/codexAccounts.js";
import {
  addClaudeRelayAccount,
  deleteClaudeAccount,
  listClaudeAccounts,
  markClaudeAccountSynced,
  renameClaudeAccount,
  snapshotCurrentClaudeAccount,
  switchClaudeAccount,
  type ClaudeAccountsOptions,
  type ClaudeAccountsOverview,
  type ClaudeAuthEnvField,
} from "../accounts/claudeAccounts.js";
import {
  evaluateAutoSwitchOnce,
  getAutoSwitchView,
  updateAutoSwitchConfig,
  type AutoSwitchOptions,
} from "../accounts/autoSwitchDaemon.js";
import { ProviderAccountError, type ProviderAccountsSnapshot } from "../accounts/types.js";
import { responseAbortSignal } from "../httpAbort.js";

export interface ExtendedProviderAccountsSnapshot extends Omit<ProviderAccountsSnapshot, "codex"> {
  codex: ExtendedCodexAccountsOverview;
  claude: ClaudeAccountsOverview;
}

export interface ProviderAccountsRouterDeps {
  agyOptions?: AgyAccountsOptions;
  codexOptions?: CodexAccountsOptions;
  claudeOptions?: ClaudeAccountsOptions;
  autoSwitchOptions?: AutoSwitchOptions;
}

function classifyNetworkClass(baseUrl: string): ModelNetworkClass {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol === "https:") return "public-https";
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") return "loopback";
    return "owner-private";
  } catch {
    return "public-https";
  }
}

function syncRelayIntegrations(
  userId: string,
  input: {
    label: string;
    baseUrl: string;
    apiKey: string;
    protocol: ModelProtocol;
    authMode: ModelAuthMode;
    defaultModel?: string | null;
    syncModelGateway: boolean;
    syncRelayQuota: boolean;
  },
): { modelGateway: boolean; relayQuota: boolean; warnings: string[] } {
  let modelGateway = false;
  let relayQuota = false;
  const warnings: string[] = [];

  if (input.syncModelGateway) {
    try {
      ensureModelGatewaySchema(db);
      const service = createModelEndpointService({
        repository: new SqliteModelEndpointRepository(db),
      });
      const existing = service
        .listEndpoints(userId, { limit: 200 })
        .find((ep) => ep.baseUrl === input.baseUrl && ep.protocol === input.protocol);
      if (existing) {
        service.setCredential(userId, existing.id, {
          credential: input.apiKey,
          expectedCredentialRevision: existing.credentialRevision,
        });
      } else {
        service.createEndpoint(userId, {
          displayName: input.label.slice(0, 80),
          protocol: input.protocol,
          baseUrl: input.baseUrl,
          networkClass: classifyNetworkClass(input.baseUrl),
          authMode: input.authMode,
          enabled: true,
          credential: input.apiKey,
          models: input.defaultModel
            ? [{ modelId: input.defaultModel, source: "manual" }]
            : [],
        });
      }
      modelGateway = true;
    } catch (error) {
      warnings.push(`modelGateway: ${(error as Error).message || "sync failed"}`);
    }
  }

  if (input.syncRelayQuota) {
    try {
      const normalized = input.baseUrl.endsWith("/") ? input.baseUrl : `${input.baseUrl}/`;
      const existing = listRelayQuotas(userId).monitors.find(
        (m) => m.baseUrl === input.baseUrl || m.baseUrl === normalized,
      );
      updateRelayQuotaMonitor(userId, {
        ...(existing ? { id: existing.id } : {}),
        name: input.label.slice(0, 80),
        adapter: "sub2api",
        baseUrl: input.baseUrl,
        refreshIntervalSec: existing?.refreshIntervalSec ?? 300,
        enabled: true,
        apiKey: input.apiKey,
      });
      relayQuota = true;
    } catch (error) {
      warnings.push(`relayQuota: ${(error as Error).message || "sync failed"}`);
    }
  }

  return { modelGateway, relayQuota, warnings };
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
): Promise<ExtendedProviderAccountsSnapshot> {
  const autoOpts: AutoSwitchOptions = {
    ...deps.agyOptions,
    ...deps.autoSwitchOptions,
  };
  return {
    agy: listAgyAccounts(deps.agyOptions),
    codex: await listCodexAccountsAsync({ ...deps.codexOptions, signal }),
    claude: listClaudeAccounts(deps.claudeOptions),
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

  router.post("/codex/relay", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const userId = (req as AuthenticatedRequest).user!.id;
    const label = typeof body.label === "string" ? body.label : undefined;
    const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl : "";
    const apiKey = typeof body.apiKey === "string" ? body.apiKey : "";
    const wireApi = body.wireApi === "chat" ? "chat" : "responses";
    const defaultModel = typeof body.defaultModel === "string" ? body.defaultModel : null;
    const syncModelGateway = body.syncModelGateway === true;
    const syncRelayQuota = body.syncRelayQuota === true;
    try {
      const saved = addCodexRelayAccount(
        { label, baseUrl, apiKey, wireApi, defaultModel, syncModelGateway: false, syncRelayQuota: false },
        deps.codexOptions,
      );
      const sync = syncRelayIntegrations(userId, {
        label: label?.trim() || saved.overview.accounts.find((a) => a.id === saved.accountId)?.label || "Codex Relay",
        baseUrl: saved.overview.accounts.find((a) => a.id === saved.accountId)?.relay?.baseUrl ?? baseUrl,
        apiKey,
        protocol: wireApi === "chat" ? "openai-compatible-chat" : "openai-responses",
        authMode: "bearer",
        defaultModel,
        syncModelGateway,
        syncRelayQuota,
      });
      if (sync.modelGateway || sync.relayQuota) {
        markCodexAccountSynced(
          saved.accountId,
          { modelGateway: sync.modelGateway, relayQuota: sync.relayQuota },
          deps.codexOptions,
        );
      }
      res.json({
        snapshot: await buildSnapshot(deps, responseAbortSignal(res)),
        syncWarnings: sync.warnings,
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/claude/snapshot-current", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const label = typeof body.label === "string" ? body.label : undefined;
    try {
      snapshotCurrentClaudeAccount(label, deps.claudeOptions);
      res.json({ snapshot: await buildSnapshot(deps, responseAbortSignal(res)) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/claude/relay", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const userId = (req as AuthenticatedRequest).user!.id;
    const label = typeof body.label === "string" ? body.label : undefined;
    const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl : "";
    const apiKey = typeof body.apiKey === "string" ? body.apiKey : "";
    const authField: ClaudeAuthEnvField =
      body.authField === "ANTHROPIC_API_KEY" ? "ANTHROPIC_API_KEY" : "ANTHROPIC_AUTH_TOKEN";
    const defaultModel = typeof body.defaultModel === "string" ? body.defaultModel : null;
    const syncModelGateway = body.syncModelGateway === true;
    const syncRelayQuota = body.syncRelayQuota === true;
    try {
      const saved = addClaudeRelayAccount(
        { label, baseUrl, apiKey, authField, defaultModel, syncModelGateway: false, syncRelayQuota: false },
        deps.claudeOptions,
      );
      const sync = syncRelayIntegrations(userId, {
        label: label?.trim() || saved.overview.accounts.find((a) => a.id === saved.accountId)?.label || "Claude Relay",
        baseUrl: saved.overview.accounts.find((a) => a.id === saved.accountId)?.relay?.baseUrl ?? baseUrl,
        apiKey,
        protocol: "anthropic-messages",
        authMode: authField === "ANTHROPIC_API_KEY" ? "anthropic-api-key" : "bearer",
        defaultModel,
        syncModelGateway,
        syncRelayQuota,
      });
      if (sync.modelGateway || sync.relayQuota) {
        markClaudeAccountSynced(
          saved.accountId,
          { modelGateway: sync.modelGateway, relayQuota: sync.relayQuota },
          deps.claudeOptions,
        );
      }
      res.json({
        snapshot: await buildSnapshot(deps, responseAbortSignal(res)),
        syncWarnings: sync.warnings,
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/claude/switch", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const accountId = typeof body.accountId === "string" ? body.accountId : "";
    try {
      const result = switchClaudeAccount(accountId, deps.claudeOptions);
      res.json({
        backedUpPrevious: result.backedUpPrevious,
        snapshot: await buildSnapshot(deps, responseAbortSignal(res)),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.patch("/claude/:id", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const label = typeof body.label === "string" ? body.label : "";
    try {
      renameClaudeAccount(String(req.params.id), label, deps.claudeOptions);
      res.json({ snapshot: await buildSnapshot(deps, responseAbortSignal(res)) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete("/claude/:id", async (req: Request, res: Response) => {
    const force = req.query.force === "1" || req.query.force === "true";
    try {
      deleteClaudeAccount(String(req.params.id), { ...deps.claudeOptions, force });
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
