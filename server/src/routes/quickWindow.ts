import crypto from "node:crypto";
import express, { type Request, type Response, type Router } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import { conversationIdentityKey, PROVIDER_IDS, type ProviderId } from "../contracts.js";
import {
  deleteEphemeralConversation,
  getHost,
  getPathMappingForWorkspace,
  getProject,
  getWorkspace,
  listEphemeralConversations,
  listHosts,
  listWorkspaces,
  markConversationEphemeral,
  promoteEphemeralConversation,
  pruneEphemeralConversations,
  type HostRow,
} from "../db.js";
import { listTaskWorkspaces } from "../db/taskWorkspaces.js";
import { buildWorkspaceVerificationContexts } from "../workspaceVerification.js";
import { publicWorkspaceWithMapping } from "../workspacePayload.js";
import { registerManagedCodexInput } from "../codexInput.js";
import { connectionFor } from "../hub.js";
import { agySessionId, hostSupportsAgy, openAgyConversation, snapshotAgyState } from "../agy.js";
import { createAcpSession, acpSessionSnapshot, hostSupportsAcp } from "../providers/acp.js";
import { createLocalClaudeSession } from "../providers/claude/localResume.js";
import { startLocalEphemeralCodexThread } from "../providers/codex/ephemeralTurn.js";
import {
  CodexCommandRunnerUnavailableError,
  preflightCodexCommandRunner,
} from "../providers/codex/commandRunnerCapability.js";
import { cachedSummary, mapThread } from "../sessions.js";
import { rememberSummary } from "../sessions/cache.js";
import { getUserClaudeResumeMode } from "../db.js";
import {
  pathWithinVerifiedScope,
  WorkspaceScopeError,
} from "../hostPathScope.js";
import {
  ensureVerifiedWorkspaceScope,
  ensureVerifiedWorkspaceScopeForCwd,
} from "../workspaceAutoVerify.js";
import {
  ensureQuickWindowScratchDir,
  getUserQuickWindowSettings,
  setUserQuickWindowSettings,
  type QuickWindowMode,
} from "../quickWindow.js";
import {
  enabledHostProviders,
  hostProviderEnabled,
} from "../hostProviderEnablement.js";
import { getProfile, listProfiles } from "../profileStore.js";
import { applyRuntimeProfile, RuntimeProfileError } from "../cliRuntimeConfigs.js";
import { rememberSessionRuntimeDefaults } from "../sessionRuntimeDefaults.js";
import { providerCapabilityDescriptors } from "../providers.js";
import { getUserVoiceDuplexSettingsPublic } from "../voice/duplexConfig.js";
import { describeHost } from "./hosts.js";
import { listLogicalProjects } from "./projects.js";

export interface QuickWindowSessionCreateDeps {
  startProviderSession?: (input: {
    userId: string;
    host: HostRow;
    provider: ProviderId;
    cwd: string;
    model?: string;
    effort?: string;
    permission?: "default" | "readonly" | "workspace" | "full";
    mode?: string | null;
    systemPrompt?: string;
  }) => Promise<{ sessionId: string; session: Record<string, unknown> }>;
}

