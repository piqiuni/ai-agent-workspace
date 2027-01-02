import crypto from "node:crypto";

import {
  AGENT_MESSAGE_MAX_EVENTS,
  agentMessageEventId,
  type AgentMessageEventType,
  type AgentMessageFinalActivity,
  type AgentMessageMode,
  type AgentMessageReceiptState,
  type AgentTurnSettlementState,
} from "../agentMessages/contracts.js";
import { db } from "./core.js";

const HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const HISTORY_LIMIT_PER_USER = 1_000;

export interface AgentMessageGenerationRow {
  id: string;
  userId: string;
  hostId: string;
  providerId: string;
  providerInstanceId: string;
  sessionId: string;
  hostUpdatedAt: number;
  createdAt: number;
  retiredAt: number | null;
}

export interface AgentMessageRow {
  userId: string;
  messageId: string;
  requestDigest: string;
  hostId: string;
  providerId: string;
  providerInstanceId: string;
  sessionId: string;
  clientUserMessageId: string;
  nativeId: string;
  cwd: string | null;
  agentGeneration: string;
  targetHostUpdatedAt: number;
  dispatchLeaseToken: string | null;
  dispatchLeaseAt: number | null;
  mode: AgentMessageMode;
  receiptState: AgentMessageReceiptState;
  settlementState: AgentTurnSettlementState | null;
  connectionEpoch: string | null;
  baselineTurnId: string | null;
  turnId: string | null;
  acceptedAt: number;
  queuedAt: number | null;
  dispatchedAt: number | null;
  deliveredAt: number | null;
  steeredAt: number | null;
  interruptedAt: number | null;
  outcomeUnknownAt: number | null;
  settledAt: number | null;
  finalActivity: AgentMessageFinalActivity | null;
  finalActivityTruncated: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AgentMessageEventRow {
  userId: string;
  messageId: string;
  sequence: number;
  eventId: string;
  hostId: string;
  providerId: string;
  providerInstanceId: string;
  sessionId: string;
  turnId: string | null;
  agentGeneration: string;
  connectionEpoch: string | null;
  type: AgentMessageEventType;
  receiptState: AgentMessageReceiptState;
  settlementState: AgentTurnSettlementState | null;
  observedAtClientMs: number;
  finalActivity: AgentMessageFinalActivity | null;
  data: Record<string, unknown>;
}

function rowRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function nullableNumber(value: unknown): number | null {
  return value == null ? null : Number(value);
}

function generationRow(raw: unknown): AgentMessageGenerationRow {
  const row = rowRecord(raw);
  return {
    id: String(row.id),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    providerId: String(row.provider_id),
    providerInstanceId: String(row.provider_instance_id),
    sessionId: String(row.session_id),
    hostUpdatedAt: Number(row.host_updated_at),
    createdAt: Number(row.created_at),
    retiredAt: nullableNumber(row.retired_at),
  };
}

function finalActivityOf(raw: unknown): AgentMessageFinalActivity | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (
      value.state !== "available"
      && value.state !== "pending"
      && value.state !== "unavailable"
    ) return null;
    return {
      state: value.state,
      turnId: value.turnId == null ? null : String(value.turnId),
      text: value.text == null ? null : String(value.text),
      truncated: value.truncated === true,
      observedAtClientMs: Number(value.observedAtClientMs),
    };
  } catch {
    return null;
  }
}

