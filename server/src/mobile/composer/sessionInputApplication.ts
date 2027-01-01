import { hostSupportsAgy, interruptAgyConversation, sendAgyMessage } from "../../agy.js";
import { agentQueueForConfig } from "../../agents.js";
import { recordQueuedMessageIntent, type HostRow } from "../../db.js";
import { env } from "../../env.js";
import { connectionFor, newClientMessageId } from "../../hub.js";
import { MentionRequestError } from "../../mentions.js";
import { citationFailureResponse } from "../../mentions/injectContext.js";
import { resolveOutboundMentionContext } from "../../mentions/injectWorkspaceMentions.js";
import { ContextError } from "../../pm/context/types.js";
import { contextForDelivery, projectForContextSession } from "../../pm/context/delivery.js";
import { interruptLocalCodexEphemeralTurn, sendLocalCodexEphemeralMessage } from "../../providers/codex/ephemeralTurn.js";
import { preflightCodexCommandRunner } from "../../providers/codex/commandRunnerCapability.js";
import {
  interruptLocalAgyResume,
  sendLocalAgyResumeMessage,
} from "../../providers/agy/localResume.js";
import { createLocalClaudeSessionInputHandler } from "../../providers/claude/sessionInputHandler.js";
import {
  acpSessionFor,
  cancelAcpPrompt,
  hostSupportsAcp,
  setAcpConfigOption,
  startAcpPrompt,
} from "../../providers/acp.js";
import { syncAcpPromptConfig } from "../../providers/acp/commands.js";
import { ensureAcpSessionForMessage } from "../../providers/agy/acpHydrate.js";
import { captureTurnCheckpointSafe, checkpointLabelFromText } from "../../git/checkpoints.js";
import { runRemote } from "../../rpc/host-connection.js";
import { RpcError } from "../../rpc/transport.js";
import { WorkspaceScopeError } from "../../hostPathScope.js";
import { InputWriteError, withCodexInput } from "../../codexInput.js";
import { effectiveCodexInputPermission } from "./sessionInputPermission.js";
import { sessionRuntimeDefaults } from "../../sessionRuntimeDefaults.js";
import { cachedSession } from "../../sessions.js";
import {
  resolveSessionAttachments,
} from "../../sessions/inputAttachments.js";
import {
  ImageAttachmentError,
  prepareImagePayloads,
  type PreparedImagePayload,
  type SessionImageAttachment,
} from "../../sessions/imagePayload.js";
import { isPaseoSessionId } from "../../sessions/localPaseoSessions.js";
import { recordSovrelSessionTouch } from "../../sessions/provenance.js";
import {
  attachmentFailure,
  failure,
  inputFailure,
  permissionPolicies,
  codexRuntimePermissionForSessionInput,
} from "./sessionInputErrors.js";
import type {
  ClaudeSessionInputContext,
  ClaudeSessionInputHandler,
  SessionInputExecutionResult,
  SessionInputFailure,
  SessionInterruptInput,
  SessionMessageInput,
  SessionInputTarget,
} from "./sessionInputTypes.js";

export type {
  ClaudeSessionInputContext,
  ClaudeSessionInputHandler,
  SessionInputExecutionResult,
  SessionInputFailure,
  SessionInterruptInput,
  SessionMessageInput,
  SessionInputTarget,
} from "./sessionInputTypes.js";

let claudeInputHandler: ClaudeSessionInputHandler | null =
  createLocalClaudeSessionInputHandler();

export function registerClaudeSessionInputHandler(
  handler: ClaudeSessionInputHandler | null,
): void {
  claudeInputHandler = handler;
}

export function hasClaudeSessionInputHandler(): boolean {
  return claudeInputHandler !== null;
}

async function inputItems(
  body: Record<string, unknown>,
  userId: string,
  host: HostRow,
): Promise<{ items: unknown[]; failure: SessionInputFailure | null }> {
  const text = String(body.text ?? "");
  const resolved = await resolveSessionAttachments(body, userId, host, {
    allowRemoteImageUrl: true,
  });
  const attachmentError = attachmentFailure(resolved.error);
  if (attachmentError) return { items: [], failure: attachmentError };
  const items: unknown[] = [];
  if (text.trim()) items.push({ type: "text", text });
  items.push(...resolved.items);
  return { items, failure: null };
}

