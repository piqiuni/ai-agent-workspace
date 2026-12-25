import type { DatabaseSync } from "node:sqlite";
import { mapItem, normalizeEpoch } from "../sessions.js";
import { isToolItemType } from "./toolItems.js";
import {
  TranscriptReaderError,
  type UnifiedSessionBackend,
  type UnifiedSessionProvider,
  type UnifiedSessionSummary,
  type UnifiedTranscriptTurn,
  type UnifiedTurnItem,
} from "./transcriptReaderTypes.js";
import type { SessionStatus, SessionSummary, TranscriptItem, TranscriptTurn } from "./types.js";

export const DIRECT_MODEL_ID_PREFIX = "direct-model:";
const DATA_URL_BINARY_RE = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{64,}/gi;

export interface RawReadPayload {
  backend: UnifiedSessionBackend;
  provider: UnifiedSessionProvider;
  sessionId: string;
  nativeId: string;
  readOnly: boolean;
  summary: SessionSummary;
  turns: TranscriptTurn[];
  warnings: string[];
  hasOlder: boolean;
}

function clipText(value: string, maxChars: number): string {
  const stripped = value.replace(DATA_URL_BINARY_RE, "[omitted binary payload]");
  return maxChars > 0 && stripped.length > maxChars ? `${stripped.slice(0, maxChars)}…[truncated]` : stripped;
}

export function normalizeTurnItem(
  item: TranscriptItem,
  options: { includeToolOutput: boolean; maxTextChars: number; maxOutputChars: number },
): UnifiedTurnItem {
  const type = typeof item.type === "string" && item.type ? item.type : "unknown";
  const raw = item.raw && typeof item.raw === "object" ? (item.raw as Record<string, unknown>) : null;
  const tool = item.tool;
  const isTool = Boolean(tool) || isToolItemType(type);
  const out: UnifiedTurnItem = { type };
  if (typeof item.id === "string" && item.id) out.id = item.id;
  if (type === "userMessage") out.role = "user";
  else if (type === "agentMessage") out.role = "assistant";
  else if (isTool) out.role = "tool";
  else if (raw && (raw.role === "user" || raw.role === "assistant" || raw.role === "system" || raw.role === "tool")) {
    out.role = raw.role;
  }

  if (type === "userMessage" || type === "agentMessage") {
    if (typeof item.text === "string" && item.text.length > 0) {
      out.text = clipText(item.text, options.maxTextChars);
    }
    if (Array.isArray(item.media) && item.media.length > 0) {
      out.hasMedia = true;
      out.mediaCount = item.media.length;
    }
    return out;
  }

  if (isTool) {
    const name = tool?.name ?? (typeof raw?.name === "string" ? raw.name : undefined);
    const status = tool?.status ?? (typeof raw?.status === "string" ? raw.status : undefined);
    if (name) out.name = name.slice(0, 120);
    if (status) out.status = status.slice(0, 64);
    if (options.includeToolOutput) {
      if (typeof item.text === "string" && item.text.length > 0) {
        out.text = clipText(item.text, options.maxTextChars);
      }
      const rawOutput = tool?.output ?? (typeof raw?.output === "string" ? raw.output : undefined);
      if (typeof rawOutput === "string" && rawOutput.length > 0) {
        out.output = clipText(rawOutput, options.maxOutputChars);
      }
    }
    return out;
  }

  // Reasoning and media-only items emit structural signals only (never raw reasoning or binary payloads).
  if (Array.isArray(item.media) && item.media.length > 0) {
    out.hasMedia = true;
    out.mediaCount = item.media.length;
  }
  if (options.includeToolOutput && type !== "reasoning" && typeof item.text === "string" && item.text.length > 0) {
    out.text = clipText(item.text, options.maxTextChars);
  }
  return out;
}