function messageRow(raw: unknown): AgentMessageRow {
  const row = rowRecord(raw);
  return {
    userId: String(row.user_id),
    messageId: String(row.message_id),
    requestDigest: String(row.request_digest),
    hostId: String(row.host_id),
    providerId: String(row.provider_id),
    providerInstanceId: String(row.provider_instance_id),
    sessionId: String(row.session_id),
    clientUserMessageId: String(row.client_user_message_id ?? ""),
    nativeId: String(row.native_id ?? ""),
    cwd: row.cwd == null ? null : String(row.cwd),
    agentGeneration: String(row.agent_generation),
    targetHostUpdatedAt: Number(row.target_host_updated_at ?? 0),
    dispatchLeaseToken: row.dispatch_lease_token == null
      ? null
      : String(row.dispatch_lease_token),
    dispatchLeaseAt: nullableNumber(row.dispatch_lease_at),
    mode: String(row.mode) as AgentMessageMode,
    receiptState: String(row.receipt_state) as AgentMessageReceiptState,
    settlementState: row.settlement_state == null
      ? null
      : String(row.settlement_state) as AgentTurnSettlementState,
    connectionEpoch: row.connection_epoch == null ? null : String(row.connection_epoch),
    baselineTurnId: row.baseline_turn_id == null ? null : String(row.baseline_turn_id),
    turnId: row.turn_id == null ? null : String(row.turn_id),
    acceptedAt: Number(row.accepted_at),
    queuedAt: nullableNumber(row.queued_at),
    dispatchedAt: nullableNumber(row.dispatched_at),
    deliveredAt: nullableNumber(row.delivered_at),
    steeredAt: nullableNumber(row.steered_at),
    interruptedAt: nullableNumber(row.interrupted_at),
    outcomeUnknownAt: nullableNumber(row.outcome_unknown_at),
    settledAt: nullableNumber(row.settled_at),
    finalActivity: finalActivityOf(row.final_activity_json),
    finalActivityTruncated: Number(row.final_activity_truncated ?? 0) === 1,
    errorCode: row.error_code == null ? null : String(row.error_code),
    errorMessage: row.error_message == null ? null : String(row.error_message),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function eventRow(raw: unknown): AgentMessageEventRow {
  const row = rowRecord(raw);
  let data: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(row.data_json ?? "{}"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    /* malformed diagnostic data is omitted */
  }
  return {
    userId: String(row.user_id),
    messageId: String(row.message_id),
    sequence: Number(row.sequence),
    eventId: String(row.event_id),
    hostId: String(row.host_id),
    providerId: String(row.provider_id),
    providerInstanceId: String(row.provider_instance_id),
    sessionId: String(row.session_id),
    turnId: row.turn_id == null ? null : String(row.turn_id),
    agentGeneration: String(row.agent_generation),
    connectionEpoch: row.connection_epoch == null ? null : String(row.connection_epoch),
    type: String(row.type) as AgentMessageEventType,
    receiptState: String(row.receipt_state) as AgentMessageReceiptState,
    settlementState: row.settlement_state == null
      ? null
      : String(row.settlement_state) as AgentTurnSettlementState,
    observedAtClientMs: Number(row.observed_at_client_ms),
    finalActivity: finalActivityOf(row.final_activity_json),
    data,
  };
}

function inTransaction<T>(work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* preserve the original error */
    }
    throw error;
  }
}