async function defaultStartProviderSession(input: {
  userId: string;
  host: HostRow;
  provider: ProviderId;
  cwd: string;
  model?: string;
  effort?: string;
  permission?: "default" | "readonly" | "workspace" | "full";
  mode?: string | null;
  systemPrompt?: string;
}): Promise<{ sessionId: string; session: Record<string, unknown> }> {
  const { userId, host, provider, cwd, model, effort } = input;
  if (provider === "claude-code") {
    if (getUserClaudeResumeMode(userId) === "pty-only" || host.config.kind !== "local") {
      throw new Error("Claude Code session creation requires local turn-resume mode");
    }
    const created = await createLocalClaudeSession({
      userId,
      host,
      cwd,
      model: model || null,
      effort: effort || null,
    });
    return {
      sessionId: created.sessionId,
      session: created.session as unknown as Record<string, unknown>,
    };
  }
  if (provider === "agy") {
    if (hostSupportsAcp(host) && host.config.kind !== "agent") {
      const state = await createAcpSession(userId, host, cwd);
      return {
        sessionId: state.canonicalId,
        session: acpSessionSnapshot(state).session as unknown as Record<string, unknown>,
      };
    }
    if (!hostSupportsAgy(host)) {
      throw new Error("AGY is not available on this host");
    }
    const cid = crypto.randomUUID();
    const state = await openAgyConversation(userId, host, cid, { cwd, create: true });
    return {
      sessionId: agySessionId(cid),
      session: snapshotAgyState(state).session as unknown as Record<string, unknown>,
    };
  }

  const params: Record<string, unknown> = { cwd };
  if (model) params.model = model;
  if (input.systemPrompt) params.developerInstructions = input.systemPrompt;
  if (input.mode && input.mode !== "auto") params.collaborationMode = input.mode;
  if (input.permission === "readonly") {
    params.approvalPolicy = "on-request";
    params.sandbox = "read-only";
  } else if (input.permission === "workspace") {
    params.approvalPolicy = "on-request";
    params.sandbox = "workspace-write";
  } else if (input.permission === "full") {
    params.approvalPolicy = "never";
    params.sandbox = "danger-full-access";
  }
  if (host.config.kind === "local") {
    const started = await startLocalEphemeralCodexThread({ userId, host, params });
    registerManagedCodexInput(host, started.sessionId, input.permission ?? "default");
    const mapped = mapThread(started.thread);
    rememberSummary(host.id, started.sessionId, mapped);
    return {
      sessionId: started.sessionId,
      session: { ...mapped, cwd, provider: "codex" },
    };
  }
  const connection = connectionFor(userId, host);
  await preflightCodexCommandRunner({
    request: connection,
    host,
    permission: input.permission ?? "default",
    cwd,
  });
  const result = await connection.request<{ thread?: unknown }>("thread/start", params, 90_000);
  const sid = String((result?.thread as Record<string, unknown> | undefined)?.id ?? "");
  if (!sid) throw new Error("Codex did not return a new thread ID");
  registerManagedCodexInput(host, sid, input.permission ?? "default");
  const mapped = mapThread(result.thread);
  rememberSummary(host.id, sid, mapped);
  return { sessionId: sid, session: { ...mapped, cwd, provider: "codex" } };
}

function resolveTargetHost(userId: string, requestedHostId?: string): HostRow | null {
  if (requestedHostId) {
    const h = getHost(userId, requestedHostId);
    return h && h.config.enabled !== false ? h : null;
  }
  const enabled = listHosts(userId).filter((h) => h.config.enabled !== false);
  return enabled.find((h) => h.config.kind === "local") ?? enabled[0] ?? null;
}

function resolveRequestedProvider(raw: unknown, host: HostRow, fallback: "auto" | ProviderId): ProviderId {
  if (typeof raw === "string" && PROVIDER_IDS.includes(raw as ProviderId)) {
    return raw as ProviderId;
  }
  if (fallback !== "auto") return fallback;
  return enabledHostProviders(host.config)[0] ?? "codex";
}

function listQuickWindowHistoryItems(userId: string, q = "", limit = 100) {
  const rows = listEphemeralConversations(userId, { q, limit });
  return rows.map((row) => {
    const cached = cachedSummary(row.hostId, row.nativeId);
    const host = getHost(userId, row.hostId);
    return {
      identityKey: row.conversationId,
      hostId: row.hostId,
      hostName: host?.config.name ?? row.hostId,
      provider: row.provider as ProviderId,
      sessionId: row.nativeId,
      title: row.customTitle || cached?.title || row.nativeId,
      preview: cached?.preview || "",
      updatedAt: row.updatedAt,
      tags: row.tags,
    };
  });
}

