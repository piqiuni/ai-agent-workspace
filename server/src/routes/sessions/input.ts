import express, { type Request, type Response } from "express";
import { requireUser } from "../../auth.js";
import {
  getMediaRef,
  recordQueuedMessageIntent,
  type HostRow,
} from "../../db.js";
import { env } from "../../env.js";
import { connectionFor, newClientMessageId } from "../../hub.js";
import { runRemote } from "../../rpc/host-connection.js";
import { agentQueueForConfig } from "../../agents.js";
import {
  codexInputStatus,
  inspectCodexHandoffState,
  InputWriteError,
  reconcileUnknownCodexInput,
  withCodexInput,
} from "../../codexInput.js";
import { buildHandoffDiagnosis } from "../../requestInventory.js";
import { RpcError } from "../../rpc/transport.js";
import {
  authorizeMediaRefPath,
  resolveScopedHostPath,
  verifiedWorkspaceScope,
  WorkspaceScopeError,
} from "../../hostPathScope.js";
import { verifyScopedHostRealPath } from "../../hostPathRealPath.js";
import { buildCitationContext, MentionRequestError } from "../../mentions.js";
import { contextForDelivery, projectForContextSession } from "../../pm/context/delivery.js";
import { ContextError } from "../../pm/context/types.js";
import { cachedSession } from "../../sessions.js";
import { isPaseoSessionId } from "../../sessions/localPaseoSessions.js";
import { TurnLeaseBusyError } from "../../sessions/turnLease.js";
import { acpSessionFor, cancelAcpPrompt, startAcpPrompt } from "../../providers/acp.js";
import {
  interruptLocalCodexEphemeralTurn,
  listEphemeralPendingRequests,
  sendLocalCodexEphemeralMessage,
} from "../../providers/codex/ephemeralTurn.js";
import {
  interruptLocalAgyResume,
  LocalAgyResumeError,
  sendLocalAgyResumeMessage,
} from "../../providers/agy/localResume.js";
import { hostOr404 } from "./shared.js";
import { captureTurnCheckpointSafe, checkpointLabelFromText } from "../../git/checkpoints.js";
import { sessionRuntimeDefaults } from "../../sessionRuntimeDefaults.js";

export const sessionInputRouter = express.Router();

sessionInputRouter.get("/:id/sessions/:sid/project-context", requireUser, (req, res) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  res.set("Cache-Control", "no-store").json({
    projectId: projectForContextSession(context.userId, context.host, String(req.params.sid)),
  });
});

export interface ClaudeSessionInputContext {
  userId: string;
  host: HostRow;
  sessionId: string;
  nativeId: string;
  body: Record<string, unknown>;
}

export interface ClaudeSessionInputHandler {
  sendMessage: (context: ClaudeSessionInputContext) => Promise<Record<string, unknown>>;
  interrupt?: (context: ClaudeSessionInputContext) => Promise<Record<string, unknown>>;
}

let claudeInputHandler: ClaudeSessionInputHandler | null = null;

export function registerClaudeSessionInputHandler(
  handler: ClaudeSessionInputHandler | null,
): void {
  claudeInputHandler = handler;
}

