import type { ProtocolErrorCode } from "@sovrel/mobile-contracts";
import { agentQueueForConfig } from "../../agents.js";
import { recordQueuedMessageIntent, type HostRow } from "../../db.js";
import { env } from "../../env.js";
import { connectionFor, newClientMessageId } from "../../hub.js";
import { buildCitationContext, MentionRequestError } from "../../mentions.js";
import { ContextError } from "../../pm/context/types.js";
import { contextForDelivery, projectForContextSession } from "../../pm/context/delivery.js";
import {
  interruptLocalCodexEphemeralTurn,
  sendLocalCodexEphemeralMessage,
} from "../../providers/codex/ephemeralTurn.js";
import {
  interruptLocalAgyResume,
  LocalAgyResumeError,
  sendLocalAgyResumeMessage,
} from "../../providers/agy/localResume.js";
import {
  AcpProviderError,
  acpSessionFor,
  cancelAcpPrompt,
  startAcpPrompt,
} from "../../providers/acp.js";
import { captureTurnCheckpointSafe, checkpointLabelFromText } from "../../git/checkpoints.js";
import { runRemote } from "../../rpc/host-connection.js";
import { RpcError } from "../../rpc/transport.js";
import { WorkspaceScopeError } from "../../hostPathScope.js";
import {
  InputWriteError,
  withCodexInput,
} from "../../codexInput.js";
import { sessionRuntimeDefaults } from "../../sessionRuntimeDefaults.js";
import { cachedSession } from "../../sessions.js";
import {
  resolveSessionAttachments,
  type ResolvedSessionAttachments,
} from "../../sessions/inputAttachments.js";
import {
  ImageAttachmentError,
  prepareImagePayloads,
  type PreparedImagePayload,
  type SessionImageAttachment,
} from "../../sessions/imagePayload.js";
import { isPaseoSessionId } from "../../sessions/localPaseoSessions.js";
import { TurnLeaseBusyError } from "../../sessions/turnLease.js";
import type {
  ClaudeSessionInputContext,
  ClaudeSessionInputHandler,
  SessionInputExecutionResult,
  SessionInputFailure,
  SessionInterruptInput,
  SessionMessageInput,
} from "./sessionInputTypes.js";

export type {
  ClaudeSessionInputContext,
  ClaudeSessionInputHandler,
  SessionInputExecutionResult,
  SessionInputFailure,
  SessionInterruptInput,
  SessionMessageInput,
} from "./sessionInputTypes.js";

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
  readonly status: number;
  readonly error: string;
  readonly code: string;
}

function failure(
  error: Omit<InputError, "ok">,
  extra: {
    readonly operationId?: string;
    readonly protocolCode?: ProtocolErrorCode;
    readonly protocolMessageKey?: string;
    readonly responseBody?: Record<string, unknown>;
  } = {},
): SessionInputFailure {
  return {
    ok: false,
    ...error,
    ...(extra.operationId ? { operationId: extra.operationId } : {}),
    ...(extra.protocolCode ? { protocolCode: extra.protocolCode } : {}),
    ...(extra.protocolMessageKey
      ? { protocolMessageKey: extra.protocolMessageKey }
      : {}),
    ...(extra.responseBody ? { responseBody: extra.responseBody } : {}),
  };
}

function attachmentFailure(
  error: ResolvedSessionAttachments["error"],
): SessionInputFailure | null {
  if (!error) return null;
  const protocolCode: ProtocolErrorCode =
    error.status === 404
      ? "not_found"
      : error.status === 409
        ? "provider_unsupported"
        : "invalid_params";
  return failure(error, { protocolCode });
}

