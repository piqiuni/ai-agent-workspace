import type { DatabaseSync } from "node:sqlite";
import { parseConversationIdentityKey } from "../contracts.js";
import { db as coreDb } from "../db/core.js";
import {
  DIRECT_MODEL_HOST_ID,
  ensureProvenanceSchema,
  inferSessionProviderForProvenance,
  normalizeProvenanceProvider,
  upsertProvenance,
  type BackfillProvenanceSummary,
  type RecordProvenanceInput,
} from "./provenance.js";

function hasSqliteTable(database: DatabaseSync, tableName: string): boolean {
  const row = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return Boolean(row);
}

function tableColumns(database: DatabaseSync, tableName: string): Set<string> {
  const rows = database.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function validEpoch(raw: unknown): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : Date.now();
}

export function backfillLegacyProvenance(
  userId: string,
  database: DatabaseSync = coreDb,
): BackfillProvenanceSummary {
  ensureProvenanceSchema(database);
  const summary: BackfillProvenanceSummary = { scanned: 0, inserted: 0, updated: 0, sources: {} };

  const ingest = (source: string, item: RecordProvenanceInput) => {
    summary.scanned += 1;
    summary.sources[source] = (summary.sources[source] ?? 0) + 1;
    const res = upsertProvenance(item, database);
    if (res.inserted) summary.inserted += 1;
    else if (res.updated) summary.updated += 1;
  };

  if (hasSqliteTable(database, "codex_input_ownership")) {
    const rows = database
      .prepare("SELECT host_id, thread_id, channel, state FROM codex_input_ownership WHERE user_id = ?")
      .all(userId) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const hostId = String(row.host_id ?? "");
      const threadId = String(row.thread_id ?? "");
      if (!hostId || !threadId) continue;
      ingest("codex_input_ownership", {
        userId, provider: inferSessionProviderForProvenance(threadId), hostId, nativeId: threadId,
        origin: "sovrel", sourceKind: "cli", at: null,
        metadata: { legacyTable: "codex_input_ownership", channel: String(row.channel ?? "") },
      });
    }
  }

  if (hasSqliteTable(database, "turn_activity")) {
    const rows = database
      .prepare("SELECT host_id, thread_id, started_at, ended_at, updated_at FROM turn_activity WHERE user_id = ?")
      .all(userId) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const hostId = String(row.host_id ?? "");
      const threadId = String(row.thread_id ?? "");
      if (!hostId || !threadId) continue;
      ingest("turn_activity", {
        userId, provider: inferSessionProviderForProvenance(threadId), hostId, nativeId: threadId,
        origin: "sovrel", sourceKind: "cli",
        at: validEpoch(row.updated_at ?? row.ended_at ?? row.started_at),
        metadata: { legacyTable: "turn_activity" },
      });
    }
  }

  if (hasSqliteTable(database, "turn_failures")) {
    const rows = database
      .prepare("SELECT host_id, thread_id, at FROM turn_failures WHERE user_id = ?")
      .all(userId) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const hostId = String(row.host_id ?? "");
      const threadId = String(row.thread_id ?? "");
      if (!hostId || !threadId) continue;
      ingest("turn_failures", {
        userId, provider: inferSessionProviderForProvenance(threadId), hostId, nativeId: threadId,
        origin: "sovrel", sourceKind: "cli", at: validEpoch(row.at),
        metadata: { legacyTable: "turn_failures" },
      });
    }
  }

  if (hasSqliteTable(database, "queued_message_intents")) {
    const rows = database
      .prepare("SELECT host_id, thread_id, created_at, updated_at FROM queued_message_intents WHERE user_id = ?")
      .all(userId) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const hostId = String(row.host_id ?? "");
      const threadId = String(row.thread_id ?? "");
      if (!hostId || !threadId) continue;
      ingest("queued_message_intents", {
        userId, provider: inferSessionProviderForProvenance(threadId), hostId, nativeId: threadId,
        origin: "sovrel", sourceKind: "cli", at: validEpoch(row.updated_at ?? row.created_at),
        metadata: { legacyTable: "queued_message_intents" },
      });
    }
  }

  if (hasSqliteTable(database, "delegations")) {
    const cols = tableColumns(database, "delegations");
    if (cols.has("source_host_id") && cols.has("source_session_id")) {
      const rows = database
        .prepare(
          `SELECT source_host_id, source_session_id, created_at, updated_at
           FROM delegations
           WHERE user_id = ? AND source_host_id IS NOT NULL AND source_session_id IS NOT NULL`,
        )
        .all(userId) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const hostId = String(row.source_host_id ?? "");
        const sessionId = String(row.source_session_id ?? "");
        if (!hostId || !sessionId) continue;
        ingest("delegations", {
          userId, provider: inferSessionProviderForProvenance(sessionId), hostId, nativeId: sessionId,
          origin: "sovrel", sourceKind: "delegation", at: validEpoch(row.updated_at ?? row.created_at),
          metadata: { legacyTable: "delegations" },
        });
      }
    }
  }

  if (hasSqliteTable(database, "delegation_runtime_runs")) {
    const cols = tableColumns(database, "delegation_runtime_runs");
    if (cols.has("host_id") && cols.has("provider_id") && cols.has("native_run_id")) {
      const rows = database
        .prepare(
          `SELECT host_id, provider_id, native_run_id, started_at, updated_at
           FROM delegation_runtime_runs
           WHERE user_id = ? AND native_run_id IS NOT NULL AND native_run_id <> ''`,
        )
        .all(userId) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const hostId = String(row.host_id ?? "");
        const nativeRunId = String(row.native_run_id ?? "");
        if (!hostId || !nativeRunId) continue;
        ingest("delegation_runtime_runs", {
          userId, provider: normalizeProvenanceProvider(String(row.provider_id ?? ""), nativeRunId),
          hostId, nativeId: nativeRunId, origin: "sovrel", sourceKind: "delegation",
          at: validEpoch(row.updated_at ?? row.started_at),
          metadata: { legacyTable: "delegation_runtime_runs" },
        });
      }
    }
  }

  if (hasSqliteTable(database, "scheduled_task_runs")) {
    const rows = database
      .prepare(
        `SELECT host_id, provider, session_id, started_at, finished_at
         FROM scheduled_task_runs
         WHERE user_id = ? AND session_id IS NOT NULL AND session_id <> ''`,
      )
      .all(userId) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const hostId = String(row.host_id ?? "");
      const sessionId = String(row.session_id ?? "");
      if (!hostId || !sessionId) continue;
      ingest("scheduled_task_runs", {
        userId, provider: normalizeProvenanceProvider(String(row.provider ?? ""), sessionId),
        hostId, nativeId: sessionId, origin: "sovrel", sourceKind: "schedule",
        at: validEpoch(row.finished_at ?? row.started_at),
        metadata: { legacyTable: "scheduled_task_runs" },
      });
    }
  }

  if (hasSqliteTable(database, "conversation_side_chats")) {
    const rows = database
      .prepare(
        `SELECT host_id, provider, child_conversation_id, parent_conversation_id, created_at, updated_at
         FROM conversation_side_chats
         WHERE user_id = ? AND child_conversation_id IS NOT NULL AND child_conversation_id <> ''`,
      )
      .all(userId) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const hostId = String(row.host_id ?? "");
      const childId = String(row.child_conversation_id ?? "");
      if (!hostId || !childId) continue;
      const parsedChild = parseConversationIdentityKey(childId);
      const nativeId = parsedChild?.nativeId ?? childId;
      const provider = normalizeProvenanceProvider(
        String(row.provider ?? parsedChild?.providerId ?? ""),
        nativeId,
      );
      ingest("conversation_side_chats", {
        userId,
        provider,
        hostId: parsedChild?.hostId ?? hostId,
        nativeId,
        origin: "sovrel",
        sourceKind: "side_chat",
        at: validEpoch(row.updated_at ?? row.created_at),
        metadata: {
          legacyTable: "conversation_side_chats",
          parentConversationId: String(row.parent_conversation_id ?? ""),
        },
      });
    }
  }

  if (hasSqliteTable(database, "model_gateway_chats")) {
    const rows = database
      .prepare("SELECT id, created_at, updated_at FROM model_gateway_chats WHERE user_id = ?")
      .all(userId) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const chatId = String(row.id ?? "");
      if (!chatId) continue;
      ingest("model_gateway_chats", {
        userId, provider: "direct-model", hostId: DIRECT_MODEL_HOST_ID, nativeId: chatId,
        origin: "sovrel", sourceKind: "direct-model", at: validEpoch(row.updated_at ?? row.created_at),
        metadata: { legacyTable: "model_gateway_chats" },
      });
    }
  }

  return summary;
}