function normalizeDirectoryKey(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed.toLowerCase()}/`;
  if (/^[A-Za-z]:\//.test(trimmed) || trimmed.startsWith("//")) return trimmed.toLowerCase();
  return trimmed || (raw.trim().startsWith("/") ? "/" : "");
}

function collectRecentDirectories(
  userId: string,
  enabledHostIds: ReadonlySet<string>,
  managedKeys: ReadonlySet<string>,
  limit = 50,
): Array<{ hostId: string; cwd: string }> {
  const seen = new Set<string>(managedKeys);
  const items: Array<{ hostId: string; cwd: string }> = [];
  for (const tw of listTaskWorkspaces(userId)) {
    if (tw.archived || !enabledHostIds.has(tw.hostId)) continue;
    for (const candidate of [tw.projectCwd, tw.worktreePath]) {
      const cwd = typeof candidate === "string" ? candidate.trim() : "";
      if (!cwd) continue;
      const key = `${tw.hostId}\0${normalizeDirectoryKey(cwd)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ hostId: tw.hostId, cwd });
      if (items.length >= limit) return items;
    }
  }
  return items;
}

export function createQuickWindowRouter(deps: QuickWindowSessionCreateDeps = {}): Router {
  const router = express.Router();
  const startSession = deps.startProviderSession ?? defaultStartProviderSession;

  router.get("/bootstrap", requireUser, (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    res.setHeader("Cache-Control", "no-store");
    const settings = getUserQuickWindowSettings(user.id);
    const hostRows = listHosts(user.id);
    const enabledHostIds = new Set(
      hostRows.filter((host) => host.config.enabled !== false).map((host) => host.id),
    );
    const hosts = hostRows.map((host) =>
      describeHost(user.id, host.id, host.config, host.updatedAt),
    );
    const allWorkspaces = listWorkspaces(user.id);
    const visibleWorkspaces = allWorkspaces.filter(
      (ws) => !ws.archived && enabledHostIds.has(ws.hostId),
    );
    const contexts = buildWorkspaceVerificationContexts(user.id, allWorkspaces);
    const workspaces = visibleWorkspaces.map((ws) =>
      publicWorkspaceWithMapping(
        ws,
        getPathMappingForWorkspace(user.id, ws.id),
        contexts.get(ws.id) ?? null,
      ),
    );
    const managedKeys = new Set(
      visibleWorkspaces.map((ws) => `${ws.hostId}\0${normalizeDirectoryKey(ws.cwd)}`),
    );
    const recentDirectories = collectRecentDirectories(user.id, enabledHostIds, managedKeys);
    const providerCapabilitiesByHost: Record<string, Array<Record<string, unknown>>> = {};
    for (const host of hostRows) {
      if (host.config.enabled === false) continue;
      providerCapabilitiesByHost[host.id] = providerCapabilityDescriptors(host, {
        sessionId: null,
      }).map((descriptor) => ({ hostId: host.id, ...descriptor }));
    }
    res.json({
      user: { id: user.id, username: user.username, role: user.role },
      settings,
      hosts,
      projects: listLogicalProjects(user.id),
      workspaces,
      recentDirectories,
      profiles: listProfiles(user.id),
      history: listQuickWindowHistoryItems(user.id, "", 50),
      voiceDuplexSettings: getUserVoiceDuplexSettingsPublic(user.id),
      providerCapabilitiesByHost,
    });
  });

  router.get("/settings", requireUser, (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    res.json({ settings: getUserQuickWindowSettings(user.id) });
  });

  router.put("/settings", requireUser, (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const settings = setUserQuickWindowSettings(user.id, req.body ?? {});
    res.json({ settings });
  });

  router.post("/sessions", requireUser, async (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const prefs = getUserQuickWindowSettings(user.id);
    const mode: QuickWindowMode =
      body.mode === "project" || body.mode === "temporary" ? body.mode : prefs.defaultMode;
    const requestedHostId =
      typeof body.hostId === "string" && body.hostId.trim()
        ? body.hostId.trim()
        : mode === "project"
          ? prefs.defaultProject?.hostId
          : undefined;
    const host = resolveTargetHost(user.id, requestedHostId);
    if (!host) {
      res.status(404).json({ error: "No enabled host available", code: "not_found" });
      return;
    }

    const provider = resolveRequestedProvider(body.provider, host, prefs.defaultProvider);
    if (!hostProviderEnabled(host.config, provider)) {
      res.status(409).json({
        error: `${provider} is disabled for this Host`,
        code: "provider_disabled",
        kind: "provider-disabled",
      });
      return;
    }
    const model = typeof body.model === "string" ? body.model.trim().slice(0, 200) : undefined;
    const effort = typeof body.effort === "string" ? body.effort.trim().slice(0, 64) : undefined;
    const title = typeof body.title === "string" ? body.title.trim().slice(0, 140) : undefined;
    const requestedProfileId =
      typeof body.profileId === "string" && body.profileId.trim()
        ? body.profileId.trim()
        : "";
    let runtime: Awaited<ReturnType<typeof applyRuntimeProfile>> | null = null;
    if (requestedProfileId) {
      const profileResult = getProfile(user.id, requestedProfileId);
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
        runtime = await applyRuntimeProfile(
          user.id,
          profileResult.profile,
          host.id,
          provider,
          null,
        );
      } catch (error) {
        if (error instanceof RuntimeProfileError) {
          res.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        throw error;
      }
    }

    let cwd = "";
    let workspaceId: string | null = null;
    let projectId: string | null = null;

    if (
      body.logicalProjectId !== undefined &&
      body.logicalProjectId !== null &&
      typeof body.logicalProjectId !== "string"
    ) {
      res.status(400).json({ error: "logicalProjectId is invalid", code: "validation_failed" });
      return;
    }

    if (mode === "temporary") {
      if (host.config.kind !== "local") {
        res.status(409).json({
          error: "Temporary Quick Window chats use an isolated local scratch directory",
          code: "conflict",
        });
        return;
      }
      cwd = ensureQuickWindowScratchDir(user.id);
    } else {
      const hasExplicitWsId = "workspaceId" in body;
      const reqWsId =
        typeof body.workspaceId === "string" && body.workspaceId.trim()
          ? body.workspaceId.trim()
          : hasExplicitWsId
            ? ""
            : prefs.defaultProject?.workspaceId ?? "";
      const hasExplicitCwd = "cwd" in body;
      const reqCwd =
        typeof body.cwd === "string" && body.cwd.trim()
          ? body.cwd.trim()
          : hasExplicitCwd
            ? ""
            : prefs.defaultProject?.cwd ?? "";
      try {
        if (reqWsId) {
          const ws = getWorkspace(user.id, reqWsId);
          if (!ws || ws.hostId !== host.id) {
            res.status(404).json({ error: "workspace not found on host", code: "not_found" });
            return;
          }
          const scope = await ensureVerifiedWorkspaceScope(user.id, host, reqWsId);
          cwd = reqCwd ? pathWithinVerifiedScope(reqCwd, scope) : scope.root;
          workspaceId = ws.id;
          projectId = ws.projectId;
        } else if (reqCwd) {
          const matched = await ensureVerifiedWorkspaceScopeForCwd(user.id, host, reqCwd);
          cwd = matched.target;
          workspaceId = matched.scope.workspaceId;
          projectId = getWorkspace(user.id, matched.scope.workspaceId)?.projectId ?? null;
        } else {
          res.status(400).json({ error: "workspaceId or cwd is required in project mode", code: "validation_failed" });
          return;
        }
      } catch (error) {
        if (error instanceof WorkspaceScopeError) {
          res.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        throw error;
      }
    }

    try {
      const created = await startSession({
        userId: user.id,
        host,
        provider,
        cwd,
        model: model || runtime?.sessionInput.model || undefined,
        effort: effort || runtime?.sessionInput.effort || undefined,
        permission: runtime?.sessionInput.permission,
        mode: runtime?.sessionInput.mode ?? undefined,
        systemPrompt: runtime?.sessionInput.systemPrompt ?? undefined,
      });
      const identityKey = conversationIdentityKey({
        providerId: provider,
        hostId: host.id,
        nativeId: created.sessionId,
      });
      if (runtime || model || effort) {
        rememberSessionRuntimeDefaults(user.id, host.id, created.sessionId, {
          provider,
          model: model || runtime?.sessionInput.model || null,
          effort: effort || runtime?.sessionInput.effort || null,
          permission: runtime?.sessionInput.permission ?? "default",
          mode: runtime?.sessionInput.mode ?? null,
          systemPrompt: runtime?.sessionInput.systemPrompt ?? null,
        });
      }
      if (mode === "temporary") {
        markConversationEphemeral({
          userId: user.id,
          conversationId: identityKey,
          provider,
          hostId: host.id,
          nativeId: created.sessionId,
          customTitle: title ?? null,
        });
      }
      res.status(201).json({
        mode,
        provider,
        hostId: host.id,
        sessionId: created.sessionId,
        identityKey,
        ephemeral: mode === "temporary",
        cwd,
        workspaceId,
        projectId,
        session: {
          ...created.session,
          id: created.sessionId,
          identityKey,
          hostId: host.id,
          hostName: host.config.name,
          provider,
          nativeId: created.sessionId,
          cwd,
          workspaceId,
          logicalProjectId: projectId,
          ephemeral: mode === "temporary",
        },
      });
    } catch (error) {
      if (error instanceof CodexCommandRunnerUnavailableError) {
        res.status(error.status).json(error.toHttpBody());
        return;
      }
      res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
    }
  });

  router.get("/history", requireUser, (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const q = String(req.query.q ?? "").trim().slice(0, 160);
    const limit = Math.min(Math.max(Number(req.query.limit ?? 100) || 100, 1), 300);
    const items = listQuickWindowHistoryItems(user.id, q, limit);
    res.json({ items, total: items.length });
  });

  router.post("/history/:identityKey/promote", requireUser, (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const identityKey = String(req.params.identityKey ?? "").trim();
    if (!identityKey) {
      res.status(400).json({ error: "identityKey is required", code: "validation_failed" });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const workspaceId =
      typeof body.workspaceId === "string" && body.workspaceId.trim()
        ? body.workspaceId.trim()
        : null;
    let projectId =
      typeof body.projectId === "string" && body.projectId.trim()
        ? body.projectId.trim()
        : null;

    if (workspaceId) {
      const ws = getWorkspace(user.id, workspaceId);
      if (!ws) {
        res.status(404).json({ error: "workspace not found", code: "not_found" });
        return;
      }
      projectId = ws.projectId;
    } else if (projectId) {
      const proj = getProject(user.id, projectId);
      if (!proj) {
        res.status(404).json({ error: "project not found", code: "not_found" });
        return;
      }
    }

    const updated = promoteEphemeralConversation({
      userId: user.id,
      conversationId: identityKey,
      workspaceId,
      projectId,
    });
    if (!updated) {
      res.status(404).json({ error: "temporary conversation not found", code: "not_found" });
      return;
    }
    res.json({ state: updated });
  });

  router.delete("/history/:identityKey", requireUser, (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const identityKey = String(req.params.identityKey ?? "").trim();
    const deleted = identityKey ? deleteEphemeralConversation(user.id, identityKey) : false;
    if (!deleted) {
      res.status(404).json({ error: "temporary conversation not found", code: "not_found" });
      return;
    }
    res.json({ deleted: true, identityKey });
  });

  router.delete("/history", requireUser, (req: Request, res: Response) => {
    const user = (req as AuthenticatedRequest).user!;
    const olderRaw = req.query.olderThanDays;
    let olderThanMs: number | undefined;
    if (olderRaw !== undefined && String(olderRaw).trim() !== "") {
      const days = Number(olderRaw);
      if (!Number.isFinite(days) || days < 0 || days > 3650) {
        res.status(400).json({ error: "olderThanDays is invalid", code: "validation_failed" });
        return;
      }
      olderThanMs = days * 86_400_000;
    }
    const deletedCount = pruneEphemeralConversations(user.id, { olderThanMs });
    res.json({ deletedCount });
  });

  return router;
}

export const quickWindowRouter = createQuickWindowRouter();
