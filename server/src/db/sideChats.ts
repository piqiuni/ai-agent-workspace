import type {
  ConversationSideChat,
  ConversationSideChatBoundary,
  SideChatPermission,
  SideChatStatus,
  SideChatStorage,
} from "../sideChatContract.js";
import type { ProviderId } from "../contracts.js";
import { db } from "./core.js";

export interface ConversationSideChatRow extends ConversationSideChat {
  userId: string;
}

function rowToSideChat(row: Record<string, unknown>): ConversationSideChatRow {
  let boundary: ConversationSideChatBoundary = {
    at: Number(row.created_at ?? 0),
    sourceTurnId: null,
    sourceItems: 0,
    digest: "",
  };
  try {
    const parsed = JSON.parse(String(row.boundary_json ?? "{}")) as Partial<
      ConversationSideChatBoundary
    >;
    boundary = {
      at: Number(parsed.at ?? row.created_at ?? 0),
      sourceTurnId:
        typeof parsed.sourceTurnId === "string" ? parsed.sourceTurnId : null,
      sourceItems: Math.max(0, Math.trunc(Number(parsed.sourceItems ?? 0))),
      digest: String(parsed.digest ?? "").slice(0, 128),
    };
  } catch {
    /* malformed legacy metadata remains visible with an empty digest */
  }
  return {
    id: String(row.id),
    userId: String(row.user_id),
    parentConversationId: String(row.parent_conversation_id),
    childConversationId:
      row.child_conversation_id == null ? null : String(row.child_conversation_id),
    providerId: String(row.provider) as ProviderId,
    hostId: String(row.host_id),
    workspaceId: row.workspace_id == null ? null : String(row.workspace_id),
    forkKind: String(row.fork_kind) === "context" ? "context" : "native",
    storage: String(row.storage) as SideChatStorage,
    requestedStorage: String(row.requested_storage) as SideChatStorage,
    storageDowngraded: Number(row.storage_downgraded ?? 0) === 1,
    boundary,
    status: String(row.status) as SideChatStatus,
    model: row.model == null ? null : String(row.model),
    reasoningEffort:
      row.reasoning_effort == null ? null : String(row.reasoning_effort),
    permission: String(row.permission) as SideChatPermission,
    parentStatus: null,
    childStatus: null,
    error: row.error == null ? null : String(row.error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    closedAt: row.closed_at == null ? null : Number(row.closed_at),
  };
}

export function insertConversationSideChat(
  input: Omit<
    ConversationSideChatRow,
    "createdAt" | "updatedAt" | "closedAt" | "parentStatus" | "childStatus"
  >,
): ConversationSideChatRow {
  const now = Date.now();
  db.prepare(
    `INSERT INTO conversation_side_chats
      (id, user_id, parent_conversation_id, child_conversation_id, provider, host_id,
       workspace_id, fork_kind, storage, requested_storage, storage_downgraded,
       boundary_json, status, model, reasoning_effort, permission, error,
       created_at, updated_at, closed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    input.id,
    input.userId,
    input.parentConversationId,
    input.childConversationId,
    input.providerId,
    input.hostId,
    input.workspaceId,
    input.forkKind,
    input.storage,
    input.requestedStorage,
    input.storageDowngraded ? 1 : 0,
    JSON.stringify(input.boundary),
    input.status,
    input.model,
    input.reasoningEffort,
    input.permission,
    input.error,
    now,
    now,
  );
  return {
    ...input,
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    parentStatus: null,
    childStatus: null,
  };
}

export function getConversationSideChat(
  userId: string,
  id: string,
): ConversationSideChatRow | null {
  const row = db
    .prepare(
      `SELECT * FROM conversation_side_chats WHERE user_id = ? AND id = ?`,
    )
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToSideChat(row) : null;
}

export function updateConversationSideChat(
  userId: string,
  id: string,
  patch: Partial<
    Pick<
      ConversationSideChatRow,
      | "childConversationId"
      | "storage"
      | "storageDowngraded"
      | "status"
      | "error"
      | "closedAt"
    >
  >,
): ConversationSideChatRow | null {
  const current = getConversationSideChat(userId, id);
  if (!current) return null;
  const next = { ...current, ...patch, updatedAt: Date.now() };
  db.prepare(
    `UPDATE conversation_side_chats
     SET child_conversation_id = ?, storage = ?, storage_downgraded = ?,
         status = ?, error = ?, closed_at = ?, updated_at = ?
     WHERE user_id = ? AND id = ?`,
  ).run(
    next.childConversationId,
    next.storage,
    next.storageDowngraded ? 1 : 0,
    next.status,
    next.error,
    next.closedAt,
    next.updatedAt,
    userId,
    id,
  );
  return next;
}

export function listConversationSideChats(
  userId: string,
  parentConversationId: string,
  limit = 20,
): ConversationSideChatRow[] {
  const rows = db
    .prepare(
      `SELECT * FROM conversation_side_chats
       WHERE user_id = ? AND parent_conversation_id = ?
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(userId, parentConversationId, Math.min(Math.max(limit, 1), 50)) as Record<
    string,
    unknown
  >[];
  return rows.map(rowToSideChat);
}

export function getConversationSideChatByChild(
  userId: string,
  childConversationId: string,
): ConversationSideChatRow | null {
  const row = db
    .prepare(
      `SELECT * FROM conversation_side_chats
       WHERE user_id = ? AND child_conversation_id = ?
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(userId, childConversationId) as Record<string, unknown> | undefined;
  return row ? rowToSideChat(row) : null;
}

export function countOpenSideChats(
  userId: string,
  parentConversationId: string,
): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM conversation_side_chats
       WHERE user_id = ? AND parent_conversation_id = ?
         AND status IN ('creating', 'ready')`,
    )
    .get(userId, parentConversationId) as { count?: number } | undefined;
  return Math.max(0, Number(row?.count ?? 0));
}

export function deleteConversationSideChat(userId: string, id: string): boolean {
  const result = db
    .prepare("DELETE FROM conversation_side_chats WHERE user_id = ? AND id = ?")
    .run(userId, id);
  return Number(result.changes ?? 0) > 0;
}

export function removeConversationSideChatForChild(
  userId: string,
  childConversationId: string,
): number {
  const result = db
    .prepare(
      `DELETE FROM conversation_side_chats
       WHERE user_id = ? AND child_conversation_id = ?`,
    )
    .run(userId, childConversationId);
  return Number(result.changes ?? 0);
}
