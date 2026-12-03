import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { requireUser, type AuthenticatedRequest } from "../auth.js";
import {
  getHost,
  getMediaRef,
  getWorkspace,
  recordQueuedMessageIntent,
  type HostRow,
} from "../db.js";
import { env } from "../env.js";
import { connectionFor, newClientMessageId } from "../hub.js";
import { agySessionId, hostSupportsAgy, openAgyConversation, snapshotAgyState } from "../agy.js";
import {
  AcpProviderError,
  acpSessionSnapshot,
  createAcpSession,
  hostSupportsAcp,
} from "../providers/acp.js";
import { ClaudeTranscriptError, readClaudeTranscript } from "../claude.js";
import { isHarnessContextItem } from "../chatProjection.js";
import {
  cachedSession,
  cachedSummary,
  listSessions,
  mapItem,
  mapThread,
  mapTurn,
  readSession,
  searchFiles,
} from "../sessions.js";
import { runRemote } from "../rpc/host-connection.js";
import { agentExecForConfig, agentQueueForConfig } from "../agents.js";
import {
  codexInputStatus,
  inspectCodexHandoffState,
  InputWriteError,
  reconcileUnknownCodexInput,
  registerManagedCodexInput,
  withCodexInput,
} from "../codexInput.js";
import { buildHandoffDiagnosis } from "../requestInventory.js";
import { RpcError } from "../rpc/transport.js";
import { disabledHostPayload, isHostDisabled } from "../hostDisabled.js";
import {
  authorizeMediaRefPath,
  pathWithinVerifiedScope,
  resolveScopedHostPath,
  verifiedWorkspaceScope,
  verifiedWorkspaceScopeForRoot,
  type VerifiedWorkspaceScope,
  WorkspaceScopeError,
} from "../hostPathScope.js";
import { verifyScopedHostRealPath } from "../hostPathRealPath.js";
import { buildCitationContext, MentionRequestError } from "../mentions.js";
import { BoundedCache } from "../boundedCache.js";

export const sessionsRouter = express.Router();

const SESSION_INDEX_CACHE_ENTRIES = 128;
const listCache = new BoundedCache<string, { at: number; data: unknown }>({
  maxEntries: SESSION_INDEX_CACHE_ENTRIES,
});
const projectCache = new BoundedCache<string, { at: number; data: unknown }>({
  maxEntries: SESSION_INDEX_CACHE_ENTRIES,
});

interface StreamBuffer {
  nextId: number;
  events: Array<{ id: number; raw: string }>;
  bytes: number;
}

const STREAM_BUFFER_LIMITS = {
  entries: 64,
  bytes: 4 * 1024 * 1024,
  events: 200,
};

const streamBuffers = new BoundedCache<string, StreamBuffer>({
  maxEntries: STREAM_BUFFER_LIMITS.entries,
  maxBytes: STREAM_BUFFER_LIMITS.bytes,
  sizeOf: (buffer) => buffer.bytes + 256,
});

export function invalidateSessionListCache(userId: string, hostId: string): void {
  listCache.delete(`${userId}:${hostId}`);
}

sessionsRouter.use("/:id/sessions/:sid", requireUser, (req: Request, res: Response, next) => {
  if (!String(req.params.sid).startsWith("claude:")) {
    next();
    return;
  }
  const remainder = req.url.split("?")[0];
  const transcriptRead = req.method === "GET" && (remainder === "" || remainder === "/");
  const nativeTerminal = remainder === "/terminal" &&
    (req.method === "POST" || req.method === "DELETE");
  if (transcriptRead || nativeTerminal) {
    next();
    return;
  }
  res.status(409).json({
    error: "Claude Code sessions only support transcript reads and the native terminal",
    code: "conflict",
  });
});

function streamBuffer(key: string): StreamBuffer {
  const existing = streamBuffers.get(key);
  if (existing) return existing;
  const created: StreamBuffer = { nextId: 0, events: [], bytes: 0 };
  streamBuffers.set(key, created);
  return created;
}