export function normalizeTurns(
  turns: readonly TranscriptTurn[],
  fallbackTs: number | null,
  options: { includeToolOutput: boolean; maxTextChars: number; maxOutputChars: number },
): UnifiedTranscriptTurn[] {
  return turns.map((turn, idx) => {
    const origStart = normalizeEpoch(turn.startedAt);
    const origEnd = normalizeEpoch(turn.completedAt);
    const timestampApproximate = origStart === null || origEnd === null;
    const startedAt = origStart ?? origEnd ?? fallbackTs;
    const completedAt = origEnd ?? (origStart === null ? fallbackTs : null);
    const durationMs =
      typeof turn.durationMs === "number" && Number.isFinite(turn.durationMs) && turn.durationMs >= 0
        ? Math.round(turn.durationMs)
        : startedAt !== null && completedAt !== null
          ? Math.max(0, completedAt - startedAt)
          : null;
    return {
      id: typeof turn.id === "string" && turn.id ? turn.id : `turn-${idx + 1}`,
      status: typeof turn.status === "string" && turn.status ? turn.status : "unknown",
      startedAt,
      completedAt,
      durationMs,
      timestampApproximate,
      items: (turn.items ?? []).map((item) => normalizeTurnItem(item, options)),
      error: typeof turn.error === "string" && turn.error ? turn.error : null,
    };
  });
}

export function mapAgyHistoryTurns(raw: unknown, hostId: string, cwd: string | null): TranscriptTurn[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    const turn = (entry ?? {}) as Record<string, unknown>;
    const rawItems = Array.isArray(turn.items) ? turn.items : [];
    return {
      id: String(turn.id ?? ""),
      status: String(turn.status ?? "completed"),
      startedAt: normalizeEpoch(turn.startedAt),
      completedAt: normalizeEpoch(turn.completedAt),
      durationMs: Number.isFinite(Number(turn.durationMs)) ? Number(turn.durationMs) : null,
      items: rawItems
        .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
        .map((item) => mapItem(item, hostId, cwd)),
      error: null,
    };
  });
}

function hasSqliteTable(database: DatabaseSync, tableName: string): boolean {
  const row = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return Boolean(row);
}

/** Read-only query over Direct Model Gateway chat tables; returns empty if uninitialized. */
export function listDirectModelChats(
  database: DatabaseSync,
  userId: string,
  hostId: string,
  limit: number,
): UnifiedSessionSummary[] {
  if (!hasSqliteTable(database, "model_gateway_chats") || !hasSqliteTable(database, "model_gateway_messages")) {
    return [];
  }
  const hasAttempts = hasSqliteTable(database, "model_gateway_attempts");
  const modelCol = hasAttempts
    ? `(SELECT a.model_id FROM model_gateway_attempts a
        WHERE a.user_id = c.user_id AND a.chat_id = c.id
        ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1)`
    : "NULL";
  const rows = database
    .prepare(
      `SELECT c.id, c.title, c.created_at, c.updated_at,
         COALESCE((SELECT m.content FROM model_gateway_messages m
                   WHERE m.user_id = c.user_id AND m.chat_id = c.id AND m.content <> ''
                   ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1), '') AS preview,
         ${modelCol} AS model_id
       FROM model_gateway_chats c WHERE c.user_id = ? ORDER BY c.updated_at DESC, c.id ASC LIMIT ?`,
    )
    .all(userId, limit) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const nativeId = String(row.id);
    const preview = typeof row.preview === "string" && row.preview ? row.preview.slice(0, 180) : null;
    return {
      id: `${DIRECT_MODEL_ID_PREFIX}${nativeId}`,
      nativeId,
      provider: "direct-model" as const,
      hostId,
      backend: "direct-model-sqlite" as const,
      title: typeof row.title === "string" && row.title ? row.title : "Direct model chat",
      preview,
      cwd: null,
      status: "idle" as SessionStatus,
      updatedAt: normalizeEpoch(row.updated_at),
      createdAt: normalizeEpoch(row.created_at),
      model: typeof row.model_id === "string" ? row.model_id : null,
      readOnly: true,
    };
  });
}

