import crypto from "node:crypto";
import type {
  ConversationFork,
  ConversationForkKind,
  ConversationForkState,
  ProviderId,
} from "./contracts.js";
import { db, rollbackAndRethrow } from "./db/core.js";
import { initializeSchema } from "./db/schema.js";

initializeSchema(db);

export { db } from "./db/core.js";
export {
  type HostConfig,
  type HostRow,
  type PathMappingRow,
  type WorkspaceRow,
  deleteHost,
  deletePathMappingsForHost,
  deleteWorkspace,
  ensureDefaultLocalHost,
  getHost,
  getHostRuntimeCapabilityEvidence,
  getPathMappingForWorkspace,
  getWorkspace,
  insertHost,
  insertWorkspace,
  listHosts,
  listWorkspaces,
  revokeHostRuntimeCapabilityEvidence,
  saveHostRuntimeCapabilityEvidence,
  savePathMapping,
  updateHost,
  updateWorkspace,
} from "./db/hosts.js";
export * from "./db/delegations.js";
export * from "./db/delegationWorkerReviews.js";
export * from "./db/taskOperations.js";
export * from "./db/queuedMessages.js";

export type Role = "admin" | "member";

export interface User {
  id: string;
  username: string;
  role: Role;
  createdAt: number;
}

export interface ProjectRow {
  id: string;
  userId: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

function rowToProject(row: Record<string, unknown>): ProjectRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    name: String(row.name),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listProjects(userId: string): ProjectRow[] {
  return (
    db
      .prepare("SELECT * FROM projects WHERE user_id = ? ORDER BY updated_at DESC, name ASC")
      .all(userId) as Record<string, unknown>[]
  ).map(rowToProject);
}

export function getProject(userId: string, id: string): ProjectRow | null {
  const row = db
    .prepare("SELECT * FROM projects WHERE user_id = ? AND id = ?")
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToProject(row) : null;
}

export function insertProject(userId: string, id: string, name: string): ProjectRow {
  const now = Date.now();
  db.prepare(
    "INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(id, userId, name, now, now);
  return { id, userId, name, createdAt: now, updatedAt: now };
}

export function updateProject(userId: string, id: string, name: string): ProjectRow | null {
  db.prepare("UPDATE projects SET name = ?, updated_at = ? WHERE user_id = ? AND id = ?").run(
    name,
    Date.now(),
    userId,
    id,
  );
  return getProject(userId, id);
}

export function deleteProject(userId: string, id: string): boolean {
  const result = db.prepare("DELETE FROM projects WHERE user_id = ? AND id = ?").run(userId, id);
  return Number(result.changes) === 1;
}

export interface ConversationStateRow {
  userId: string;
  conversationId: string;
  provider: string;
  hostId: string;
  nativeId: string;
  archived: boolean;
  lastReadAt: number;
  updatedAt: number;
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

function rowToConversationState(row: Record<string, unknown>): ConversationStateRow {
  return {
    userId: String(row.user_id),
    conversationId: String(row.conversation_id),
    provider: String(row.provider),
    hostId: String(row.host_id),
    nativeId: String(row.native_id),
    archived: Number(row.archived) === 1,
    lastReadAt: Number(row.last_read_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getConversationState(
  userId: string,
  conversationId: string,
): ConversationStateRow | null {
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
}): ConversationStateRow {
  const current = getConversationState(input.userId, input.conversationId);
  const archived = input.archived ?? current?.archived ?? false;
  const lastReadAt = Math.max(input.lastReadAt ?? 0, current?.lastReadAt ?? 0);
  const updatedAt = Date.now();
  db.prepare(
    `INSERT INTO conversation_state
      (user_id, conversation_id, provider, host_id, native_id, archived, last_read_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, conversation_id) DO UPDATE SET
       provider = excluded.provider,
       host_id = excluded.host_id,
       native_id = excluded.native_id,
       archived = excluded.archived,
       last_read_at = excluded.last_read_at,
       updated_at = excluded.updated_at`,
  ).run(
    input.userId,
    input.conversationId,
    input.provider,
    input.hostId,
    input.nativeId,
    archived ? 1 : 0,
    lastReadAt,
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
    updatedAt,
  };
}

export function saveConversationStateWithArchiveCascade(input: {
  userId: string;
  conversationId: string;
  provider: string;
  hostId: string;
  nativeId: string;
  archived?: boolean;
  lastReadAt?: number;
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

export type MediaRefScope = "upload" | "workspace";

export interface MediaRefRow {
  token: string;
  userId: string;
  hostId: string;
  /** `upload` is a trusted Hub-written file; `workspace` points inside a verified mapping. */
  scope: MediaRefScope;
  workspaceId: string | null;
  path: string;
  cwd: string | null;
  kind: string;
  mime: string | null;
  name: string | null;
  size: number | null;
  createdAt: number;
  expiresAt: number;
}

const MEDIA_REF_TTL_MS = Math.max(
  60_000,
  Number(process.env.CODEX_HUB_MEDIA_REF_TTL_MS || 30 * 24 * 3600_000),
);

function rowToMediaRef(row: Record<string, unknown>): MediaRefRow {
  return {
    token: String(row.token),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    scope: String(row.scope) === "workspace" ? "workspace" : "upload",
    workspaceId: row.workspace_id == null ? null : String(row.workspace_id),
    path: String(row.path),
    cwd: row.cwd == null ? null : String(row.cwd),
    kind: String(row.kind),
    mime: row.mime == null ? null : String(row.mime),
    name: row.name == null ? null : String(row.name),
    size: row.size == null ? null : Number(row.size),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
  };
}

/**
 * Mint or reuse an opaque media token for one (user, host, path) reference.
 * Reuse keeps transcript polling from growing the table and keeps URLs stable
 * across polls. Tokens live in SQLite, so they survive a Gateway restart.
 */
export function ensureMediaRef(input: {
  userId: string;
  hostId: string;
  scope?: MediaRefScope;
  workspaceId?: string | null;
  path: string;
  cwd?: string | null;
  kind: string;
  mime?: string | null;
  name?: string | null;
  size?: number | null;
}): MediaRefRow {
  const scope: MediaRefScope = input.scope === "workspace" ? "workspace" : "upload";
  const workspaceId = scope === "workspace" ? input.workspaceId ?? null : null;
  if (scope === "workspace" && !workspaceId) {
    throw new Error("workspace media refs require a workspace id");
  }
  const now = Date.now();
  const existing = db
    .prepare(
      "SELECT * FROM media_refs WHERE user_id = ? AND host_id = ? AND path = ? AND expires_at > ?",
    )
    .get(input.userId, input.hostId, input.path, now) as Record<string, unknown> | undefined;
  if (existing) {
    const row = rowToMediaRef(existing);
    // A token minted for a weaker scope must not be reused for a scoped
    // request, and a stale workspace token must not survive a re-mint.
    if (row.scope === scope && row.workspaceId === workspaceId) return row;
    db.prepare("DELETE FROM media_refs WHERE token = ?").run(row.token);
  }

  // An expired row blocks the unique (user, host, path) key until replaced.
  db.prepare("DELETE FROM media_refs WHERE user_id = ? AND host_id = ? AND path = ?").run(
    input.userId,
    input.hostId,
    input.path,
  );
  const token = crypto.randomBytes(24).toString("base64url");
  const expiresAt = now + MEDIA_REF_TTL_MS;
  db.prepare(
    `INSERT INTO media_refs
      (token, user_id, host_id, scope, workspace_id, path, cwd, kind, mime, name, size,
       created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    token,
    input.userId,
    input.hostId,
    scope,
    workspaceId,
    input.path,
    input.cwd ?? null,
    input.kind,
    input.mime ?? null,
    input.name ?? null,
    input.size ?? null,
    now,
    expiresAt,
  );
  return {
    token,
    userId: input.userId,
    hostId: input.hostId,
    scope,
    workspaceId,
    path: input.path,
    cwd: input.cwd ?? null,
    kind: input.kind,
    mime: input.mime ?? null,
    name: input.name ?? null,
    size: input.size ?? null,
    createdAt: now,
    expiresAt,
  };
}

export function getMediaRef(token: string): MediaRefRow | null {
  const row = db.prepare("SELECT * FROM media_refs WHERE token = ?").get(token) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  const ref = rowToMediaRef(row);
  if (ref.expiresAt <= Date.now()) {
    db.prepare("DELETE FROM media_refs WHERE token = ?").run(token);
    return null;
  }
  return ref;
}

/** Host identity changed: old paths may now point at a different machine. */
export function deleteMediaRefsForHost(userId: string, hostId: string): void {
  db.prepare("DELETE FROM media_refs WHERE user_id = ? AND host_id = ?").run(userId, hostId);
}

/** Workspace deleted or re-verified: its scoped media tokens no longer apply. */
export function deleteMediaRefsForWorkspace(userId: string, workspaceId: string): void {
  db.prepare("DELETE FROM media_refs WHERE user_id = ? AND workspace_id = ?").run(
    userId,
    workspaceId,
  );
}

function rowToUser(row: Record<string, unknown>): User {
  return {
    id: String(row.id),
    username: String(row.username),
    role: String(row.role) === "admin" ? "admin" : "member",
    createdAt: Number(row.created_at),
  };
}

export function listUsers(): User[] {
  return (db.prepare("SELECT * FROM users ORDER BY created_at ASC").all() as Record<string, unknown>[]).map(
    rowToUser,
  );
}

export function findUserByName(username: string): User | null {
  const row = db.prepare("SELECT * FROM users WHERE username = ?").get(username) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToUser(row) : null;
}

export function findUserById(id: string): User | null {
  const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToUser(row) : null;
}

export function passwordHashOf(username: string): string | null {
  const row = db.prepare("SELECT password_hash FROM users WHERE username = ?").get(username) as
    | Record<string, unknown>
    | undefined;
  return row ? String(row.password_hash) : null;
}

export function createUser(input: {
  id: string;
  username: string;
  passwordHash: string;
  role: Role;
}): User {
  const now = Date.now();
  db.prepare(
    "INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(input.id, input.username, input.passwordHash, input.role, now);
  return { id: input.id, username: input.username, role: input.role, createdAt: now };
}

export function createInitialAdmin(input: {
  id: string;
  username: string;
  passwordHash: string;
}): User | null {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT 1 FROM users LIMIT 1").get()) {
      db.exec("COMMIT");
      return null;
    }
    const user = createUser({ ...input, role: "admin" });
    db.exec("COMMIT");
    return user;
  } catch (error) {
    rollbackAndRethrow(error);
  }
}

export function setPassword(username: string, passwordHash: string): void {
  db.prepare("UPDATE users SET password_hash = ? WHERE username = ?").run(passwordHash, username);
}

export function deleteUser(id: string): void {
  db.prepare("DELETE FROM users WHERE id = ?").run(id);
}

export interface IdempotencyOperation {
  userId: string;
  operationId: string;
  requestHash: string;
  state: "pending" | "completed" | "unknown";
  responseStatus: number | null;
  responseJson: string | null;
  createdAt: number;
  updatedAt: number;
}

function rowToOperation(row: Record<string, unknown>): IdempotencyOperation {
  return {
    userId: String(row.user_id),
    operationId: String(row.operation_id),
    requestHash: String(row.request_hash),
    state: String(row.state) as IdempotencyOperation["state"],
    responseStatus: row.response_status === null ? null : Number(row.response_status),
    responseJson: row.response_json === null ? null : String(row.response_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getIdempotencyOperation(
  userId: string,
  operationId: string,
): IdempotencyOperation | null {
  const row = db
    .prepare("SELECT * FROM operations WHERE user_id = ? AND operation_id = ?")
    .get(userId, operationId) as Record<string, unknown> | undefined;
  return row ? rowToOperation(row) : null;
}

export function insertIdempotencyOperation(
  userId: string,
  operationId: string,
  requestHash: string,
): boolean {
  const now = Date.now();
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO operations
       (user_id, operation_id, request_hash, state, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', ?, ?)`,
    )
    .run(userId, operationId, requestHash, now, now);
  return Number(result.changes) === 1;
}

export function completeIdempotencyOperation(
  userId: string,
  operationId: string,
  status: number,
  responseJson: string,
): void {
  db.prepare(
    `UPDATE operations
     SET state = 'completed', response_status = ?, response_json = ?, updated_at = ?
     WHERE user_id = ? AND operation_id = ? AND state = 'pending'`,
  ).run(status, responseJson, Date.now(), userId, operationId);
}

export function markIdempotencyOperationUnknown(userId: string, operationId: string): void {
  db.prepare(
    `UPDATE operations
     SET state = 'unknown', updated_at = ?
     WHERE user_id = ? AND operation_id = ? AND state = 'pending'`,
  ).run(Date.now(), userId, operationId);
}

export function pruneIdempotencyOperations(before: number): void {
  db.prepare("DELETE FROM operations WHERE updated_at < ?").run(before);
}

export type HostEventStatus = "online" | "offline" | "auth-required";

export interface HostEventRow {
  id: string;
  userId: string;
  hostId: string;
  status: HostEventStatus;
  previousStatus: string | null;
  errorKind: string | null;
  error: string | null;
  at: number;
}

const HOST_EVENT_HISTORY_LIMIT = 200;
const HOST_EVENT_ERROR_LIMIT = 500;

/**
 * Append one settled Host lifecycle transition. Repeated observations of the
 * same status are not recorded by HostConnection; this table stores history,
 * not polling traffic. History is bounded per Host so a long-lived Gateway
 * cannot grow it without limit.
 */
export function recordHostEvent(input: {
  userId: string;
  hostId: string;
  status: HostEventStatus;
  previousStatus: HostEventStatus | "unknown" | null;
  errorKind: string | null;
  error: string | null;
}): HostEventRow {
  const at = Date.now();
  const id = crypto.randomUUID();
  const error = input.error ? input.error.slice(0, HOST_EVENT_ERROR_LIMIT) : null;
  db.prepare(
    `INSERT INTO host_events
      (id, user_id, host_id, status, previous_status, error_kind, error, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.hostId,
    input.status,
    input.previousStatus,
    input.errorKind,
    error,
    at,
  );
  db.prepare(
    `DELETE FROM host_events
     WHERE user_id = ? AND host_id = ?
       AND id NOT IN (
         SELECT id FROM host_events
         WHERE user_id = ? AND host_id = ?
         ORDER BY at DESC, id DESC
         LIMIT ?
       )`,
  ).run(
    input.userId,
    input.hostId,
    input.userId,
    input.hostId,
    HOST_EVENT_HISTORY_LIMIT,
  );
  return {
    id,
    userId: input.userId,
    hostId: input.hostId,
    status: input.status,
    previousStatus: input.previousStatus,
    errorKind: input.errorKind,
    error,
    at,
  };
}

function rowToHostEvent(row: Record<string, unknown>): HostEventRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    status: String(row.status) as HostEventStatus,
    previousStatus: row.previous_status == null ? null : String(row.previous_status),
    errorKind: row.error_kind == null ? null : String(row.error_kind),
    error: row.error == null ? null : String(row.error),
    at: Number(row.at),
  };
}

export function listHostEvents(
  userId: string,
  options: { hostId?: string; limit?: number } = {},
): HostEventRow[] {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const rows = options.hostId
    ? db
        .prepare(
          `SELECT * FROM host_events
           WHERE user_id = ? AND host_id = ?
           ORDER BY at DESC, id DESC LIMIT ?`,
        )
        .all(userId, options.hostId, limit)
    : db
        .prepare(
          `SELECT * FROM host_events
           WHERE user_id = ?
           ORDER BY at DESC, id DESC LIMIT ?`,
        )
        .all(userId, limit);
  return (rows as Record<string, unknown>[]).map(rowToHostEvent);
}

export interface TurnFailureRow {
  id: string;
  userId: string;
  hostId: string;
  threadId: string;
  turnId: string;
  status: "failed";
  errorCode: string | null;
  error: string | null;
  at: number;
}

const TURN_FAILURE_HISTORY_LIMIT = 200;
const TURN_FAILURE_ERROR_LIMIT = 500;

/**
 * Append one explicit Provider terminal turn failure. The unique key makes a
 * replayed `turn/completed` notification a no-op; this table is history, not a
 * session status cache. History is bounded per Host.
 */
export function recordTurnFailure(input: {
  userId: string;
  hostId: string;
  threadId: string;
  turnId: string;
  errorCode: string | null;
  error: string | null;
  at: number;
}): void {
  const id = crypto.randomUUID();
  const error = input.error ? input.error.slice(0, TURN_FAILURE_ERROR_LIMIT) : null;
  db.prepare(
    `INSERT OR IGNORE INTO turn_failures
      (id, user_id, host_id, thread_id, turn_id, status, error_code, error, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.hostId,
    input.threadId,
    input.turnId,
    "failed",
    input.errorCode,
    error,
    input.at,
  );
  db.prepare(
    `DELETE FROM turn_failures
     WHERE user_id = ? AND host_id = ?
       AND id NOT IN (
         SELECT id FROM turn_failures
         WHERE user_id = ? AND host_id = ?
         ORDER BY at DESC, id DESC
         LIMIT ?
       )`,
  ).run(
    input.userId,
    input.hostId,
    input.userId,
    input.hostId,
    TURN_FAILURE_HISTORY_LIMIT,
  );
}

function rowToTurnFailure(row: Record<string, unknown>): TurnFailureRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    threadId: String(row.thread_id),
    turnId: String(row.turn_id),
    status: String(row.status) as "failed",
    errorCode: row.error_code == null ? null : String(row.error_code),
    error: row.error == null ? null : String(row.error),
    at: Number(row.at),
  };
}

export function listTurnFailures(
  userId: string,
  options: { hostId?: string; limit?: number } = {},
): TurnFailureRow[] {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const rows = options.hostId
    ? db
        .prepare(
          `SELECT * FROM turn_failures
           WHERE user_id = ? AND host_id = ?
           ORDER BY at DESC, id DESC LIMIT ?`,
        )
        .all(userId, options.hostId, limit)
    : db
        .prepare(
          `SELECT * FROM turn_failures
           WHERE user_id = ?
           ORDER BY at DESC, id DESC LIMIT ?`,
        )
        .all(userId, limit);
  return (rows as Record<string, unknown>[]).map(rowToTurnFailure);
}

export type TurnActivityStatus =
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "canceled"
  | "outcome_unknown";

export interface TurnActivityRow {
  id: string;
  hostId: string;
  threadId: string;
  turnId: string;
  status: TurnActivityStatus;
  startedAt: number | null;
  endedAt: number | null;
  updatedAt: number;
}

const TURN_ACTIVITY_HISTORY_LIMIT = 500;

/**
 * Bound one user/Host's terminal turn history. Running rows never participate
 * in this eviction, so an in-flight turn cannot be dropped by history pressure.
 */
function pruneTurnActivityHistory(userId: string, hostId: string): void {
  db.prepare(
    `DELETE FROM turn_activity
     WHERE user_id = ? AND host_id = ?
       AND status <> 'running'
       AND id NOT IN (
         SELECT id FROM turn_activity
         WHERE user_id = ? AND host_id = ?
           AND status <> 'running'
         ORDER BY updated_at DESC, id DESC
         LIMIT ?
       )`,
  ).run(
    userId,
    hostId,
    userId,
    hostId,
    TURN_ACTIVITY_HISTORY_LIMIT,
  );
}

/**
 * Persist only explicit Codex turn observations. A started turn can become a
 * terminal state, while a replayed start must never overwrite a terminal row.
 * Disconnects become outcome_unknown rather than completed.
 */
export function recordTurnActivity(input: {
  userId: string;
  hostId: string;
  threadId: string;
  turnId: string;
  status: TurnActivityStatus;
  at: number;
}): void {
  const id = crypto.randomUUID();
  if (input.status === "running") {
    db.prepare(
      `INSERT OR IGNORE INTO turn_activity
        (id, user_id, host_id, thread_id, turn_id, status, started_at, ended_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'running', ?, NULL, ?)`,
    ).run(
      id,
      input.userId,
      input.hostId,
      input.threadId,
      input.turnId,
      input.at,
      input.at,
    );
  } else {
    db.prepare(
      `INSERT OR IGNORE INTO turn_activity
        (id, user_id, host_id, thread_id, turn_id, status, started_at, ended_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).run(
      id,
      input.userId,
      input.hostId,
      input.threadId,
      input.turnId,
      input.status,
      input.at,
      input.at,
    );
    db.prepare(
      `UPDATE turn_activity
       SET status = ?, ended_at = ?, updated_at = ?
       WHERE user_id = ? AND host_id = ? AND thread_id = ? AND turn_id = ?
         AND status IN ('running', 'outcome_unknown')`,
    ).run(
      input.status,
      input.at,
      input.at,
      input.userId,
      input.hostId,
      input.threadId,
      input.turnId,
    );
  }
  pruneTurnActivityHistory(input.userId, input.hostId);
}

export function markHostTurnActivityUnknown(
  userId: string,
  hostId: string,
  now = Date.now(),
): void {
  db.prepare(
    `UPDATE turn_activity
     SET status = 'outcome_unknown', ended_at = ?, updated_at = ?
     WHERE user_id = ? AND host_id = ? AND status = 'running'`,
  ).run(now, now, userId, hostId);
  pruneTurnActivityHistory(userId, hostId);
}

/**
 * Gateway restart reconciliation. Only explicit terminal observations count as
 * completions; interrupted work is not replayed or presented as successful.
 */
export function recoverAbandonedTurnActivity(now = Date.now()): number {
  const groups = db
    .prepare(
      `SELECT user_id, host_id FROM turn_activity WHERE status = 'running'`,
    )
    .all() as Array<{ user_id: string; host_id: string }>;
  const result = db.prepare(
    `UPDATE turn_activity
     SET status = 'outcome_unknown', ended_at = ?, updated_at = ?
     WHERE status = 'running'`,
  ).run(now, now);
  for (const group of groups) {
    pruneTurnActivityHistory(group.user_id, group.host_id);
  }
  return Number(result.changes);
}

function rowToTurnActivity(row: Record<string, unknown>): TurnActivityRow {
  return {
    id: String(row.id),
    hostId: String(row.host_id),
    threadId: String(row.thread_id),
    turnId: String(row.turn_id),
    status: String(row.status) as TurnActivityStatus,
    startedAt: row.started_at == null ? null : Number(row.started_at),
    endedAt: row.ended_at == null ? null : Number(row.ended_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listTurnActivity(
  userId: string,
  options: {
    hostId?: string;
    status?: TurnActivityStatus;
    limit?: number;
  } = {},
): TurnActivityRow[] {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 500);
  const filters = ["user_id = ?"];
  const values: (string | number)[] = [userId];
  if (options.hostId) {
    filters.push("host_id = ?");
    values.push(options.hostId);
  }
  if (options.status) {
    filters.push("status = ?");
    values.push(options.status);
  }
  values.push(limit);
  const rows = db
    .prepare(
      `SELECT * FROM turn_activity
       WHERE ${filters.join(" AND ")}
       ORDER BY updated_at DESC, id DESC LIMIT ?`,
    )
    .all(...values);
  return (rows as Record<string, unknown>[]).map(rowToTurnActivity);
}

export function countTurnActivity(
  userId: string,
  options: { hostId?: string; status?: TurnActivityStatus } = {},
): number {
  const filters = ["user_id = ?"];
  const values: string[] = [userId];
  if (options.hostId) {
    filters.push("host_id = ?");
    values.push(options.hostId);
  }
  if (options.status) {
    filters.push("status = ?");
    values.push(options.status);
  }
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM turn_activity
       WHERE ${filters.join(" AND ")}`,
    )
    .get(...values);
  return row?.count == null ? 0 : Number(row.count);
}

export function noteLoginAttempt(username: string): void {
  const now = Date.now();
  db.prepare("INSERT INTO login_attempts (username, at) VALUES (?, ?)").run(username, now);
  db.prepare("DELETE FROM login_attempts WHERE at < ?").run(now - 3600_000);
}

export function recentLoginAttempts(username: string, windowMs: number): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE username = ? AND at > ?")
    .get(username, Date.now() - windowMs) as Record<string, unknown> | undefined;
  return Number(row?.n ?? 0);
}

export interface AgentRow {
  id: string;
  userId: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
  revoked: boolean;
}

function rowToAgent(row: Record<string, unknown>): AgentRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    name: String(row.name),
    createdAt: Number(row.created_at),
    lastSeenAt: row.last_seen_at == null ? null : Number(row.last_seen_at),
    revoked: Number(row.revoked) === 1,
  };
}

export function insertAgent(
  userId: string,
  id: string,
  name: string,
  tokenHash: string,
): AgentRow {
  const now = Date.now();
  db.prepare(
    "INSERT INTO agents (id, user_id, name, token_hash, created_at, revoked) VALUES (?, ?, ?, ?, ?, 0)",
  ).run(id, userId, name, tokenHash, now);
  return { id, userId, name, createdAt: now, lastSeenAt: null, revoked: false };
}

export function listAgents(userId: string): AgentRow[] {
  const rows = db
    .prepare("SELECT * FROM agents WHERE user_id = ? ORDER BY created_at ASC")
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToAgent);
}

export function getAgent(id: string): AgentRow | null {
  const row = db.prepare("SELECT * FROM agents WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToAgent(row) : null;
}

export function agentForTokenHash(tokenHash: string): AgentRow | null {
  const row = db
    .prepare("SELECT * FROM agents WHERE token_hash = ? AND revoked = 0")
    .get(tokenHash) as Record<string, unknown> | undefined;
  return row ? rowToAgent(row) : null;
}

export function touchAgent(id: string): void {
  db.prepare("UPDATE agents SET last_seen_at = ? WHERE id = ?").run(Date.now(), id);
}

export function revokeAgent(id: string): void {
  db.prepare("DELETE FROM agents WHERE id = ?").run(id);
}

export function agentsForUserCount(userId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM agents WHERE user_id = ? AND revoked = 0")
    .get(userId) as Record<string, unknown> | undefined;
  return Number(row?.n ?? 0);
}

export interface ServiceRow {
  id: string;
  userId: string;
  hostId: string;
  port: number;
  label: string;
  hostLabel: string;
  token: string;
  createdAt: number;
  lastUsedAt: number | null;
}

function rowToService(row: Record<string, unknown>): ServiceRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    port: Number(row.port),
    label: String(row.label),
    hostLabel: String(row.host_label),
    token: String(row.token),
    createdAt: Number(row.created_at),
    lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
  };
}

export function listServiceRows(userId: string, hostId?: string): ServiceRow[] {
  const rows = (
    hostId
      ? db
          .prepare("SELECT * FROM services WHERE user_id = ? AND host_id = ? ORDER BY created_at DESC")
          .all(userId, hostId)
      : db
          .prepare("SELECT * FROM services WHERE user_id = ? ORDER BY created_at DESC")
          .all(userId)
  ) as Record<string, unknown>[];
  return rows.map(rowToService);
}

export function findServiceByHostPort(
  userId: string,
  hostId: string,
  port: number,
): ServiceRow | null {
  const row = db
    .prepare("SELECT * FROM services WHERE user_id = ? AND host_id = ? AND port = ?")
    .get(userId, hostId, port) as Record<string, unknown> | undefined;
  return row ? rowToService(row) : null;
}

export function findServiceByHostLabel(hostLabel: string): ServiceRow | null {
  const row = db
    .prepare("SELECT * FROM services WHERE host_label = ?")
    .get(hostLabel) as Record<string, unknown> | undefined;
  return row ? rowToService(row) : null;
}

export function findServiceRow(userId: string, id: string): ServiceRow | null {
  const row = db
    .prepare("SELECT * FROM services WHERE user_id = ? AND id = ?")
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToService(row) : null;
}

export function insertServiceRow(input: {
  id: string;
  userId: string;
  hostId: string;
  port: number;
  label: string;
  hostLabel: string;
  token: string;
}): ServiceRow {
  const createdAt = Date.now();
  db.prepare(
    "INSERT INTO services (id, user_id, host_id, port, label, host_label, token, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
  ).run(
    input.id,
    input.userId,
    input.hostId,
    input.port,
    input.label,
    input.hostLabel,
    input.token,
    createdAt,
  );
  return {
    ...input,
    createdAt,
    lastUsedAt: null,
  };
}

export function deleteServiceRow(userId: string, id: string): boolean {
  const row = findServiceRow(userId, id);
  if (!row) return false;
  db.prepare("DELETE FROM services WHERE user_id = ? AND id = ?").run(userId, id);
  return true;
}

export function touchServiceRow(id: string): void {
  db.prepare("UPDATE services SET last_used_at = ? WHERE id = ?").run(Date.now(), id);
}