function hostOr404(req: Request, res: Response): { userId: string; host: ReturnType<typeof getHost> } | null {
  const user = (req as AuthenticatedRequest).user!;
  const host = getHost(user.id, String(req.params.id));
  if (!host) {
    res.status(404).json({ error: "host not found" });
    return null;
  }
  if (isHostDisabled(host.config)) {
    res.status(409).json(disabledHostPayload());
    return null;
  }
  return { userId: user.id, host };
}

interface InputError {
  status: number;
  error: string;
  code: string;
}

async function inputItems(
  body: Record<string, unknown>,
  userId: string,
  host: HostRow,
): Promise<{ items: unknown[]; error: InputError | null }> {
  const items: unknown[] = [];
  const text = String(body.text ?? "");
  if (text.trim()) items.push({ type: "text", text });
  for (const attachment of (body.attachments as unknown[]) ?? []) {
    if (typeof attachment !== "object" || attachment === null) continue;
    const record = attachment as Record<string, unknown>;
    if (record.type === "localImage" && record.media && record.path) {
      return {
        items,
        error: {
          status: 400,
          error: "media and path are mutually exclusive",
          code: "media_path_ambiguous",
        },
      };
    }
    if (record.type === "localImage" && record.media) {
      // The browser only ever sees the opaque token. Resolve it back to the
      // Host path here, after checking ownership and the token's scope.
      const ref = getMediaRef(String(record.media));
      if (!ref || ref.userId !== userId || ref.hostId !== host.id) {
        return {
          items,
          error: { status: 404, error: "media not found", code: "media_not_found" },
        };
      }
      try {
        const lexicalPath = authorizeMediaRefPath(userId, host, ref);
        const absolutePath =
          ref.scope === "workspace" && ref.workspaceId
            ? await verifyScopedHostRealPath(
                host.config,
                verifiedWorkspaceScope(userId, host, ref.workspaceId),
                lexicalPath,
              )
            : lexicalPath;
        items.push({ type: "localImage", path: absolutePath });
      } catch (error) {
        if (error instanceof WorkspaceScopeError) {
          return {
            items,
            error: { status: error.status, error: error.message, code: error.code },
          };
        }
        throw error;
      }
      continue;
    }
    if (record.type === "localImage" && record.path) {
      // app-server still speaks localImage.path, but a bare Host path is no
      // longer accepted. The caller must name the verified Workspace scope.
      const workspaceId = String(record.workspaceId ?? "").trim();
      if (!workspaceId) {
        return {
          items,
          error: {
            status: 400,
            error: "localImage.path requires workspaceId",
            code: "path_mapping_missing",
          },
        };
      }
      try {
        const scope = verifiedWorkspaceScope(userId, host, workspaceId);
        const lexicalPath = resolveScopedHostPath(String(record.path), scope);
        const absolutePath = await verifyScopedHostRealPath(host.config, scope, lexicalPath);
        items.push({ type: "localImage", path: absolutePath });
      } catch (error) {
        if (error instanceof WorkspaceScopeError) {
          return {
            items,
            error: { status: error.status, error: error.message, code: error.code },
          };
        }
        throw error;
      }
    } else if (record.type === "image" && record.url) {
      items.push({ type: "image", url: String(record.url) });
    }
  }
  return { items, error: null };
}

sessionsRouter.get("/:id/sessions", requireUser, async (req: Request, res: Response) => {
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
  try {
    const result = await listSessions(connection, {
      limit: Number(req.query.limit ?? 60),
      cursor: req.query.cursor ? String(req.query.cursor) : null,
      search: req.query.search ? String(req.query.search) : null,
    });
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
          const completedAt = Number(newest.completedAt ?? 0);
          if (!session.updatedAt && completedAt) session.updatedAt = completedAt;
        }),
      );
    }
    if (!req.query.search && !req.query.cursor) {
      listCache.set(cacheKey, { at: Date.now(), data: result });
    }
    res.json(result);
  } catch (error) {
    if (cached) {
      res.json({ ...(cached.data as Record<string, unknown>), warning: "stale cache" });
      return;
    }
    res.status(502).json({ error: (error as Error).message });
  }
});

