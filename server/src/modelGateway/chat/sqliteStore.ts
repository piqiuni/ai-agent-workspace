import type { DatabaseSync } from "node:sqlite";
import {
  MAX_MODEL_ATTEMPT_EVENTS,
  MAX_MODEL_ATTEMPT_STREAM_EVENTS,
  type ModelAttemptAppendableEventType,
  type ModelAttemptEvent,
  type ModelAttemptEventData,
  type ModelAttemptEventType,
} from "./events.js";
import {
  ASSISTANT_SCHEMA_VERSION,
  type AssistantProfileRecord,
  type AssistantProfileSnapshot,
  type DirectChatRecord,
  type DirectChatSummary,
  type ModelAttemptRecord,
  type ModelAttemptState,
  type ModelAttemptUsage,
  type ModelChatMessage,
  type ModelFinishReason,
} from "./types.js";

type Row = Record<string, unknown>;

function int(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error("Stored model chat integer is corrupt");
  }
  return value;
}

function nullableInt(value: unknown): number | null {
  return value === null || value === undefined ? null : int(value);
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== "string") throw new Error("Stored model chat JSON is corrupt");
  return JSON.parse(raw) as unknown;
}

function parseAssistantSnapshot(raw: unknown): AssistantProfileSnapshot {
  const value = parseJson(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Stored assistant snapshot is corrupt");
  }
  const record = value as Record<string, unknown>;
  if (
    !(record.assistantId === null || typeof record.assistantId === "string") ||
    !(record.revision === null || typeof record.revision === "number") ||
    !(record.displayName === null || typeof record.displayName === "string") ||
    typeof record.systemPrompt !== "string" ||
    !(record.temperature === null || typeof record.temperature === "number") ||
    !(record.maxOutputTokens === null || typeof record.maxOutputTokens === "number")
  ) {
    throw new Error("Stored assistant snapshot is corrupt");
  }
  return record as unknown as AssistantProfileSnapshot;
}

function parseUsage(raw: unknown): ModelAttemptUsage | null {
  if (raw === null || raw === undefined) return null;
  const value = parseJson(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Stored model usage is corrupt");
  }
  const record = value as Record<string, unknown>;
  const field = (name: string): number | null => {
    const entry = record[name];
    if (entry === null) return null;
    const parsed = int(entry);
    if (parsed < 0) throw new Error("Stored model usage is corrupt");
    return parsed;
  };
  return {
    inputTokens: field("inputTokens"),
    cachedInputTokens: field("cachedInputTokens"),
    outputTokens: field("outputTokens"),
    reasoningTokens: field("reasoningTokens"),
    totalTokens: field("totalTokens"),
  };
}

function mapAssistant(row: Row): AssistantProfileRecord {
  return {
    userId: String(row.user_id),
    id: String(row.id),
    displayName: String(row.display_name),
    defaultEndpointId: row.default_endpoint_id === null ? null : String(row.default_endpoint_id),
    defaultModelId: row.default_model_id === null ? null : String(row.default_model_id),
    systemPrompt: String(row.system_prompt),
    temperature: row.temperature === null ? null : Number(row.temperature),
    maxOutputTokens: nullableInt(row.max_output_tokens),
    revision: int(row.revision),
    createdAt: int(row.created_at),
    updatedAt: int(row.updated_at),
  };
}

function mapChat(row: Row): DirectChatRecord {
  return {
    userId: String(row.user_id),
    id: String(row.id),
    title: String(row.title),
    assistantId: row.assistant_id === null ? null : String(row.assistant_id),
    createdAt: int(row.created_at),
    updatedAt: int(row.updated_at),
  };
}

function mapMessage(row: Row): ModelChatMessage {
  const role = String(row.role);
  if (role !== "user" && role !== "assistant") throw new Error("Stored message role is corrupt");
  return {
    id: String(row.id),
    chatId: String(row.chat_id),
    role,
    content: String(row.content),
    attemptId: row.attempt_id === null ? null : String(row.attempt_id),
    operationId: row.operation_id === null ? null : String(row.operation_id),
    createdAt: int(row.created_at),
  };
}

