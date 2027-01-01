import crypto from "node:crypto";

import { loadSecret } from "../env.js";
import {
  executeSessionInterruptInput,
  executeSessionMessageInput,
  type SessionInputExecutionResult,
} from "../mobile/composer/sessionInputApplication.js";
import type {
  SessionInterruptInput,
  SessionMessageInput,
} from "../mobile/composer/sessionInputTypes.js";
import {
  beginAgentMessage,
  bindAgentMessageTarget,
  deleteAcceptedAgentMessage,
  getAgentMessage,
  getLatestAgentMessageSequence,
  listAgentMessageEvents,
  listAgentMessages as listAgentMessageRows,
  recordAgentMessageOutcomeUnknown,
  recordAgentMessageReceipt,
  type AgentMessageRow,
} from "../db/agentMessages.js";
import {
  acquireAgentMessageDispatchLease,
  assertAgentMessageDispatchLease,
  clearAgentMessageDispatchLease,
} from "../db/agentMessageDispatchLease.js";
import { publishAgentMessageEvent } from "./eventBus.js";
import {
  AGENT_MESSAGE_MAX_TEXT_BYTES,
  AgentMessageError,
  isTerminalAgentMessage,
  parseAgentMessageCursor,
  type AgentMessageEventsResponse,
  type AgentMessageMode,
  type AgentMessageRecord,
} from "./contracts.js";
import { presentAgentMessage, presentAgentMessageEvent } from "./presentation.js";
import { SessionInputPreconditionError } from "../mobile/composer/sessionInputErrors.js";
import {
  listAgentMessageTargets,
  normalizeAgentMessageTarget,
  resolveAgentMessageTarget,
  type RawAgentMessageTarget,
} from "./targets.js";
import {
  ensureAgentMessageTracking,
  type AgentMessageTrackingRuntime,
} from "./tracker.js";

const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ID_LIMIT = 500;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const ALLOWED_BODY_KEYS = new Set([
  "messageId",
  "target",
  "mode",
  "text",
  "expectedTurnId",
]);
const PREWRITE_CODES = new Set([
  "validation_failed",
  "context_unsupported",
  "provider_unsupported",
  "image_input_unsupported",
  "path_unverified",
  "codex_command_runner_unavailable",
  "permission_blocked",
  "session_busy_external",
  "session_input_conflict",
  "dispatch_lease_invalid",
  "agent_generation_retired",
  "agent_target_changed",
]);

const requestDigestKey = crypto
  .createHmac("sha256", loadSecret())
  .update("sovrel:cross-host-agent-message:request:v1")
  .digest();

export interface AgentMessageRuntime {
  listTargets?: typeof listAgentMessageTargets;
  resolveTarget?: (
    userId: string,
    target: RawAgentMessageTarget,
    options?: { signal?: AbortSignal },
  ) => Promise<Awaited<ReturnType<typeof resolveAgentMessageTarget>>>;
  sendMessage?: (input: SessionMessageInput) => Promise<SessionInputExecutionResult>;
  interrupt?: (input: SessionInterruptInput) => Promise<SessionInputExecutionResult>;
  track?: typeof ensureAgentMessageTracking;
  tracking?: AgentMessageTrackingRuntime;
}

function normalizedMessageId(value: unknown): string {
  const messageId = String(value ?? "").trim();
  if (!MESSAGE_ID.test(messageId)) {
    throw new AgentMessageError(
      400,
      "validation_failed",
      "messageId must be a UUID",
    );
  }
  return messageId.toLowerCase();
}

function normalizedMode(value: unknown): AgentMessageMode {
  const mode = String(value ?? "").trim();
  if (mode !== "queue" && mode !== "steer" && mode !== "interrupt") {
    throw new AgentMessageError(
      400,
      "validation_failed",
      "mode must be queue, steer, or interrupt",
    );
  }
  return mode;
}

