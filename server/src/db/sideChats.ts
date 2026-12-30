import {
  SIDE_CHAT_EXECUTION_MODES,
  type ConversationSideChat,
  type ConversationSideChatBoundary,
  type SideChatDirectModelSelection,
  type SideChatExecutionMode,
  type SideChatPermission,
  type SideChatStatus,
  type SideChatStorage,
} from "../sideChatContract.js";
import type { ProviderId } from "../contracts.js";
import { db } from "./core.js";

export interface ConversationSideChatRow extends ConversationSideChat {
  userId: string;
}

function parseExecutionMode(
  raw: unknown,
  forkKind: "native" | "context",
): SideChatExecutionMode {
  if (
    typeof raw === "string" &&
    (SIDE_CHAT_EXECUTION_MODES as readonly string[]).includes(raw)
  ) {
    return raw as SideChatExecutionMode;
  }
  return forkKind === "context" ? "context_direct_model" : "native";
}

function parseDirectModel(raw: unknown): SideChatDirectModelSelection | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  const endpointId =
    typeof candidate.endpointId === "string" ? candidate.endpointId.trim() : "";
  const modelId =
    typeof candidate.modelId === "string" ? candidate.modelId.trim() : "";
  if (!endpointId || !modelId) return null;
  return { endpointId: endpointId.slice(0, 160), modelId: modelId.slice(0, 160) };
}

function rowToSideChat(row: Record<string, unknown>): ConversationSideChatRow {
  const forkKind: "native" | "context" =
    String(row.fork_kind) === "context" ? "context" : "native";
  let boundary: ConversationSideChatBoundary = {
    at: Number(row.created_at ?? 0),
    sourceTurnId: null,
    sourceItems: 0,
    digest: "",
    executionMode: parseExecutionMode(undefined, forkKind),
    fallbackReason: null,
  };
  let effectivePermission: SideChatPermission | undefined;
  try {
    const parsed = JSON.parse(String(row.boundary_json ?? "{}")) as Partial<
      ConversationSideChatBoundary
    >;
    const executionMode = parseExecutionMode(parsed.executionMode, forkKind);
    const directModel = parseDirectModel(parsed.directModel);
    effectivePermission =
      parsed.effectivePermission === "workspace-write"
        ? "workspace-write"
        : parsed.effectivePermission === "readonly"
          ? "readonly"
          : undefined;
    boundary = {
      at: Number(parsed.at ?? row.created_at ?? 0),
      sourceTurnId:
        typeof parsed.sourceTurnId === "string" ? parsed.sourceTurnId : null,
      sourceItems: Math.max(0, Math.trunc(Number(parsed.sourceItems ?? 0))),
      digest: String(parsed.digest ?? "").slice(0, 128),
      executionMode,
      fallbackReason:
        typeof parsed.fallbackReason === "string" && parsed.fallbackReason.trim()
          ? parsed.fallbackReason.slice(0, 240)
          : null,
      ...(typeof parsed.parentProvider === "string" && parsed.parentProvider
        ? { parentProvider: parsed.parentProvider.slice(0, 48) }
        : {}),
      ...(directModel ? { directModel } : {}),
      ...(typeof parsed.contextTurns === "number" && Number.isFinite(parsed.contextTurns)
        ? { contextTurns: Math.max(0, Math.trunc(parsed.contextTurns)) }
        : {}),
      ...(effectivePermission ? { effectivePermission } : {}),
    };
  } catch {
    /* malformed legacy metadata remains visible with an empty digest */
  }
  const storage = String(row.storage) as SideChatStorage;
  return {
    id: String(row.id),
    userId: String(row.user_id),
    parentConversationId: String(row.parent_conversation_id),
    childConversationId:
      row.child_conversation_id == null ? null : String(row.child_conversation_id),
    providerId: String(row.provider) as ProviderId,
    hostId: String(row.host_id),
    workspaceId: row.workspace_id == null ? null : String(row.workspace_id),
    forkKind,
    executionMode: boundary.executionMode,
    fallbackReason: boundary.fallbackReason ?? null,
    canKeepPersistent: storage === "persistent" && forkKind === "native",
    storage,
    requestedStorage: String(row.requested_storage) as SideChatStorage,
    storageDowngraded: Number(row.storage_downgraded ?? 0) === 1,
    boundary,
    status: String(row.status) as SideChatStatus,
    model: row.model == null ? null : String(row.model),
    reasoningEffort:
      row.reasoning_effort == null ? null : String(row.reasoning_effort),
    permission: effectivePermission ?? (String(row.permission) as SideChatPermission),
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
  const boundary: ConversationSideChatBoundary =
    input.permission === "workspace-write"
      ? { ...input.boundary, effectivePermission: "workspace-write" }
      : input.boundary;
  // Store "readonly" in the legacy CHECK-constrained column so upgraded DBs
  // require zero table rebuilds; effectivePermission lives in boundary_json.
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
    JSON.stringify(boundary),
    input.status,
    input.model,
    input.reasoningEffort,
    "readonly",
    input.error,
    now,
    now,
  );
  return {
    ...input,
    boundary,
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
      | "forkKind"
      | "boundary"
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
  const nextEffectivePermission =
    patch.boundary?.effectivePermission ??
    (current.permission === "workspace-write" ? "workspace-write" : undefined);
  const nextBoundary: ConversationSideChatBoundary = patch.boundary
    ? {
        ...patch.boundary,
        ...(nextEffectivePermission ? { effectivePermission: nextEffectivePermission } : {}),
      }
    : current.boundary;
  const next = {
    ...current,
    ...patch,
    boundary: nextBoundary,
    permission: nextEffectivePermission ?? current.permission,
    executionMode:
      nextBoundary.executionMode ??
      (patch.forkKind ? parseExecutionMode(undefined, patch.forkKind) : current.executionMode),
    fallbackReason:
      patch.boundary !== undefined
        ? (nextBoundary.fallbackReason ?? null)
        : current.fallbackReason,
    canKeepPersistent:
      (patch.storage ?? current.storage) === "persistent" &&
      (patch.forkKind ?? current.forkKind) === "native",
    updatedAt: Date.now(),
  };
  db.prepare(
    `UPDATE conversation_side_chats
     SET child_conversation_id = ?, fork_kind = ?, boundary_json = ?,
         storage = ?, storage_downgraded = ?, status = ?, error = ?,
         closed_at = ?, updated_at = ?
     WHERE user_id = ? AND id = ?`,
  ).run(
    next.childConversationId,
    next.forkKind,
    JSON.stringify(nextBoundary),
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