function mapAttempt(row: Row): ModelAttemptRecord {
  const state = String(row.state) as ModelAttemptState;
  const finishReason =
    row.finish_reason === null ? null : (String(row.finish_reason) as ModelFinishReason);
  return {
    userId: String(row.user_id),
    id: String(row.id),
    chatId: String(row.chat_id),
    userMessageId: String(row.user_message_id),
    assistantMessageId: String(row.assistant_message_id),
    operationId: String(row.operation_id),
    requestHash: String(row.request_hash),
    assistant: parseAssistantSnapshot(row.assistant_snapshot_json),
    endpointId: String(row.endpoint_id),
    modelId: String(row.model_id),
    endpointRevision: int(row.endpoint_revision),
    credentialRevision: nullableInt(row.credential_revision),
    state,
    finishReason,
    errorCode: row.error_code === null ? null : String(row.error_code),
    errorPhase: row.error_phase === null ? null : String(row.error_phase),
    usage: parseUsage(row.usage_json),
    cancelRequested: int(row.cancel_requested) === 1,
    createdAt: int(row.created_at),
    startedAt: nullableInt(row.started_at),
    settledAt: nullableInt(row.settled_at),
  };
}

function mapEvent(row: Row): ModelAttemptEvent {
  const data = parseJson(row.data_json);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Stored attempt event is corrupt");
  }
  return {
    attemptId: String(row.attempt_id),
    seq: int(row.seq),
    type: String(row.event_type) as ModelAttemptEventType,
    data: data as ModelAttemptEventData,
    createdAt: int(row.created_at),
  };
}

export interface CreateExchangeRecord {
  userId: string;
  chatId: string;
  userMessage: ModelChatMessage;
  assistantMessage: ModelChatMessage;
  attempt: ModelAttemptRecord;
  nextChatTitle: string | null;
}

export interface AttemptSettlement {
  state: ModelAttemptState;
  finishReason: ModelFinishReason | null;
  errorCode: string | null;
  errorPhase: string | null;
  usage: ModelAttemptUsage | null;
  settledAt: number;
}

const ATTEMPT_SELECT =
  "SELECT * FROM model_gateway_attempts WHERE user_id = ? AND id = ?";

export class SqliteModelChatStore {
  private transactionDepth = 0;

  constructor(private readonly database: DatabaseSync) {}

