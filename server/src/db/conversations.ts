import type { DatabaseSync } from "node:sqlite";
import type {
  ConversationFork,
  ConversationForkKind,
  ConversationForkState,
  ProviderId,
} from "../contracts.js";
import { db, rollbackAndRethrow } from "./core.js";

export interface ConversationStateRow {
  userId: string;
  conversationId: string;
  provider: string;
  hostId: string;
  nativeId: string;
  archived: boolean;
  lastReadAt: number;
  customTitle: string | null;
  markedUnread: boolean;
  pinned: boolean;
  tags: string[];
  unarchivedAt: number | null;
  ephemeral: boolean;
  promotedAt: number | null;
  promotedWorkspaceId: string | null;
  promotedProjectId: string | null;
  updatedAt: number;
}

const ensuredPinnedDbs = new WeakSet<DatabaseSync>();

export function ensureConversationQuickWindowColumns(database: DatabaseSync = db): void {
  const columns = new Set(
    (database.prepare("PRAGMA table_info(conversation_state)").all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
  if (!columns.has("ephemeral")) {
    database.exec(
      "ALTER TABLE conversation_state ADD COLUMN ephemeral INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (!columns.has("promoted_at")) {
    database.exec("ALTER TABLE conversation_state ADD COLUMN promoted_at INTEGER");
  }
  if (!columns.has("promoted_workspace_id")) {
    database.exec("ALTER TABLE conversation_state ADD COLUMN promoted_workspace_id TEXT");
  }
  if (!columns.has("promoted_project_id")) {
    database.exec("ALTER TABLE conversation_state ADD COLUMN promoted_project_id TEXT");
  }
  if (!columns.has("pinned")) {
    database.exec("ALTER TABLE conversation_state ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
  }
  ensuredPinnedDbs.add(database);
}

function ensureConversationStatePinnedColumn(database: DatabaseSync = db): void {
  if (ensuredPinnedDbs.has(database)) return;
  const columns = new Set(
    (database.prepare("PRAGMA table_info(conversation_state)").all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
  if (!columns.has("pinned")) {
    database.exec("ALTER TABLE conversation_state ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
  }
  ensuredPinnedDbs.add(database);
}

export interface ConversationForkRow extends ConversationFork {
  userId: string;
  contextHash: string | null;
}

function rowToConversationFork(row: Record<string, unknown>): ConversationForkRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    sourceConversationId: String(row.source_conversation_id),
    sourceProviderId: String(row.source_provider) as ProviderId,
    sourceProviderInstanceId:
      row.source_provider_instance_id == null ? null : String(row.source_provider_instance_id),
    sourceHostId: String(row.source_host_id),
    sourceNativeId: String(row.source_native_id),
    sourceTitle: String(row.source_title),
    targetProviderId: String(row.target_provider) as ProviderId,
    targetProviderInstanceId:
      row.target_provider_instance_id == null ? null : String(row.target_provider_instance_id),
    targetHostId: String(row.target_host_id),
    targetWorkspaceId:
      row.target_workspace_id == null ? null : String(row.target_workspace_id),
    kind: String(row.kind) as ConversationForkKind,
    state: String(row.state) as ConversationForkState,
    targetConversationId:
      row.target_conversation_id == null ? null : String(row.target_conversation_id),
    targetNativeId: row.target_native_id == null ? null : String(row.target_native_id),
    transferredContent:
      row.transferred_content == null ? null : String(row.transferred_content),
    contextHash: row.context_hash == null ? null : String(row.context_hash),
    error: row.error == null ? null : String(row.error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function insertConversationFork(
  input: Omit<ConversationForkRow, "createdAt" | "updatedAt">,
): ConversationForkRow {
  const now = Date.now();
  db.prepare(
    `INSERT INTO conversation_forks
      (id, user_id, source_conversation_id, source_provider, source_provider_instance_id,
       source_host_id, source_native_id, source_title, target_provider,
       target_provider_instance_id, target_host_id, target_workspace_id, kind, state,
       target_conversation_id, target_native_id, transferred_content, context_hash, error,
       created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.userId,
    input.sourceConversationId,
    input.sourceProviderId,
    input.sourceProviderInstanceId,
    input.sourceHostId,
    input.sourceNativeId,
    input.sourceTitle,
    input.targetProviderId,
    input.targetProviderInstanceId,
    input.targetHostId,
    input.targetWorkspaceId,
    input.kind,
    input.state,
    input.targetConversationId,
    input.targetNativeId,
    input.transferredContent,
    input.contextHash,
    input.error,
    now,
    now,
  );
  return { ...input, createdAt: now, updatedAt: now };
}

export function updateConversationFork(
  userId: string,
  id: string,
  patch: Partial<
    Pick<
      ConversationForkRow,
      "state" | "targetConversationId" | "targetNativeId" | "transferredContent" | "contextHash" | "error"
    >
  >,
): ConversationForkRow | null {
  const current = getConversationFork(userId, id);
  if (!current) return null;
  const next = { ...current, ...patch, updatedAt: Date.now() };
  db.prepare(
    `UPDATE conversation_forks
     SET state = ?, target_conversation_id = ?, target_native_id = ?,
         transferred_content = ?, context_hash = ?, error = ?, updated_at = ?
     WHERE user_id = ? AND id = ?`,
  ).run(
    next.state,
    next.targetConversationId,
    next.targetNativeId,
    next.transferredContent,
    next.contextHash,
    next.error,
    next.updatedAt,
    userId,
    id,
  );
  return next;
}

export function completeConversationFork(
  userId: string,
  id: string,
  targetConversationId: string,
  targetNativeId: string,
): ConversationForkRow | null {
  db.exec("BEGIN IMMEDIATE");
  try {
    const ready = updateConversationFork(userId, id, {
      state: "ready",
      targetConversationId,
      targetNativeId,
      error: null,
    });
    if (ready) inheritConversationArchive(userId, targetConversationId);
    db.exec("COMMIT");
    return ready;
  } catch (error) {
    rollbackAndRethrow(error);
  }
}

export function getConversationFork(userId: string, id: string): ConversationForkRow | null {
  const row = db
    .prepare("SELECT * FROM conversation_forks WHERE user_id = ? AND id = ?")
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToConversationFork(row) : null;
}

export function getConversationForkByTarget(
  userId: string,
  targetConversationId: string,
): ConversationForkRow | null {
  const row = db
    .prepare(
      `SELECT * FROM conversation_forks
       WHERE user_id = ? AND target_conversation_id = ?
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(userId, targetConversationId) as Record<string, unknown> | undefined;
  return row ? rowToConversationFork(row) : null;
}

export function listConversationForks(
  userId: string,
  conversationId: string,
): ConversationForkRow[] {
  const rows = db
    .prepare(
      `SELECT * FROM conversation_forks
       WHERE user_id = ? AND
         (source_conversation_id = ? OR target_conversation_id = ?)
       ORDER BY created_at DESC`,
    )
    .all(userId, conversationId, conversationId) as Record<string, unknown>[];
  return rows.map(rowToConversationFork);
}

function archiveDescendants(userId: string, ancestorConversationId: string): string[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE descendants(conversation_id) AS (
         SELECT target_conversation_id
         FROM conversation_forks
         WHERE user_id = ? AND source_conversation_id = ?
           AND state = 'ready' AND target_conversation_id IS NOT NULL
         UNION
         SELECT forks.target_conversation_id
         FROM conversation_forks AS forks
         JOIN descendants ON forks.source_conversation_id = descendants.conversation_id
         WHERE forks.user_id = ? AND forks.state = 'ready'
           AND forks.target_conversation_id IS NOT NULL
       )
       SELECT conversation_id FROM descendants`,
    )
    .all(userId, ancestorConversationId, userId) as Array<Record<string, unknown>>;
  return rows.map((row) => String(row.conversation_id));
}

export function setConversationArchiveCascade(
  userId: string,
  conversationId: string,
  archived: boolean,
): void {
  if (!archived) {
    db.prepare(
      `DELETE FROM conversation_archive_links
       WHERE user_id = ? AND ancestor_conversation_id = ?`,
    ).run(userId, conversationId);
    return;
  }
  const now = Date.now();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO conversation_archive_links
       (user_id, ancestor_conversation_id, descendant_conversation_id, created_at)
     VALUES (?, ?, ?, ?)`,
  );
  for (const descendantId of archiveDescendants(userId, conversationId)) {
    insert.run(userId, conversationId, descendantId, now);
  }
}

export function inheritConversationArchive(userId: string, sourceConversationId: string): void {
  // Link origins must be conversations the user archived directly. A
  // transitively archived parent may appear in the ancestor chain, but writing
  // a link from it would leave the new child archived after the real root is
  // restored. The direct archived root still covers the inherited child.
  const rows = db
    .prepare(
      `WITH RECURSIVE ancestors(conversation_id) AS (
         SELECT ?
         UNION
         SELECT forks.source_conversation_id
         FROM conversation_forks AS forks
         JOIN ancestors ON forks.target_conversation_id = ancestors.conversation_id
         WHERE forks.user_id = ? AND forks.state = 'ready'
       )
       SELECT ancestors.conversation_id
       FROM ancestors
       WHERE EXISTS(
         SELECT 1 FROM conversation_state AS state
         WHERE state.user_id = ? AND state.conversation_id = ancestors.conversation_id
           AND state.archived = 1
       )`,
    )
    .all(sourceConversationId, userId, userId) as Array<Record<string, unknown>>;
  const now = Date.now();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO conversation_archive_links
       (user_id, ancestor_conversation_id, descendant_conversation_id, created_at)
     VALUES (?, ?, ?, ?)`,
  );
  for (const row of rows) {
    const ancestorId = String(row.conversation_id);
    if (ancestorId !== sourceConversationId) {
      insert.run(userId, ancestorId, sourceConversationId, now);
    }
    for (const descendantId of archiveDescendants(userId, sourceConversationId)) {
      insert.run(userId, ancestorId, descendantId, now);
    }
  }
}

export function isConversationEffectivelyArchived(
  userId: string,
  conversationId: string,
): boolean {
  const row = db
    .prepare(
      `SELECT
         EXISTS(
           SELECT 1 FROM conversation_state
           WHERE user_id = ? AND conversation_id = ? AND archived = 1
         ) OR EXISTS(
           SELECT 1 FROM conversation_archive_links
           WHERE user_id = ? AND descendant_conversation_id = ?
         ) AS archived`,
    )
    .get(userId, conversationId, userId, conversationId) as Record<string, unknown>;
  return Number(row.archived) === 1;
}

/**
 * Live archive links for one conversation. A link exists only while its
 * ancestor is archived; restoring the ancestor removes the link, so the list
 * is safe to expose as current provenance. Bounded to keep the index payload
 * stable for pathological fork graphs.
 */
export function listConversationArchiveAncestors(
  userId: string,
  conversationId: string,
  limit = 20,
): string[] {
  const rows = db
    .prepare(
      `SELECT ancestor_conversation_id
       FROM conversation_archive_links
       WHERE user_id = ? AND descendant_conversation_id = ?
       ORDER BY created_at ASC, ancestor_conversation_id ASC
       LIMIT ?`,
    )
    .all(userId, conversationId, limit) as Array<Record<string, unknown>>;
  return rows.map((row) => String(row.ancestor_conversation_id));
}

export function normalizeConversationTags(raw: unknown): string[] {
  let entries: unknown[] = [];
  if (Array.isArray(raw)) {
    entries = raw;
  } else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) entries = parsed;
    } catch {
      entries = [];
    }
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of entries) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().replace(/[\u0000-\u001f]/g, "");
    if (!trimmed || trimmed.length > 32) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(trimmed);
    if (normalized.length >= 20) break;
  }
  return normalized;
}

function rowToConversationState(row: Record<string, unknown>): ConversationStateRow {
  const rawCustomTitle = row.custom_title == null ? null : String(row.custom_title).trim();
  return {
    userId: String(row.user_id),
    conversationId: String(row.conversation_id),
    provider: String(row.provider),
    hostId: String(row.host_id),
    nativeId: String(row.native_id),
    archived: Number(row.archived) === 1,
    lastReadAt: Number(row.last_read_at),
    customTitle: rawCustomTitle || null,
    markedUnread: Number(row.marked_unread ?? 0) === 1,
    pinned: Number(row.pinned ?? 0) === 1,
    tags: normalizeConversationTags(row.tags),
    unarchivedAt: row.unarchived_at == null ? null : Number(row.unarchived_at),
    ephemeral: Number(row.ephemeral ?? 0) === 1,
    promotedAt: row.promoted_at == null ? null : Number(row.promoted_at),
    promotedWorkspaceId:
      row.promoted_workspace_id == null ? null : String(row.promoted_workspace_id),
    promotedProjectId:
      row.promoted_project_id == null ? null : String(row.promoted_project_id),
    updatedAt: Number(row.updated_at),
  };
}

export function getConversationState(
  userId: string,
  conversationId: string,
): ConversationStateRow | null {
  ensureConversationStatePinnedColumn();
  const row = db
    .prepare("SELECT * FROM conversation_state WHERE user_id = ? AND conversation_id = ?")
    .get(userId, conversationId) as Record<string, unknown> | undefined;
  return row ? rowToConversationState(row) : null;
}

export function saveConversationState(input: {
  userId: string;
  conversationId: string;
  provider: string;
  hostId: string;
  nativeId: string;
  archived?: boolean;
  lastReadAt?: number;
  customTitle?: string | null;
  markedUnread?: boolean;
  pinned?: boolean;
  tags?: string[];
  ephemeral?: boolean;
  promotedAt?: number | null;
  promotedWorkspaceId?: string | null;
  promotedProjectId?: string | null;
}): ConversationStateRow {
  ensureConversationStatePinnedColumn();
  const current = getConversationState(input.userId, input.conversationId);
  const archived = input.archived ?? current?.archived ?? false;
  const lastReadAt = Math.max(input.lastReadAt ?? 0, current?.lastReadAt ?? 0);
  const customTitle =
    input.customTitle === undefined
      ? (current?.customTitle ?? null)
      : (input.customTitle?.trim().slice(0, 140) || null);
  const markedUnread =
    input.markedUnread !== undefined
      ? input.markedUnread
      : input.lastReadAt !== undefined
        ? false
        : (current?.markedUnread ?? false);
  const pinned =
    input.pinned !== undefined ? input.pinned : (current?.pinned ?? false);
  const tags =
    input.tags !== undefined
      ? normalizeConversationTags(input.tags)
      : (current?.tags ?? []);
  const updatedAt = Date.now();
  const unarchivedAt =
    input.archived === true
      ? null
      : input.archived === false
        ? updatedAt
        : (current?.unarchivedAt ?? null);
  const ephemeral = input.ephemeral ?? current?.ephemeral ?? false;
  const promotedAt =
    input.promotedAt !== undefined ? input.promotedAt : (current?.promotedAt ?? null);
  const promotedWorkspaceId =
    input.promotedWorkspaceId !== undefined
      ? input.promotedWorkspaceId
      : (current?.promotedWorkspaceId ?? null);
  const promotedProjectId =
    input.promotedProjectId !== undefined
      ? input.promotedProjectId
      : (current?.promotedProjectId ?? null);
  db.prepare(
    `INSERT INTO conversation_state
      (user_id, conversation_id, provider, host_id, native_id, archived, last_read_at, custom_title, marked_unread, pinned, tags, unarchived_at, ephemeral, promoted_at, promoted_workspace_id, promoted_project_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, conversation_id) DO UPDATE SET
       provider = excluded.provider,
       host_id = excluded.host_id,
       native_id = excluded.native_id,
       archived = excluded.archived,
       last_read_at = excluded.last_read_at,
       custom_title = excluded.custom_title,
       marked_unread = excluded.marked_unread,
       pinned = excluded.pinned,
       tags = excluded.tags,
       unarchived_at = excluded.unarchived_at,
       ephemeral = excluded.ephemeral,
       promoted_at = excluded.promoted_at,
       promoted_workspace_id = excluded.promoted_workspace_id,
       promoted_project_id = excluded.promoted_project_id,
       updated_at = excluded.updated_at`,
  ).run(
    input.userId,
    input.conversationId,
    input.provider,
    input.hostId,
    input.nativeId,
    archived ? 1 : 0,
    lastReadAt,
    customTitle,
    markedUnread ? 1 : 0,
    pinned ? 1 : 0,
    JSON.stringify(tags),
    unarchivedAt,
    ephemeral ? 1 : 0,
    promotedAt,
    promotedWorkspaceId,
    promotedProjectId,
    updatedAt,
  );
  return {
    userId: input.userId,
    conversationId: input.conversationId,
    provider: input.provider,
    hostId: input.hostId,
    nativeId: input.nativeId,
    archived,
    lastReadAt,
    customTitle,
    markedUnread,
    pinned,
    tags,
    unarchivedAt,
    ephemeral,
    promotedAt,
    promotedWorkspaceId,
    promotedProjectId,
    updatedAt,
  };
}

export function markConversationEphemeral(input: {
  userId: string;
  conversationId: string;
  provider: string;
  hostId: string;
  nativeId: string;
  customTitle?: string | null;
}): ConversationStateRow {
  return saveConversationState({
    ...input,
    ephemeral: true,
    promotedAt: null,
    promotedWorkspaceId: null,
    promotedProjectId: null,
  });
}

export function promoteEphemeralConversation(input: {
  userId: string;
  conversationId: string;
  workspaceId?: string | null;
  projectId?: string | null;
}): ConversationStateRow | null {
  const current = getConversationState(input.userId, input.conversationId);
  if (!current) return null;
  return saveConversationState({
    userId: current.userId,
    conversationId: current.conversationId,
    provider: current.provider,
    hostId: current.hostId,
    nativeId: current.nativeId,
    ephemeral: false,
    promotedAt: Date.now(),
    promotedWorkspaceId: input.workspaceId ?? null,
    promotedProjectId: input.projectId ?? null,
  });
}

export function listEphemeralConversations(
  userId: string,
  options: { q?: string; limit?: number } = {},
): ConversationStateRow[] {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 300);
  const q = String(options.q ?? "").trim().toLowerCase();
  const rows = db
    .prepare(
      `SELECT * FROM conversation_state
       WHERE user_id = ? AND ephemeral = 1 AND archived = 0
       ORDER BY updated_at DESC
       LIMIT ?`,
    )
    .all(userId, q ? 300 : limit) as Array<Record<string, unknown>>;
  const mapped = rows.map(rowToConversationState);
  if (!q) return mapped;
  return mapped
    .filter((item) =>
      [item.customTitle, item.nativeId, item.provider, item.conversationId, ...item.tags]
        .some((v) => typeof v === "string" && v.toLowerCase().includes(q)),
    )
    .slice(0, limit);
}

export function deleteEphemeralConversation(userId: string, conversationId: string): boolean {
  const result = db
    .prepare("DELETE FROM conversation_state WHERE user_id = ? AND conversation_id = ? AND ephemeral = 1")
    .run(userId, conversationId);
  return Number(result.changes ?? 0) > 0;
}

export function pruneEphemeralConversations(
  userId: string,
  options: { olderThanMs?: number } = {},
): number {
  if (typeof options.olderThanMs === "number" && options.olderThanMs > 0) {
    const cutoff = Date.now() - options.olderThanMs;
    const result = db
      .prepare("DELETE FROM conversation_state WHERE user_id = ? AND ephemeral = 1 AND updated_at < ?")
      .run(userId, cutoff);
    return Number(result.changes ?? 0);
  }
  const result = db
    .prepare("DELETE FROM conversation_state WHERE user_id = ? AND ephemeral = 1")
    .run(userId);
  return Number(result.changes ?? 0);
}

export function saveConversationStateWithArchiveCascade(input: {
  userId: string;
  conversationId: string;
  provider: string;
  hostId: string;
  nativeId: string;
  archived?: boolean;
  lastReadAt?: number;
  customTitle?: string | null;
  markedUnread?: boolean;
  pinned?: boolean;
  tags?: string[];
}): ConversationStateRow {
  db.exec("BEGIN IMMEDIATE");
  try {
    const state = saveConversationState(input);
    if (input.archived !== undefined) {
      setConversationArchiveCascade(input.userId, input.conversationId, input.archived);
    }
    db.exec("COMMIT");
    return state;
  } catch (error) {
    rollbackAndRethrow(error);
  }
}