export function hasClaudeSessionInputHandler(): boolean {
  return claudeInputHandler !== null;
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

sessionInputRouter.get("/:id/sessions/:sid/input-control", requireUser, (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  res.set("Cache-Control", "no-store").json(codexInputStatus(context.host, String(req.params.sid)));
});

sessionInputRouter.get(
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
      const requests = [
        ...connection
          .listPendingRequests()
          .filter((request) => request.params.threadId === threadId),
        ...listEphemeralPendingRequests(context.userId, context.host.id, threadId),
      ];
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

sessionInputRouter.post("/:id/sessions/:sid/input-control/reconcile", requireUser, async (req: Request, res: Response) => {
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
  if (error instanceof TurnLeaseBusyError) {
    res.status(error.status).json(error.toHttpBody());
  } else if (error instanceof InputWriteError) {
    res.status(409).json({ error: error.message, code: error.code, operationId: error.operationId });
  } else {
    res.status(502).json({ error: (error as Error).message });
  }
}

function permissionPolicies(permission: string): {
  approvalPolicy?: string;
  sandboxPolicy?: Record<string, unknown>;
} {
  if (permission === "full") {
    return { approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } };
  }
  if (permission === "workspace") {
    return {
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite", networkAccess: false },
    };
  }
  if (permission === "readonly") {
    return { approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly" } };
  }
  return {};
}

sessionInputRouter.post("/:id/sessions/:sid/messages", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const host = context.host;
  const threadId = String(req.params.sid);
  const runtimeDefaults = sessionRuntimeDefaults(context.userId, host.id, threadId);
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.context !== undefined && (!body.context || typeof body.context !== "object" || Array.isArray(body.context))) {
    res.status(400).json({ error: "Invalid message context", code: "validation_failed" });
    return;
  }
  const requestedContext = body.context as Record<string, unknown> | undefined;
  if (requestedContext?.projectSelection !== undefined &&
      (threadId.startsWith("claude:") || threadId.startsWith("agy:"))) {
    res.status(409).json({ error: "Project references are not supported by this provider", code: "context_unsupported" });
    return;
  }
  if (isPaseoSessionId(threadId)) {
    res.status(409).json({
      error: "Paseo sessions are read-only mirrors",
      code: "conflict",
    });
    return;
  }
  if (threadId.startsWith("claude:")) {
    if (!claudeInputHandler) {
      res.status(409).json({
        error: "Claude Code sessions only support transcript reads and the native terminal",
        code: "conflict",
      });
      return;
    }
    try {
      const payload = await claudeInputHandler.sendMessage({
        userId: context.userId,
        host,
        sessionId: threadId,
        nativeId: threadId.slice("claude:".length),
        body: {
          ...body,
          model: body.model ?? runtimeDefaults?.model ?? undefined,
          effort: body.effort ?? runtimeDefaults?.effort ?? undefined,
        },
      });
      res.json(payload);
    } catch (error) {
      inputErrorResponse(error, res);
    }
    return;
  }
  if (threadId.startsWith("agy:") && host.config.kind === "local") {
    const cid = threadId.slice("agy:".length);
    const text = String(body.text ?? "");
    const agyAcp = acpSessionFor(context.userId, host.id, cid);
    const agyCwd = (typeof body.cwd === "string" && body.cwd.trim()) || agyAcp?.cwd || cachedSession(host.id, threadId)?.session.cwd || null;
    captureTurnCheckpointSafe({ cwd: agyCwd, sessionId: threadId, label: checkpointLabelFromText(text) });
    try {
      if (agyAcp) {
        res.json(await startAcpPrompt(context.userId, host.id, cid, text));
        return;
      }
      const result = await sendLocalAgyResumeMessage({
        userId: context.userId,
        host,
        conversationId: cid,
        text,
        model:
          typeof body.model === "string"
            ? body.model
            : runtimeDefaults?.model ?? null,
        effort:
          typeof body.effort === "string"
            ? body.effort
            : runtimeDefaults?.effort ?? null,
        mode:
          typeof body.mode === "string"
            ? body.mode
            : runtimeDefaults?.mode ?? null,
      });
      res.json(result);
    } catch (error) {
      if (error instanceof LocalAgyResumeError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      res.status(502).json({ error: (error as Error).message, code: "upstream_failed" });
    }
    return;
  }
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
    if (snapshotIds !== undefined && !Array.isArray(snapshotIds) ||
        snapshotIds === undefined && contextBody.projectSelection === undefined) {
      res.status(400).json({
        error: "context.citationSnapshotIds must be an array",
        code: "validation_failed",
        capability: "citation_context",
      });
      return;
    }
    try {
      if (Array.isArray(snapshotIds) && snapshotIds.length) {
        citationContext = buildCitationContext(context.userId, snapshotIds.map(String));
      }
      if (contextBody.projectSelection !== undefined) {
        const projectText = contextForDelivery(context.userId, host, threadId, contextBody.projectSelection);
        citationContext = { citations: citationContext?.citations ?? [],
          text: [citationContext?.text, projectText].filter(Boolean).join("\n\n").slice(0, 28_000) };
      }
    } catch (error) {
      if (error instanceof MentionRequestError) {
        res.status(error.status).json({
          error: error.message,
          code: error.code,
          capability: "citation_context",
        });
        return;
      }
      if (error instanceof ContextError || error instanceof WorkspaceScopeError) {
        res.status(error.status).json({ error: error.message, code: error.code });
        return;
      }
      throw error;
    }
    if (citationContext) items.unshift({ type: "text", text: citationContext.text });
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

  if (host.config.kind === "local") {
    const cwd = (typeof body.cwd === "string" && body.cwd.trim()) || cachedSession(host.id, threadId)?.session.cwd || null;
    captureTurnCheckpointSafe({ cwd, sessionId: threadId, label: checkpointLabelFromText(body.text) });
    const policies = permissionPolicies(String(body.permission ?? ""));
    try {
      const result = await withCodexInput(host, threadId, "structured", async (dispatch) => {
        const outcome = await sendLocalCodexEphemeralMessage({
          userId: context.userId,
          host,
          threadId,
          clientId,
          items,
          mode,
          hasAttachments,
          model: body.model ? String(body.model) : null,
          effort: body.effort ? String(body.effort) : null,
          approvalPolicy: policies.approvalPolicy,
          sandboxPolicy: policies.sandboxPolicy,
          cwd: cachedSession(host.id, threadId)?.session.cwd ?? null,
          dispatch,
        });
        if (outcome.mode === "queue") noteQueueAccepted();
        return outcome;
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      inputErrorResponse(error, res);
    }
    return;
  }

  const connection = connectionFor(context.userId, host);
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
      if (body.model || runtimeDefaults?.model) {
        turnParams.model = String(body.model ?? runtimeDefaults?.model);
      }
      if (body.effort || runtimeDefaults?.effort) {
        turnParams.effort = String(body.effort ?? runtimeDefaults?.effort);
      }
      const permission = String(body.permission ?? runtimeDefaults?.permission ?? "");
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

sessionInputRouter.post("/:id/sessions/:sid/interrupt", requireUser, async (req: Request, res: Response) => {
  const context = hostOr404(req, res);
  if (!context?.host) return;
  const host = context.host;
  const threadId = String(req.params.sid);
  if (isPaseoSessionId(threadId)) {
    res.status(409).json({
      error: "Paseo sessions are read-only mirrors",
      code: "conflict",
    });
    return;
  }
  if (threadId.startsWith("claude:")) {
    if (!claudeInputHandler?.interrupt) {
      res.status(409).json({
        error: "Claude Code sessions only support transcript reads and the native terminal",
        code: "conflict",
      });
      return;
    }
    try {
      const payload = await claudeInputHandler.interrupt({
        userId: context.userId,
        host,
        sessionId: threadId,
        nativeId: threadId.slice("claude:".length),
        body: (req.body ?? {}) as Record<string, unknown>,
      });
      res.json(payload);
    } catch (error) {
      inputErrorResponse(error, res);
    }
    return;
  }
  if (threadId.startsWith("agy:") && host.config.kind === "local") {
    const cid = threadId.slice("agy:".length);
    if (acpSessionFor(context.userId, host.id, cid)) {
      res.json(cancelAcpPrompt(context.userId, host.id, cid));
      return;
    }
    res.json(interruptLocalAgyResume(cid));
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (host.config.kind === "local") {
    try {
      const { turnId } = await withCodexInput(host, threadId, "structured", async (dispatch) =>
        interruptLocalCodexEphemeralTurn({
          userId: context.userId,
          host,
          threadId,
          turnId: String(body.turnId ?? ""),
          dispatch,
        }),
      );
      res.json({ ok: true, turnId });
    } catch (error) {
      inputErrorResponse(error, res);
    }
    return;
  }
  const connection = connectionFor(context.userId, host);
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