export function issueAgentMessageGeneration(input: {
  userId: string;
  hostId: string;
  providerId: string;
  providerInstanceId: string;
  sessionId: string;
  hostUpdatedAt: number;
  at?: number;
}): { row: AgentMessageGenerationRow; rotated: boolean } {
  const at = input.at ?? Date.now();
  return inTransaction(() => {
    const existing = db.prepare(
      `SELECT * FROM agent_message_generations
       WHERE user_id = ? AND host_id = ? AND provider_id = ?
         AND provider_instance_id = ? AND session_id = ? AND retired_at IS NULL`,
    ).get(
      input.userId,
      input.hostId,
      input.providerId,
      input.providerInstanceId,
      input.sessionId,
    );
    if (existing) {
      const row = generationRow(existing);
      if (row.hostUpdatedAt === input.hostUpdatedAt) {
        return { row, rotated: false };
      }
      db.prepare(
        "UPDATE agent_message_generations SET retired_at = ? WHERE id = ?",
      ).run(at, row.id);
    }
    const id = `agent-generation:v1:${crypto.randomUUID()}`;
    db.prepare(
      `INSERT INTO agent_message_generations
        (id, user_id, host_id, provider_id, provider_instance_id,
         session_id, host_updated_at, created_at, retired_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(
      id,
      input.userId,
      input.hostId,
      input.providerId,
      input.providerInstanceId,
      input.sessionId,
      input.hostUpdatedAt,
      at,
    );
    return {
      row: generationRow(db.prepare(
        "SELECT * FROM agent_message_generations WHERE id = ?",
      ).get(id)),
      rotated: Boolean(existing),
    };
  });
}

export function getAgentMessageGeneration(
  userId: string,
  generationId: string,
): AgentMessageGenerationRow | null {
  const row = db.prepare(
    `SELECT * FROM agent_message_generations
     WHERE user_id = ? AND id = ?`,
  ).get(userId, generationId);
  return row ? generationRow(row) : null;
}

function pruneMessageHistory(userId: string, now: number): void {
  const cutoff = now - HISTORY_RETENTION_MS;
  db.prepare(
    `DELETE FROM agent_messages
     WHERE user_id = ?
       AND (settlement_state IS NOT NULL OR receipt_state = 'outcome_unknown')
       AND updated_at < ?`,
  ).run(userId, cutoff);
  db.prepare(
    `DELETE FROM agent_messages
     WHERE user_id = ?
       AND (settlement_state IS NOT NULL OR receipt_state = 'outcome_unknown')
       AND message_id NOT IN (
         SELECT message_id FROM agent_messages
         WHERE user_id = ?
         ORDER BY created_at DESC, message_id DESC
         LIMIT ?
       )`,
  ).run(userId, userId, HISTORY_LIMIT_PER_USER);
}

function appendEventInTransaction(
  row: AgentMessageRow,
  input: {
    type: AgentMessageEventType;
    at: number;
    connectionEpoch?: string | null;
    finalActivity?: AgentMessageFinalActivity | null;
    data?: Record<string, unknown>;
  },
): AgentMessageEventRow {
  const count = Number((db.prepare(
    `SELECT COUNT(*) AS count FROM agent_message_events
     WHERE user_id = ? AND message_id = ?`,
  ).get(row.userId, row.messageId) as { count?: number }).count ?? 0);
  if (count >= AGENT_MESSAGE_MAX_EVENTS) {
    throw new Error("agent message event history is full");
  }
  const sequence = count + 1;
  const eventId = agentMessageEventId(row.messageId, sequence);
  db.prepare(
    `INSERT INTO agent_message_events
      (user_id, message_id, sequence, event_id, host_id, provider_id,
       provider_instance_id, session_id, turn_id, agent_generation,
       connection_epoch, type, receipt_state, settlement_state,
       observed_at_client_ms, final_activity_json, data_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.userId,
    row.messageId,
    sequence,
    eventId,
    row.hostId,
    row.providerId,
    row.providerInstanceId,
    row.sessionId,
    row.turnId,
    row.agentGeneration,
    input.connectionEpoch ?? row.connectionEpoch,
    input.type,
    row.receiptState,
    row.settlementState,
    input.at,
    input.finalActivity ? JSON.stringify(input.finalActivity) : null,
    JSON.stringify(input.data ?? {}),
  );
  return eventRow(db.prepare(
    `SELECT * FROM agent_message_events
     WHERE user_id = ? AND message_id = ? AND sequence = ?`,
  ).get(row.userId, row.messageId, sequence));
}

export function beginAgentMessage(input: {
  userId: string;
  messageId: string;
  requestDigest: string;
  hostId: string;
  providerId: string;
  providerInstanceId: string;
  sessionId: string;
  agentGeneration: string;
  mode: AgentMessageMode;
  at?: number;
}): {
  state: "created" | "existing" | "conflict";
  row: AgentMessageRow | null;
  event: AgentMessageEventRow | null;
} {
  const at = input.at ?? Date.now();
  return inTransaction(() => {
    pruneMessageHistory(input.userId, at);
    const existing = getAgentMessage(input.userId, input.messageId);
    if (existing) {
      return {
        state: existing.requestDigest === input.requestDigest ? "existing" : "conflict",
        row: existing,
        event: null,
      };
    }
    db.prepare(
      `INSERT INTO agent_messages
        (user_id, message_id, request_digest, host_id, provider_id,
         provider_instance_id, session_id, client_user_message_id,
         native_id, cwd, agent_generation,
         mode, receipt_state, settlement_state, connection_epoch,
         baseline_turn_id, turn_id, target_host_updated_at,
         dispatch_lease_token, dispatch_lease_at,
         accepted_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', NULL, ?, ?, 'accepted', NULL, NULL,
         NULL, NULL, 0, NULL, NULL, ?, ?, ?)`,
    ).run(
      input.userId,
      input.messageId,
      input.requestDigest,
      input.hostId,
      input.providerId,
      input.providerInstanceId,
      input.sessionId,
      input.messageId,
      input.agentGeneration,
      input.mode,
      at,
      at,
      at,
    );
    const row = getAgentMessage(input.userId, input.messageId)!;
    const event = appendEventInTransaction(row, {
      type: "message.accepted",
      at,
    });
    return { state: "created", row, event };
  });
}

export function getAgentMessage(
  userId: string,
  messageId: string,
): AgentMessageRow | null {
  const row = db.prepare(
    "SELECT * FROM agent_messages WHERE user_id = ? AND message_id = ?",
  ).get(userId, messageId);
  return row ? messageRow(row) : null;
}

export function bindAgentMessageTarget(input: {
  userId: string;
  messageId: string;
  nativeId: string;
  cwd: string | null;
  hostUpdatedAt: number;
  connectionEpoch: string | null;
  at?: number;
}): AgentMessageRow | null {
  const at = input.at ?? Date.now();
  db.prepare(
    `UPDATE agent_messages
     SET native_id = ?, cwd = ?, target_host_updated_at = ?,
         connection_epoch = ?, updated_at = ?
     WHERE user_id = ? AND message_id = ?`,
  ).run(
    input.nativeId,
    input.cwd,
    input.hostUpdatedAt,
    input.connectionEpoch,
    at,
    input.userId,
    input.messageId,
  );
  return getAgentMessage(input.userId, input.messageId);
}

export function deleteAcceptedAgentMessage(userId: string, messageId: string): boolean {
  const result = db.prepare(
    `DELETE FROM agent_messages
     WHERE user_id = ? AND message_id = ? AND receipt_state = 'accepted'
       AND dispatched_at IS NULL AND queued_at IS NULL
       AND steered_at IS NULL AND interrupted_at IS NULL`,
  ).run(userId, messageId);
  return Number(result.changes) > 0;
}

export function recordAgentMessageReceipt(input: {
  userId: string;
  messageId: string;
  state: Exclude<AgentMessageReceiptState, "accepted" | "outcome_unknown">;
  eventType: AgentMessageEventType;
  at: number;
  connectionEpoch?: string | null;
  baselineTurnId?: string | null;
  turnId?: string | null;
}): { row: AgentMessageRow; event: AgentMessageEventRow } | null {
  return inTransaction(() => {
    const current = getAgentMessage(input.userId, input.messageId);
    if (!current) return null;
    const timestampColumn = input.state === "queued"
      ? "queued_at"
      : input.state === "steered"
        ? "steered_at"
        : input.state === "interrupted"
          ? "interrupted_at"
          : input.state === "delivered"
            ? "delivered_at"
            : "dispatched_at";
    const preserveModeState =
      (current.mode === "steer" && current.steeredAt !== null)
      || (current.mode === "interrupt" && current.interruptedAt !== null);
    const nextState = preserveModeState ? current.receiptState : input.state;
    db.prepare(
      `UPDATE agent_messages
       SET receipt_state = ?,
           ${timestampColumn} = COALESCE(${timestampColumn}, ?),
           connection_epoch = COALESCE(connection_epoch, ?),
           baseline_turn_id = COALESCE(?, baseline_turn_id),
           turn_id = COALESCE(?, turn_id),
           dispatch_lease_token = CASE WHEN ? IN ('interrupted', 'queued') THEN dispatch_lease_token ELSE NULL END,
           dispatch_lease_at = CASE WHEN ? IN ('interrupted', 'queued') THEN dispatch_lease_at ELSE NULL END,
           updated_at = ?
       WHERE user_id = ? AND message_id = ?`,
    ).run(
      nextState,
      input.at,
      input.connectionEpoch ?? null,
      input.baselineTurnId ?? null,
      input.turnId ?? null,
      input.state,
      input.state,
      input.at,
      input.userId,
      input.messageId,
    );
    const row = getAgentMessage(input.userId, input.messageId)!;
    const event = appendEventInTransaction(row, {
      type: input.eventType,
      at: input.at,
      connectionEpoch: input.connectionEpoch,
    });
    return { row, event };
  });
}

export function recordAgentMessageOutcomeUnknown(input: {
  userId: string;
  messageId: string;
  at: number;
  connectionEpoch?: string | null;
  errorCode: string;
  errorMessage: string;
}): { row: AgentMessageRow; event: AgentMessageEventRow } | null {
  return inTransaction(() => {
    const current = getAgentMessage(input.userId, input.messageId);
    if (!current || current.settlementState !== null) return null;
    db.prepare(
      `UPDATE agent_messages
       SET receipt_state = 'outcome_unknown',
           settlement_state = COALESCE(settlement_state, 'outcome_unknown'),
           outcome_unknown_at = COALESCE(outcome_unknown_at, ?),
           settled_at = COALESCE(settled_at, ?),
           connection_epoch = COALESCE(connection_epoch, ?),
           dispatch_lease_token = NULL, dispatch_lease_at = NULL,
           error_code = ?, error_message = ?, updated_at = ?
       WHERE user_id = ? AND message_id = ?`,
    ).run(
      input.at,
      input.at,
      input.connectionEpoch ?? null,
      input.errorCode,
      input.errorMessage,
      input.at,
      input.userId,
      input.messageId,
    );
    const row = getAgentMessage(input.userId, input.messageId)!;
    const event = appendEventInTransaction(row, {
      type: "message.outcome_unknown",
      at: input.at,
      connectionEpoch: input.connectionEpoch,
      data: { errorCode: input.errorCode },
    });
    return { row, event };
  });
}

export function recordAgentMessageSettlement(input: {
  userId: string;
  messageId: string;
  state: AgentTurnSettlementState;
  eventType: AgentMessageEventType;
  at: number;
  connectionEpoch?: string | null;
  turnId: string | null;
  finalActivity: AgentMessageFinalActivity | null;
}): {
  row: AgentMessageRow;
  settlementEvent: AgentMessageEventRow;
  activityEvent: AgentMessageEventRow | null;
} | null {
  return inTransaction(() => {
    const current = getAgentMessage(input.userId, input.messageId);
    if (!current || current.settlementState !== null) return null;
    const preserveModeState =
      current.mode === "steer" || current.mode === "interrupt";
    const nextReceipt = preserveModeState ? current.receiptState : "delivered";
    db.prepare(
      `UPDATE agent_messages
       SET settlement_state = ?, settled_at = ?, turn_id = COALESCE(turn_id, ?),
           delivered_at = COALESCE(delivered_at, ?), receipt_state = ?,
           final_activity_json = ?, final_activity_truncated = ?,
           connection_epoch = COALESCE(connection_epoch, ?),
           dispatch_lease_token = NULL, dispatch_lease_at = NULL, updated_at = ?
       WHERE user_id = ? AND message_id = ?`,
    ).run(
      input.state,
      input.at,
      input.turnId,
      input.state === "outcome_unknown" ? null : input.at,
      nextReceipt,
      input.finalActivity ? JSON.stringify(input.finalActivity) : null,
      input.finalActivity?.truncated ? 1 : 0,
      input.connectionEpoch ?? null,
      input.at,
      input.userId,
      input.messageId,
    );
    const row = getAgentMessage(input.userId, input.messageId)!;
    const settlementEvent = appendEventInTransaction(row, {
      type: input.eventType,
      at: input.at,
      connectionEpoch: input.connectionEpoch,
      finalActivity: input.finalActivity,
    });
    const activityEvent = input.finalActivity && input.finalActivity.state !== "pending"
      ? appendEventInTransaction(row, {
          type: "activity.final",
          at: input.at,
          connectionEpoch: input.connectionEpoch,
          finalActivity: input.finalActivity,
        })
      : null;
    return { row, settlementEvent, activityEvent };
  });
}

export function recordAgentMessageFinalActivity(input: {
  userId: string;
  messageId: string;
  at: number;
  connectionEpoch?: string | null;
  finalActivity: AgentMessageFinalActivity;
}): { row: AgentMessageRow; event: AgentMessageEventRow } | null {
  if (input.finalActivity.state === "pending") return null;
  return inTransaction(() => {
    const current = getAgentMessage(input.userId, input.messageId);
    if (
      !current
      || current.settlementState === null
      || current.finalActivity?.state !== "pending"
    ) return null;
    db.prepare(
      `UPDATE agent_messages
       SET final_activity_json = ?, final_activity_truncated = ?,
           connection_epoch = COALESCE(connection_epoch, ?), updated_at = ?
       WHERE user_id = ? AND message_id = ?`,
    ).run(
      JSON.stringify(input.finalActivity),
      input.finalActivity.truncated ? 1 : 0,
      input.connectionEpoch ?? null,
      input.at,
      input.userId,
      input.messageId,
    );
    const row = getAgentMessage(input.userId, input.messageId)!;
    const event = appendEventInTransaction(row, {
      type: "activity.final",
      at: input.at,
      connectionEpoch: input.connectionEpoch,
      finalActivity: input.finalActivity,
    });
    return { row, event };
  });
}

export function appendAgentMessageEvent(input: {
  userId: string;
  messageId: string;
  type: AgentMessageEventType;
  at: number;
  connectionEpoch?: string | null;
  data?: Record<string, unknown>;
}): { row: AgentMessageRow; event: AgentMessageEventRow } | null {
  return inTransaction(() => {
    const row = getAgentMessage(input.userId, input.messageId);
    if (!row) return null;
    const event = appendEventInTransaction(row, {
      type: input.type,
      at: input.at,
      connectionEpoch: input.connectionEpoch,
      data: input.data,
    });
    return { row, event };
  });
}

export function listAgentMessageEvents(
  userId: string,
  messageId: string,
  afterSequence = 0,
  limit = AGENT_MESSAGE_MAX_EVENTS,
): AgentMessageEventRow[] {
  const boundedLimit = Math.min(
    Math.max(Math.trunc(limit), 1),
    AGENT_MESSAGE_MAX_EVENTS,
  );
  return (db.prepare(
    `SELECT * FROM agent_message_events
     WHERE user_id = ? AND message_id = ? AND sequence > ?
     ORDER BY sequence ASC LIMIT ?`,
  ).all(userId, messageId, afterSequence, boundedLimit) as unknown[])
    .map(eventRow);
}

export function getLatestAgentMessageSequence(
  userId: string,
  messageId: string,
): number {
  const row = db.prepare(
    `SELECT COALESCE(MAX(sequence), 0) AS sequence
     FROM agent_message_events
     WHERE user_id = ? AND message_id = ?`,
  ).get(userId, messageId) as { sequence?: unknown } | undefined;
  return Number(row?.sequence ?? 0);
}

export function listAgentMessages(
  userId: string,
  options: { hostId?: string; limit?: number } = {},
): AgentMessageRow[] {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 500);
  const rows = options.hostId
    ? db.prepare(
        `SELECT * FROM agent_messages
         WHERE user_id = ? AND host_id = ?
         ORDER BY created_at DESC, message_id DESC LIMIT ?`,
      ).all(userId, options.hostId, limit)
    : db.prepare(
        `SELECT * FROM agent_messages
         WHERE user_id = ?
         ORDER BY created_at DESC, message_id DESC LIMIT ?`,
      ).all(userId, limit);
  return (rows as unknown[]).map(messageRow);
}
