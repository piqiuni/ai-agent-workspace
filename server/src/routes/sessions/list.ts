import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type Request, type Response } from "express";
import { requireUser } from "../../auth.js";
import { getUserClaudeResumeMode, getWorkspace } from "../../db.js";
import { connectionFor } from "../../hub.js";
import {
  agySessionId,
  hostSupportsAgy,
  openAgyConversation,
  snapshotAgyState,
} from "../../agy.js";
import {
  AcpProviderError,
  acpSessionSnapshot,
  createAcpSession,
  hostSupportsAcp,
} from "../../providers/acp.js";
import { startLocalEphemeralCodexThread } from "../../providers/codex/ephemeralTurn.js";
import {
  CodexCommandRunnerUnavailableError,
  preflightCodexCommandRunner,
} from "../../providers/codex/commandRunnerCapability.js";
import { listSessions, mapThread } from "../../sessions.js";
import { rememberSummary } from "../../sessions/cache.js";
import {
  registerManagedCodexInput,
  type CodexInputPermission,
} from "../../codexInput.js";
import {
  pathWithinVerifiedScope,
  type VerifiedWorkspaceScope,
  WorkspaceScopeError,
} from "../../hostPathScope.js";
import {
  ensureVerifiedWorkspaceScope,
  ensureVerifiedWorkspaceScopeForCwd,
} from "../../workspaceAutoVerify.js";
import {
  createLocalClaudeSession,
  LocalClaudeResumeError,
  mapGenericPermissionToClaudeMode,
} from "../../providers/claude/localResume.js";
import { BoundedCache } from "../../boundedCache.js";
import { discoverClaudeSessions } from "../../claude.js";
import { latestProviderProbe } from "../../provider-probe.js";
import { discoverLocalAgySessions } from "../../sessions/localAgySessions.js";
import { discoverAgyModels } from "../../providers/agy/modelDiscovery.js";
import { discoverRemoteAgySessions } from "../../sessions/remoteAgySessions.js";
import { hostOr404 } from "./shared.js";
import {
  enabledHostProviders,
  hostProviderEnabled,
} from "../../hostProviderEnablement.js";
import type { ProviderId } from "../../contracts.js";
import { getProfile } from "../../profileStore.js";
import { applyRuntimeProfile, RuntimeProfileError } from "../../cliRuntimeConfigs.js";
import { rememberSessionRuntimeDefaults } from "../../sessionRuntimeDefaults.js";
import { invalidateSessionIndexSnapshots } from "../conversations.js";

export const sessionListRouter = express.Router();

const SESSION_INDEX_CACHE_ENTRIES = 128;
const listCache = new BoundedCache<string, { at: number; data: unknown }>({
  maxEntries: SESSION_INDEX_CACHE_ENTRIES,
});
const inFlightSessionLists = new Map<string, Promise<unknown>>();
const projectCache = new BoundedCache<string, { at: number; data: unknown }>({
  maxEntries: SESSION_INDEX_CACHE_ENTRIES,
});

export function invalidateSessionListCache(userId: string, hostId: string): void {
  listCache.delete(`${userId}:${hostId}`);
}