async function agyAcpImages(
  host: HostRow,
  images: readonly SessionImageAttachment[],
  signal?: AbortSignal,
): Promise<PreparedImagePayload[]> {
  return images.length > 0 ? prepareImagePayloads(host, images, "agy", {}, signal) : [];
}

async function activeTurnId(
  connection: ReturnType<typeof connectionFor>,
  threadId: string,
  requireLive = false,
): Promise<string | null> {
  try {
    const result = await connection.request<{ data?: unknown[] }>(
      "thread/turns/list",
      { threadId, limit: 2, sortDirection: "desc", itemsView: "summary" },
      12_000,
    );
    if (requireLive && !Array.isArray(result?.data)) {
      throw new Error("Codex did not return turn state");
    }
    const newest = (result.data ?? [])[0] as Record<string, unknown> | undefined;
    if (!newest) return null;
    const status = String(newest.status ?? "").toLowerCase().replaceAll("_", "");
    if (["inprogress", "running", "active"].includes(status)) {
      if (requireLive && !newest.id) {
        throw new Error("Codex did not identify the active turn");
      }
      return String(newest.id ?? "");
    }
    if (
      requireLive &&
      !["completed", "interrupted", "failed", "cancelled", "canceled"].includes(status)
    ) {
      throw new Error("Codex returned an unrecognized turn state");
    }
    return null;
  } catch (error) {
    if (
      requireLive &&
      error instanceof RpcError &&
      error.method === "thread/turns/list" &&
      error.code === -32600 &&
      /not materialized yet; thread\/turns\/list is unavailable before first user message/i.test(
        error.message,
      )
    ) {
      return null;
    }
    if (requireLive) throw error;
    const cached = cachedSession(connection.host.id, threadId);
    const newest = cached?.turns.at(-1);
    if (newest && /inprogress|running|active/i.test(newest.status)) return newest.id;
    return null;
  }
}

