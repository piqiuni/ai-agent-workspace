import type { DatabaseSync } from "node:sqlite";
import { db } from "./core.js";
import type { WorkspaceRow } from "./hosts.js";

export interface WorkspaceLifecycleState {
  pinned: boolean;
  archived: boolean;
  archivedAt: number | null;
}

export interface WorkspaceLifecyclePatch {
  pinned?: boolean;
  archived?: boolean;
  now?: number;
}

/**
 * Idempotently adds standalone/lifecycle columns (`pinned`, `archived`,
 * `archived_at`) to the `workspaces` table. Safe to invoke multiple times.
 */
export function ensureWorkspaceLifecycleColumns(database: DatabaseSync = db): void {
  const columns = new Set(
    (database.prepare("PRAGMA table_info(workspaces)").all() as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  );
  if (!columns.has("pinned")) {
    database.exec("ALTER TABLE workspaces ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.has("archived")) {
    database.exec("ALTER TABLE workspaces ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.has("archived_at")) {
    database.exec("ALTER TABLE workspaces ADD COLUMN archived_at INTEGER");
  }
  database.exec(
    `CREATE INDEX IF NOT EXISTS idx_workspaces_user_lifecycle
       ON workspaces(user_id, archived, pinned, project_id, updated_at)`,
  );
}

function rowToWorkspaceWithLifecycle(row: Record<string, unknown>): WorkspaceRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    projectId: row.project_id == null ? null : String(row.project_id),
    hostId: String(row.host_id),
    cwd: String(row.cwd),
    branch: row.branch == null ? null : String(row.branch),
    kind: String(row.kind) === "worktree" ? "worktree" : "checkout",
    parentWorkspaceId: row.parent_workspace_id == null ? null : String(row.parent_workspace_id),
    pinned: Number(row.pinned ?? 0) === 1,
    archived: Number(row.archived ?? 0) === 1,
    archivedAt: row.archived_at == null ? null : Number(row.archived_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getWorkspaceLifecycle(
  userId: string,
  workspaceId: string,
): WorkspaceLifecycleState | null {
  ensureWorkspaceLifecycleColumns();
  const row = db
    .prepare("SELECT pinned, archived, archived_at FROM workspaces WHERE user_id = ? AND id = ?")
    .get(userId, workspaceId) as
    | { pinned?: number; archived?: number; archived_at?: number | null }
    | undefined;
  if (!row) return null;
  return {
    pinned: Number(row.pinned ?? 0) === 1,
    archived: Number(row.archived ?? 0) === 1,
    archivedAt: row.archived_at == null ? null : Number(row.archived_at),
  };
}

export function setWorkspaceLifecycle(
  userId: string,
  workspaceId: string,
  patch: WorkspaceLifecyclePatch,
): WorkspaceRow | null {
  ensureWorkspaceLifecycleColumns();
  const existing = db
    .prepare("SELECT * FROM workspaces WHERE user_id = ? AND id = ?")
    .get(userId, workspaceId) as Record<string, unknown> | undefined;
  if (!existing) return null;

  const now = typeof patch.now === "number" && Number.isFinite(patch.now) ? patch.now : Date.now();
  const nextPinned = patch.pinned !== undefined ? Boolean(patch.pinned) : Number(existing.pinned ?? 0) === 1;
  const currentArchived = Number(existing.archived ?? 0) === 1;
  const nextArchived = patch.archived !== undefined ? Boolean(patch.archived) : currentArchived;
  const nextArchivedAt = nextArchived
    ? currentArchived && existing.archived_at != null
      ? Number(existing.archived_at)
      : now
    : null;

  db.prepare(
    `UPDATE workspaces
     SET pinned = ?, archived = ?, archived_at = ?, updated_at = ?
     WHERE user_id = ? AND id = ?`,
  ).run(nextPinned ? 1 : 0, nextArchived ? 1 : 0, nextArchivedAt, now, userId, workspaceId);

  const updated = db
    .prepare("SELECT * FROM workspaces WHERE user_id = ? AND id = ?")
    .get(userId, workspaceId) as Record<string, unknown> | undefined;
  return updated ? rowToWorkspaceWithLifecycle(updated) : null;
}

export function listStandaloneWorkspaces(
  userId: string,
  options: { hostId?: string; includeArchived?: boolean } = {},
): WorkspaceRow[] {
  ensureWorkspaceLifecycleColumns();
  const clauses = ["user_id = ?", "project_id IS NULL"];
  const params: Array<string | number> = [userId];
  if (options.hostId) {
    clauses.push("host_id = ?");
    params.push(options.hostId);
  }
  if (!options.includeArchived) {
    clauses.push("archived = 0");
  }
  const rows = db
    .prepare(
      `SELECT * FROM workspaces
       WHERE ${clauses.join(" AND ")}
       ORDER BY pinned DESC, updated_at DESC, created_at DESC, id ASC`,
    )
    .all(...params) as Record<string, unknown>[];
  return rows.map(rowToWorkspaceWithLifecycle);
}

export function listArchivedWorkspaces(
  userId: string,
  options: { hostId?: string } = {},
): WorkspaceRow[] {
  ensureWorkspaceLifecycleColumns();
  const clauses = ["user_id = ?", "archived = 1"];
  const params: Array<string | number> = [userId];
  if (options.hostId) {
    clauses.push("host_id = ?");
    params.push(options.hostId);
  }
  const rows = db
    .prepare(
      `SELECT * FROM workspaces
       WHERE ${clauses.join(" AND ")}
       ORDER BY COALESCE(archived_at, updated_at) DESC, id ASC`,
    )
    .all(...params) as Record<string, unknown>[];
  return rows.map(rowToWorkspaceWithLifecycle);
}