sessionListRouter.get("/:id/sessions", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const connection = connectionFor(context.userId, context.host);
  const cacheKey = `${context.userId}:${context.host.id}`;
  const cached = listCache.get(cacheKey);
  const wantsLive = String(req.query.live ?? "") === "1";
  if (
    !wantsLive &&
    !req.query.search &&
    !req.query.cursor &&
    cached &&
    Date.now() - cached.at < 30_000
  ) {
    res.json(cached.data);
    return;
  }
  const limit = Number(req.query.limit ?? 60);
  const cursor = req.query.cursor ? String(req.query.cursor) : null;
  const search = req.query.search ? String(req.query.search) : null;
  const flightKey = JSON.stringify([cacheKey, wantsLive, limit, cursor, search]);
  try {
    let pending = inFlightSessionLists.get(flightKey);
    if (!pending) {
      pending = (async () => {
        const result = await listSessions(connection, { limit, cursor, search });
        if (wantsLive) {
          await Promise.allSettled(
            result.sessions.slice(0, 5).map(async (session) => {
              const turns = await connection.request<{ data?: unknown[] }>(
                "thread/turns/list",
                { threadId: session.id, limit: 1, sortDirection: "desc", itemsView: "summary" },
                6_000,
              );
              const newest = (turns.data ?? [])[0] as Record<string, unknown> | undefined;
              if (!newest) return;
              const status = String(newest.status ?? "");
              if (/inprogress|running|active/i.test(status)) session.status = "running";
              else if (/error|fail/i.test(status)) session.status = "error";
              else if (/wait|pending/i.test(status)) session.status = "waiting";
              session.lastTurnStatus = status || null;
              const activityAt = Math.max(
                normalizeEpochMs(newest.completedAt),
                normalizeEpochMs(newest.startedAt),
                normalizeEpochMs(newest.updatedAt),
              );
              if (activityAt > 0) {
                session.updatedAt = Math.max(session.updatedAt ?? 0, activityAt);
              }
            }),
          );
        }
        if (!search && !cursor) {
          listCache.set(cacheKey, { at: Date.now(), data: result });
        }
        return result;
      })().finally(() => {
        if (inFlightSessionLists.get(flightKey) === pending) {
          inFlightSessionLists.delete(flightKey);
        }
      });
      inFlightSessionLists.set(flightKey, pending);
    }
    res.json(await pending);
  } catch (error) {
    if (cached) {
      res.json({ ...(cached.data as Record<string, unknown>), warning: "stale cache" });
      return;
    }
    res.status(502).json({ error: (error as Error).message });
  }
});

function normalizeEpochMs(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return parsed < 1e11 ? Math.round(parsed * 1000) : parsed;
}

