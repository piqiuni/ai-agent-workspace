import express, { type Request, type Response } from "express";
import { hostSupportsAgy, openAgyConversation, snapshotAgyState } from "../../agy.js";
import { requireUser } from "../../auth.js";
import { ClaudeTranscriptError, readClaudeTranscript } from "../../claude.js";
import { acpSessionFor, acpSessionSnapshot } from "../../providers/acp.js";
import { isLocalCodexThreadHubOwned } from "../../providers/codex/ephemeralTurn.js";
import { inspectLocalCodexExternalBusy } from "../../providers/codex/writerLock.js";
import {
  LocalAgySessionError,
  readLocalAgySessionTranscript,
} from "../../sessions/localAgySessions.js";
import { readRemoteAgySessionTranscript } from "../../sessions/remoteAgySessions.js";
import { enrichRemoteAgySummary } from "../remoteAgySse.js";
import { execRemoteShellWithSshFallback } from "../../rpc/sshExecFallback.js";
import { searchHostFilesByCwd } from "../../hostFiles.js";
import { createSwrReadCache } from "../../readCache.js";
const sessionFilesReadCache = createSwrReadCache<unknown[]>({
  id: "sessionFiles",
  maxEntries: 96,
  freshTtlMs: 5_000,
  staleTtlMs: 15_000,
});
import {
  findLocalPaseoAgentForUnderlying,
  isPaseoSessionId,
  LocalPaseoSessionError,
  readLocalPaseoSessionTranscript,
} from "../../sessions/localPaseoSessions.js";
import { readRemotePaseoSessionTranscript } from "../../sessions/remotePaseoSessions.js";
import { enrichNativeSessionWithPaseo } from "../../sessions/paseoMerge.js";
import { conversationIdentityKey, type ProviderId } from "../../contracts.js";
import { getConversationState, type HostRow } from "../../db.js";
import {
  cachedSession,
  cachedSummary,
  mapTurn,
  readSession,
  searchFiles,
  type SessionSummary,
} from "../../sessions.js";
import {
  normalizeExternalActivity,
} from "../../sessions/ownershipEvidence.js";
import { connectionFor } from "../../hub.js";
import { agentExecForConfig } from "../../agents.js";
import {
  pathWithinVerifiedScope,
  resolveScopedHostPath,
  type VerifiedWorkspaceScope,
  WorkspaceScopeError,
} from "../../hostPathScope.js";
import {
  ensureVerifiedWorkspaceScope,
  ensureVerifiedWorkspaceScopeForCwd,
} from "../../workspaceAutoVerify.js";
import { verifyScopedHostRealPath } from "../../hostPathRealPath.js";
import { hostOr404 } from "./shared.js";
import {
  latestSessionProjection,
  observeSessionSnapshot,
  recentSessionProjection,
} from "../../sessionProjection/registry.js";

export const sessionStateRouter = express.Router();

function enrichLocalReadSummary<T extends { session: unknown }>(
  userId: string,
  host: HostRow,
  provider: ProviderId,
  nativeId: string,
  result: T,
): T {
  const currentSession = result.session as { status?: unknown };
  const identityKey = conversationIdentityKey({ providerId: provider, hostId: host.id, nativeId });
  const savedState = getConversationState(userId, identityKey);
  const savedCustomTitle = savedState?.customTitle ?? null;
  const paseoMatch =
    host.config.kind === "local" ? findLocalPaseoAgentForUnderlying(provider, nativeId) : null;
  let localCodexOverlay: Record<string, unknown> = {};
  if (provider === "codex" && host.config.kind === "local") {
    const hubOwned = isLocalCodexThreadHubOwned(host.id, nativeId);
    const lockInfo = inspectLocalCodexExternalBusy(nativeId, {
      hubOwned,
      codexHome: host.config.codexHome,
    });
    localCodexOverlay = hubOwned
      ? {
          status: "running",
          liveOwner: "hub",
          ownership: "hub-owned",
          externalBusy: false,
          externalActivity: null,
        }
      : lockInfo.externalBusy &&
          currentSession.status !== "idle" &&
          currentSession.status !== "error"
        ? {
            status: "running",
            liveOwner: "external",
            externalBusy: true,
            externalActivity: {
              source: "codex-writer-lock",
              observedAt: Date.now(),
              expiresAt: Date.now() + 15_000,
            },
          }
        : { externalBusy: false, liveOwner: null, externalActivity: null };
  }
  const enriched = enrichNativeSessionWithPaseo(
    {
      ...(result.session as {
        id: string;
        title: string;
        cwd: string | null;
        updatedAt: number | null;
        status: string;
      }),
      ...localCodexOverlay,
      provider,
      nativeId,
    },
    paseoMatch,
    { savedCustomTitle },
  );
  return {
    ...result,
    session: normalizeExternalActivity({
      ...(savedCustomTitle ? { ...enriched, customTitle: savedCustomTitle } : enriched),
      pinned: savedState?.pinned ?? false,
      tags: savedState?.tags ?? [],
    }),
  };
}