export async function executeSessionMessageInput(input: SessionMessageInput): Promise<SessionInputExecutionResult> {
  const result = await runSessionMessageInput(input);
  if (result.ok) try { recordSovrelSessionTouch({ userId: input.userId, hostId: input.host.id, provider: input.target.provider, nativeId: input.target.nativeId, sourceKind: "cli" }); } catch { /* ignore */ }
  return result;
}
async function runSessionMessageInput(input: SessionMessageInput): Promise<SessionInputExecutionResult> {
  const { userId, host, target, body, signal } = input;
  const { provider, nativeId, threadId } = target;
  const runtimeDefaults = sessionRuntimeDefaults(userId, host.id, threadId);
  if (
    body.context !== undefined &&
    (!body.context || typeof body.context !== "object" || Array.isArray(body.context))
  ) {
    return failure(
      { status: 400, error: "Invalid message context", code: "validation_failed" },
      { protocolCode: "invalid_params" },
    );
  }
  const requestedContext = body.context as Record<string, unknown> | undefined;
  if (
    requestedContext?.projectSelection !== undefined &&
    provider !== "codex"
  ) {
    return failure(
      {
        status: 409,
        error: "Project references are not supported by this provider",
        code: "context_unsupported",
      },
      { protocolCode: "provider_unsupported" },
    );
  }
  if (isPaseoSessionId(threadId)) {
    return failure(
      { status: 409, error: "Paseo sessions are read-only mirrors", code: "conflict" },
      { protocolCode: "provider_unsupported" },
    );
  }
  if (provider === "claude-code") {
    const resolved = await resolveSessionAttachments(body, userId, host, {
      allowRemoteImageUrl: false,
    });
    const attachmentError = attachmentFailure(resolved.error);
    if (attachmentError) return attachmentError;
    if (!claudeInputHandler) {
      return failure(
        {
          status: 409,
          error: "Claude Code sessions only support transcript reads and the native terminal",
          code: "conflict",
        },
        { protocolCode: "provider_unsupported" },
      );
    }
    try {
      const rawText = String(body.text ?? body.prompt ?? "");
      const claudeCwd = (typeof body.cwd === "string" && body.cwd.trim()) || cachedSession(host.id, threadId)?.session.cwd || null;
      const ctx = await resolveOutboundMentionContext({ userId, host, cwd: claudeCwd, body, userText: rawText });
      const payload = await claudeInputHandler.sendMessage({
        userId, host, target, sessionId: threadId, nativeId,
        body: {
          ...body,
          ...(ctx.combinedContext ? { text: ctx.textWithContext, context: undefined } : {}),
          model: body.model ?? runtimeDefaults?.model ?? undefined,
          effort: body.effort ?? runtimeDefaults?.effort ?? undefined,
        },
        images: resolved.images, signal,
      });
      return { ok: true, payload };
    } catch (error) {
      if (error instanceof MentionRequestError) return citationFailureResponse(error);
      return inputFailure(error);
    }
  }
  if (provider === "agy") {
    const cid = nativeId;
    const text = String(body.text ?? "");
    const isLocal = host.config.kind === "local";
    const isAgent = host.config.kind === "agent" && hostSupportsAgy(host);
    let agyAcp = acpSessionFor(userId, host.id, cid);
    if (!isLocal && !isAgent && !agyAcp && !hostSupportsAcp(host)) {
      return failure(
        {
          status: 409,
          error: "This AGY session is not connected to a supported provider",
          code: "provider_unsupported",
        },
        { protocolCode: "provider_unsupported" },
      );
    }
    const resolved = await resolveSessionAttachments(body, userId, host, {
      allowRemoteImageUrl: false,
    });
    const attachmentError = attachmentFailure(resolved.error);
    if (attachmentError) return attachmentError;
    const initialAgyCwd = (typeof body.cwd === "string" && body.cwd.trim()) || agyAcp?.cwd || cachedSession(host.id, threadId)?.session.cwd || null;
    let outboundText = text;
    try {
      const ctx = await resolveOutboundMentionContext({
        userId, host, cwd: initialAgyCwd, body, userText: text, clampForAgyAgent: isAgent && !isLocal,
      });
      outboundText = ctx.textWithContext;
    } catch (error) {
      if (error instanceof MentionRequestError) return citationFailureResponse(error);
      throw error;
    }
    if (isAgent && !isLocal) {
      if (resolved.images.length > 0) {
        return failure(
          {
            status: 409,
            error: "AGY agent transport does not accept image attachments",
            code: "image_input_unsupported",
          },
          { protocolCode: "provider_unsupported" },
        );
      }
      captureTurnCheckpointSafe({
        cwd: typeof body.cwd === "string" ? body.cwd : null,
        sessionId: threadId,
        label: checkpointLabelFromText(text),
      });
      try {
        const payload = await sendAgyMessage(userId, host, cid, outboundText);
        return { ok: true, payload };
      } catch (error) {
        return inputFailure(error);
      }
    }
    if (
      !agyAcp &&
      hostSupportsAcp(host) &&
      (resolved.images.length > 0 || !isLocal)
    ) {
      try {
        agyAcp = await ensureAcpSessionForMessage({
          userId,
          host,
          cid,
          bodyCwd: typeof body.cwd === "string" ? body.cwd : null,
          requireImageInput: resolved.images.length > 0,
        });
      } catch (error) {
        return inputFailure(error);
      }
    }
    let preparedImages: PreparedImagePayload[] = [];
    if (agyAcp && resolved.images.length > 0) {
      try {
        preparedImages = await agyAcpImages(host, resolved.images, signal);
      } catch (error) {
        if (error instanceof ImageAttachmentError) {
          return failure(
            { status: error.status, error: error.message, code: error.code },
            { protocolCode: "invalid_params" },
          );
        }
        throw error;
      }
    } else if (!agyAcp && resolved.images.length > 0) {
      return failure(
        {
          status: 409,
          error: "Native AGY resume does not accept image attachments; use an ACP session",
          code: "image_input_unsupported",
        },
        { protocolCode: "provider_unsupported" },
      );
    }
    const agyCwd =
      (typeof body.cwd === "string" && body.cwd.trim()) ||
      agyAcp?.cwd ||
      cachedSession(host.id, threadId)?.session.cwd ||
      null;
    captureTurnCheckpointSafe({
      cwd: agyCwd,
      sessionId: threadId,
      label: checkpointLabelFromText(text),
    });
    try {
      if (agyAcp) {
        await syncAcpPromptConfig(userId, host.id, cid, {
          model: typeof body.model === "string" ? body.model : runtimeDefaults?.model ?? null,
          effort: typeof body.effort === "string" ? body.effort : runtimeDefaults?.effort ?? null,
          mode: typeof body.mode === "string" ? body.mode : runtimeDefaults?.mode ?? null,
        }, setAcpConfigOption);
        const payload = await startAcpPrompt(userId, host.id, cid, outboundText, {
          images: preparedImages.map((image) => ({
            mimeType: image.mimeType,
            data: image.base64,
            media: image.media,
          })),
        });
        return { ok: true, payload };
      }
      if (!isLocal) {
        return failure(
          { status: 409, error: "Could not resolve workspace directory for remote AGY session", code: "path_unverified" },
          { protocolCode: "invalid_params" },
        );
      }
      const payload = await sendLocalAgyResumeMessage({
        userId,
        host,
        conversationId: cid,
        text: outboundText,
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
      return { ok: true, payload: payload as unknown as Record<string, unknown> };
    } catch (error) {
      return inputFailure(error);
    }
  }
  const resolvedInput = await inputItems(body, userId, host);
  if (resolvedInput.failure) return resolvedInput.failure;
  const items = resolvedInput.items;
  if (!items.length) {
    return failure(
      { status: 400, error: "message is empty", code: "validation_failed" },
      { protocolCode: "invalid_params" },
    );
  }
  let citationContext: { text: string } | null = null;
  const codexCwd = (typeof body.cwd === "string" && body.cwd.trim()) || cachedSession(host.id, threadId)?.session.cwd || null;
  try {
    const contextBody = (body.context ?? {}) as Record<string, unknown>;
    const injected = await resolveOutboundMentionContext({ userId, host, cwd: codexCwd, body, userText: String(body.text ?? "") });
    if (injected.combinedContext) citationContext = { text: injected.combinedContext };
    else if (body.context !== undefined && contextBody.citationSnapshotIds === undefined && contextBody.workspaceMentions === undefined && contextBody.projectSelection === undefined) {
      throw new MentionRequestError("context.citationSnapshotIds must be an array", 400, "validation_failed");
    }
    if (contextBody.projectSelection !== undefined) {
      const projectText = contextForDelivery(userId, host, threadId, contextBody.projectSelection);
      citationContext = { text: [citationContext?.text, projectText].filter(Boolean).join("\n\n").slice(0, 28_000) };
    }
  } catch (error) {
    if (error instanceof MentionRequestError) return citationFailureResponse(error);
    if (error instanceof ContextError || error instanceof WorkspaceScopeError) {
      return failure({ status: error.status, error: error.message, code: error.code }, { protocolCode: "invalid_params" });
    }
    throw error;
  }
  if (citationContext) items.unshift({ type: "text", text: citationContext.text });
  const mode = String(body.mode ?? "auto");
  const effectivePermission = effectiveCodexInputPermission({
    host, threadId, requested: body.permission, runtimeDefault: runtimeDefaults?.permission,
    persist: body.persistPermission !== false,
  });
  const clientId = newClientMessageId();
  const hasAttachments = items.some(
    (item) => String((item as Record<string, unknown>).type ?? "") !== "text",
  );
  const noteQueueAccepted = () => {
    try {
      recordQueuedMessageIntent({
        userId,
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
    const cwd =
      (typeof body.cwd === "string" && body.cwd.trim()) ||
      cachedSession(host.id, threadId)?.session.cwd ||
      null;
    captureTurnCheckpointSafe({
      cwd,
      sessionId: threadId,
      label: checkpointLabelFromText(body.text),
    });
    const policies = permissionPolicies(effectivePermission);
    try {
      const result = await withCodexInput(host, threadId, "structured", async (dispatch) => {
        const outcome = await sendLocalCodexEphemeralMessage({
          userId,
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
      return { ok: true, payload: { ok: true, ...result } };
    } catch (error) {
      return inputFailure(error);
    }
  }

  const connection = connectionFor(userId, host);
  try {
    const permission = effectivePermission;
    await preflightCodexCommandRunner({
      request: connection, host, cwd: codexCwd,
      permission: codexRuntimePermissionForSessionInput(permission),
    });
    const result = await withCodexInput(
      host,
      threadId,
      "structured",
      async (dispatch, managed) => {
        const runningTurnId = await activeTurnId(connection, threadId, managed);
        const queue = async () => {
          if (managed) {
            await dispatch(() =>
              connection.request("thread/queue/add", {
                threadId,
                clientUserMessageId: clientId,
                input: items,
              }),
            );
          } else if (
            !(await queueMessage(
              connection,
              host,
              threadId,
              clientId,
              items,
              String(body.text ?? ""),
              citationContext === null,
            ))
          ) {
            throw new Error("could not queue the message");
          }
          noteQueueAccepted();
        };
        if (runningTurnId && (mode === "steer" || hasAttachments)) {
          await dispatch(() =>
            connection.request("turn/steer", {
              threadId,
              expectedTurnId: runningTurnId,
              clientUserMessageId: clientId,
              input: items,
            }),
          );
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
          } else if (/active writer/i.test((error as Error).message)) {
            if (managed) {
              throw new InputWriteError("conflict", "Codex reported another active writer");
            }
            await queue();
            return { mode: "queue", queued: true, detail: "session is open in another client" };
          } else {
            throw error;
          }
        }
        const turnParams: Record<string, unknown> = {
          threadId,
          clientUserMessageId: clientId,
          input: items,
        };
        if (body.model || runtimeDefaults?.model) {
          turnParams.model = String(body.model ?? runtimeDefaults?.model);
        }
        if (body.effort || runtimeDefaults?.effort) {
          turnParams.effort = String(body.effort ?? runtimeDefaults?.effort);
        }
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
        const turn = await dispatch(() =>
          connection.request<{ turn?: { id?: string } }>(
            "turn/start",
            turnParams,
            180_000,
          ),
        );
        return { mode: "start", turnId: turn?.turn?.id ?? null };
      },
    );
    return { ok: true, payload: { ok: true, ...result } };
  } catch (error) {
    return inputFailure(error);
  }
}

export async function queueMessage(
  connection: ReturnType<typeof connectionFor>,
  host: HostRow,
  threadId: string,
  clientId: string,
  items: unknown[],
  text: string,
  allowLegacyText = true,
  runLegacyQueue: typeof runRemote = runRemote,
): Promise<boolean> {
  const textOnly =
    allowLegacyText &&
    !items.some((item) => String((item as Record<string, unknown>).type ?? "") !== "text");
  if (host.config.kind === "agent" && textOnly && text.trim()) {
    try {
      const result = await agentQueueForConfig(host.config, threadId, text);
      if (result?.ok) return true;
    } catch (error) {
      if (!/agent is not connected/i.test((error as Error).message)) throw error;
    }
  }
  if (connection.connected) {
    try {
      await connection.request("thread/queue/add", {
        threadId,
        clientUserMessageId: clientId,
        input: items,
      });
      return true;
    } catch (error) {
      if (!isQueueMethodUnsupported(error)) throw error;
    }
  }
  if (!textOnly || !text.trim()) return false;
  if (host.config.kind === "agent") return false;
  const bin = host.config.codexBin || env.codexBin;
  const result = runLegacyQueue(
    host.config,
    [bin, "queue", "--thread", threadId, "--message", text, "--resume"],
    90_000,
  );
  return result.ok;
}

function isQueueMethodUnsupported(error: unknown): boolean {
  return (
    error instanceof RpcError &&
    (error.code === -32601 ||
      (error.code === -32600 &&
        /method not found|unsupported|unknown method/i.test(error.message)))
  );
}

export interface SessionInterruptRuntime {
  readonly interruptLocalAgy?: typeof interruptLocalAgyResume;
  readonly interruptAgyConversation?: typeof interruptAgyConversation;
}

export async function executeSessionInterruptInput(
  input: SessionInterruptInput,
  runtime: SessionInterruptRuntime = {},
): Promise<SessionInputExecutionResult> {
  const { userId, host, target, body } = input;
  const { provider, nativeId, threadId } = target;
  if (isPaseoSessionId(threadId)) {
    return failure(
      { status: 409, error: "Paseo sessions are read-only mirrors", code: "conflict" },
      { protocolCode: "provider_unsupported" },
    );
  }
  if (provider === "claude-code") {
    if (!claudeInputHandler?.interrupt) {
      return failure(
        {
          status: 409,
          error: "Claude Code sessions only support transcript reads and the native terminal",
          code: "conflict",
        },
        { protocolCode: "provider_unsupported" },
      );
    }
    try {
      const payload = await claudeInputHandler.interrupt({
        userId,
        host,
        target,
        sessionId: threadId,
        nativeId,
        body,
      });
      if (payload.ok === false) {
        return interruptNotApplied("Claude Code");
      }
      return { ok: true, payload };
    } catch (error) {
      return inputFailure(error);
    }
  }
  if (provider === "agy") {
    const cid = nativeId;
    if (acpSessionFor(userId, host.id, cid)) {
      const canceled = cancelAcpPrompt(userId, host.id, cid);
      if (!canceled.ok) {
        return failure(
          {
            status: 502,
            error: "AGY ACP did not confirm interrupt delivery",
            code: "operation_outcome_unknown",
          },
          { protocolCode: "operation_outcome_unknown" },
        );
      }
      return { ok: true, payload: canceled };
    }
    if (host.config.kind === "local") {
      const payload = (runtime.interruptLocalAgy ?? interruptLocalAgyResume)(cid);
      if (!payload.ok) return interruptNotApplied("AGY");
      return { ok: true, payload };
    }
    if (host.config.kind === "agent" && hostSupportsAgy(host)) {
      try {
        const payload = await (
          runtime.interruptAgyConversation ?? interruptAgyConversation
        )(userId, host, cid);
        if (payload.ok === false) return interruptNotApplied("AGY");
        return {
          ok: true,
          payload,
        };
      } catch (error) {
        return inputFailure(error);
      }
    }
    return failure(
      {
        status: 409,
        error: "This AGY session is not connected to a supported provider",
        code: "provider_unsupported",
      },
      { protocolCode: "provider_unsupported" },
    );
  }
  if (host.config.kind === "local") {
    try {
      const { turnId } = await withCodexInput(
        host,
        threadId,
        "structured",
        async (dispatch) =>
          interruptLocalCodexEphemeralTurn({
            userId,
            host,
            threadId,
            turnId: String(body.turnId ?? ""),
            dispatch,
          }),
      );
      return { ok: true, payload: { ok: true, turnId } };
    } catch (error) {
      return inputFailure(error);
    }
  }
  const connection = connectionFor(userId, host);
  try {
    const turnId = await withCodexInput(
      host,
      threadId,
      "structured",
      async (dispatch, managed) => {
        const target = String(body.turnId ?? "") || (await activeTurnId(connection, threadId, managed));
        if (!target) throw new InputWriteError("conflict", "no running turn");
        const interrupt = () =>
          dispatch(() =>
            connection.request("turn/interrupt", { threadId, turnId: target }, 60_000),
          );
        try {
          await interrupt();
        } catch (error) {
          if (
            managed &&
            (!(error instanceof RpcError) || /active writer/i.test(error.message))
          ) {
            throw error;
          }
          if (!/active writer|thread not found|not loaded/i.test((error as Error).message)) {
            throw error;
          }
          await connection.request("thread/resume", { threadId }, 30_000);
          await interrupt();
        }
        return target;
      },
    );
    return { ok: true, payload: { ok: true, turnId } };
  } catch (error) {
    return inputFailure(error);
  }
}

function interruptNotApplied(providerLabel: string): SessionInputFailure {
  return failure(
    {
      status: 409,
      error: `${providerLabel} did not interrupt an active turn`,
      code: "conflict",
    },
    { protocolCode: "conflict" },
  );
}

export function projectSessionContext(
  userId: string,
  host: HostRow,
  sessionId: string,
): { projectId: string | null } {
  return { projectId: projectForContextSession(userId, host, sessionId) };
}