/** Read-only transcript read for one Direct Model Gateway chat scoped strictly to userId. */
export function readDirectModelChat(
  database: DatabaseSync,
  userId: string,
  chatId: string,
  maxTurns: number,
): RawReadPayload {
  if (!chatId || chatId.length > 200 || /[\u0000-\u001f]/.test(chatId)) {
    throw new TranscriptReaderError("validation_failed", "Direct model chat ID is invalid", 400);
  }
  if (!hasSqliteTable(database, "model_gateway_chats") || !hasSqliteTable(database, "model_gateway_messages")) {
    throw new TranscriptReaderError("not_found", "Direct model chat not found", 404);
  }
  const chat = database
    .prepare("SELECT id, title, created_at, updated_at FROM model_gateway_chats WHERE user_id = ? AND id = ?")
    .get(userId, chatId) as Record<string, unknown> | undefined;
  if (!chat) {
    throw new TranscriptReaderError("not_found", "Direct model chat not found", 404);
  }
  const messages = database
    .prepare(
      `SELECT id, role, content, attempt_id, created_at FROM model_gateway_messages
       WHERE user_id = ? AND chat_id = ? ORDER BY created_at ASC, rowid ASC`,
    )
    .all(userId, chatId) as Array<Record<string, unknown>>;
  const attempts = new Map<string, Record<string, unknown>>();
  if (hasSqliteTable(database, "model_gateway_attempts")) {
    const attemptRows = database
      .prepare("SELECT id, state, model_id, error_code, started_at, settled_at FROM model_gateway_attempts WHERE user_id = ? AND chat_id = ?")
      .all(userId, chatId) as Array<Record<string, unknown>>;
    for (const row of attemptRows) attempts.set(String(row.id), row);
  }

  const turns: TranscriptTurn[] = [];
  let current: TranscriptTurn | null = null;
  let lastModel: string | null = null;
  for (const msg of messages) {
    const role = String(msg.role);
    const id = String(msg.id);
    const content = typeof msg.content === "string" ? msg.content : "";
    const createdAt = normalizeEpoch(msg.created_at);
    const attempt = typeof msg.attempt_id === "string" ? attempts.get(msg.attempt_id) : undefined;
    if (attempt && typeof attempt.model_id === "string") lastModel = attempt.model_id;
    if (role === "user") {
      current = {
        id: `dm-turn-${id}`,
        status: attempt && typeof attempt.state === "string" ? attempt.state : "unknown",
        startedAt: createdAt,
        completedAt: null,
        durationMs: null,
        items: [{ id, type: "userMessage", text: content, media: [], raw: null }],
        error: attempt && typeof attempt.error_code === "string" ? attempt.error_code : null,
      };
      turns.push(current);
      continue;
    }
    if (!current) {
      current = {
        id: `dm-turn-${id}`,
        status: attempt && typeof attempt.state === "string" ? attempt.state : "completed",
        startedAt: normalizeEpoch(attempt?.started_at) ?? createdAt,
        completedAt: normalizeEpoch(attempt?.settled_at) ?? createdAt,
        durationMs: null,
        items: [],
        error: attempt && typeof attempt.error_code === "string" ? attempt.error_code : null,
      };
      turns.push(current);
    }
    if (content) {
      current.items.push({ id, type: "agentMessage", text: content, media: [], raw: null });
    }
    if (attempt && typeof attempt.state === "string") current.status = attempt.state;
    else if (current.status === "unknown") current.status = "completed";
    const settled = normalizeEpoch(attempt?.settled_at) ?? createdAt;
    if (settled !== null) current.completedAt = settled;
    if (attempt && typeof attempt.error_code === "string") current.error = attempt.error_code;
    if (current.startedAt !== null && current.completedAt !== null) {
      current.durationMs = Math.max(0, current.completedAt - current.startedAt);
    }
  }

  const sliced = turns.slice(-maxTurns);
  const title = typeof chat.title === "string" && chat.title ? chat.title : "Direct model chat";
  const lastPreview = [...messages].reverse().find((m) => typeof m.content === "string" && m.content)?.content;
  return {
    backend: "direct-model-sqlite",
    provider: "direct-model",
    sessionId: `${DIRECT_MODEL_ID_PREFIX}${chatId}`,
    nativeId: chatId,
    readOnly: true,
    summary: {
      id: `${DIRECT_MODEL_ID_PREFIX}${chatId}`,
      title,
      cwd: null,
      nativeProjectId: null,
      projectId: null,
      source: "direct-model",
      updatedAt: normalizeEpoch(chat.updated_at),
      createdAt: normalizeEpoch(chat.created_at),
      status: "idle",
      model: lastModel,
      reasoningEffort: null,
      preview: typeof lastPreview === "string" ? lastPreview.slice(0, 180) : null,
      liveOwner: null,
      ownership: "linked-readonly",
      rolloutPath: null,
    },
    turns: sliced,
    warnings: [],
    hasOlder: turns.length > maxTurns,
  };
}