sessionListRouter.post("/:id/sessions", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const provider = String(body.provider ?? "");
  const workspaceId = String(body.workspaceId ?? "").trim();
  const requestedCwd = typeof body.cwd === "string" ? body.cwd.trim() : "";
  const model = String(body.model ?? "").trim();
  const permission = String(body.permission ?? "default");
  const requestedProfileId = String(body.profileId ?? "").trim();

  if (provider !== "codex" && provider !== "agy" && provider !== "claude-code") {
    res.status(400).json({ error: "provider is invalid", code: "validation_failed" });
    return;
  }
  if (!hostProviderEnabled(context.host.config, provider as ProviderId)) {
    res.status(409).json({
      error: `${provider} is disabled for this Host`,
      code: "provider_disabled",
      kind: "provider-disabled",
    });
    return;
  }
  if (model.length > 200) {
    res.status(400).json({ error: "model is too long", code: "validation_failed" });
    return;
  }

  let runtimeProfile: Awaited<ReturnType<typeof applyRuntimeProfile>> | null = null;
  let runtimeModel = model;
  let runtimeEffort =
    typeof body.effort === "string" && body.effort.trim() ? body.effort.trim() : "";
  let runtimePermission = permission;
  let runtimeMode =
    typeof body.mode === "string" && body.mode.trim() ? body.mode.trim() : "";
  let runtimeSystemPrompt = "";
  if (requestedProfileId) {
    const profileResult = getProfile(context.userId, requestedProfileId);
    if (!profileResult.ok) {
      res.status(404).json({ error: "profile was not found for this owner", code: "profile_not_found" });
      return;
    }
    if (profileResult.profile.providerId !== provider) {
      res.status(400).json({
        error: "the Runtime Profile provider does not match the requested provider",
        code: "profile_provider_mismatch",
      });
      return;
    }
    try {
      runtimeProfile = await applyRuntimeProfile(
        context.userId,
        profileResult.profile,
        context.host.id,
        provider as ProviderId,
        workspaceId || null,
      );
      runtimeModel = runtimeProfile.sessionInput.model ?? runtimeModel;
      runtimeEffort = runtimeProfile.sessionInput.effort ?? runtimeEffort;
      runtimePermission = runtimeProfile.sessionInput.permission ?? runtimePermission;
      runtimeMode = runtimeProfile.sessionInput.mode ?? runtimeMode;
      runtimeSystemPrompt = runtimeProfile.sessionInput.systemPrompt ?? "";
    } catch (error) {
      if (error instanceof RuntimeProfileError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
      return;
    }
  }
  if (requestedCwd && (requestedCwd.length > 4096 || /[\u0000-\u001f\u007f]/.test(requestedCwd))) {
    res.status(400).json({ error: "cwd is invalid", code: "invalid_path" });
    return;
  }

  let workspaceScope: VerifiedWorkspaceScope | null = null;
  let workspaceCwd: string | null = null;
  if (workspaceId) {
    const workspace = getWorkspace(context.userId, workspaceId);
    if (!workspace || workspace.hostId !== context.host.id) {
      res.status(404).json({ error: "workspace not found on this host", code: "not_found" });
      return;
    }
    try {
      workspaceScope = await ensureVerifiedWorkspaceScope(
        context.userId,
        context.host,
        workspaceId,
      );
      workspaceCwd = requestedCwd
        ? pathWithinVerifiedScope(requestedCwd, workspaceScope)
        : workspaceScope.root;
    } catch (error) {
      if (error instanceof WorkspaceScopeError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      throw error;
    }
  } else if (requestedCwd) {
    try {
      const matched = await ensureVerifiedWorkspaceScopeForCwd(
        context.userId,
        context.host,
        requestedCwd,
      );
      workspaceScope = matched.scope;
      workspaceCwd = matched.target;
    } catch (error) {
      if (
        error instanceof WorkspaceScopeError &&
        error.code === "path_unverified" &&
        context.host.config.kind === "local"
      ) {
        if (!path.isAbsolute(requestedCwd)) {
          res.status(400).json({ error: "cwd must be an absolute directory", code: "invalid_path" });
          return;
        }
        try {
          const stat = fs.statSync(requestedCwd);
          if (!stat.isDirectory()) {
            res.status(400).json({ error: "cwd is not a directory", code: "invalid_path" });
            return;
          }
          workspaceCwd = fs.realpathSync(requestedCwd);
        } catch {
          res.status(400).json({ error: "cwd directory does not exist", code: "invalid_path" });
          return;
        }
      } else if (error instanceof WorkspaceScopeError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      } else {
        throw error;
      }
    }
  }

  if (provider === "claude-code") {
    const claudeMode = getUserClaudeResumeMode(context.userId);
    if (claudeMode === "pty-only" || context.host.config.kind !== "local") {
      res.status(409).json({
        error:
          claudeMode === "pty-only"
            ? "Claude Code is configured in pty-only mode; switch claude_resume_mode to turn-resume to create sessions"
            : "Claude Code turn-resume session creation is only available on local hosts",
        code: "conflict",
      });
      return;
    }
    if (!workspaceCwd) {
      res.status(409).json({
        error: "Verify a Workspace before creating a Claude Code session",
        code: "path_unverified",
      });
      return;
    }
    try {
      const created = await createLocalClaudeSession({
        userId: context.userId,
        host: context.host,
        cwd: workspaceCwd,
        model: runtimeModel || null,
        effort: runtimeEffort || null,
        permissionMode:
          typeof body.permissionMode === "string"
            ? body.permissionMode
            : runtimePermission !== "default"
              ? mapGenericPermissionToClaudeMode(runtimePermission)
              : null,
        initialPrompt:
          typeof body.prompt === "string"
            ? body.prompt
            : typeof body.text === "string"
              ? body.text
              : null,
      });
      listCache.delete(`${context.userId}:${context.host.id}`);
      if (runtimeProfile) {
        rememberSessionRuntimeDefaults(context.userId, context.host.id, created.sessionId, {
          provider,
          model: runtimeProfile.sessionInput.model,
          effort: runtimeProfile.sessionInput.effort,
          permission: runtimeProfile.sessionInput.permission,
          mode: runtimeProfile.sessionInput.mode,
          systemPrompt: runtimeProfile.sessionInput.systemPrompt,
        });
      }
      invalidateSessionIndexSnapshots(context.userId);
      res.status(201).json({
        provider,
        sessionId: created.sessionId,
        session: created.session,
      });
    } catch (error) {
      if (error instanceof LocalClaudeResumeError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
    }
    return;
  }

  if (provider === "agy") {
    if (hostSupportsAcp(context.host) && context.host.config.kind !== "agent") {
      if (runtimePermission !== "default" || runtimeModel) {
        res.status(400).json({
          error: "AGY ACP uses provider-managed model and permission settings",
          code: "validation_failed",
        });
        return;
      }
      if (!workspaceCwd) {
        res.status(409).json({
          error: "Verify a Workspace before creating an AGY ACP session",
          code: "path_unverified",
        });
        return;
      }
      try {
        const state = await createAcpSession(
          context.userId,
          context.host,
          workspaceCwd,
        );
        res.status(201).json({
          provider,
          sessionId: state.canonicalId,
          session: acpSessionSnapshot(state).session,
        });
      } catch (error) {
        if (error instanceof AcpProviderError) {
          res.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        res.status(502).json({
          error: (error as Error).message,
          code: "upstream_failed",
        });
      }
      invalidateSessionIndexSnapshots(context.userId);
      return;
    }
    if (!hostSupportsAgy(context.host)) {
      res.status(409).json({
        error: "AGY is not available on this host",
        code: "conflict",
      });
      return;
    }
    if (runtimePermission !== "default" || runtimeModel) {
      res.status(400).json({
        error: "AGY currently uses its provider-managed model and permission settings",
        code: "validation_failed",
      });
      return;
    }
    try {
      const conversationId = crypto.randomUUID();
      const state = await openAgyConversation(context.userId, context.host, conversationId, {
        cwd: workspaceCwd,
        create: true,
      });
      res.status(201).json({
        provider,
        sessionId: agySessionId(conversationId),
        session: snapshotAgyState(state).session,
      });
    } catch (error) {
      res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
    }
    invalidateSessionIndexSnapshots(context.userId);
    return;
  }

  const advertisedProviders = context.host.config.providers;
  if (
    context.host.config.kind === "agent" &&
    Array.isArray(advertisedProviders) &&
    !advertisedProviders.includes("codex")
  ) {
    res.status(409).json({
      error: "Codex is not available on this host",
      code: "conflict",
    });
    return;
  }

  const permissionModes = new Set(["default", "readonly", "workspace", "full"]);
  if (!permissionModes.has(runtimePermission)) {
    res.status(400).json({ error: "permission mode is invalid", code: "validation_failed" });
    return;
  }

  const params: Record<string, unknown> = {};
  if (workspaceCwd) params.cwd = workspaceCwd;
  if (runtimeModel) params.model = runtimeModel;
  if (runtimeSystemPrompt) params.developerInstructions = runtimeSystemPrompt;
  if (runtimeMode && runtimeMode !== "auto") params.collaborationMode = runtimeMode;
  if (runtimePermission === "readonly") {
    params.approvalPolicy = "on-request";
    params.sandbox = "read-only";
  } else if (runtimePermission === "workspace") {
    params.approvalPolicy = "on-request";
    params.sandbox = "workspace-write";
  } else if (runtimePermission === "full") {
    params.approvalPolicy = "never";
    params.sandbox = "danger-full-access";
  }

  try {
    let thread: unknown;
    let sessionId: string;
    if (context.host.config.kind === "local") {
      const started = await startLocalEphemeralCodexThread({
        userId: context.userId,
        host: context.host,
        params,
      });
      thread = started.thread;
      sessionId = started.sessionId;
    } else {
      const connection = connectionFor(context.userId, context.host);
      await preflightCodexCommandRunner({
        request: connection,
        host: context.host,
        permission: runtimePermission as "default" | "readonly" | "workspace" | "full",
        cwd: workspaceCwd,
      });
      const result = await connection.request<{ thread?: unknown }>("thread/start", params, 90_000);
      thread = result?.thread;
      sessionId = String((thread as Record<string, unknown> | undefined)?.id ?? "");
      if (!sessionId) throw new Error("Codex did not return a new thread ID");
    }
    registerManagedCodexInput(
      context.host,
      sessionId,
      runtimePermission as CodexInputPermission,
    );
    const mapped = mapThread(thread);
    rememberSummary(context.host.id, sessionId, mapped);
    const session = {
      ...mapped,
      cwd: workspaceCwd ?? mapped.cwd,
      model: runtimeModel || mapped.model,
      provider: "codex" as const,
      reasoningEffort: runtimeEffort || mapped.reasoningEffort,
      profileId: requestedProfileId || null,
    };
    listCache.delete(`${context.userId}:${context.host.id}`);
    if (runtimeProfile) {
      rememberSessionRuntimeDefaults(context.userId, context.host.id, sessionId, {
        provider,
        model: runtimeProfile.sessionInput.model,
        effort: runtimeProfile.sessionInput.effort,
        permission: runtimeProfile.sessionInput.permission,
        mode: runtimeProfile.sessionInput.mode,
        systemPrompt: runtimeProfile.sessionInput.systemPrompt,
      });
    }
    invalidateSessionIndexSnapshots(context.userId);
    res.status(201).json({ provider, sessionId, session });
  } catch (error) {
    if (error instanceof CodexCommandRunnerUnavailableError) {
      res.status(error.status).json(error.toHttpBody());
      return;
    }
    res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
  }
});

sessionListRouter.get("/:id/projects", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const host = context.host;
  const connection = connectionFor(context.userId, host);
  const projectKey = `${context.userId}:${host.id}`;
  const cachedProjects = projectCache.get(projectKey);
  if (cachedProjects && Date.now() - cachedProjects.at < 300_000) {
    res.json(cachedProjects.data);
    return;
  }
  const projects: Array<{ id: string; name: string; roots: string[] }> = [];
  const knownRoots = new Set<string>();
  const addRoot = (root: string | null | undefined, customName?: string | null) => {
    const clean = typeof root === "string" ? root.trim() : "";
    if (!clean || clean === "/" || knownRoots.has(clean)) return;
    knownRoots.add(clean);
    const label = customName?.trim() || clean.split(/[\\/]/).filter(Boolean).pop() || clean;
    projects.push({ id: `cwd:${clean}`, name: label, roots: [clean] });
  };
  let rpcWarning: string | null = null;
  const codexProbe = latestProviderProbe(context.userId, host.id, "codex");
  const enabledProviders = enabledHostProviders(host.config);
  const codexEnabled = enabledProviders.includes("codex");
  const codexMissing =
    !codexEnabled ||
    codexProbe?.availability === "missing" ||
    connection.state.errorKind === "cli-missing";
  if (!codexMissing) {
    try {
      const result = await connection.request<{ data?: unknown[] }>(
        "project/list",
        { limit: 100, sortDirection: "asc", sortKey: "position" },
        15_000,
      );
      for (const entry of result.data ?? []) {
        const record = (entry ?? {}) as Record<string, unknown>;
        const roots = Array.isArray(record.roots) ? record.roots.map(String).filter(Boolean) : [];
        for (const r of roots) knownRoots.add(r);
        projects.push({
          id: String(record.id ?? ""),
          name: String(record.name ?? ""),
          roots,
        });
      }
    } catch (error) {
      rpcWarning = (error as Error).message;
    }
  }
  // Always enrich from discovered session CWDs across Codex, Claude Code & AGY so
  // SSH/remote hosts like zgca never show empty workspaces when `project/list` is empty or offline.
  try {
    if (!codexMissing) {
      const codexSess = await listSessions(connection, { limit: 150, requestTimeoutMs: 12_000 }).catch(() => null);
      for (const s of codexSess?.sessions ?? []) addRoot(s.cwd);
    }
    if (
      (host.config.kind === "local" || host.config.kind === "ssh") &&
      enabledProviders.includes("claude-code")
    ) {
      const claudeSess = await discoverClaudeSessions(host.config, 150, 10_000).catch(() => []);
      for (const s of claudeSess) addRoot(s.cwd);
    }
    if (host.config.kind === "local" && enabledProviders.includes("agy")) {
      for (const s of discoverLocalAgySessions({ limit: 150 })) addRoot(s.cwd);
    } else if (host.config.kind === "ssh" && enabledProviders.includes("agy")) {
      const remoteAgy = await discoverRemoteAgySessions(host.config, { limit: 150 }).catch(() => []);
      for (const s of remoteAgy) addRoot(s.cwd);
    }
  } catch {
    /* session CWD fallback is strictly best-effort */
  }
  const payload = projects.length > 0 ? { projects } : rpcWarning ? { projects: [], warning: rpcWarning } : { projects: [] };
  if (projects.length > 0) projectCache.set(projectKey, { at: Date.now(), data: payload });
  res.json(payload);
});

sessionListRouter.get("/:id/models", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const host = context.host;
  const connection = connectionFor(context.userId, host);
  const codexEnabled = hostProviderEnabled(host.config, "codex");
  const agyEnabled = hostProviderEnabled(host.config, "agy");
  let codexModels: Array<{
    id: string;
    displayName: string;
    description: string | null;
    isDefault: boolean;
    defaultReasoningEffort: string | null;
    supportedReasoningEfforts: string[];
  }> = [];
  let warning: string | undefined;

  const [codexSettled, agyModels] = await Promise.all([
    codexEnabled
      ? connection
          .request<{ data?: unknown[] }>("model/list", { limit: 100, includeHidden: false }, 20_000)
          .then((result) => ({ ok: true as const, data: result.data ?? [] }))
          .catch((error) => ({ ok: false as const, message: (error as Error).message }))
      : Promise.resolve({ ok: true as const, data: [] as unknown[] }),
    agyEnabled ? discoverAgyModels(context.userId, host).catch(() => []) : Promise.resolve([]),
  ]);

  if (codexSettled.ok) {
    codexModels = codexSettled.data.map((entry) => {
      const record = (entry ?? {}) as Record<string, unknown>;
      return {
        id: String(record.id ?? record.model ?? ""),
        displayName: String(record.displayName ?? record.id ?? ""),
        description: record.description ? String(record.description) : null,
        isDefault: record.isDefault === true,
        defaultReasoningEffort: record.defaultReasoningEffort
          ? String(record.defaultReasoningEffort)
          : null,
        supportedReasoningEfforts: Array.isArray(record.supportedReasoningEfforts)
          ? record.supportedReasoningEfforts
              .map((entry) => {
                if (typeof entry === "string") return entry;
                const value = (entry ?? {}) as Record<string, unknown>;
                return String(value.reasoningEffort ?? value.effort ?? value.id ?? "");
              })
              .filter(Boolean)
          : [],
      };
    });
  } else {
    warning = codexSettled.message;
  }

  res.json({
    models: codexModels,
    modelsByProvider: {
      codex: codexModels,
      agy: agyModels,
    },
    ...(warning ? { warning } : {}),
  });
});