sessionStateRouter.get("/:id/sessions/:sid", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const sessionId = String(req.params.sid);
  const loadAll = String(req.query.all ?? "") === "1";
  const requestedTurns = loadAll ? 500 : Number(req.query.turns ?? 80);
  if (isPaseoSessionId(sessionId)) {
    if (context.host.config.kind === "ssh") {
      try {
        const result = await readRemotePaseoSessionTranscript(context.host.config, sessionId, {
          turns: requestedTurns,
        });
        if (!result) {
          res.status(404).json({ error: "Paseo session not found", code: "not_found" });
          return;
        }
        res.json(result);
      } catch (error) {
        if (error instanceof LocalPaseoSessionError) {
          res.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        res.status(502).json({
          error: (error as Error).message || "could not read remote Paseo session transcript",
          code: "upstream_failed",
        });
      }
      return;
    }
    if (context.host.config.kind !== "local") {
      res.status(404).json({ error: "Paseo session not found", code: "not_found" });
      return;
    }
    try {
      const result = readLocalPaseoSessionTranscript(sessionId, {
        turns: requestedTurns,
      });
      res.json(result);
    } catch (error) {
      if (error instanceof LocalPaseoSessionError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      res.status(502).json({
        error: "could not read Paseo session transcript",
        code: "upstream_failed",
      });
    }
    return;
  }
  if (sessionId.startsWith("agy:")) {
    const cid = sessionId.slice("agy:".length);
    const acp = acpSessionFor(context.userId, context.host.id, cid);
    if (acp) {
      res.json(acpSessionSnapshot(acp));
      return;
    }
    if (context.host.config.kind === "local") {
      try {
        const result = readLocalAgySessionTranscript(sessionId, {
          turns: requestedTurns,
        });
        res.json(
          enrichLocalReadSummary(
            context.userId,
            context.host,
            "agy",
            cid,
            result as unknown as { session: Record<string, unknown> },
          ),
        );
      } catch (error) {
        if (error instanceof LocalAgySessionError) {
          res.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        res.status(502).json({
          error: "could not read local AGY session transcript",
          code: "upstream_failed",
        });
      }
      return;
    }
    if (context.host.config.kind === "ssh") {
      try {
        const result = await readRemoteAgySessionTranscript(context.host.config, cid, {
          turns: requestedTurns,
          fullHistory: loadAll,
        });
        if (!result) {
          res.status(404).json({ error: "AGY conversation not found", code: "not_found" });
          return;
        }
        res.json({
          ...result,
          session: enrichRemoteAgySummary(context.userId, context.host.id, result.session),
        });
      } catch (error) {
        res.status(502).json({
          error: (error as Error).message || "could not read remote AGY session transcript",
          code: "upstream_failed",
        });
      }
      return;
    }
    if (hostSupportsAgy(context.host)) {
      try {
        const state = await openAgyConversation(context.userId, context.host, cid);
        res.json({ ...snapshotAgyState(state), provider: "agy" });
      } catch (error) {
        res.status(502).json({
          error: (error as Error).message || "could not read AGY session transcript",
          code: "upstream_failed",
        });
      }
      return;
    }
    res.status(404).json({ error: "AGY conversation not found", code: "not_found" });
    return;
  }
  if (sessionId.startsWith("claude:")) {
    try {
      const nativeId = sessionId.slice("claude:".length);
      const result = await readClaudeTranscript(
        context.host.config,
        nativeId,
        { turns: requestedTurns },
      );
      res.json(
        enrichLocalReadSummary(
          context.userId,
          context.host,
          "claude-code",
          nativeId,
          result as unknown as { session: Record<string, unknown> },
        ),
      );
    } catch (error) {
      if (error instanceof ClaudeTranscriptError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      res.status(502).json({
        error: "could not read Claude Code session transcript",
        code: "upstream_failed",
      });
    }
    return;
  }
  const connection = connectionFor(context.userId, context.host);
  try {
    const sessionId = String(req.params.sid);
    const fresh = loadAll || String(req.query.fresh ?? "") === "1";
    const recent = !loadAll && !fresh
      ? recentSessionProjection(context.userId, context.host.id, sessionId)
      : null;
    if (recent) {
      res.set("Cache-Control", "no-store").json({
        ...recent,
        nextCursor: null,
        hasOlder: recent.projection.hasOlder,
        warning: null,
        source: "ordered-projection",
      });
      return;
    }
    const result = await readSession(connection, context.host.id, sessionId, {
      turns: requestedTurns,
      fresh,
    });
    const enriched = enrichLocalReadSummary(
      context.userId,
      context.host,
      "codex",
      sessionId,
      result,
    );
    const projected = observeSessionSnapshot({
      userId: context.userId,
      host: context.host,
      providerId: "codex",
      sessionId,
      connectionEpoch: connection.connectionEpoch,
      session: enriched.session as unknown as SessionSummary,
      turns: enriched.turns,
      usage: enriched.usage,
      hasOlder: enriched.hasOlder === true,
    });
    res.json({
      ...enriched,
      session: projected.projected.session,
      turns: projected.projected.turns,
      usage: projected.projected.usage ?? enriched.usage,
      projection: projected.projected.projection,
    });
  } catch (error) {
    const latest = latestSessionProjection(
      context.userId,
      context.host.id,
      String(req.params.sid),
    );
    if (latest) {
      res.set("Cache-Control", "no-store").json({
        ...latest,
        nextCursor: null,
        hasOlder: latest.projection.hasOlder,
        warning: "stale projection",
        source: "ordered-projection",
      });
      return;
    }
    const fallback = cachedSession(connection.host.id, String(req.params.sid));
    if (fallback) {
      res.json({ ...fallback, warning: "stale cache" });
      return;
    }
    res.status(502).json({ error: (error as Error).message });
  }
});

sessionStateRouter.get("/:id/sessions/:sid/files", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const host = context.host;
  const threadId = String(req.params.sid);
  const query = String(req.query.q ?? "").trim();
  const cached = cachedSession(host.id, threadId);
  const summary = cachedSummary(host.id, threadId);
  const acpCwd = threadId.startsWith("agy:")
    ? acpSessionFor(context.userId, host.id, threadId.slice(4))?.cwd ?? null
    : null;
  const queryCwd = typeof req.query.cwd === "string" && req.query.cwd.trim() ? req.query.cwd.trim() : null;
  const resolvedCwd = cached?.session.cwd || summary?.cwd || acpCwd || queryCwd || null;
  if (!resolvedCwd) {
    res.json({ files: [] });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const bypass = req.query.fresh === "1" || req.query.fresh === "true";
  const cacheKey = `${context.userId}:${host.id}:${threadId}:${resolvedCwd}:${query}`;
  const isNonCodex = threadId.startsWith("agy:") || threadId.startsWith("claude:");
  try {
    const files = await sessionFilesReadCache.read(
      cacheKey,
      async () => {
        if (!isNonCodex) {
          try {
            const connection = connectionFor(context.userId, host);
            const found = await searchFiles(connection, [resolvedCwd], query);
            if (found.length > 0 || host.config.kind === "ws" || host.config.kind === "agent") {
              return found;
            }
          } catch {
            /* Fall back seamlessly to zero-install filesystem search on local/SSH */
          }
        }
        return await searchHostFilesByCwd(host.config, resolvedCwd, query);
      },
      { bypass },
    );
    res.json({ files });
  } catch (error) {
    res.json({ files: [], warning: (error as Error).message });
  }
});

const MAX_EXEC_OUTPUT = 200_000;

function clipOutput(value: string | undefined): string {
  const text = (value ?? "").replace(/\u001b\[[0-9;]*m/g, "");
  return text.length > MAX_EXEC_OUTPUT ? `${text.slice(0, MAX_EXEC_OUTPUT)}\n… truncated` : text;
}

async function authorizedExecCwd(
  userId: string,
  host: HostRow,
  body: Record<string, unknown>,
  knownCwd: string,
): Promise<string> {
  const workspaceId = String(body.workspaceId ?? "").trim();
  const requestedCwd = typeof body.cwd === "string" ? body.cwd.trim() : "";
  let scope: VerifiedWorkspaceScope | null = null;
  let target = "";

  if (workspaceId) {
    scope = await ensureVerifiedWorkspaceScope(userId, host, workspaceId);
    if (requestedCwd) target = resolveScopedHostPath(requestedCwd, scope);
    else if (knownCwd) target = pathWithinVerifiedScope(knownCwd, scope);
    else target = scope.root;
  } else if (requestedCwd) {
    // Accept either a verified Workspace root (Windows drive/slash normalized)
    // or a subdirectory contained within a verified Workspace on this Host.
    const matched = await ensureVerifiedWorkspaceScopeForCwd(userId, host, requestedCwd);
    scope = matched.scope;
    target = matched.target;
  } else if (knownCwd) {
    // A cached session cwd is a lookup key, never an authorization grant.
    const matched = await ensureVerifiedWorkspaceScopeForCwd(userId, host, knownCwd);
    scope = matched.scope;
    target = matched.target;
  } else {
    return "";
  }

  return await verifyScopedHostRealPath(host.config, scope, target);
}

sessionStateRouter.post("/:id/sessions/:sid/exec", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const threadId = String(req.params.sid);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const command = String(body.command ?? "").trim();
  if (!command) {
    res.status(400).json({ error: "command is required" });
    return;
  }
  if (command.length > 20_000) {
    res.status(400).json({ error: "command is too long" });
    return;
  }
  const known = cachedSummary(context.host.id, threadId);
  let cwd: string;
  try {
    cwd = await authorizedExecCwd(
      context.userId,
      context.host,
      body,
      String(known?.cwd ?? "").trim(),
    );
  } catch (error) {
    if (error instanceof WorkspaceScopeError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    throw error;
  }
  const connection = connectionFor(context.userId, context.host);
  const started = Date.now();
  // The Windows app-server rejects command/exec (sandbox setup), so go straight
  // to the agent's PowerShell runner for hosts whose Codex home is a drive path.
  const preferAgentExec =
    context.host.config.kind === "agent" &&
    /^[A-Za-z]:[\\/]/.test(String(context.host.config.codexHome ?? ""));
  if (preferAgentExec) {
    try {
      const result = (await agentExecForConfig(context.host.config, command, cwd)) as {
        exitCode?: number;
        stdout?: string;
        stderr?: string;
        durationMs?: number;
      };
      res.json({
        ok: (result.exitCode ?? 0) === 0,
        exitCode: result.exitCode ?? 0,
        stdout: clipOutput(result.stdout),
        stderr: clipOutput(result.stderr),
        cwd,
        durationMs: result.durationMs ?? Date.now() - started,
      });
    } catch (error) {
      res.status(502).json({ error: (error as Error).message });
    }
    return;
  }
  try {
    const result =
      context.host.config.kind === "ssh"
        ? await execRemoteShellWithSshFallback(connection, command, {
            timeoutMs: 120_000,
            cwd: cwd || undefined,
            skipPathBootstrap: false,
          })
        : await connection.request<{
            exitCode?: number;
            stdout?: string;
            stderr?: string;
          }>(
            "command/exec",
            { command: ["/bin/sh", "-c", command], cwd: cwd || undefined },
            120_000,
          );
    res.json({
      ok: (result.exitCode ?? 0) === 0,
      exitCode: result.exitCode ?? 0,
      stdout: clipOutput(result.stdout),
      stderr: clipOutput(result.stderr),
      cwd,
      durationMs: Date.now() - started,
    });
  } catch (error) {
    if (context.host.config.kind === "agent") {
      try {
        const result = (await agentExecForConfig(
          context.host.config,
          command,
          cwd,
        )) as { exitCode?: number; stdout?: string; stderr?: string; durationMs?: number };
        res.json({
          ok: (result.exitCode ?? 0) === 0,
          exitCode: result.exitCode ?? 0,
          stdout: clipOutput(result.stdout),
          stderr: clipOutput(result.stderr),
          cwd,
          durationMs: result.durationMs ?? Date.now() - started,
        });
        return;
      } catch {
        /* fall through to the original transport error */
      }
    }
    res.status(502).json({ error: (error as Error).message });
  }
});

sessionStateRouter.get("/:id/sessions/:sid/items/:turnId", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const connection = connectionFor(context.userId, context.host);
  try {
    const result = await connection.request<{ data?: unknown[] }>(
      "thread/turns/list",
      {
        threadId: String(req.params.sid),
        limit: 100,
        sortDirection: "desc",
        itemsView: "full",
      },
      60_000,
    );
    const row = (result.data ?? []).find(
      (turn) => String((turn as Record<string, unknown>).id) === String(req.params.turnId),
    );
    if (!row) {
      res.status(404).json({ error: "turn not found" });
      return;
    }
    res.json(mapTurn(row, context.host.id, null));
  } catch (error) {
    res.status(502).json({ error: (error as Error).message });
  }
});