function normalizedText(value: unknown): string {
  const text = String(value ?? "").trim();
  if (!text) {
    throw new AgentMessageError(400, "validation_failed", "text is required");
  }
  if (
    /[\u0000\ufffe\uffff]/.test(text)
    || Buffer.byteLength(text, "utf8") > AGENT_MESSAGE_MAX_TEXT_BYTES
  ) {
    throw new AgentMessageError(
      400,
      "validation_failed",
      "text must be valid UTF-8 and at most 64 KiB",
    );
  }
  return text;
}

function normalizedTurnId(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  const turnId = String(value).trim();
  if (!turnId || turnId.length > ID_LIMIT || CONTROL_CHARS.test(turnId)) {
    throw new AgentMessageError(400, "validation_failed", "expectedTurnId is invalid");
  }
  return turnId;
}

function requestDigest(value: {
  messageId: string;
  target: RawAgentMessageTarget;
  mode: AgentMessageMode;
  text: string;
  expectedTurnId: string | null;
}): string {
  const canonical = JSON.stringify([
    value.messageId,
    value.target.userId ?? "",
    value.target.hostId,
    value.target.providerId,
    value.target.providerInstanceId,
    value.target.sessionId,
    value.target.agentGeneration,
    value.mode,
    value.text,
    value.expectedTurnId,
  ]);
  return crypto.createHmac("sha256", requestDigestKey).update(canonical).digest("hex");
}

function activeKey(userId: string, messageId: string): string {
  return `${userId}\u0000${messageId}`;
}

const activeMessages = new Set<string>();

function publish(rowEvent: {
  row?: AgentMessageRow | null;
  event?: import("../db/agentMessages.js").AgentMessageEventRow | null;
} | null): void {
  if (!rowEvent?.row || !rowEvent.event) return;
  publishAgentMessageEvent(
    rowEvent.row.userId,
    presentAgentMessageEvent(rowEvent.event),
  );
}

function resultPayloadMode(payload: Record<string, unknown>): string {
  return String(payload.mode ?? "");
}