sessionsRouter.post("/:id/sessions", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const provider = String(body.provider ?? "");
  const workspaceId = String(body.workspaceId ?? "").trim();
  const model = String(body.model ?? "").trim();
  const permission = String(body.permission ?? "default");

  if (provider !== "codex" && provider !== "agy" && provider !== "claude-code") {
    res.status(400).json({ error: "provider is invalid", code: "validation_failed" });
    return;
  }
  if (model.length > 200) {
    res.status(400).json({ error: "model is too long", code: "validation_failed" });
    return;
  }

  let workspaceScope: VerifiedWorkspaceScope | null = null;
  if (workspaceId) {
    const workspace = getWorkspace(context.userId, workspaceId);
    if (!workspace || workspace.hostId !== context.host.id) {
      res.status(404).json({ error: "workspace not found on this host", code: "not_found" });
      return;
    }
    try {
      workspaceScope = verifiedWorkspaceScope(context.userId, context.host, workspaceId);
    } catch (error) {
      if (error instanceof WorkspaceScopeError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      throw error;
    }
  }
  // Only the verified adapter report may name a session working directory.
  // The stored Workspace row is a request, never path authority.
  const workspaceCwd = workspaceScope?.root ?? null;

  if (provider === "claude-code") {
    res.status(409).json({
      error: "Claude Code session creation is not available yet",
      code: "conflict",
    });
    return;
  }

  if (provider === "agy") {
    if (hostSupportsAcp(context.host) && context.host.config.kind !== "agent") {
      if (permission !== "default" || model) {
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
      return;
    }
    if (!hostSupportsAgy(context.host)) {
      res.status(409).json({
        error: "AGY is not available on this host",
        code: "conflict",
      });
      return;
    }
    if (permission !== "default" || model) {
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
  if (!permissionModes.has(permission)) {
    res.status(400).json({ error: "permission mode is invalid", code: "validation_failed" });
    return;
  }

  const params: Record<string, unknown> = {};
  if (workspaceCwd) params.cwd = workspaceCwd;
  if (model) params.model = model;
  if (permission === "readonly") {
    params.approvalPolicy = "on-request";
    params.sandbox = "read-only";
  } else if (permission === "workspace") {
    params.approvalPolicy = "on-request";
    params.sandbox = "workspace-write";
  } else if (permission === "full") {
    params.approvalPolicy = "never";
    params.sandbox = "danger-full-access";
  }

  try {
    const connection = connectionFor(context.userId, context.host);
    const result = await connection.request<{ thread?: unknown }>("thread/start", params, 90_000);
    const thread = result?.thread;
    const sessionId = String((thread as Record<string, unknown> | undefined)?.id ?? "");
    if (!sessionId) throw new Error("Codex did not return a new thread ID");
    registerManagedCodexInput(context.host, sessionId);
    const mapped = mapThread(thread);
    const session = {
      ...mapped,
      cwd: workspaceCwd ?? mapped.cwd,
      model: model || mapped.model,
      provider: "codex" as const,
    };
    listCache.delete(`${context.userId}:${context.host.id}`);
    res.status(201).json({ provider, sessionId, session });
  } catch (error) {
    res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
  }
});

sessionsRouter.get("/:id/projects", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const connection = connectionFor(context.userId, context.host);
  const projectKey = `${context.userId}:${context.host.id}`;
  const cachedProjects = projectCache.get(projectKey);
  if (cachedProjects && Date.now() - cachedProjects.at < 300_000) {
    res.json(cachedProjects.data);
    return;
  }
  try {
    const result = await connection.request<{ data?: unknown[] }>(
      "project/list",
      { limit: 100, sortDirection: "asc", sortKey: "position" },
      20_000,
    );
    const projects = (result.data ?? []).map((entry) => {
      const record = (entry ?? {}) as Record<string, unknown>;
      return {
        id: String(record.id ?? ""),
        name: String(record.name ?? ""),
        roots: Array.isArray(record.roots) ? record.roots.map(String) : [],
      };
    });
    const payload = { projects };
    projectCache.set(projectKey, { at: Date.now(), data: payload });
    res.json(payload);
  } catch (error) {
    res.json({ projects: [], warning: (error as Error).message });
  }
});

sessionsRouter.get("/:id/models", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const connection = connectionFor(context.userId, context.host);
  try {
    const result = await connection.request<{ data?: unknown[] }>(
      "model/list",
      { limit: 100, includeHidden: false },
      20_000,
    );
    const models = (result.data ?? []).map((entry) => {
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
    res.json({ models });
  } catch (error) {
    res.json({ models: [], warning: (error as Error).message });
  }
});

sessionsRouter.get("/:id/sessions/:sid", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const sessionId = String(req.params.sid);
  if (sessionId.startsWith("claude:")) {
    try {
      const result = await readClaudeTranscript(
        context.host.config,
        sessionId.slice("claude:".length),
        { turns: Number(req.query.turns ?? 20) },
      );
      res.json(result);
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
    const result = await readSession(connection, context.host.id, String(req.params.sid), {
      turns: Number(req.query.turns ?? 20),
      fresh: String(req.query.fresh ?? "") === "1",
    });
    res.json(result);
  } catch (error) {
    const fallback = cachedSession(connection.host.id, String(req.params.sid));
    if (fallback) {
      res.json({ ...fallback, warning: "stale cache" });
      return;
    }
    res.status(502).json({ error: (error as Error).message });
  }
});

sessionsRouter.get("/:id/sessions/:sid/files", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const connection = connectionFor(context.userId, context.host);
  const threadId = String(req.params.sid);
  const query = String(req.query.q ?? "").trim();
  const cached = cachedSession(context.host.id, threadId);
  const roots = cached?.session.cwd ? [cached.session.cwd] : [];
  if (roots.length === 0) {
    res.json({ files: [] });
    return;
  }
  try {
    const files = await searchFiles(connection, roots, query);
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
    scope = verifiedWorkspaceScope(userId, host, workspaceId);
    if (requestedCwd) target = resolveScopedHostPath(requestedCwd, scope);
    else if (knownCwd) target = pathWithinVerifiedScope(knownCwd, scope);
    else target = scope.root;
  } else if (requestedCwd) {
    // The existing Terminal UI sends a bare cwd. It is accepted only when it
    // exactly names a currently verified Workspace root on this Host.
    scope = verifiedWorkspaceScopeForRoot(userId, host, requestedCwd);
    target = scope.root;
  } else if (knownCwd) {
    // A cached session cwd is a lookup key, never an authorization grant.
    scope = verifiedWorkspaceScopeForRoot(userId, host, knownCwd);
    target = scope.root;
  } else {
    return "";
  }

  return await verifyScopedHostRealPath(host.config, scope, target);
}

sessionsRouter.post("/:id/sessions/:sid/exec", requireUser, async (req: Request, res: Response) => {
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
    const result = await connection.request<{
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

/**
 * Live stream. Snapshots are authoritative reads; notifications are forwarded
 * so the client can render token deltas between snapshots.
 */
sessionsRouter.get("/:id/sessions/:sid/stream", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const user = (req as AuthenticatedRequest).user!;
  const hostId = context.host.id;
  const threadId = String(req.params.sid);
  const connection = connectionFor(user.id, context.host);

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });

  const bufferKey = `${user.id}:${hostId}:${threadId}`;
  const buffer = streamBuffer(bufferKey);
  const lastEventId = Number(req.headers["last-event-id"] ?? 0);
  if (Number.isFinite(lastEventId) && lastEventId > 0) {
    for (const entry of buffer.events) {
      if (entry.id > lastEventId) res.write(entry.raw);
    }
  }
  let closed = false;
  let timer: NodeJS.Timeout | null = null;
  const send = (event: string, data: unknown): void => {
    if (closed) return;
    buffer.nextId += 1;
    const raw = `id: ${buffer.nextId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    buffer.events.push({ id: buffer.nextId, raw });
    buffer.bytes += raw.length;
    while (buffer.events.length > STREAM_BUFFER_LIMITS.events) {
      const removed = buffer.events.shift();
      if (removed) buffer.bytes = Math.max(0, buffer.bytes - removed.raw.length);
    }
    streamBuffers.touch(bufferKey);
    res.write(raw);
  };

  let metaSession: ReturnType<typeof mapThread> | null = cachedSummary(hostId, threadId);

  // Approvals are live handles, not transcript history. Rebuild them from
  // current state on each SSE attachment instead of replaying old handles.
  const sendRequestState = (event: string, data: unknown): void => {
    if (!closed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const unsubscribe = connection.subscribe((event) => {
    if (!("method" in event)) return;
    const candidate = event as unknown as {
      id?: number | string;
      method: string;
      params?: Record<string, unknown>;
    };
    const params = candidate.params ?? {};
    const touched = String(params.threadId ?? "") === threadId;
    if (!touched) {
      const thread = params.thread as Record<string, unknown> | undefined;
      if (!thread || String(thread.id ?? "") !== threadId) return;
    }
    if (candidate.id !== undefined) {
      sendRequestState("request", { id: candidate.id, method: candidate.method, params });
      return;
    }
    const method = candidate.method;
    if (method === "hub/requestInvalidated") {
      sendRequestState("request-invalidated", { id: params.requestId });
      return;
    }
    if (method.startsWith("item/")) {
      const item = params.item as Record<string, unknown> | undefined;
      if (item && typeof item === "object") {
        if (isHarnessContextItem(item)) return;
        send("item", {
          turnId: String(params.turnId ?? ""),
          item: mapItem(item, hostId, metaSession?.cwd ?? null),
        });
        return;
      }
    }
    if (method.startsWith("turn/")) {
      send("turn", { turnId: String(params.turnId ?? ""), status: method.slice(5) });
      return;
    }
    send("notification", { method, params });
  });
  sendRequestState("request-state", {
    requests: connection.listPendingRequests()
      .filter((entry) => entry.params.threadId === threadId)
      .map(({ id, method, params }) => ({ id, method, params })),
  });

  // Install cleanup before the initial async reads: the browser can leave
  // while the Provider is still producing its first snapshot.
  res.on("close", () => {
    closed = true;
    if (timer) clearTimeout(timer);
    unsubscribe();
  });

  let lastSignature = "";
  let lastVersion = "";
  let lastTurnId = "";
  let lastStatus = "";
  let lastFullAt = 0;
  let lastTurnIds = "";
  let lastTurns = new Map<string, string>();
  let lastUsageSignature = "";
  let failures = 0;

  const fullSnapshot = async (
    turns = 8,
    timelineLimit?: number,
    live = true,
  ): Promise<void> => {
    const result = await readSession(connection, hostId, threadId, {
      turns,
      live,
      fresh: true,
      timelineLimit,
      session: metaSession,
    });
    if (!metaSession) metaSession = result.session;
    lastFullAt = Date.now();
    lastTurnId = result.turns.at(-1)?.id ?? "";
    const statusChanged = result.session.status !== lastStatus;
    lastStatus = result.session.status;
    if (statusChanged) send("status", { threadId, status: result.session.status });

    // usage is a side channel: it must not make an unchanged transcript look
    // changed, but a new token_count sample should still reach the UI.
    if (result.usage) {
      const usageSignature = JSON.stringify(result.usage);
      if (usageSignature !== lastUsageSignature) {
        lastUsageSignature = usageSignature;
        send("usage", result.usage);
      }
    }

    // One stat is enough to know nothing changed: skip the snapshot signature
    // and the event entirely instead of rebuilding it every timer tick.
    if (result.version) {
      if (result.version === lastVersion) return;
      lastVersion = result.version;
    } else {
      lastVersion = "";
    }

    const signature = JSON.stringify(
      result.turns.map((turn) => [turn.id, turn.status, turn.items.length]),
    );
    if (signature === lastSignature) return;
    lastSignature = signature;

    const ids = result.turns.map((turn) => turn.id).join("|");
    if (ids === lastTurnIds) {
      // Same turns, new items: ship only the turns that changed. Full
      // snapshots every tick were the main payload cost on long sessions.
      const changed = result.turns.filter(
        (turn) => JSON.stringify(turn) !== lastTurns.get(turn.id),
      );
      if (changed.length > 0) send("patch", { session: result.session, turns: changed });
      lastTurns = new Map(result.turns.map((turn) => [turn.id, JSON.stringify(turn)]));
      return;
    }
    lastTurnIds = ids;
    lastTurns = new Map(result.turns.map((turn) => [turn.id, JSON.stringify(turn)]));
    send("snapshot", result);
  };

  const tick = async (): Promise<void> => {
    if (closed) return;
    try {
      await fullSnapshot();
      failures = 0;
    } catch (error) {
      failures += 1;
      // A transient agent timeout is not worth a red banner in the UI; the
      // next tick usually recovers. Only a persistent failure is reported.
      if (failures >= 3) {
        send("warning", { message: (error as Error).message });
        failures = 0;
      }
    }
  };

  if (metaSession) {
    send("meta", { session: metaSession });
  } else {
    try {
      const meta = await connection.request<{ thread?: unknown }>("thread/read", { threadId }, 20_000);
      metaSession = mapThread(meta?.thread);
      send("meta", { session: metaSession });
    } catch {
      /* the full snapshot below will surface the error */
    }
  }
  try {
    await fullSnapshot(8);
  } catch (error) {
    send("warning", { message: (error as Error).message });
  }
  const schedule = (): void => {
    timer = setTimeout(async () => {
      if (closed) return;
      await tick();
      if (!closed) schedule();
    }, lastStatus === "running" ? 2500 : 8_000);
  };
  if (!closed) schedule();
});

sessionsRouter.get("/:id/sessions/:sid/items/:turnId", requireUser, async (req: Request, res: Response) => {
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

async function activeTurnId(
  connection: ReturnType<typeof connectionFor>, threadId: string, requireLive = false,
): Promise<string | null> {
  try {
    const result = await connection.request<{ data?: unknown[] }>(
      "thread/turns/list",
      { threadId, limit: 2, sortDirection: "desc", itemsView: "summary" },
      12_000,
    );
    if (requireLive && !Array.isArray(result?.data)) throw new Error("Codex did not return turn state");
    const newest = (result.data ?? [])[0] as Record<string, unknown> | undefined;
    if (!newest) return null;
    const status = String(newest.status ?? "").toLowerCase().replaceAll("_", "");
    if (["inprogress", "running", "active"].includes(status)) {
      if (requireLive && !newest.id) throw new Error("Codex did not identify the active turn");
      return String(newest.id ?? "");
    }
    if (requireLive && !["completed", "interrupted", "failed", "cancelled", "canceled"].includes(status)) {
      throw new Error("Codex returned an unrecognized turn state");
    }
    return null;
  } catch (error) {
    if (
      requireLive &&
      error instanceof RpcError &&
      error.method === "thread/turns/list" &&
      error.code === -32600 &&
      /not materialized yet; thread\/turns\/list is unavailable before first user message/i.test(error.message)
    ) {
      return null;
    }
    if (requireLive) throw error;
    // The stream already cached the transcript; use it if the live query is
    // slow rather than failing the send with a transport timeout.
    const cached = cachedSession(connection.host.id, threadId);
    const newest = cached?.turns.at(-1);
    if (newest && /inprogress|running|active/i.test(newest.status)) return newest.id;
    return null;
  }
}

sessionsRouter.get("/:id/sessions/:sid/input-control", requireUser, (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  res.set("Cache-Control", "no-store").json(codexInputStatus(context.host, String(req.params.sid)));
});

sessionsRouter.get(
  "/:id/sessions/:sid/input-control/diagnose",
  requireUser,
  async (req: Request, res: Response) => {
    const context = hostOr404(req, res);
    if (!context?.host) return;
    const threadId = String(req.params.sid);
    const connection = connectionFor(context.userId, context.host);
    try {
      // Observation only: thread/read, thread/queue/list and the Hub's local
      // pending list. This route never fences, switches, transfers or answers.
      const state = await inspectCodexHandoffState(connection, threadId);
      const requests = connection
        .listPendingRequests()
        .filter((request) => request.params.threadId === threadId);
      res.set("Cache-Control", "no-store").json(buildHandoffDiagnosis({
        threadId,
        state,
        requests,
        inputControl: codexInputStatus(context.host, threadId),
        connected: connection.connected,
        hostStatus: connection.state.status,
      }));
    } catch (error) {
      res.status(502).json({ error: (error as Error).message });
    }
  },
);

sessionsRouter.post("/:id/sessions/:sid/input-control/reconcile", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const operationId = typeof body.operationId === "string" ? body.operationId : "";
  if (body.confirmPossibleDelivery !== true) {
    res.status(400).json({ error: "Explicit confirmation is required", code: "invalid_request" });
    return;
  }
  try {
    await reconcileUnknownCodexInput(
      context.host,
      String(req.params.sid),
      operationId,
      true,
      connectionFor(context.userId, context.host),
    );
    res.json({ ok: true, state: "ready" });
  } catch (error) {
    inputErrorResponse(error, res);
  }
});

function inputErrorResponse(error: unknown, res: Response): void {
  if (error instanceof InputWriteError) {
    res.status(409).json({ error: error.message, code: error.code, operationId: error.operationId });
  } else {
    res.status(502).json({ error: (error as Error).message });
  }
}

sessionsRouter.post("/:id/sessions/:sid/messages", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const host = context.host;
  const connection = connectionFor(context.userId, host);
  const threadId = String(req.params.sid);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const input = await inputItems(body, context.userId, host);
  if (input.error) {
    res.status(input.error.status).json({ error: input.error.error, code: input.error.code });
    return;
  }
  const items = input.items;
  if (!items.length) {
    res.status(400).json({ error: "message is empty" });
    return;
  }
  let citationContext: ReturnType<typeof buildCitationContext> | null = null;
  if (body.context !== undefined) {
    const contextBody = (body.context ?? {}) as Record<string, unknown>;
    const snapshotIds = contextBody.citationSnapshotIds;
    if (!Array.isArray(snapshotIds)) {
      res.status(400).json({
        error: "context.citationSnapshotIds must be an array",
        code: "validation_failed",
        capability: "citation_context",
      });
      return;
    }
    try {
      citationContext = buildCitationContext(
        context.userId,
        snapshotIds.map((entry) => String(entry)),
      );
    } catch (error) {
      if (error instanceof MentionRequestError) {
        res.status(error.status).json({
          error: error.message,
          code: error.code,
          capability: "citation_context",
        });
        return;
      }
      throw error;
    }
    items.unshift({ type: "text", text: citationContext.text });
  }
  const mode = String(body.mode ?? "auto");
  const clientId = newClientMessageId();
  const hasAttachments = items.some(
    (item) => String((item as Record<string, unknown>).type ?? "") !== "text",
  );
  const noteQueueAccepted = () => {
    try {
      recordQueuedMessageIntent({
        userId: context.userId,
        hostId: host.id,
        threadId,
        clientMessageId: clientId,
      });
    } catch {
      // The queue write already succeeded; a missing audit row must not turn
      // that acknowledgement into a transport failure.
    }
  };

  try {
    const result = await withCodexInput(host, threadId, "structured", async (dispatch, managed) => {
      const runningTurnId = await activeTurnId(connection, threadId, managed);
      const queue = async () => {
        if (managed) {
          await dispatch(() => connection.request("thread/queue/add", {
            threadId, clientUserMessageId: clientId, input: items,
          }));
        } else if (
          !await queueMessage(
            connection,
            host,
            threadId,
            clientId,
            items,
            String(body.text ?? ""),
            citationContext === null,
          )
        ) {
          throw new Error("could not queue the message");
        }
        noteQueueAccepted();
      };
      if (runningTurnId && (mode === "steer" || hasAttachments)) {
        await dispatch(() => connection.request("turn/steer", {
          threadId, expectedTurnId: runningTurnId, clientUserMessageId: clientId, input: items,
        }));
        return { mode: "steer", turnId: runningTurnId };
      }
      if (runningTurnId) {
        await queue();
        return { mode: "queue", queued: true, turnId: runningTurnId };
      }

      try {
        await connection.request("thread/resume", { threadId }, 30_000);
      } catch (error) {
        if (
          managed &&
          error instanceof RpcError &&
          error.method === "thread/resume" &&
          error.code === -32600 &&
          error.message === `no rollout found for thread id ${threadId}`
        ) {
          // A newly-created thread has no local rollout until its first turn.
          // It is already loaded by this managed app-server, so start directly.
        } else if (/active writer/i.test((error as Error).message)) {
          if (managed) throw new InputWriteError("conflict", "Codex reported another active writer");
          await queue();
          return { mode: "queue", queued: true, detail: "session is open in another client" };
        } else {
          throw error;
        }
      }

      const turnParams: Record<string, unknown> = { threadId, clientUserMessageId: clientId, input: items };
      if (body.model) turnParams.model = String(body.model);
      if (body.effort) turnParams.effort = String(body.effort);
      const permission = String(body.permission ?? "");
      if (permission === "full") {
        turnParams.approvalPolicy = "never";
        turnParams.sandboxPolicy = { type: "dangerFullAccess" };
      } else if (permission === "workspace") {
        turnParams.approvalPolicy = "on-request";
        turnParams.sandboxPolicy = { type: "workspaceWrite", networkAccess: false };
      } else if (permission === "readonly") {
        turnParams.approvalPolicy = "on-request";
        turnParams.sandboxPolicy = { type: "readOnly" };
      }
      const turn = await dispatch(() => connection.request<{ turn?: { id?: string } }>(
        "turn/start", turnParams, 180_000,
      ));
      return { mode: "start", turnId: turn?.turn?.id ?? null };
    });
    res.json({ ok: true, ...result });
  } catch (error) {
    inputErrorResponse(error, res);
  }
});

async function queueMessage(
  connection: ReturnType<typeof connectionFor>,
  host: HostRow,
  threadId: string,
  clientId: string,
  items: unknown[],
  text: string,
  allowLegacyText = true,
): Promise<boolean> {
  const textOnly =
    allowLegacyText &&
    !items.some((item) => String((item as Record<string, unknown>).type ?? "") !== "text");
  // Agent hosts have their own CODEX_HOME and daemon queue. Run the CLI on
  // that machine first; the hub's private app-server queue is not shared with
  // the desktop/VSCode process that owns the running turn.
  if (host.config.kind === "agent" && textOnly && text.trim()) {
    try {
      const result = await agentQueueForConfig(host.config, threadId, text);
      if (result?.ok) return true;
    } catch {
      /* try the in-process queue below */
    }
  }
  try {
    await connection.request("thread/queue/add", {
      threadId,
      clientUserMessageId: clientId,
      input: items,
    });
    return true;
  } catch {
    /* fall through to the CLI queue, which the desktop app drains too */
  }
  if (!textOnly || !text.trim()) {
    return false;
  }
  if (host.config.kind === "agent") return false;
  const bin = host.config.codexBin || env.codexBin;
  const result = runRemote(
    host.config,
    [bin, "queue", "--thread", threadId, "--message", text, "--resume"],
    90_000,
  );
  return result.ok;
}

sessionsRouter.post("/:id/sessions/:sid/interrupt", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const host = context.host;
  const connection = connectionFor(context.userId, host);
  const threadId = String(req.params.sid);
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const turnId = await withCodexInput(host, threadId, "structured", async (dispatch, managed) => {
      const target = String(body.turnId ?? "") || await activeTurnId(connection, threadId, managed);
      if (!target) throw new InputWriteError("conflict", "no running turn");
      const interrupt = () => dispatch(() => connection.request("turn/interrupt", { threadId, turnId: target }, 60_000));
      try {
        await interrupt();
      } catch (error) {
        if (managed && (!(error instanceof RpcError) || /active writer/i.test(error.message))) throw error;
        if (!/active writer|thread not found|not loaded/i.test((error as Error).message)) throw error;
        await connection.request("thread/resume", { threadId }, 30_000);
        await interrupt();
      }
      return target;
    });
    res.json({ ok: true, turnId });
  } catch (error) {
    inputErrorResponse(error, res);
  }
});