  transaction<T>(operation: () => T): T {
    if (this.transactionDepth > 0) return operation();
    this.database.exec("BEGIN IMMEDIATE");
    this.transactionDepth += 1;
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  listAssistants(userId: string, limit = 100): AssistantProfileRecord[] {
    return (
      this.database
        .prepare(
          `SELECT * FROM model_gateway_assistants
           WHERE user_id = ? ORDER BY updated_at DESC, id ASC LIMIT ?`,
        )
        .all(userId, limit) as Row[]
    ).map(mapAssistant);
  }

  getAssistant(userId: string, id: string): AssistantProfileRecord | null {
    const row = this.database
      .prepare("SELECT * FROM model_gateway_assistants WHERE user_id = ? AND id = ?")
      .get(userId, id) as Row | undefined;
    return row ? mapAssistant(row) : null;
  }

  insertAssistant(record: AssistantProfileRecord): void {
    this.database
      .prepare(
        `INSERT INTO model_gateway_assistants (
           user_id, id, display_name, default_endpoint_id, default_model_id,
           system_prompt, temperature, max_output_tokens, revision, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.userId,
        record.id,
        record.displayName,
        record.defaultEndpointId,
        record.defaultModelId,
        record.systemPrompt,
        record.temperature,
        record.maxOutputTokens,
        record.revision,
        record.createdAt,
        record.updatedAt,
      );
  }

  replaceAssistant(record: AssistantProfileRecord, expectedRevision: number): boolean {
    const result = this.database
      .prepare(
        `UPDATE model_gateway_assistants
         SET display_name = ?, default_endpoint_id = ?, default_model_id = ?,
             system_prompt = ?, temperature = ?, max_output_tokens = ?,
             revision = ?, updated_at = ?
         WHERE user_id = ? AND id = ? AND revision = ?`,
      )
      .run(
        record.displayName,
        record.defaultEndpointId,
        record.defaultModelId,
        record.systemPrompt,
        record.temperature,
        record.maxOutputTokens,
        record.revision,
        record.updatedAt,
        record.userId,
        record.id,
        expectedRevision,
      );
    return Number(result.changes) === 1;
  }

  deleteAssistant(userId: string, id: string, expectedRevision: number): boolean {
    return this.transaction(() => {
      this.database
        .prepare(
          `UPDATE model_gateway_chats SET assistant_id = NULL, updated_at = updated_at + 1
           WHERE user_id = ? AND assistant_id = ?`,
        )
        .run(userId, id);
      const result = this.database
        .prepare(
          "DELETE FROM model_gateway_assistants WHERE user_id = ? AND id = ? AND revision = ?",
        )
        .run(userId, id, expectedRevision);
      return Number(result.changes) === 1;
    });
  }

  listChats(userId: string, limit = 100): DirectChatSummary[] {
    const rows = this.database
      .prepare(
        `SELECT c.*,
          COALESCE((
            SELECT m.content FROM model_gateway_messages m
            WHERE m.user_id = c.user_id AND m.chat_id = c.id AND m.content <> ''
            ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
          ), '') AS preview,
          (
            SELECT a.id FROM model_gateway_attempts a
            WHERE a.user_id = c.user_id AND a.chat_id = c.id
              AND a.state IN ('queued', 'in_flight')
            ORDER BY a.created_at DESC LIMIT 1
          ) AS active_attempt_id
         FROM model_gateway_chats c
         WHERE c.user_id = ?
         ORDER BY c.updated_at DESC, c.id ASC LIMIT ?`,
      )
      .all(userId, limit) as Row[];
    return rows.map((row) => ({
      schemaVersion: "direct-chat-v1",
      id: String(row.id),
      title: String(row.title),
      assistantId: row.assistant_id === null ? null : String(row.assistant_id),
      createdAt: int(row.created_at),
      updatedAt: int(row.updated_at),
      preview: String(row.preview).slice(0, 160),
      activeAttemptId: row.active_attempt_id === null ? null : String(row.active_attempt_id),
    }));
  }

  getChat(userId: string, id: string): DirectChatRecord | null {
    const row = this.database
      .prepare("SELECT * FROM model_gateway_chats WHERE user_id = ? AND id = ?")
      .get(userId, id) as Row | undefined;
    return row ? mapChat(row) : null;
  }

  insertChat(record: DirectChatRecord): void {
    this.database
      .prepare(
        `INSERT INTO model_gateway_chats
         (user_id, id, title, assistant_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.userId,
        record.id,
        record.title,
        record.assistantId,
        record.createdAt,
        record.updatedAt,
      );
  }

  deleteChat(userId: string, id: string): boolean {
    const result = this.database
      .prepare("DELETE FROM model_gateway_chats WHERE user_id = ? AND id = ?")
      .run(userId, id);
    return Number(result.changes) === 1;
  }

  listMessages(userId: string, chatId: string): ModelChatMessage[] {
    return (
      this.database
        .prepare(
          `SELECT * FROM model_gateway_messages
           WHERE user_id = ? AND chat_id = ?
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(userId, chatId) as Row[]
    ).map(mapMessage);
  }

  listAttempts(userId: string, chatId: string): ModelAttemptRecord[] {
    return (
      this.database
        .prepare(
          `SELECT * FROM model_gateway_attempts
           WHERE user_id = ? AND chat_id = ?
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(userId, chatId) as Row[]
    ).map(mapAttempt);
  }

  listActiveAttempts(userId: string, chatId: string): ModelAttemptRecord[] {
    return (
      this.database
        .prepare(
          `SELECT * FROM model_gateway_attempts
           WHERE user_id = ? AND chat_id = ? AND state IN ('queued', 'in_flight')
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(userId, chatId) as Row[]
    ).map(mapAttempt);
  }

  listAllActiveAttempts(limit = 1000): ModelAttemptRecord[] {
    return (
      this.database
        .prepare(
          `SELECT * FROM model_gateway_attempts
           WHERE state IN ('queued', 'in_flight')
           ORDER BY created_at ASC, rowid ASC LIMIT ?`,
        )
        .all(limit) as Row[]
    ).map(mapAttempt);
  }

  getAttempt(userId: string, attemptId: string): ModelAttemptRecord | null {
    const row = this.database.prepare(ATTEMPT_SELECT).get(userId, attemptId) as Row | undefined;
    return row ? mapAttempt(row) : null;
  }

  getAttemptByOperation(userId: string, operationId: string): ModelAttemptRecord | null {
    const row = this.database
      .prepare("SELECT * FROM model_gateway_attempts WHERE user_id = ? AND operation_id = ?")
      .get(userId, operationId) as Row | undefined;
    return row ? mapAttempt(row) : null;
  }

  getMessage(userId: string, id: string): ModelChatMessage | null {
    const row = this.database
      .prepare("SELECT * FROM model_gateway_messages WHERE user_id = ? AND id = ?")
      .get(userId, id) as Row | undefined;
    return row ? mapMessage(row) : null;
  }

  createExchange(record: CreateExchangeRecord): void {
    this.transaction(() => {
      if (record.nextChatTitle !== null) {
        this.database
          .prepare(
            `UPDATE model_gateway_chats SET title = ?, updated_at = ?
             WHERE user_id = ? AND id = ?`,
          )
          .run(
            record.nextChatTitle,
            record.attempt.createdAt,
            record.userId,
            record.chatId,
          );
      } else {
        this.database
          .prepare(
            "UPDATE model_gateway_chats SET updated_at = ? WHERE user_id = ? AND id = ?",
          )
          .run(record.attempt.createdAt, record.userId, record.chatId);
      }
      for (const message of [record.userMessage, record.assistantMessage]) {
        this.database
          .prepare(
            `INSERT INTO model_gateway_messages
             (user_id, id, chat_id, role, content, attempt_id, operation_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            record.userId,
            message.id,
            message.chatId,
            message.role,
            message.content,
            message.attemptId,
            message.operationId,
            message.createdAt,
          );
      }
      const attempt = record.attempt;
      this.database
        .prepare(
          `INSERT INTO model_gateway_attempts (
             user_id, id, chat_id, user_message_id, assistant_message_id,
             operation_id, request_hash, assistant_snapshot_json, endpoint_id,
             model_id, endpoint_revision, credential_revision, state,
             finish_reason, error_code, error_phase, usage_json, cancel_requested,
             created_at, started_at, settled_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          attempt.userId,
          attempt.id,
          attempt.chatId,
          attempt.userMessageId,
          attempt.assistantMessageId,
          attempt.operationId,
          attempt.requestHash,
          JSON.stringify(attempt.assistant),
          attempt.endpointId,
          attempt.modelId,
          attempt.endpointRevision,
          attempt.credentialRevision,
          attempt.state,
          attempt.finishReason,
          attempt.errorCode,
          attempt.errorPhase,
          attempt.usage ? JSON.stringify(attempt.usage) : null,
          attempt.cancelRequested ? 1 : 0,
          attempt.createdAt,
          attempt.startedAt,
          attempt.settledAt,
        );
    });
  }

  markAttemptInFlight(userId: string, attemptId: string, now: number): boolean {
    const result = this.database
      .prepare(
        `UPDATE model_gateway_attempts SET state = 'in_flight', started_at = ?
         WHERE user_id = ? AND id = ? AND state = 'queued'`,
      )
      .run(now, userId, attemptId);
    return Number(result.changes) === 1;
  }

  requestCancel(userId: string, attemptId: string): boolean {
    const result = this.database
      .prepare(
        `UPDATE model_gateway_attempts SET cancel_requested = 1
         WHERE user_id = ? AND id = ? AND state IN ('queued', 'in_flight')`,
      )
      .run(userId, attemptId);
    return Number(result.changes) === 1;
  }

  private appendEventInTransaction(
    userId: string,
    attemptId: string,
    type: ModelAttemptEventType,
    data: ModelAttemptEventData,
    now: number,
  ): ModelAttemptEvent {
    const maxRow = this.database
      .prepare(
        `SELECT COALESCE(MAX(seq), 0) AS max_seq
         FROM model_gateway_attempt_events WHERE user_id = ? AND attempt_id = ?`,
      )
      .get(userId, attemptId) as Row;
    const seq = int(maxRow.max_seq) + 1;
    // The terminal receipt is durable state, not another delta. Reserve its
    // final slot so recovery can still settle attempts that already reached
    // the stream cap before this invariant existed.
    const limit =
      type === "attempt_end" ? MAX_MODEL_ATTEMPT_EVENTS : MAX_MODEL_ATTEMPT_STREAM_EVENTS;
    if (seq > limit) throw new Error("Attempt event limit exceeded");
    const dataJson = JSON.stringify(data);
    if (Buffer.byteLength(dataJson, "utf8") > 64 * 1024) {
      throw new Error("Attempt event data too large");
    }
    this.database
      .prepare(
        `INSERT INTO model_gateway_attempt_events
         (user_id, attempt_id, seq, event_type, data_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(userId, attemptId, seq, type, dataJson, now);
    return { attemptId, seq, type, data, createdAt: now };
  }

  appendTextDelta(
    userId: string,
    attemptId: string,
    delta: string,
    now: number,
  ): ModelAttemptEvent {
    return this.transaction(() => {
      const attempt = this.getAttempt(userId, attemptId);
      if (!attempt) throw new Error("Attempt is missing");
      if (attempt.state !== "in_flight") throw new Error("Attempt is not in flight");
      this.database
        .prepare(
          `UPDATE model_gateway_messages SET content = content || ?
           WHERE user_id = ? AND id = ?`,
        )
        .run(delta, userId, attempt.assistantMessageId);
      this.database
        .prepare(
          "UPDATE model_gateway_chats SET updated_at = ? WHERE user_id = ? AND id = ?",
        )
        .run(now, userId, attempt.chatId);
      return this.appendEventInTransaction(
        userId,
        attemptId,
        "text_delta",
        { delta },
        now,
      );
    });
  }

  appendEvent(
    userId: string,
    attemptId: string,
    type: ModelAttemptAppendableEventType,
    data: ModelAttemptEventData,
    now: number,
  ): ModelAttemptEvent {
    return this.transaction(() => {
      if ((type as ModelAttemptEventType) === "attempt_end") {
        throw new Error("Terminal attempt events must use settleAttempt");
      }
      return this.appendEventInTransaction(userId, attemptId, type, data, now);
    });
  }

  settleAttempt(
    userId: string,
    attemptId: string,
    settlement: AttemptSettlement,
  ): { attempt: ModelAttemptRecord; event: ModelAttemptEvent } {
    return this.transaction(() => {
      const current = this.getAttempt(userId, attemptId);
      if (!current) throw new Error("Attempt is missing");
      const result = this.database
        .prepare(
          `UPDATE model_gateway_attempts
           SET state = ?, finish_reason = ?, error_code = ?, error_phase = ?,
               usage_json = ?, settled_at = ?
           WHERE user_id = ? AND id = ? AND state IN ('queued', 'in_flight')`,
        )
        .run(
          settlement.state,
          settlement.finishReason,
          settlement.errorCode,
          settlement.errorPhase,
          settlement.usage ? JSON.stringify(settlement.usage) : null,
          settlement.settledAt,
          userId,
          attemptId,
        );
      const eventData: ModelAttemptEventData = {
        state: settlement.state,
        finishReason: settlement.finishReason,
        errorCode: settlement.errorCode,
        errorPhase: settlement.errorPhase,
        ...(settlement.usage ? { usage: settlement.usage } : {}),
      };
      const event =
        Number(result.changes) === 1
          ? this.appendEventInTransaction(
              userId,
              attemptId,
              "attempt_end",
              eventData,
              settlement.settledAt,
            )
          : ({
              attemptId,
              seq: 0,
              type: "attempt_end",
              data: eventData,
              createdAt: settlement.settledAt,
            } as ModelAttemptEvent);
      return { attempt: this.getAttempt(userId, attemptId)!, event };
    });
  }

  listEventsAfter(userId: string, attemptId: string, afterSeq: number): ModelAttemptEvent[] {
    return (
      this.database
        .prepare(
          `SELECT * FROM model_gateway_attempt_events
           WHERE user_id = ? AND attempt_id = ? AND seq > ? ORDER BY seq ASC`,
        )
        .all(userId, attemptId, afterSeq) as Row[]
    ).map(mapEvent);
  }

  recoverInterrupted(userId: string, attemptId: string, now: number): ModelAttemptEvent | null {
    return this.transaction(() => {
      const attempt = this.getAttempt(userId, attemptId);
      if (!attempt || (attempt.state !== "queued" && attempt.state !== "in_flight")) return null;
      const queued = attempt.state === "queued";
      const settled = this.settleAttempt(userId, attemptId, {
        state: queued ? "failed_before_dispatch" : "outcome_unknown",
        finishReason: null,
        errorCode: queued ? "gateway_restarted_before_dispatch" : "gateway_restarted",
        errorPhase: "completed",
        usage: null,
        settledAt: now,
      });
      return settled.event;
    });
  }
}

export function assistantSchemaVersion(): typeof ASSISTANT_SCHEMA_VERSION {
  return ASSISTANT_SCHEMA_VERSION;
}