function resultTurnId(payload: Record<string, unknown>): string | null {
  const value = payload.turnId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function mapPrewriteFailure(status: number, code: string): AgentMessageError {
  if (code === "codex_command_runner_unavailable" || code === "permission_blocked") {
    return new AgentMessageError(
      409,
      "permission_blocked",
      "the target Agent's constrained permission runner is unavailable",
    );
  }
  if (code === "session_busy_external" || code === "session_input_conflict") {
    return new AgentMessageError(
      409,
      "target_busy",
      "the target Agent session is controlled by another active input channel",
    );
  }
  if (code === "provider_unsupported" || code === "path_unverified") {
    return new AgentMessageError(
      409,
      "target_not_messageable",
      "the target Provider session cannot accept live messages",
    );
  }
  if (
    code === "dispatch_lease_invalid"
    || code === "agent_generation_retired"
    || code === "agent_target_changed"
  ) {
    return new AgentMessageError(
      409,
      code,
      "the target Host or Agent generation changed before Provider dispatch",
    );
  }
  return new AgentMessageError(
    status >= 400 && status < 500 ? status : 409,
    code || "target_not_messageable",
    "the target Agent rejected the message before dispatch",
  );
}

function freezeOutcomeUnknown(
  userId: string,
  messageId: string,
  code: string,
  message: string,
): AgentMessageRecord {
  const result = recordAgentMessageOutcomeUnknown({
    userId,
    messageId,
    at: Date.now(),
    errorCode: code,
    errorMessage: message,
  });
  publish(result);
  return presentAgentMessage(getAgentMessage(userId, messageId)!);
}

function isNoRunningTurn(result: Extract<SessionInputExecutionResult, { ok: false }>): boolean {
  return result.code === "conflict" && /no running turn|did not interrupt an active turn/i.test(result.error);
}

export async function submitAgentMessage(
  userId: string,
  input: Record<string, unknown>,
  runtime: AgentMessageRuntime = {},
  signal?: AbortSignal,
): Promise<{ record: AgentMessageRecord; replayed: boolean }> {
  for (const key of Object.keys(input)) {
    if (!ALLOWED_BODY_KEYS.has(key)) {
      throw new AgentMessageError(
        400,
        "permission_widening_forbidden",
        "cross-host messages accept text only; permission, sandbox, cwd, and shell fields are not allowed",
      );
    }
  }
  const messageId = normalizedMessageId(input.messageId);
  const target = normalizeAgentMessageTarget(input.target);
  if (target.userId && target.userId !== userId) {
    throw new AgentMessageError(
      409,
      "agent_identity_mismatch",
      "target owner does not match the authenticated user",
    );
  }
  const mode = normalizedMode(input.mode);
  const text = normalizedText(input.text);
  const expectedTurnId = normalizedTurnId(input.expectedTurnId);
  const digest = requestDigest({ messageId, target, mode, text, expectedTurnId });
  const started = beginAgentMessage({
    userId,
    messageId,
    requestDigest: digest,
    hostId: target.hostId,
    providerId: target.providerId,
    providerInstanceId: target.providerInstanceId,
    sessionId: target.sessionId,
    agentGeneration: target.agentGeneration,
    mode,
  });
  if (started.state === "conflict") {
    throw new AgentMessageError(
      409,
      "message_id_conflict",
      "messageId was already used for a different message",
    );
  }
  publish(started);
  const key = activeKey(userId, messageId);
  if (started.state === "existing") {
    const row = started.row!;
    if (
      activeMessages.has(key)
      || row.receiptState !== "accepted"
      || isTerminalAgentMessage(presentAgentMessage(row))
    ) {
      return { record: presentAgentMessage(row), replayed: true };
    }
    return {
      record: freezeOutcomeUnknown(
        userId,
        messageId,
        "interrupted_before_dispatch",
        "the Gateway stopped before the target response was durably settled",
      ),
      replayed: true,
    };
  }

  activeMessages.add(key);
  let resolved: Awaited<ReturnType<typeof resolveAgentMessageTarget>>;
  try {
    resolved = await (runtime.resolveTarget ?? resolveAgentMessageTarget)(
      userId,
      target,
      { signal },
    );
  } catch (error) {
    deleteAcceptedAgentMessage(userId, messageId);
    activeMessages.delete(key);
    throw error;
  }
  bindAgentMessageTarget({
    userId,
    messageId,
    nativeId: resolved.target.nativeId,
    cwd: resolved.target.cwd,
    hostUpdatedAt: resolved.host.updatedAt,
    connectionEpoch: resolved.connectionEpoch,
  });
  const lease = acquireAgentMessageDispatchLease({ userId, messageId });
  if (!lease.ok) {
    deleteAcceptedAgentMessage(userId, messageId);
    activeMessages.delete(key);
    throw new AgentMessageError(409, lease.code, lease.message);
  }
  const beforeWrite = (): void => {
    const checked = assertAgentMessageDispatchLease({
      userId,
      messageId,
      token: lease.token,
    });
    if (!checked.ok) {
      throw new SessionInputPreconditionError(
        409,
        checked.code,
        checked.message,
      );
    }
  };

  const sessionTarget = {
    provider: target.providerId,
    nativeId: resolved.target.nativeId,
    threadId: target.sessionId,
  };
  const sendSignal = signal ?? new AbortController().signal;
  let interruptedTurnId: string | null = null;
  try {
    if (mode === "interrupt") {
      const interrupted = await (runtime.interrupt ?? executeSessionInterruptInput)({
        userId,
        host: resolved.host,
        target: sessionTarget,
        body: expectedTurnId ? { turnId: expectedTurnId } : {},
        beforeWrite,
      });
      if (interrupted.ok) {
        interruptedTurnId = resultTurnId(interrupted.payload);
        const acknowledged = recordAgentMessageReceipt({
          userId,
          messageId,
          state: "interrupted",
          eventType: "dispatch.interrupted",
          at: Date.now(),
          connectionEpoch: resolved.connectionEpoch,
          baselineTurnId: interruptedTurnId,
        });
        publish(acknowledged);
      } else if (interrupted.code === "operation_outcome_unknown") {
        activeMessages.delete(key);
        return {
          record: freezeOutcomeUnknown(
            userId,
            messageId,
            interrupted.code,
            "the Provider did not confirm interrupt delivery",
          ),
          replayed: false,
        };
      } else if (!isNoRunningTurn(interrupted)) {
        activeMessages.delete(key);
        if (PREWRITE_CODES.has(interrupted.code)) {
          clearAgentMessageDispatchLease(userId, messageId);
          deleteAcceptedAgentMessage(userId, messageId);
          throw mapPrewriteFailure(interrupted.status, interrupted.code);
        }
        return {
          record: freezeOutcomeUnknown(
            userId,
            messageId,
            interrupted.code,
            "interrupt outcome could not be proven",
          ),
          replayed: false,
        };
      }
    }

    const deliveryMode = mode === "interrupt" ? "queue" : mode;
    const sent = await (runtime.sendMessage ?? executeSessionMessageInput)({
      userId,
      host: resolved.host,
      target: sessionTarget,
      clientMessageId: messageId,
      beforeWrite,
      body: {
        text,
        mode: deliveryMode,
        permission: "readonly",
        persistPermission: false,
      },
      signal: sendSignal,
    });
    if (!sent.ok) {
      activeMessages.delete(key);
      if (sent.code === "operation_outcome_unknown" || sent.status >= 500) {
        return {
          record: freezeOutcomeUnknown(
            userId,
            messageId,
            sent.code,
            "the Provider did not confirm whether the message was written",
          ),
          replayed: false,
        };
      }
      if (PREWRITE_CODES.has(sent.code)) {
        // A confirmed interrupt is already a real Provider effect. Preserve that
        // receipt even when the follow-up itself was rejected before write.
        clearAgentMessageDispatchLease(userId, messageId);
        if (!interruptedTurnId) deleteAcceptedAgentMessage(userId, messageId);
        throw mapPrewriteFailure(sent.status, sent.code);
      }
      return {
        record: freezeOutcomeUnknown(
          userId,
          messageId,
          sent.code,
          "the Provider response could not be settled",
        ),
        replayed: false,
      };
    }

    const payloadMode = resultPayloadMode(sent.payload);
    const payloadTurnId = resultTurnId(sent.payload);
    let receiptState: "queued" | "dispatched" | "steered";
    let baselineTurnId: string | null = interruptedTurnId;
    let turnId: string | null = null;
    if (mode === "interrupt" && interruptedTurnId) {
      baselineTurnId = interruptedTurnId;
      turnId =
        payloadMode === "start" && payloadTurnId !== interruptedTurnId
          ? payloadTurnId
          : null;
      receiptState = payloadMode === "steer"
        ? "steered"
        : payloadMode === "queue"
          ? "queued"
          : "dispatched";
    } else if (payloadMode === "steer") {
      receiptState = "steered";
      baselineTurnId = payloadTurnId;
      turnId = payloadTurnId;
    } else if (payloadMode === "queue") {
      receiptState = "queued";
      baselineTurnId = payloadTurnId;
      turnId = null;
    } else {
      receiptState = "dispatched";
      turnId = payloadTurnId;
    }
    const eventType =
      receiptState === "queued" ? "dispatch.queued"
        : receiptState === "steered" ? "dispatch.steered"
          : "dispatch.dispatched";
    const recorded = recordAgentMessageReceipt({
      userId,
      messageId,
      state: receiptState,
      eventType,
      at: Date.now(),
      connectionEpoch: resolved.connectionEpoch,
      baselineTurnId,
      turnId,
    });
    publish(recorded);
    activeMessages.delete(key);
    const record = presentAgentMessage(getAgentMessage(userId, messageId)!);
    try {
      await (runtime.track ?? ensureAgentMessageTracking)(userId, messageId, {
        ...(resolved.connection ? { connection: resolved.connection } : {}),
        ...(runtime.tracking ?? {}),
      });
    } catch {
      /* receipt stays durable; a later subscription retries observation without rewriting */
    }
    return { record, replayed: false };
  } catch (error) {
    activeMessages.delete(key);
    if (error instanceof SessionInputPreconditionError) {
      clearAgentMessageDispatchLease(userId, messageId);
      if (!interruptedTurnId) deleteAcceptedAgentMessage(userId, messageId);
      throw new AgentMessageError(error.status, error.code, error.message);
    }
    if (error instanceof AgentMessageError) throw error;
    return {
      record: freezeOutcomeUnknown(
        userId,
        messageId,
        "message_outcome_unknown",
        "the target write may have been accepted but its outcome is unknown",
      ),
      replayed: false,
    };
  }
}

export function getAgentMessageRecord(
  userId: string,
  messageId: string,
): AgentMessageRecord {
  const normalized = normalizedMessageId(messageId);
  const row = getAgentMessage(userId, normalized);
  if (!row) throw new AgentMessageError(404, "not_found", "agent message was not found");
  return presentAgentMessage(row);
}

export function listAgentMessages(
  userId: string,
  options: { hostId?: string | null; limit?: number } = {},
): AgentMessageRecord[] {
  return listAgentMessageRows(userId, {
    ...(options.hostId ? { hostId: options.hostId } : {}),
    limit: options.limit,
  }).map(presentAgentMessage);
}

export async function getAgentMessageEvents(
  userId: string,
  messageId: string,
  options: {
    cursor?: string | number | null;
    connectionEpoch?: string | null;
    runtime?: AgentMessageRuntime;
  } = {},
): Promise<AgentMessageEventsResponse> {
  const normalized = normalizedMessageId(messageId);
  const row = getAgentMessage(userId, normalized);
  if (!row) throw new AgentMessageError(404, "not_found", "agent message was not found");
  const cursor = parseAgentMessageCursor(options.cursor);
  if (cursor === null) {
    throw new AgentMessageError(400, "validation_failed", "cursor is invalid");
  }
  const latestSequence = getLatestAgentMessageSequence(userId, normalized);
  if (cursor > latestSequence) {
    throw new AgentMessageError(
      409,
      "cursor_ahead",
      "cursor is ahead of the latest durable event; reload the message snapshot",
    );
  }
  if (
    options.connectionEpoch
    && row.connectionEpoch
    && options.connectionEpoch !== row.connectionEpoch
  ) {
    throw new AgentMessageError(
      409,
      "connection_epoch_mismatch",
      "cursor belongs to a different connection epoch; reload the message snapshot",
    );
  }
  if (
    row.receiptState !== "outcome_unknown"
    && (
      row.settlementState === null
      || row.finalActivity?.state === "pending"
    )
  ) {
    try {
      await (options.runtime?.track ?? ensureAgentMessageTracking)(
        userId,
        normalized,
        options.runtime?.tracking,
      );
    } catch {
      /* current durable snapshot remains available while the Host is offline */
    }
  }
  const rows = listAgentMessageEvents(userId, normalized, cursor);
  const events = rows.map(presentAgentMessageEvent);
  const current = getAgentMessage(userId, normalized) ?? row;
  return {
    channel: "live-agent-message",
    message: presentAgentMessage(current),
    events,
    nextCursor: rows.at(-1)?.sequence ?? cursor,
    connectionEpoch: current.connectionEpoch,
    terminal: isTerminalAgentMessage(presentAgentMessage(current)),
  };
}

export function clearActiveAgentMessagesForTests(): void {
  activeMessages.clear();
}