function inputFailure(error: unknown): SessionInputFailure {
  if (error instanceof TurnLeaseBusyError) {
    return failure(
      {
        status: error.status,
        error: error.message,
        code: error.code,
      },
      {
        protocolCode: "conflict",
        protocolMessageKey: "mobile.error.session_busy",
        responseBody: error.toHttpBody() as unknown as Record<string, unknown>,
      },
    );
  }
  if (error instanceof InputWriteError) {
    return failure(
      {
        status: 409,
        error: error.message,
        code: error.code,
      },
      {
        ...(error.operationId ? { operationId: error.operationId } : {}),
        protocolCode:
          error.code === "operation_outcome_unknown"
            ? "operation_outcome_unknown"
            : "conflict",
      },
    );
  }
  if (error instanceof AcpProviderError) {
    return failure(
      { status: error.status, error: error.message, code: error.code },
      { protocolCode: "upstream_failed" },
    );
  }
  if (error instanceof LocalAgyResumeError) {
    return failure(
      { status: error.status, error: error.message, code: error.code },
      {
        protocolCode:
          error.status === 400 || error.status === 404 || error.status === 409
            ? "conflict"
            : "upstream_failed",
      },
    );
  }
  return failure(
    {
      status: 502,
      error: error instanceof Error ? error.message : "session input failed",
      code: "upstream_failed",
    },
    { protocolCode: "upstream_failed" },
  );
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

export async function executeSessionMessageInput(
  input: SessionMessageInput,
): Promise<SessionInputExecutionResult> {
  const { userId, host, threadId, body, signal } = input;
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
    (threadId.startsWith("claude:") || threadId.startsWith("agy:"))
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
  if (threadId.startsWith("claude:")) {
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
      const payload = await claudeInputHandler.sendMessage({
        userId,
        host,
        sessionId: threadId,
        nativeId: threadId.slice("claude:".length),
        body: {
          ...body,
          model: body.model ?? runtimeDefaults?.model ?? undefined,
          effort: body.effort ?? runtimeDefaults?.effort ?? undefined,
        },
        images: resolved.images,
        signal,
      });
      return { ok: true, payload };
    } catch (error) {
      return inputFailure(error);
    }
  }
  if (threadId.startsWith("agy:") && host.config.kind === "local") {
    const cid = threadId.slice("agy:".length);
    const text = String(body.text ?? "");
    const resolved = await resolveSessionAttachments(body, userId, host, {
      allowRemoteImageUrl: false,
    });
    const attachmentError = attachmentFailure(resolved.error);
    if (attachmentError) return attachmentError;
    const agyAcp = acpSessionFor(userId, host.id, cid);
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
        const payload = await startAcpPrompt(userId, host.id, cid, text, {
          images: preparedImages.map((image) => ({
            mimeType: image.mimeType,
            data: image.base64,
            media: image.media,
          })),
        });
        return { ok: true, payload };
      }
      const payload = await sendLocalAgyResumeMessage({
        userId,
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
  let citationContext: ReturnType<typeof buildCitationContext> | null = null;
  if (body.context !== undefined) {
    const contextBody = (body.context ?? {}) as Record<string, unknown>;
    const snapshotIds = contextBody.citationSnapshotIds;
    if (
      (snapshotIds !== undefined && !Array.isArray(snapshotIds)) ||
      (snapshotIds === undefined && contextBody.projectSelection === undefined)
    ) {
      return failure(
        {
          status: 400,
          error: "context.citationSnapshotIds must be an array",
          code: "validation_failed",
        },
        {
          protocolCode: "invalid_params",
          responseBody: {
            error: "context.citationSnapshotIds must be an array",
            code: "validation_failed",
            capability: "citation_context",
          },
        },
      );
    }
    try {
      if (Array.isArray(snapshotIds) && snapshotIds.length) {
        citationContext = buildCitationContext(
          userId,
          snapshotIds.map(String),
        );
      }
      if (contextBody.projectSelection !== undefined) {
        const projectText = contextForDelivery(
          userId,
          host,
          threadId,
          contextBody.projectSelection,
        );
        citationContext = {
          citations: citationContext?.citations ?? [],
          text: [citationContext?.text, projectText]
            .filter(Boolean)
            .join("\n\n")
            .slice(0, 28_000),
        };
      }
    } catch (error) {
      if (error instanceof MentionRequestError) {
        return failure(
          { status: error.status, error: error.message, code: error.code },
          {
            protocolCode: "invalid_params",
            responseBody: {
              error: error.message,
              code: error.code,
              capability: "citation_context",
            },
          },
        );
      }
      if (error instanceof ContextError || error instanceof WorkspaceScopeError) {
        return failure(
          { status: error.status, error: error.message, code: error.code },
          { protocolCode: "invalid_params" },
        );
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
    const policies = permissionPolicies(String(body.permission ?? ""));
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
  if (host.config.kind === "agent" && textOnly && text.trim()) {
    try {
      const result = await agentQueueForConfig(host.config, threadId, text);
      if (result?.ok) return true;
    } catch {
      // Try the in-process queue below.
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
    // Fall through to the CLI queue, which the desktop app drains too.
  }
  if (!textOnly || !text.trim()) return false;
  if (host.config.kind === "agent") return false;
  const bin = host.config.codexBin || env.codexBin;
  const result = runRemote(
    host.config,
    [bin, "queue", "--thread", threadId, "--message", text, "--resume"],
    90_000,
  );
  return result.ok;
}

export async function executeSessionInterruptInput(
  input: SessionInterruptInput,
): Promise<SessionInputExecutionResult> {
  const { userId, host, threadId, body } = input;
  if (isPaseoSessionId(threadId)) {
    return failure(
      { status: 409, error: "Paseo sessions are read-only mirrors", code: "conflict" },
      { protocolCode: "provider_unsupported" },
    );
  }
  if (threadId.startsWith("claude:")) {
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
        sessionId: threadId,
        nativeId: threadId.slice("claude:".length),
        body,
      });
      return { ok: true, payload };
    } catch (error) {
      return inputFailure(error);
    }
  }
  if (threadId.startsWith("agy:") && host.config.kind === "local") {
    const cid = threadId.slice("agy:".length);
    if (acpSessionFor(userId, host.id, cid)) {
      return { ok: true, payload: cancelAcpPrompt(userId, host.id, cid) };
    }
    return { ok: true, payload: interruptLocalAgyResume(cid) };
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

export function projectSessionContext(
  userId: string,
  host: HostRow,
  sessionId: string,
): { projectId: string | null } {
  return { projectId: projectForContextSession(userId, host, sessionId) };
}
